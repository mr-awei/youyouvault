// @ts-check
/**
 * DINOv2 实例级视觉特征（自监督 ViT，本地推理）。
 *
 * 为什么在 CLIP 之外再加一路：CLIP 是「图文对齐」的语义向量，擅长「这是什么类东西」，
 * 但对「同一件商品的另一张图」不敏感 —— 同款白底鞋在不同角度/裁剪下余弦可能只有 0.7，
 * 而两类不同商品也可能到 0.8。DINOv2 是纯视觉自监督表征，公认的实例级检索 SOTA
 * （同一物体的大幅裁剪/旋转/调色仍有 0.7+，不同物体普遍 < 0.2）。
 *
 * 因此以图搜图 / 相似图改成两路融合：
 *  - DINOv2（384 维，q8 权重约 22MB）负责「是不是同一个东西」；
 *  - CLIP（512 维）负责「是不是同一类场景」。
 *
 * 索引沿用 CLIP 那套：int16 量化 + 分桶剪枝落盘，主线程不常驻向量，内存恒定。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { db, getLibraryGeneration, getActiveLibrary } from '../db.js';
import { MODEL_CACHE_DIR, DATA_DIR } from '../config.js';
import { getTransformers } from './transformers.js';
import { FORM, withDevicePreference } from './onnx-device.js';
import { openIndex } from './clip-index.js';
import { scanBuckets } from './clip-scan.js';

export const MODEL_ID = 'onnx-community/dinov2-small';
export const DINO_DIM = 384;

/** TUKU_DINO=off：冒烟 / CI 里别为跑接口去下模型（与 TUKU_CLIP=off 同一套约定） */
const DINO_DISABLED = String(process.env.TUKU_DINO || '').toLowerCase() === 'off';

let bundlePromise = null;
let ready = false;
let loadError = '';

export const downloadState = { downloading: false, progress: 0, message: '', error: '' };

export function dinoCacheDir() {
  return path.join(MODEL_CACHE_DIR, MODEL_ID);
}

