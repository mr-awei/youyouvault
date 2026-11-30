﻿import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { db, getSettings, getThumbDir, getLibraryGeneration, withTransaction } from './db.js';
import { listRules, scoreImage } from './kb.js';
import { indexPhash, resolveStorageDir, ensureThumb } from './library.js';
import { ensureFolderByRelDir } from './folders.js';
import { ingestMedia, isMediaPath, MEDIA_EXTS } from './lib/media.js';
import { SCAN_IMAGE_EXTS, mimeOfPath } from './lib/media-kind.js';
import { shouldSkipDir, isSyncConflict } from './lib/skip-dirs.js';
import { md5File } from './lib/hash.js';
import { thumbPathFor } from './thumbs.js';
import { mapLimit } from './lib/utils.js';
import { renderNameTemplate, uniqueInSet } from './lib/name-template.js';

/**
 * 大规模本地导入流水线（面向十万 / 百万级图库）。
 *
 * 旧实现（importer.importFiles + library.ingest）的瓶颈，逐条对应现在的做法：
 *  1. 每张图解码 3 次（缩略图 / pHash / 主色各一次）
 *     → worker 里只解码一次，pHash 与主色都从缩略图像素派生（见 media-worker.js）。
 *  2. 解码/编码全在 HTTP 主线程上跑 → 导入期间 API 全卡（实测 p95 150ms）
 *     → CPU 活全部搬进 worker_threads 池（默认 CPU 核数 - 1，上限 8），主线程只做 SQLite。
 *  3. 每张图一个隐式事务 + 每次 db.prepare() 重新编译语句
 *     → 预编译语句复用 + 每批一个事务（WAL 下批量提交近似一次 fsync）。
 *  4. 每次入库都查一次评分规则表（scoreImage 默认参数会 listRules()）
 *     → 规则只在任务开始时读一次。
 *  5. 每次入库都触发 CLIP 重新建模（reembed 是异步点火，百万张会堆积上百万次推理）
 *     → 批量导入不建模，交给已有的 CLIP 补算任务（backfill）后台跑。
 *  6. 每次扫盘都要把整个 images 表拉出来比对（SELECT abs_path 全表）
 *     → 分片 IN 查询，并记录 size + mtime：内容没变的文件直接跳过（增量扫描秒级完成）。
 *
 * 分两阶段写库：先批量 INSERT 拿到 id（前端立刻能看到图，缩略图随后补上），
 * 再批量 UPDATE 回填宽高 / 缩略图 / pHash / 主色 / 评分。
 * 缩略图文件名是 `${id}.jpg`，所以必须先有 id —— 这也是必须分两阶段的原因。
 */

const EXTS = new Set([...SCAN_IMAGE_EXTS, ...MEDIA_EXTS].map((e) => `.${e}`));
// 排除表（thumbs / .tuku / .library …）统一在 lib/skip-dirs.js，别再本地复制一份：
// 之前这里和 importer.js 各有一份，加 .tuku 时漏掉了真正干活的那一份
const DEFAULT_MAX_DEPTH = 4;

/**
 * 目录遍历深度上限：设置项 importMaxDepth 可调（默认 4 层，保持老行为）。
 * 以前写死 4：素材放得深一点就整批没人扫，而且界面上什么提示都没有——
 * 用户只知道"导入完少了一半图"。
 */
function resolveMaxDepth() {
  const v = Number(getSettings().importMaxDepth);
  return Number.isFinite(v) && v > 0 ? Math.min(16, Math.floor(v)) : DEFAULT_MAX_DEPTH;
}

const CHUNK = 400;       // 每批发现 / 查询 / 提交的文件数
/**
 * 发现批次单独调小：一条流水线是「发现 400 → 全部派生完 → 再发现下一批」，
 * 批越大首批图出现得越晚，进度也以 400 为台阶跳（用户看到的就是「每次只导入 400 张」）。
 * 64 一批：首批图 1~2 秒内就能出现在列表里，进度是连续爬的。
 */
