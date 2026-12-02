/**
 * 条码流程的预览磁盘缓存。
 *
 * 为什么需要：`/api/barcode/thumb` 每次请求都让 sharp 从原图重新解码 + 缩放。
 * 精调一个夹时浏览器会连开几十个缩略图请求（缩略图条），一张 4~6MB 的 JPEG
 * 解一次 100~400ms，libvips 的线程池被这些任务塞满，真正要看的那张 1600px
 * 大图就得排队 —— 表现就是「点精调，大图转半天」。
 *
 * 这里把生成结果按「绝对路径 + 修改时间 + 文件大小 + 目标尺寸 + 质量」落到磁盘：
 * 同一张图第二次请求直接读文件（~1ms）。原图被改写（白平衡/画质增强）后
 * mtime 变化，key 不同，自然不会命中旧缓存。
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './config.js';

const CACHE_DIR = path.join(DATA_DIR, 'barcode-preview');
/** 上限 512MB：一张 1600px JPEG 约 200~500KB，够存一两千张 */
const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
/** 超过 30 天的缓存清掉（换季的拍摄目录不会再回来） */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

let sweepStarted = false;

/** 缓存文件名：内容由路径/时间/尺寸唯一确定，不需要再存元数据 */
export function previewCacheFile(absPath, stat, max, quality) {
  const id = crypto
    .createHash('sha1')
    .update(`${absPath}|${Math.round(stat.mtimeMs)}|${stat.size}|${max}|${quality}`)
    .digest('hex')
    .slice(0, 32);
  return path.join(CACHE_DIR, `${id}.jpg`);
}

/** 命中返回 Buffer，未命中返回 null（读失败也当未命中，别让缓存拖垮接口） */
export async function readPreview(file) {
  try {
    return await fsp.readFile(file);
  } catch {
    return null;
  }
}

/** 写入用临时名 + rename，避免并发请求读到半个文件 */
export async function writePreview(file, buf) {
  try {
    await fsp.mkdir(CACHE_DIR, { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, buf);
    await fsp.rename(tmp, file);
  } catch {
    /* 缓存写失败不影响这次响应 */
  }
  void sweepOnce();
}

/** 进程内只清一次：按总大小与年龄兜底，避免缓存目录无限长 */
function sweepOnce() {
  if (sweepStarted) return;
  sweepStarted = true;
  setTimeout(() => {
    void (async () => {
      try {
        const names = await fsp.readdir(CACHE_DIR);
        const now = Date.now();
        const entries = [];
        for (const name of names) {
          const full = path.join(CACHE_DIR, name);
          try {
            const st = await fsp.stat(full);
            entries.push({ full, size: st.size, mtime: st.mtimeMs });
          } catch {
            /* 刚被并发删掉 */
          }
        }
        let total = 0;
        for (const e of entries) total += e.size;
        // 最旧的先删：先按时间淘汰，仍超限再按大小淘汰
        entries.sort((a, b) => a.mtime - b.mtime);
        for (const e of entries) {
          if (total <= MAX_TOTAL_BYTES && now - e.mtime <= MAX_AGE_MS) break;
          try {
            await fsp.unlink(e.full);
            total -= e.size;
          } catch {
            /* 忽略 */
          }
        }
      } catch {
        /* 目录还不存在 */
      }
    })();
  }, 5_000).unref?.();
}

/** 测试/维护用：当前缓存目录 */
export function previewCacheDir() {
  return CACHE_DIR;
}

/** 测试用：清空缓存 */
export async function clearPreviewCache() {
  await fsp.rm(CACHE_DIR, { recursive: true, force: true });
  sweepStarted = false;
}