export function dinoDownloaded() {
  const dir = dinoCacheDir();
  try {
    return fs.readdirSync(dir, { recursive: true }).some((f) => {
      const name = String(f);
      if (!name.endsWith('.onnx')) return false;
      try {
        return fs.statSync(path.join(dir, name)).size > 1024 * 1024;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

const onProgress = (p) => {
  if (p?.status === 'progress' && p.total) {
    downloadState.progress = Math.round((p.loaded / p.total) * 100);
    downloadState.message = `DINOv2 ${p.file || ''} ${downloadState.progress}%`.trim();
  } else if (p?.status === 'done' && p.file) {
    downloadState.message = `DINOv2 ${p.file} 完成`;
  }
};

function getBundle() {
  if (DINO_DISABLED) throw new Error('DINOv2 已通过 TUKU_DINO=off 关闭');
  if (!bundlePromise) {
    ready = false;
    bundlePromise = (async () => {
      const { AutoModel, AutoImageProcessor, RawImage } = await getTransformers();
      const processor = await AutoImageProcessor.from_pretrained(MODEL_ID);
      const model = await withDevicePreference(
        (device) => AutoModel.from_pretrained(MODEL_ID, { dtype: 'q8', device, progress_callback: onProgress }),
        'DINOv2 视觉塔',
        { form: FORM.quantized }
      );
      ready = true;
      return { processor, model, RawImage };
    })().catch((err) => {
      loadError = err?.message || String(err);
      ready = false;
      bundlePromise = null; // 允许重试
      throw err;
    });
  }
  return bundlePromise;
}

export function dinoReady() {
  return ready;
}

export async function dinoLoad() {
  try {
    await getBundle();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: loadError || err?.message || String(err) };
  }
}

function normalizeInPlace(v) {
  let norm = 0;
  for (let i = 0; i < v.length; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= norm;
  return v;
}

/** Buffer / 文件路径 → 384 维归一化向量（CLS token） */
export async function embedImage(input) {
  const { processor, model, RawImage } = await getBundle();
  const img = Buffer.isBuffer(input)
    ? await RawImage.fromBlob(new Blob([new Uint8Array(input)]))
    : await RawImage.read(String(input));
  const inputs = await processor(img);
  const out = await model(inputs);
  const hidden = out.last_hidden_state;
  const data = hidden.data instanceof Float32Array ? hidden.data : new Float32Array(hidden.data);
  // CLS 在序列首位；DINOv2 的 CLS 已做过头归一化的对比学习，直接取用即可
  return normalizeInPlace(data.slice(0, DINO_DIM));
}

export function getEmbedding(imageId) {
  const row = db.prepare('SELECT dim, vec FROM dino_vec WHERE image_id = ?').get(imageId);
  if (!row) return null;
  return normalizeInPlace(new Float32Array(row.vec.buffer, row.vec.byteOffset, row.dim));
}

export function embeddingCount() {
  return db.prepare('SELECT COUNT(*) AS c FROM dino_vec').get().c;
}

/** 补算 / 方案：库里有多少图还没有 DINO 特征 */
export function missingCount() {
  return db
    .prepare('SELECT COUNT(*) AS c FROM images WHERE id NOT IN (SELECT image_id FROM dino_vec)')
    .get().c;
}

/* ------------------------------ 磁盘索引 ------------------------------ */

let index = null;
let indexDim = 0;
let indexGeneration = -1;

function indexDir(dim) {
  const root = getActiveLibrary()?.path || DATA_DIR;
  return path.join(root, 'dino-index', `d${dim}`);
}

function indexFor(dim) {
  const generation = getLibraryGeneration();
  if (index && indexDim === dim && indexGeneration === generation) return index;
  // 切库：旧索引里的 id 属于旧库，必须整体丢弃重建
  if (index) index.close();
  index = openIndex(indexDir(dim), dim, {
    count: () => Number(db.prepare('SELECT COUNT(*) AS c FROM dino_vec WHERE dim = ?').get(dim)?.c || 0),
    iterate: function* () {
      const stmt = db.prepare('SELECT image_id, dim, vec FROM dino_vec WHERE dim = ?');
      const rows = typeof stmt.iterate === 'function' ? stmt.iterate(dim) : stmt.all(dim);
      for (const r of rows) {
        yield { id: r.image_id, vec: new Float32Array(r.vec.buffer, r.vec.byteOffset, dim) };
      }
    },
  });
  indexDim = dim;
  indexGeneration = generation;
  return index;
}

export function saveEmbedding(imageId, vec) {
  db.prepare(
    'INSERT INTO dino_vec(image_id, dim, vec, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(image_id) DO UPDATE SET dim = excluded.dim, vec = excluded.vec'
  ).run(imageId, vec.length, Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength), new Date().toISOString());
  try {
    indexFor(vec.length).upsert(imageId, vec);
  } catch (err) {
    console.warn('[dino] 向量索引写入失败，将在下次查询时重建：', err?.message || err);
    try {
      index?.invalidate();
    } catch {
      /* 忽略 */
    }
  }
}

export function deleteEmbedding(imageId) {
  db.prepare('DELETE FROM dino_vec WHERE image_id = ?').run(imageId);
  try {
    index?.remove(imageId);
  } catch (err) {
    console.warn('[dino] 向量索引删除失败，将在下次查询时重建：', err?.message || err);
    try {
      index?.invalidate();
    } catch {
      /* 忽略 */
    }
  }
}

/** 切库后调用：索引目录与 id 都换了 */
export function resetVecCache() {
  try {
    index?.close();
  } catch {
    /* 已关闭 */
  }
  index = null;
  indexDim = 0;
  indexGeneration = -1;
}

/** 只保留 images 表里仍存在的 id（删除素材不会通知内存索引） */
function keepLive(hits) {
  if (!hits.length) return hits;
  const ids = hits.map((h) => h.id);
  const live = new Set(
    db
      .prepare(`SELECT id FROM images WHERE id IN (${ids.map(() => '?').join(',')})`)
      .all(...ids)
      .map((r) => r.id)
  );
  return hits.filter((h) => live.has(h.id));
}

/** 库里与 vec 最接近的 k 张（DINO 余弦），索引不可用时退回逐行扫描 */
export async function topSimilar(vec, { k = 24, minCos = 0.5, excludeId = 0 } = {}) {
  if (!embeddingCount()) return [];
  const q = normalizeInPlace(Float32Array.from(vec));
  const dim = q.length;
  try {
    const buckets = indexFor(dim).plan(q, minCos);
    if (!buckets.length) return [];
    const hits = scanBuckets({ dim, buckets, query: q, k, minCos, excludeId });
    return keepLive(hits);
  } catch (err) {
    if (/已切换资源库/.test(String(err?.message || ''))) return [];
    console.warn('[dino] 磁盘索引扫描失败，回退 DB 逐行比对：', err?.message || err);
    const hits = [];
    const stmt = db.prepare('SELECT image_id, vec FROM dino_vec WHERE dim = ?');
    const rows = typeof stmt.iterate === 'function' ? stmt.iterate(dim) : stmt.all(dim);
    for (const r of rows) {
      if (r.image_id === excludeId) continue;
      const v = new Float32Array(r.vec.buffer, r.vec.byteOffset, dim);
      let dot = 0;
      let nb = 0;
      for (let j = 0; j < dim; j++) {
        dot += q[j] * v[j];
        nb += v[j] * v[j];
      }
      const cos = dot / Math.sqrt(nb || 1);
      if (cos >= minCos) hits.push({ id: r.image_id, cos });
    }
    hits.sort((a, b) => b.cos - a.cos);
    return keepLive(hits.slice(0, k));
  }
}

/** 重新建模（图片内容被编辑/增强覆盖后调用），失败静默（补算任务会兜底） */
export async function reembed(imageId, input) {
  if (DINO_DISABLED) return;
  try {
    saveEmbedding(imageId, await embedImage(input));
  } catch (err) {
    console.error('[dino] 建模失败', imageId, err?.message || err);
  }
}

/* ------------------------------ 全库补算 ------------------------------ */

const backfillState = { running: false, done: 0, total: 0, error: '', cancelled: false };

export function backfillStatus() {
  return {
    running: backfillState.running,
    done: backfillState.done,
    total: backfillState.total,
    error: backfillState.error,
    cancelled: backfillState.cancelled,
    indexed: embeddingCount(),
    model: MODEL_ID,
    ready,
    loadError,
    downloaded: dinoDownloaded(),
  };
}

export function cancelBackfill() {
  if (!backfillState.running) return false;
  backfillState.cancelled = true;
  return true;
}

/** 为所有缺特征的图片补算（异步后台跑，进度见 backfillStatus） */
export async function startBackfill() {
  if (backfillState.running) return { ok: false, message: '补算正在进行中' };
  const generation = getLibraryGeneration();
  const total = missingCount();
  backfillState.running = true;
  backfillState.done = 0;
  backfillState.total = total;
  backfillState.error = '';
  backfillState.cancelled = false;
  (async () => {
    try {
      await getBundle();
      const batch = db.prepare(
        'SELECT id, abs_path FROM images WHERE id < ? AND id NOT IN (SELECT image_id FROM dino_vec) ORDER BY id DESC LIMIT ?'
      );
      let cursor = Number.MAX_SAFE_INTEGER;
      for (;;) {
        const rows = batch.all(cursor, 400);
        if (!rows.length) break;
        cursor = rows[rows.length - 1].id;
        for (const { id, abs_path } of rows) {
          if (backfillState.cancelled) break;
          if (generation !== getLibraryGeneration()) {
            backfillState.error = '已切换资源库，补算中止';
            break;
          }
          try {
            if (fs.existsSync(abs_path)) saveEmbedding(id, await embedImage(abs_path));
          } catch (err) {
            console.error('[dino] 建模失败', id, err?.message || err);
          }
          backfillState.done++;
          await new Promise((r) => setImmediate(r));
        }
        if (backfillState.cancelled) break;
        if (generation !== getLibraryGeneration()) break;
      }
    } catch (err) {
      backfillState.error = err?.message || String(err);
    } finally {
      backfillState.running = false;
      backfillState.cancelled = false;
    }
  })();
  return { ok: true, total };
}

/** 下载中心：主动下齐权重（不必等第一次以图搜图才偷偷下） */
export async function startInstall() {
  if (downloadState.downloading) return { ok: true, started: false };
  downloadState.downloading = true;
  downloadState.progress = 0;
  downloadState.error = '';
  downloadState.message = '准备下载 DINOv2…';
  (async () => {
    try {
      await getBundle();
      downloadState.progress = 100;
      downloadState.message = 'DINOv2 已就绪';
    } catch (err) {
      downloadState.error = String(err?.message || err).slice(0, 200);
      downloadState.message = '下载失败';
    } finally {
      downloadState.downloading = false;
    }
  })();
  return { ok: true, started: true };
}

/** 删除权重；被加载中的 pipeline 占着时先 dispose 再删 */
export async function removeModel() {
  if (downloadState.downloading) throw new Error('正在下载，请稍后再试');
  const bundle = bundlePromise ? await bundlePromise.catch(() => null) : null;
  bundlePromise = null;
  ready = false;
  try {
    await bundle?.model?.dispose?.();
  } catch {
    /* 删不掉时下面的报错会如实反馈 */
  }
  await fsp.rm(dinoCacheDir(), { recursive: true, force: true });
  return { ok: true };
}