const DISCOVER_CHUNK = 64;
const QUERY_CHUNK = 400; // 单条 IN 查询的路径数
const FLUSH_SIZE = 64;   // 积累多少条派生结果就回填一次
const FLUSH_MS = 400;    // 或最多等多久就回填一次
// 单张图派给 worker 的超时上限（大图 / 巨型 RAW 解码可能很慢，但卡住必须有出口）
const MEDIA_JOB_TIMEOUT = 120000;

/**
 * 清理缩略图目录里的写入残留。
 * 缩略图是「先写 .tmp 再改名」，进程在写的过程中被强杀就会留下一堆 .tmp-xxx 文件，
 * 永远没人收拾（还会让 thumbs 目录越来越脏）。启动时扫一遍即可。
 * 缩略图分桶后残片可能落在桶目录里，需递归（深度只有两层：thumbs/xx/）。
 */
export async function sweepThumbTemp(thumbDir = getThumbDir()) {
  const sweep = async (dir, depth) => {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return; // 目录不存在等情况直接跳过
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 2) await sweep(full, depth + 1);
        continue;
      }
      // 旧命名是 `xxx.<pid>.<rand>.tmp`（预览图），新命名统一为 `.tmp-<pid>-<rand>`。
      // 两种都要认，否则升级前留下的残片永远清不掉。
      if (entry.name.includes('.tmp-') || entry.name.endsWith('.tmp')) {
        await fsp.rm(full, { force: true }).catch(() => {});
      }
    }
  };
  await sweep(thumbDir, 0);
}

export function mediaPoolSize() {
  const cpus = os.availableParallelism ? os.availableParallelism() : os.cpus().length;
  /**
   * 留一个核给 HTTP / SQLite；上限从 8 提到 12：第一次导入几千张时，
   * 8 个 worker 在 16/24 核机器上根本喂不满，整个导入阶段 CPU 有三分之一在空转。
   * 再加一道内存闸——每个 worker 峰值约 200MB（一次整图解码 + 编码 + pHash 灰度图），
   * 可用内存不够时宁可少开，也不能打着导入了却触发系统换页。
   */
  const byMem = Math.floor(os.freemem() / (400 * 1024 * 1024));
  return Math.max(2, Math.min(12, cpus - 1, Math.max(2, byMem)));
}

/* ----------------------------- worker 池 ----------------------------- */

class MediaPool {
  constructor(size) {
    this.size = size;
    this.slots = [];
    this.queue = [];
    this.seq = 0;
  }

  _spawn() {
    const worker = new Worker(new URL('./media-worker.js', import.meta.url));
    const slot = { worker, busy: false, current: null, dead: false };
    worker.on('message', (msg) => {
      const job = slot.current;
      slot.current = null;
      slot.busy = false;
      if (job) job.resolve(msg);
      this._pump();
    });
    worker.on('error', (err) => {
      const job = slot.current;
      slot.current = null;
      slot.busy = false;
      slot.dead = true;
      // worker 崩了不能让整批导入悬住：按失败返回，后续任务交给别的 slot
      if (job) job.resolve({ seq: job.seq, ok: false, error: String(err?.message || err) });
      worker.terminate().catch(() => {});
      this._pump();
    });
    worker.on('exit', () => {
      slot.dead = true;
    });
    return slot;
  }

  _take() {
    for (const s of this.slots) if (!s.busy && !s.dead) return s;
    // 崩掉的 slot 必须先剔出去：否则它一直占着名额，slots.length 到 size 后
    // 就再也不会补新 worker，8 个槽崩完队列再也派不出去 —— 导入会静默挂死。
    if (this.slots.some((s) => s.dead)) {
      this.slots = this.slots.filter((s) => !s.dead);
      const s = this._spawn();
      this.slots.push(s);
      return s;
    }
    if (this.slots.length < this.size) {
      const s = this._spawn();
      this.slots.push(s);
      return s;
    }
    return null;
  }

  _pump() {
    while (this.queue.length) {
      const slot = this._take();
      if (!slot) return; // 池满，等有 worker 回来
      const job = this.queue.shift();
      slot.busy = true;
      slot.current = job;
      slot.worker.postMessage({ seq: job.seq, file: job.file, thumbPath: job.thumbPath });
    }
  }

  run(job) {
    return new Promise((resolve) => {
      const done = (res) => {
        clearTimeout(timer);
        resolve(res);
      };
      // 兜底超时：worker 可能被外部杀掉（OOM / 休眠唤醒）而拿不到 error 事件，
      // 没有超时的话这个 promise 永不 settle，整批导入会卡在 Promise.all 上不动
      const timer = setTimeout(() => {
        const qi = this.queue.indexOf(job);
        if (qi >= 0) {
          this.queue.splice(qi, 1); // 还没轮到它，直接撤单
        } else {
          const slot = this.slots.find((s) => s.current === job);
          if (slot) {
            slot.current = null;
            slot.busy = false;
            slot.dead = true;
            slot.worker.terminate().catch(() => {});
          }
        }
        done({ seq: job.seq, ok: false, error: '处理超时' });
        this._pump();
      }, MEDIA_JOB_TIMEOUT);
      job.seq = ++this.seq;
      job.resolve = done;
      this.queue.push(job);
      this._pump();
    });
  }

  async terminate() {
    // 队列里的任务先跑完（结果已经没人要，但不能把 worker 停在半路留下半个缩略图文件）。
    // 加时间上限：一旦有任务卡住，terminate 本身不能再无限等待。
    const deadline = Date.now() + 60000;
    while ((this.queue.length || this.slots.some((s) => s.busy)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    for (const s of this.slots) s.worker.terminate().catch(() => {});
    this.slots = [];
  }
}

/* --------------------------- 文件发现（流式） --------------------------- */

async function* walkChunks(dirs, chunkSize = CHUNK, onDepthSkip = null) {
  const maxDepth = resolveMaxDepth();
  const walk = async function* (list, depth) {
    if (depth > maxDepth) {
      // 不再静默丢弃：把被深度截断的目录报给调用方
      if (onDepthSkip) for (const d of list) onDepthSkip(d);
      return;
    }
    for (const dir of list) {
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      const subDirs = [];
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          // 排除表里除 thumbs / 回收站外，还包括 .tuku（库数据目录，默认就在素材
          // 文件夹里）和 .library（资产目录，*.info 是库内图片的副本，由导入到库自己登记）
          if (!shouldSkipDir(e.name)) subDirs.push(full);
          continue;
        }
        if (EXTS.has(path.extname(e.name).toLowerCase())) yield full;
      }
      if (subDirs.length) yield* walk(subDirs, depth + 1);
    }
  };
  let buf = [];
  for await (const file of walk(dirs, 0)) {
    buf.push(file);
    if (buf.length >= chunkSize) {
      yield buf;
      buf = [];
    }
  }
  if (buf.length) yield buf;
}

/* ------------------------------ 主流程 ------------------------------ */

/**
 * Windows 上 copyFile 会偶发 EBUSY / EPERM（杀软正在扫、刚写完的句柄还没释放）。
 * 这类错误几毫秒后就自愈，直接当失败会把好好的图降级成「原地登记」，
 * 用户就会遇到「开了模板命名，结果一半没按模板」。重试三次再认输。
 */
async function copyFileRetry(from, to, tries = 3) {
  for (let i = 0; ; i += 1) {
    try {
      await fsp.copyFile(from, to);
      return;
    } catch (err) {
      const retriable = ['EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENFILE'].includes(err?.code);
      if (i >= tries - 1 || !retriable) throw err;
      await new Promise((r) => setTimeout(r, 40 * (i + 1) * (i + 1)));
    }
  }
}

/**
 * 本地扫描默认「原地登记」：绝不重命名 / 移动用户硬盘上的文件。
 * 只有显式开启 importNameTemplateForLocal 才复制一份到保存文件夹并按模板命名，
 * 目录层级保留下来，文件夹关联才不会丢。复制失败就退回原路径继续登记，不让导入中断。
 */
async function materializeLocalChunk(files, settings, keyword, seq, onError) {
  const tpl = String(settings.importNameTemplate || '').trim();
  if (!tpl || settings.importNameTemplateForLocal !== true) return files;
  const root = resolveStorageDir(settings);
  const base = seq.n;
  const out = new Array(files.length);
  /**
   * 已占用的文件名：每个目录一个 Set。
   *
   * 老实现对每张图都调 uniqueTargetName → existsSync 试 name / name-1 / name-2…
   * 模板里不带 {index} 时，第 n 张就要 stat n 次，一万张照片 ≈ 5000 万次系统调用，
   * 「按模板导入」直接卡成不动。这里首次进目录 readdir 一次攒成集合，之后只在
   * 内存里查重，冲突序号也接着已有名字往后数。
   */
  /**
   * 目录 → 已占用名字集合。缓存的必须是「Promise」而不是「Set」：
   * 四路并发同时进同一个目录时，如果缓存的是 Set，两路会各自 readdir 出两个空集合，
   * 于是都算出同一个文件名，后一张直接把前一张覆盖掉（文件名相同 → abs_path 撞唯一索引
   * → 那张图静默丢失）。缓存 Promise 才能让并发的第一个 await 拿到同一个集合。
   */
  const taken = new Map();
  const takenIn = (dir) => {
    let pending = taken.get(dir);
    if (!pending) {
      pending = fsp
        .readdir(dir)
        .then((names) => new Set(names))
        // 目录还不存在：建好之后也只会是本批自己写的文件，集合从空开始就是对的
        .catch(() => new Set());
      taken.set(dir, pending);
    }
    return pending;
  };
  const madeDirs = new Set();
  /**
   * 复制是纯 IO 等待：串行复制等于把整段导入挂在一条链上。
   * 同时跑 4 路（与去重 MD5 并发一致），结果按 out[i] 归位，顺序不受并发影响。
   */
  await mapLimit(files, 4, async (file, i) => {
    try {
      const rel = path.relative(root, path.dirname(file));
      const baseDir =
        !rel || rel.startsWith('..') || path.isAbsolute(rel)
          ? path.join(root, '_导入', path.basename(path.dirname(file)))
          : path.join(root, rel);
      if (!madeDirs.has(baseDir)) {
        await fsp.mkdir(baseDir, { recursive: true });
        madeDirs.add(baseDir);
      }
      const ext = path.extname(file).replace(/^\./, '').toLowerCase() || 'jpg';
      const name = renderNameTemplate(tpl, {
        keyword: keyword || '图库',
        source: 'local',
        originalName: path.basename(file),
        ext,
        // 序号按批内偏移算，四路并发也有确定值（不依赖 ++seq.n 的执行顺序）
        index: base + i + 1,
      });
      const target = path.join(baseDir, uniqueInSet(await takenIn(baseDir), name));
      await copyFileRetry(file, target);
      out[i] = target;
    } catch (err) {
      console.warn('[bulk] 按模板复制失败，改为原地登记：', file, err?.message || err);
      onError();
      out[i] = file;
    }
  });
  seq.n = base + files.length;
  return out;
}

export async function bulkImportLocal({
  dirs,
  keyword = '',
  /** 内容级实时去重：同尺寸候选算 MD5，命中的不再入库（默认开，用户可显式关掉） */
  dedupe = true,
  onProgress = null,
  isCancelled = () => false,
} = {}) {
  const settings = getSettings();
  const generation = getLibraryGeneration();
  const rules = listRules(); // 评分规则只读一次（旧实现每张图查一次库）
  const thumbDir = getThumbDir();
  await fsp.mkdir(thumbDir, { recursive: true });

  const result = {
    total: 0, saved: 0, duplicate: 0, dropped: 0, errors: 0, cancelled: 0, unchanged: 0,
    /** 因为超过深度上限而没扫的目录（非空时前端要提示用户，不能假装导入完整） */
    depthSkippedDirs: [],
    /** 被判为内容重复而跳过的样例文件名（最多 20 个） */
    dupSamples: [],
    /** 同步盘冲突副本：照常入库（可能装着更新的修改），但要让用户知道 */
    syncConflicts: 0,
    syncConflictSamples: [],
  };
  const pool = new MediaPool(mediaPoolSize());

  // 预编译语句复用（旧实现每张图 prepare 一次）
  const insStmt = db.prepare(
    `INSERT OR IGNORE INTO images (title, abs_path, thumb, source, keyword, source_url, width, height,
      size_bytes, mime, phash, favorite, tags, created_at, fs_mtime)
     VALUES (?, ?, NULL, ?, ?, '', 0, 0, ?, '', '', 0, '', ?, ?)`
  );
  const updStmt = db.prepare(
    `UPDATE images SET width = ?, height = ?, mime = ?, thumb = ?, phash = ?,
      dominant = ?, hue = ?, palette = ?, score = ?, score_reason = ?, fs_mtime = ? WHERE id = ?`
  );
  const delStmt = db.prepare('DELETE FROM images WHERE id = ?');
  const linkStmt = db.prepare(
    'INSERT OR IGNORE INTO image_folders(image_id, folder_id) VALUES (?, ?)'
  );
  // 分片查重语句只编译一次：占位符固定为整片长度（百万张 = 几千次查询，
  // 逐次 db.prepare 是纯浪费）；末尾不满一片的分片走临时语句。
  const knownStmt = db.prepare(
    `SELECT id, abs_path, size_bytes, fs_mtime, thumb FROM images WHERE abs_path IN (${Array(QUERY_CHUNK)
      .fill('?')
      .join(',')})`
  );

  const folderCache = new Map(); // 相对目录 -> folder id（百万张图往往只对应几百个目录）
  const now = new Date().toISOString();
  const folderOf = (file) => {
    const root = settings.storageDir || '';
    if (!root) return null;
    const rel = path.relative(root, path.dirname(file));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    if (folderCache.has(rel)) return folderCache.get(rel);
    // 带上开始时的库代数：中途切库就放弃建夹，否则会把 A 库的目录写进 B 库（串库）
    const id = ensureFolderByRelDir(rel, generation);
    folderCache.set(rel, id);
    return id;
  };

  let pending = [];
  let lastFlush = Date.now();
  let lastPush = 0;
  let completed = 0;
  let shownProgress = 0;

  /**
   * 进度推送：每处理完一个文件就试着推一次（内部 500ms 节流）。
   *
   * 老实现只在「整块 CHUNK 个文件全部派生完」之后推一次，一块 400 张要跑十几秒，
   * 期间进度条一直钉在同一个数字上 —— 用户看到的就是「导入卡住了」。
   * 另外 pct 原来只算「派生完成数 / 已发现数」，被跳过的未变文件完全不计入，
   * 增量扫描时进度会一直 0% 然后突然 100%，同样像卡死。
   */
  const pushProgress = (file) => {
    if (!onProgress) return;
    const now = Date.now();
    if (now - lastPush < 500) return;
    lastPush = now;
    // 文件是边发现边处理的，分母在扫描途中一直在涨 —— 取历史最大值保证单调
    const pct = Math.min(99, Math.round((completed / Math.max(1, result.total)) * 100));
    shownProgress = Math.max(shownProgress, pct);
    onProgress(shownProgress, file, result);
  };

  const flush = () => {
    if (!pending.length) return;
    const batch = pending;
    pending = [];
    lastFlush = Date.now();
    // 切库保护：这批 id 属于「启动时那个库」。若期间切了库，db 已经指向新库，
    // 写下去就是把旧库的缩略图路径写进新库的行 —— 直接丢弃这批结果。
    if (generation !== getLibraryGeneration()) {
      result.cancelled += batch.length;
      for (const r of batch) fsp.rm(r.thumb, { force: true }).catch(() => {});
      return;
    }
    const deletes = [];
    try {
      // withTransaction 用 SAVEPOINT：与偏好训练/知识库重打分交叉时不会
      // 抛「cannot start a transaction within a transaction」而把整批吞成失败
      withTransaction(() => {
        for (const r of batch) {
          if (r.filtered) {
            deletes.push(r);
            continue;
          }
          updStmt.run(
            r.width, r.height, r.mime, r.thumb, r.phash,
            r.dominant, r.hue, r.palette, r.score, r.reasons, r.mtime, r.id
          );
          if (r.phash) indexPhash(r.id, r.phash);
          if (r.folderId) linkStmt.run(r.id, r.folderId);
        }
        for (const r of deletes) delStmt.run(r.id);
      });
    } catch (err) {
      console.error('[bulk] 批量回填失败', err?.message || err);
      result.errors += batch.length;
      // 回滚后这批「新登记」的行（update=false）没有 thumb 字段，缩略图文件却
      // 已落盘 —— 不清就是孤儿文件，中断重试几次就积一大片。重派生的行不动：
      // 磁盘上的新缩略图与旧行记录会由下一次增量扫描重新对齐
      for (const r of batch) {
        if (!r.update && !r.filtered) fsp.rm(r.thumb, { force: true }).catch(() => {});
      }
      return;
    }
    // 被评分规则拦下的：缩略图一并删掉
    for (const r of deletes) fsp.rm(r.thumb, { force: true }).catch(() => {});
    result.saved += batch.length - deletes.length;
    result.dropped += deletes.length;
  };

  const localNameSeq = { n: 0 };
  for await (const rawChunk of walkChunks(dirs, DISCOVER_CHUNK, (dir) => {
    if (result.depthSkippedDirs.length < 20) result.depthSkippedDirs.push(dir);
  })) {
    const chunk = await materializeLocalChunk(
      rawChunk,
      settings,
      keyword,
      localNameSeq,
      () => { result.errors++; }
    );
    if (isCancelled() || generation !== getLibraryGeneration()) {
      result.cancelled += chunk.length;
      break;
    }

    // 0) 非图片素材（视频/音频/字体/PDF/Office/3D）不进 sharp 管线：
    //    直接登记，缩略图交给前端用 <video>/<audio>/@font-face 渲染
    const mediaFiles = chunk.filter((f) => isMediaPath(f));
    // 并发 8：RAW 抠预览是「读文件 + 解一段 JPEG」，纯 IO 等待，4 路喂不满 NVMe
    const mediaRowStmt = db.prepare('SELECT id, thumb FROM images WHERE abs_path = ?');
    await mapLimit(mediaFiles, 8, async (f) => {
      result.total++;
      try {
        const row = mediaRowStmt.get(f);
        if (row) {
          // 已登记但没缩略图：RAW/PSD 早先没提取预览、或上次导入被中断。
          // 以前这里一律算「没变化」，于是这些图永远修不好（卡片一直显示「文件缺失」）。
          if (!row.thumb || !fs.existsSync(row.thumb)) {
            await ensureThumb(row.id, f);
          }
          // 早期版本给非图片素材登记时漏了文件夹关联：任何文件夹视图都看不到它们
          // （只有「图库」全量视图有）。这里顺手补齐，INSERT OR IGNORE 幂等。
          const fid = folderOf(f);
          if (fid) linkStmt.run(row.id, fid);
          result.unchanged++;
        } else {
          const r = await ingestMedia({ absPath: f, keyword: keyword || '图库' });
          if (r.ok) {
            const fid = folderOf(f);
            if (fid && r.id) linkStmt.run(r.id, fid);
            result.saved++;
          } else result.dropped++;
        }
      } catch {
        result.errors++;
      }
    });
    const images = mediaFiles.length ? chunk.filter((f) => !isMediaPath(f)) : chunk;
    if (!images.length) continue;

    // 1) 文件指纹（size + mtime）：内容没变的文件直接跳过，增量扫描几乎零成本
    const stats = await Promise.all(images.map((f) => fsp.stat(f).catch(() => null)));
    const meta = [];
    for (let i = 0; i < images.length; i++) {
      const st = stats[i];
      if (!st || !st.isFile()) continue;
      meta.push({ file: images[i], size: st.size, mtime: Math.round(st.mtimeMs / 1000) });
    }

    // 2) 分片查已登记的行（不再 SELECT abs_path 全表）
    const known = new Map();
    for (let i = 0; i < meta.length; i += QUERY_CHUNK) {
      const part = meta.slice(i, i + QUERY_CHUNK);
      const files = part.map((m) => m.file);
      const rows =
        part.length === QUERY_CHUNK
          ? knownStmt.all(...files) // 整片走预编译语句
          : db
              .prepare(
                `SELECT id, abs_path, size_bytes, fs_mtime, thumb FROM images WHERE abs_path IN (${files
                  .map(() => '?')
                  .join(',')})`
              )
              .all(...files);
      for (const r of rows) known.set(r.abs_path, r);
    }

    let work = [];
    for (const m of meta) {
      result.total++;
      const row = known.get(m.file);
      if (!row) {
        // 同步盘冲突副本照常入库，但记一笔，前端提示用户人工确认哪份是对的
        if (isSyncConflict(path.basename(m.file))) {
          result.syncConflicts++;
          if (result.syncConflictSamples.length < 20) result.syncConflictSamples.push(path.basename(m.file));
        }
        work.push({ ...m, update: false });
        continue;
      }
      const sameSize = Number(row.size_bytes) === m.size;
      const sameMtime = Number(row.fs_mtime || 0) === m.mtime;
      // 上次导入被中断时行已登记但缩略图还没生成：指纹相同也要补派生，
      // 否则这张图会永远没有缩略图（增量扫描会一直跳过它）。
      // 同时要确认缩略图文件真的还在：缩略图目录被清理 / 换盘后 thumb 字段仍然非空，
      // 只看字段会让这些图永久 404，而 thumbMissingCount()（按 thumb='' 统计）也发现不了。
      if (sameSize && sameMtime && row.thumb && fs.existsSync(row.thumb)) {
        result.unchanged++; // 已登记且文件未变：跳过（增量扫描）
        completed++;
        pushProgress(m.file);
        continue;
      }
      work.push({ ...m, id: row.id, update: true }); // 文件被改过 / 缺缩略图：重新派生
    }
    if (!work.length) continue;

    // 3.0) 实时去重：同一张图换个文件名/换个子目录，不该在库里再出现一次。
    // 先用「字节数相同」筛候选项（库里同尺寸的行通常极少），只对候选项算 MD5，
    // 避免为了去重把每个新文件都读一遍。
    if (dedupe && work.some((m) => !m.update)) {
      const sizes = [...new Set(work.filter((m) => !m.update).map((m) => m.size))];
      /** @type {Map<number, Set<string>>} */
      const bySize = new Map();
      for (let i = 0; i < sizes.length; i += QUERY_CHUNK) {
        const part = sizes.slice(i, i + QUERY_CHUNK);
        const rows = db
          .prepare(
            `SELECT size_bytes, md5 FROM images WHERE md5 <> '' AND size_bytes IN (${part.map(() => '?').join(',')})`
          )
          .all(...part);
        for (const r of rows) {
          if (!bySize.has(r.size_bytes)) bySize.set(r.size_bytes, new Set());
          bySize.get(r.size_bytes).add(String(r.md5));
        }
      }
      const checked = work.filter((m) => !m.update && bySize.has(m.size));
      await mapLimit(checked, 4, async (m) => {
        const md5 = await md5File(m.file).catch(() => '');
        if (!md5) return;
        m.md5 = md5;
        if (bySize.get(m.size)?.has(md5)) m.dupContent = true;
      });
      const dupFiles = work.filter((m) => m.dupContent);
      if (dupFiles.length) {
        result.duplicate += dupFiles.length;
        result.dupSamples = result.dupSamples || [];
        for (const m of dupFiles.slice(0, 20)) result.dupSamples.push(path.basename(m.file));
        completed += dupFiles.length;
        work = work.filter((m) => !m.dupContent);
      }
    }

    // 3) 批量 INSERT 先拿 id（缩略图文件名 = id.jpg），整批一个事务
    let dupSkipped = 0;
    try {
      withTransaction(() => {
        for (const m of work) {
          if (m.update) continue;
          // OR IGNORE：并发下同一路径已被别的流程登记，唯一索引会拦下这条
          const info = insStmt.run(
            path.basename(m.file), m.file, 'local', keyword || '图库', m.size, now, m.mtime
          );
          if (info.changes) {
            m.id = Number(info.lastInsertRowid);
          } else {
            m.dup = true;
            dupSkipped++;
          }
        }
      });
    } catch (err) {
      console.error('[bulk] 批量登记失败', err?.message || err);
      result.errors += work.length;
      completed += work.length;
      continue;
    }
    if (dupSkipped) {
      // 已由另一条链路登记：跳过派生，别用这次的扫描结果去覆盖别人刚写好的行
      work = work.filter((m) => !m.dup);
      completed += dupSkipped;
      if (!work.length) continue;
    }

    // 4) 派生资产交给 worker 池（解码 / 编码 / pHash / 主色），主线程只收结果
    await Promise.all(
      work.map((m) =>
        pool
          .run({ file: m.file, thumbPath: thumbPathFor(m.id) })
          .then((res) => {
            completed++;
            pushProgress(m.file);
            if (!res.ok) {
              result.errors++;
              return;
            }
            const width = Number(res.width) || 0;
            const height = Number(res.height) || 0;
            const format = (res.format || '').toLowerCase();
            const { score, reasons } = scoreImage(
              {
                source: 'local',
                keyword: keyword || '图库',
                width,
                height,
                tags: '',
                phash: res.phash,
              },
              rules,
              ''
            );
            const filtered =
              settings.aiFilterEnabled !== false &&
              score < Number(settings.scoreThreshold) &&
              !m.update; // 已登记过的图不因评分被删（它当初已经通过了）
            pending.push({
              id: m.id,
              update: m.update, // 回滚清理时区分「新登记」与「重派生」（见 flush 的 catch）
              width,
              height,
              // heic / heif 不能按容器名硬拼 mime：按扩展名判断（.heic → image/heic）
              mime: format === 'heif' ? mimeOfPath(m.file) : `image/${format === 'jpg' ? 'jpeg' : format || 'jpeg'}`,
              thumb: res.thumb,
              phash: res.phash || '',
              dominant: res.dominant?.dominant || '',
              hue: res.dominant?.hue || '',
              palette: JSON.stringify(res.dominant?.palette || []),
              score,
              reasons: reasons.join('；'),
              mtime: m.mtime,
              folderId: folderOf(m.file),
              filtered,
            });
            if (pending.length >= FLUSH_SIZE || Date.now() - lastFlush >= FLUSH_MS) flush();
          })
      )
    );
    flush();
  }

  await pool.terminate();
  flush();
  if (result.depthSkippedDirs.length) {
    console.warn(
      `[import] ${result.depthSkippedDirs.length} 个目录超过深度上限（${resolveMaxDepth()} 层）已跳过：`,
      result.depthSkippedDirs.slice(0, 5).join(' | ')
    );
  }
  if (onProgress) onProgress(100, '', result);
  return result;
}
