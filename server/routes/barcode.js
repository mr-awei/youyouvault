// @ts-check
/**
 * 条码分文件夹：拍摄流程的第一步。
 *
 * 扫描（只读）→ 前端确认/改编码 → 复制（只复制，不移动原图）。
 * 输出结构：<输出根目录>/<拍摄日期>/<编码>/<原文件名>
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { db, getActiveLibrary, getLibraryGeneration, withTransaction } from '../db.js';
import { ensureFolderUnderParent, linkImageToFolder } from '../folders.js';
import { ingest, setTags } from '../library.js';
import { assertWritableDir } from '../lib/safe-path.js';
import { decodeHeifFile, heifSharp } from '../lib/heif.js';
import {
  CODE_DIR_RE as BARCODE_CODE_DIR_RE,
  PHOTO_EXTS,
  SKIP_SUBDIR_RE,
  listImagesDeep,
  commonDirPrefix,
  naturalCompare,
  readLabelPhoto,
  safeCodeName,
  scanDir,
  ScanCancelledError,
} from '../lib/barcode-split.js';
import { DATA_DIR } from '../config.js';
import { suggestDateFolder } from '../lib/barcode-naming.js';
import { applyAdjust, applyRaw, buildLuts, centerRect, isEmptyAdjust, normalizeAdjust } from '../lib/edit.js';
import { cropFileInPlace, snapRectToMcu } from '../lib/lossless-crop.js';
import { encodeBest, encodePreview, formatOfExt as formatOfExtName } from '../lib/image-encode.js';
import { edgeFallback } from '../lib/edge-fallback.js';
import { previewCacheFile, readPreview, writePreview } from '../preview-cache.js';

/** sharp 自带 libheif 只有 AV1 解码，HEVC（iPhone 的 HEIC）必须走 WASM */
const HEIC_EXT = new Set(['.heic', '.heif']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 扩展名 → 编码格式名（唯一实现是 image-encode 的对照表；HEIC/BMP 由调用方另行落到 jpeg） */
function formatOfExt(ext) {
  return formatOfExtName(ext) || 'jpeg';
}

/**
 * 输出目录监听。
 *
 * 用户创建完文件夹后常会直接去资源管理器改名/删图，页面里的路径就过期了，
 * 后面的编号、入库、上传全对着旧数据报错（「请填写记录名称后再核对」这类看不出原因的错）。
 * 这里对「输出根目录/日期」这层挂一个 fs.watch，变化后经 SSE 通知页面重新读盘。
 */
const dirWatchers = new Map();

function watchOutputDir(dir, broadcast) {
  if (!dir || typeof broadcast !== 'function' || dirWatchers.has(dir)) return;
  let watcher;
  try {
    watcher = fs.watch(dir, { recursive: true }, () => {
      const entry = dirWatchers.get(dir);
      if (!entry) return;
      if (entry.timer) clearTimeout(entry.timer);
      // 复制/改名会连着来一串事件，合并成一次通知
      entry.timer = setTimeout(() => {
        entry.timer = null;
        try {
          broadcast('barcode', { dir, event: 'change' });
        } catch {
          /* 广播失败不影响主流程 */
        }
      }, 500);
    });
  } catch {
    return; // 目录还不存在 / 平台不支持递归监听：静默退化成手动刷新
  }
  watcher.on('error', () => {
    try {
      watcher.close();
    } catch {
      /* ignore */
    }
    dirWatchers.delete(dir);
  });
  // 别让监听句柄拖住进程退出（单测 / 命令行跑完就该结束）
  watcher.unref?.();
  dirWatchers.set(dir, { watcher, timer: null });
  // 只保留最近 3 个目录，避免切换拍摄日期后越挂越多
  while (dirWatchers.size > 3) {
    const [oldDir, entry] = dirWatchers.entries().next().value || [];
    if (!oldDir) break;
    if (entry.timer) clearTimeout(entry.timer);
    try {
      entry.watcher.close();
    } catch {
      /* ignore */
    }
    dirWatchers.delete(oldDir);
  }
}


/**
 * 原子替换文件：Windows 上资源管理器/预览窗格可能正占着原图，
 * rename 会报 EBUSY/EPERM。重试几次让「部分图片裁切没生效」不再悄悄发生；
 * 始终失败的会作为该文件的错误返回，前端会列出文件名。
 */
async function replaceImage(tmp, abs) {
  let last;
  for (let i = 0; i < 6; i++) {
    try {
      await fsp.rename(tmp, abs);
      return;
    } catch (err) {
      last = err;
      if (!['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(err?.code)) throw err;
      await new Promise((r) => setTimeout(r, 250 * (i + 1)));
    }
  }
  throw last;
}

/** 用户输入类错误：按 400 返回，别当成服务端 500 刷错误日志 */
function userError(message) {
  return Object.assign(new Error(message), { status: 400 });
}

/**
 * 按「a/b/c」多级路径建虚拟文件夹（已存在就复用），返回末级 id。
 * 已选文件夹支持多级嵌套后，日期下一级可能是好几层（10月/20261009），
 * 图库层级要跟着磁盘层级走，不能拍平到一个夹里。
 */
function ensureFolderPath(parentId, relPath) {
  let pid = parentId;
  for (const seg of String(relPath || '').split(/[\\/]+/).filter(Boolean)) {
    pid = ensureFolderUnderParent(pid, safeCodeName(seg) || seg);
  }
  return pid;
}

/**
 * 并发限流：入库/检查都是「读文件 → sharp/mozjpeg 编码 → 写库」，
 * 单张串行时 IO 与编码互不重叠，几千张能跑十几分钟。
 * 控制在 4~6 路：再多也只是让 CPU 更抖，macOS 上还容易把风扇拉满。
 */
async function mapLimit(items, limit, fn) {
  const list = Array.isArray(items) ? items : [];
  let next = 0;
  const workers = Math.min(Math.max(1, limit), list.length || 1);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (;;) {
        const i = next++;
        if (i >= list.length) return;
        await fn(list[i], i);
      }
    })
  );
}

/** 源目录只读校验：必须绝对路径且真实存在 */
function assertSourceDir(input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw userError('请选择源目录');
  if (!path.isAbsolute(raw)) throw userError(`源目录必须是绝对路径（收到：${raw}）`);
  const resolved = path.resolve(raw);
  let st;
  try {
    st = fs.statSync(resolved);
  } catch {
    throw userError(`源目录不存在：${resolved}`);
  }
  if (!st.isDirectory()) throw userError(`源目录不是文件夹：${resolved}`);
  return resolved;
}

/** child 是否等于 parent 或位于其下 */
function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** 输出侧文件夹校验：必须是绝对路径且真实存在的目录 */
function assertFolder(input, label = '编码文件夹') {
  const raw = String(input ?? '').trim();
  if (!raw) throw userError(`${label}不能为空`);
  if (!path.isAbsolute(raw)) throw userError(`${label}必须是绝对路径（收到：${raw}）`);
  const resolved = path.resolve(raw);
  let st;
  try {
    st = fs.statSync(resolved);
  } catch {
    throw userError(`${label}不存在：${resolved}`);
  }
  if (!st.isDirectory()) throw userError(`${label}不是文件夹：${resolved}`);
  return resolved;
}

/**
 * 递归列图：返回相对 dir 的路径（用 / 分隔，前端缩略图与 path.resolve 都能直接用）。
 * 实现只有一份（lib/barcode-split.js 的 listImagesDeep），这里只负责「编码夹要不要往下钻」。
 */
async function listImageFilesDeep(dir) {
  const files = await listImagesDeep(dir, {
    // 产品夹里如果还套着「编码样子」的子目录，那是别人的产品（收集夹结构），
    // 不能算进这一夹：否则 1:1 检查、编号、入库都会把两个编码的图混在一起。
    skipNestedCodeDirs: CODE_DIR_RE.test(path.basename(dir)),
  });
  return files.map((f) => f.rel);
}

/** 删掉已经空了的子目录（不含 dir 自己），非空或被占用就留着 */
async function pruneEmptyDirs(dir) {
  const walk = async (absDir, isRoot) => {
    let entries;
    try {
      entries = await fsp.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.')) {
        await walk(path.join(absDir, e.name), false);
      }
    }
    if (!isRoot) {
      try {
        if (!(await fsp.readdir(absDir)).length) await fsp.rmdir(absDir);
      } catch {
        /* 非空 / 被占用：留在那里不影响流程 */
      }
    }
  };
  await walk(dir, true);
}

/**
 * 收集输出根目录附近的目录名，用来学习日期命名格式。
 * 现场常见的两种结构：
 *   D:\李伟\11月\20261103          （日期在根目录下一级）
 *   D:\李伟\2026\20261103          （根目录本身是月份/年份）
 * 所以同时看根目录名、直接子级、以及子级里的下一层；最多 600 个名字，避免大库卡住。
 */
async function collectNamingSamples(root) {
  /** @type {string[]} */
  const out = [path.basename(root)];
  let visited = 0;
  const walk = async (dir, depth) => {
    if (visited > 600) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    let dirs = 0;
    for (const e of entries) {
      if (visited++ > 600) return;
      if (e.name.startsWith('.')) continue;
      out.push(e.name);
      if (e.isDirectory() && depth < 1 && dirs < 40) {
        dirs++;
        await walk(path.join(dir, e.name), depth + 1);
      }
    }
  };
  await walk(root, 0);
  return out;
}

/**
 * 编码夹（45661-Y01Y0001-QD08）：哪怕图都放在机位子目录里也算同一个产品。
 * 后半段必须带字母 —— 否则 2026-10-28 这种日期夹会被误认成编码，整批产品夹都被它挡住。
 * 定义在 lib/barcode-split.js（列图逻辑只有那一份），这里 re-export 保持既有引用。
 */
const CODE_DIR_RE = BARCODE_CODE_DIR_RE;

/**
 * 递归数图片张数（只数不建对象）：直接复用同一套列图逻辑，
 * 以前这里另写了一份 walk，两边的跳过规则一开始就走偏了。
 */
async function countImagesDeep(dir, { skipNestedCodes = false } = {}) {
  const files = await listImagesDeep(dir, { skipNestedCodeDirs: skipNestedCodes });
  return files.length;
}

/**
 * 递归列「产品文件夹」及图片数。
 *
 * 历史素材常常是多级嵌套：2026/10月/20261009/45661-Y01Y0001-QD08/1.jpg。
 * 以前只读一层，会把「10月」「11月」这种中间层当成 SKU（缺完整编码、无法继续），
 * 历史文件夹根本没法批量编号/入库。规则：
 *   - 目录里直接有图片 → 它就是产品文件夹（子目录里的图算同一个产品，编号时会摊平）；
 *   - 目录名本身就是编码 → 同样按产品文件夹处理；
 *   - 否则继续往下钻（年 / 月 / 日期这些中间层）。
 *
 * 例外（曾经把 8 个编码并成 1 个产品的事故）：编码样子的目录里又套着编码样子的子目录时，
 * 外层只是「当天的收集夹」——摄影师常把几个产品都丢进第一个产品的夹里。这时必须把里面的
 * 编码夹当成各自的产品，不能像机位子目录那样吞并，否则 143 张图会全挂到最外层那个编码上。
 *
 * 返回的 rel 是相对 dir 的路径（用 / 分隔），编号/入库/上传都按它拼绝对路径。
 */
async function listSubfolders(dir, { maxDepth = 8 } = {}) {
  const out = [];
  const walk = async (absDir, relDir, depth) => {
    let entries;
    try {
      entries = await fsp.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    const subdirs = [];
    let direct = 0;
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      if (e.isDirectory()) {
        if (SKIP_SUBDIR_RE.test(e.name) || e.name.toLowerCase().endsWith('.library')) continue;
        subdirs.push(e);
      } else if (e.isFile() && PHOTO_EXTS.has(path.extname(e.name).toLowerCase())) {
        direct++;
      }
    }
    // 根目录自己永远不当作产品文件夹：用户选的是「包含若干产品文件夹」的父目录
    const base = relDir ? path.basename(relDir) : '';
    const nestedCodeDirs = subdirs.filter((e) => CODE_DIR_RE.test(e.name));
    if (relDir && (direct > 0 || CODE_DIR_RE.test(base))) {
      // 里面还套着别的编码：只数属于自己这一层的图，子编码夹留给下面各自成组
      const files = await countImagesDeep(absDir, { skipNestedCodes: nestedCodeDirs.length > 0 });
      if (files > 0) out.push({ name: base, rel: relDir, files });
      if (!nestedCodeDirs.length || depth >= maxDepth) return;
      // 只往下钻「子编码夹」：机位子目录已经算进本产品的张数里了，再钻会重复计一个产品
      for (const e of nestedCodeDirs) {
        await walk(path.join(absDir, e.name), `${relDir}/${e.name}`, depth + 1);
      }
      return;
    }
    if (depth >= maxDepth) return;
    for (const e of subdirs) {
      await walk(path.join(absDir, e.name), relDir ? `${relDir}/${e.name}` : e.name, depth + 1);
    }
  };
  await walk(dir, '', 0);
  out.sort((a, b) => naturalCompare(a.rel, b.rel));
  return out;
}

/**
 * 读取图片「显示方向」的宽高。
 * 手机竖拍常见 EXIF 方向 5–8，元数据里的宽高是反的，必须交换后再判断 1:1。
 */
async function imageSize(abs) {
  try {
    // WebP 例外：它的解码器会把文件映射住，读一次之后这个进程既不能改名也不能删除它
    // （原地裁剪/覆盖会一直 EPERM），所以先读进 Buffer 再量尺寸。
    const isWebp = path.extname(abs).toLowerCase() === '.webp';
    const input = isWebp ? await fsp.readFile(abs) : abs;
    const meta = await sharp(input, { failOn: 'none' }).metadata();
    let width = Number(meta.width || 0);
    let height = Number(meta.height || 0);
    const orientation = Number(meta.orientation || 1);
    if (orientation >= 5 && orientation <= 8) [width, height] = [height, width];
    if (width && height) return { width, height };
  } catch {
    /* 交给下面的 HEIF 兜底：iPhone 的 HEIC 在 sharp 里根本没有解码器 */
  }
  const heif = await decodeHeifFile(abs);
  if (heif?.width && heif.height) return { width: heif.width, height: heif.height };
  return { width: 0, height: 0 };
}

/** 临时文件名后缀：并发处理同一目录时避免同毫秒撞名 */
function uniqTag(tag) {
  return `${tag}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 裁剪并原地覆盖。HEIC 单独走一条路：sharp 编不出 HEVC，写回 .heic 必失败，
 * 所以用 WASM 解码后落成同名 .jpg（后续编号/入库/上传都认 jpg）。
 * @returns {Promise<string>} 最终文件名（可能是换了扩展名的 jpg）
 */
async function cropAndReplace(abs, left, top, width, height, tag) {
  const ext = path.extname(abs).toLowerCase();
  const dir = path.dirname(abs);
  const rect = { left, top, width, height };
  if (HEIC_EXT.has(ext)) {
    const img = await heifSharp(abs);
    if (!img) throw new Error('HEIC 解码失败，请手动裁剪这张图');
    const out = path.join(dir, `${path.basename(abs, path.extname(abs))}.jpg`);
    const tmp = path.join(dir, `.crop-${uniqTag(tag)}.jpg`);
    try {
      // HEIC 只能解码后重新编码，用「视觉无损」档，别在裁切这一步再压一次
      const { data } = await encodeBest(img.extract(rect), 'jpeg');
      await fsp.writeFile(tmp, data);
      await fsp.rm(abs, { force: true });
      await fsp.rename(tmp, out);
    } catch (err) {
      await fsp.rm(tmp, { force: true });
      throw err;
    }
    return path.basename(out);
  }
  // 只裁像素：JPEG 对齐时走 jpegtran 无损裁剪（像素零损失、EXIF/DPI 原样），
  // 否则 q100 + 4:4:4。以前这里是 sharp 的默认编码（JPEG 80），
  // 一张 8MB 的机器图裁完只剩 700 多 KB，DPI 还从 350 掉成 96。
  await cropFileInPlace(abs, rect, { tag, replace: replaceImage });
  return path.basename(abs);
}

/** #rrggbb → sharp 认的颜色；不合法一律当白色 */
function parseFillColor(input) {
  const s = String(input || '').trim();
  return /^#[0-9a-f]{6}$/i.test(s) ? s.toLowerCase() : '#ffffff';
}

/** 扩图上限：单边 12000px，避免误拖出一个几万像素的画布把内存打爆 */
const MAX_OUT_SIDE = 12000;

/** 蒙版入参清洗：最多 60 笔、每笔最多 2000 点，坐标压到 [-1,2] 之间 */
function parseMasks(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const m of input.slice(0, 60)) {
    const kind = m?.kind === 'brush' ? 'brush' : 'poly';
    const pts = Array.isArray(m?.points) ? m.points.slice(0, 2000) : [];
    const points = [];
    for (const p of pts) {
      const px = Number(p?.[0]);
      const py = Number(p?.[1]);
      if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
      points.push([Math.min(2, Math.max(-1, px)), Math.min(2, Math.max(-1, py))]);
    }
    if (points.length < 2) continue;
    const width = Number(m?.width);
    // 每一笔可以带自己的颜色（自动填色按周围背景取到的）；不合法就当没给，回退全局填充色
    const own = String(m?.color || '').trim();
    const color = /^#[0-9a-f]{6}$/i.test(own) ? own.toLowerCase() : '';
    out.push({
      kind,
      points,
      width: Number.isFinite(width) ? Math.min(0.6, Math.max(0.001, width)) : 0.02,
      ...(color ? { color } : {}),
    });
  }
  return out;
}

/**
 * 蒙版（画笔/套索）→ 一张盖在成品上的 SVG。
 * 坐标是「相对原图归一化」的：扩图后主体位置不变，补过的色块才跟着主体走，而不是跟着画布走。
 */
function masksToSvg(masks, geo) {
  const { left, top, W, H, cw, ch, color } = geo;
  const px = (p) => `${(p[0] * W - left).toFixed(2)},${(p[1] * H - top).toFixed(2)}`;
  const parts = [];
  for (const m of masks) {
    const pts = Array.isArray(m?.points) ? m.points : [];
    if (pts.length < 2) continue;
    // 后画的盖住先画的：重涂同一块地方就是用新颜色重新填
    const c = m.color || color;
    if (m.kind === 'brush') {
      // 线宽也按原图宽度归一化，换分辨率后粗细观感一致
      const sw = Math.max(1, Math.round((Number(m.width) || 0.02) * W));
      parts.push(
        `<polyline points="${pts.map(px).join(' ')}" fill="none" stroke="${c}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"/>`
      );
    } else {
      parts.push(`<polygon points="${pts.map(px).join(' ')}" fill="${c}"/>`);
    }
  }
  if (!parts.length) return '';
  // 不裁到原图范围：补色可以画在扩出来的区域上（比如延展后那段背景还是不对，想盖掉）。
  // SVG 自身的画布范围就是输出图，超出的部分天然看不见。
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${cw}" height="${ch}">${parts.join('')}</svg>`;
}

/**
 * 构图（裁切 + 扩图 + 补色）一次做完，原地覆盖。
 *
 * 与 cropAndReplace 的区别：裁切框允许超出原图（扩图），超出的部分由原图边缘像素延展
 * （某条边被主体压住时退回这条边的背景色）；
 * 再叠一层蒙版补色（画笔/套索涂掉条码、胶带这类穿帮）。三者是同一个动作——
 * 用户眼里就是「把主体装进方框里」，不需要先裁再补再扩三步。
 */
async function composeAndReplace(abs, rect, color, masks, tag) {
  const ext = path.extname(abs).toLowerCase();
  const dir = path.dirname(abs);
  const isHeic = HEIC_EXT.has(ext);
  // 读进内存再解码：WebP 解码期间会占着源文件句柄，原地覆盖时 Windows 不给改名（EPERM）
  const input = isHeic ? null : await fsp.readFile(abs);
  const meta = isHeic ? null : await sharp(input, { failOn: 'none' }).metadata();

  // 先统一解码成 raw：扩图要按像素坐标取「原图与画布的交集」，再编码一次即可
  const base = isHeic ? await heifSharp(abs) : sharp(input, { failOn: 'none' }).rotate();
  if (!base) throw new Error('HEIC 解码失败，请先把它转成 jpg');
  const raw = await base.raw().toBuffer({ resolveWithObject: true });
  const W = raw.info.width;
  const H = raw.info.height;
  const chn = raw.info.channels;
  if (!W || !H) throw new Error('读不到图片尺寸');

  const left = Math.round(rect.x * W);
  const top = Math.round(rect.y * H);
  const cw = Math.max(1, Math.round(rect.w * W));
  const chh = Math.max(1, Math.round(rect.h * H));
  if (cw > MAX_OUT_SIDE || chh > MAX_OUT_SIDE) throw new Error('扩图尺寸过大，请缩小范围');
  // 画布整体挪回可见范围：避免拖动时把整块内容拖到画布外，导出一张纯色图
  if (left > W || top > H || left + cw < 0 || top + chh < 0) throw new Error('裁切框跑到图片外面了');

  // 扩图用「边缘延展」而不是纯色铺底：把最外一圈像素向外复制，
  // 这样扩出来的区域和原图边缘的颜色、亮度、饱和度是连续的；
  // 背景有渐变或暗角时，一块纯色一定会在接缝处露出色差。
  const padL = Math.max(0, -left);
  const padT = Math.max(0, -top);
  const padR = Math.max(0, left + cw - W);
  const padB = Math.max(0, top + chh - H);

  const layers = [];
  let expanded = sharp(raw.data, { raw: { width: W, height: H, channels: chn } });
  if (padL || padT || padR || padB) {
    expanded = expanded.extend({ left: padL, top: padT, right: padR, bottom: padB, extendWith: 'copy' });
  }
  // 延展后的图上，原图左上角落在 (padL, padT)，画布左上角相对它是 (left, top)。
  // 注意 sharp 的 extract 固定作用在输入图上（排在 extend 之前），所以延展和取样只能分两步：
  // 先把延展结果落成 raw，再按画布范围取这一块
  const grown = await expanded.raw().toBuffer({ resolveWithObject: true });
  const piece = await sharp(grown.data, {
    raw: { width: grown.info.width, height: grown.info.height, channels: grown.info.channels },
  })
    .extract({ left: left + padL, top: top + padT, width: cw, height: chh })
    .png()
    .toBuffer();
  layers.push({ input: piece, left: 0, top: 0 });

  // 贴边的主体不能延展，否则会被拉成一条条色带：
  // 这条边离背景色太远的像素超过 12% 就整条退回纯色（用这条边的中位色）。
  // 盖的是整条带（含两端的角），与前端预览保持同一套判定。
  const addSolidSide = async (side, box) => {
    if (box.width <= 0 || box.height <= 0) return; // 这条边没扩出去
    const s = edgeFallback(raw.data, W, H, chn, side);
    if (!s.solid) return;
    const buf = await sharp({
      create: { width: box.width, height: box.height, channels: 3, background: s.color },
    })
      .png()
      .toBuffer();
    layers.push({ input: buf, left: box.left, top: box.top });
  };
  if (padL > 0) await addSolidSide('l', { left: 0, top: 0, width: padL, height: chh });
  if (padR > 0) {
    const x = Math.max(0, Math.min(cw, W - left));
    await addSolidSide('r', { left: x, top: 0, width: cw - x, height: chh });
  }
  if (padT > 0) await addSolidSide('t', { left: 0, top: 0, width: cw, height: padT });
  if (padB > 0) {
    const y = Math.max(0, Math.min(chh, H - top));
    await addSolidSide('b', { left: 0, top: y, width: cw, height: chh - y });
  }

  const svg = masks.length ? masksToSvg(masks, { left, top, W, H, cw, ch: chh, color }) : '';
  if (svg) layers.push({ input: Buffer.from(svg), left: 0, top: 0 });
  if (!layers.length) throw new Error('裁切框完全在图片外');

  const composed = await sharp({
    create: { width: cw, height: chh, channels: 3, background: color },
  })
    .composite(layers)
    .png()
    .toBuffer();

  const outExt = isHeic ? '.jpg' : ext;
  const tmp = path.join(dir, `.crop-${uniqTag(tag)}${outExt}`);
  const format = isHeic ? 'jpeg' : formatOfExt(outExt);
  const density = isHeic ? 0 : Number(meta?.density) || 0;
  try {
    // 扩图/补色同样只重编码一次，统一走成品编码器（q100/4:4:4 + 原图 EXIF/DPI）
    const { data } = await encodeBest(sharp(composed), format, { density, exifFrom: input });
    await fsp.writeFile(tmp, data);
    if (isHeic) {
      const out = path.join(dir, `${path.basename(abs, path.extname(abs))}.jpg`);
      await fsp.rm(abs, { force: true });
      await fsp.rename(tmp, out);
      return { file: path.basename(out), width: cw, height: chh };
    }
    await replaceImage(tmp, abs);
    return { file: path.basename(abs), width: cw, height: chh };
  } catch (err) {
    await fsp.rm(tmp, { force: true });
    throw err;
  }
}

/**
 * 白平衡/调色：把磁盘上的单张图按参数重算像素后原地覆盖。
 *
 * 条码流程里的图这时还没入库（入库是后面的步骤），所以不能走 adjustImage（它要 imageId）。
 * 像素算法与库里调色完全同一套（applyRaw + buildLuts），保证「大图预览看到的 = 写回文件的」。
 * 只改像素、不改尺寸，所以 1:1 检查的结果依然有效。
 */
async function adjustAndReplace(abs, params, tag) {
  const ext = path.extname(abs).toLowerCase();
  const dir = path.dirname(abs);
  const p = normalizeAdjust(params);
  if (isEmptyAdjust(p)) throw new Error('没有可应用的调色参数');

  // HEIC 解码器只读不写，导出统一成 jpg（与裁切一致），并删掉原文件
  const heic = HEIC_EXT.has(ext);
  // 源头读一次就行：WebP 这类流式解码器编码期间一直占着源文件句柄，
  // 真要原地覆盖时 Windows 会以 EPERM 拒绝 rename（以前 WebP 白平衡 100% 失败）。
  const input = heic ? null : await fsp.readFile(abs);
  const meta = await sharp(input ?? abs, { failOn: 'none' }).metadata();
  const src = heic ? await heifSharp(abs) : sharp(input, { failOn: 'none' }).rotate();
  if (!src) throw new Error('HEIC 解码失败，请先把它转成 jpg');
  const raw = await src.raw().toBuffer({ resolveWithObject: true });
  applyRaw(raw.data, raw.info.channels, p, buildLuts(p));
  const rawOptions = { width: raw.info.width, height: raw.info.height, channels: raw.info.channels };
  // 清晰度/锐化是空间运算，必须先作用在改过的像素上再盖回原图：
  // composite 是 sharp 管线的最后一步，挂在 base 上会被整块覆盖掉。
  let pixels = raw.data;
  if (p.clarity > 0 || p.sharpen > 0) {
    pixels = await applyAdjust(sharp(pixels, { raw: rawOptions }), p).raw().toBuffer();
  }
  // 关键：从 raw 重建管线会把 EXIF / DPI / ICC 全丢掉（以前的成品 13MB → 3.8MB、
  // DPI 350 → 72、相机信息整段消失）。成品编码器按字节把原图的 EXIF/ICC 搬回来、
  // DPI 显式写回 —— 不必再拿原图当 composite 载体（那要多解码一整张图）。
  const pipeline = sharp(pixels, { raw: rawOptions });
  // 编码格式必须跟扩展名对得上：HEIC/BMP 写不出来，落成 jpg 并改名
  const kind = heic || ext === '.bmp' ? 'jpeg' : formatOfExt(ext);
  // 调色本身要重写像素，是不可避免的一次重编码，但这一次不能再往下压
  // （以前 encode() 的 q95 + mozjpeg 会把 13MB 的图压成 3.8MB、4:2:0 抽样，
  //  白平衡本来就是在调颜色，色度被抽样等于把调色的精度又丢回去）。
  const out = await encodeBest(pipeline, kind, { density: meta.density, exifFrom: input });
  const renameToJpg = heic || ext === '.bmp';
  if (renameToJpg) {
    const target = path.join(dir, `${path.basename(abs, path.extname(abs))}.jpg`);
    const tmp = path.join(dir, `.wb-${uniqTag(tag)}.jpg`);
    try {
      await fsp.writeFile(tmp, out.data);
      await fsp.rm(abs, { force: true });
      await fsp.rename(tmp, target);
    } catch (err) {
      await fsp.rm(tmp, { force: true });
      throw err;
    }
    return path.basename(target);
  }
  const tmp = path.join(dir, `.wb-${uniqTag(tag)}${ext}`);
  try {
    await fsp.writeFile(tmp, out.data);
    await replaceImage(tmp, abs);
  } catch (err) {
    await fsp.rm(tmp, { force: true });
    throw err;
  }
  return path.basename(abs);
}

/** 允许子目录的相对路径（a/b/1.jpg）：递归列出的图片要能原样回读 */
function safeChildRel(dir, name) {
  const raw = String(name ?? '').trim().replace(/\\/g, '/');
  if (!raw || raw.includes('..') || path.isAbsolute(raw)) return '';
  if (!PHOTO_EXTS.has(path.extname(raw).toLowerCase())) return '';
  const abs = path.resolve(dir, raw);
  return isInside(dir, abs) && abs !== path.resolve(dir) ? abs : '';
}

/** 并发数按核数伸缩：24 核用 8 路，8 核用 3 路，避免低配机被拖死 */
function workerCount(divisor, min, max) {
  const cores = Math.max(1, os.cpus()?.length || 1);
  return Math.min(max, Math.max(min, Math.floor(cores / divisor)));
}

/** 两个文件字节是否完全一致（流式 MD5，不把大图整张读进内存） */
function sameFileContent(a, b) {
  const hashOf = (file) =>
    new Promise((resolve, reject) => {
      const h = createHash('md5');
      const s = fs.createReadStream(file);
      s.on('error', reject);
      s.on('data', (chunk) => h.update(chunk));
      s.on('end', () => resolve(h.digest('hex')));
    });
  return Promise.all([hashOf(a), hashOf(b)]).then(([ha, hb]) => ha === hb);
}

/**
 * 找一个不覆盖已有文件的落点。
 * 同名且内容完全一致视为「之前已经复制过」，直接跳过；同名但大小或内容不同则加 (2)。
 * 不能只看大小：不同照片撞名且字节数刚好相同并不罕见，按大小跳过会静默少一张产品图。
 */
async function resolveDest(folder, src, size) {
  const base = path.parse(src).name;
  const ext = path.extname(src);
  for (let n = 1; n < 200; n++) {
    const name = n === 1 ? `${base}${ext}` : `${base} (${n})${ext}`;
    const dest = path.join(folder, name);
    try {
      const st = await fsp.stat(dest);
      if (st.isFile() && st.size === size) {
        let same = false;
        try {
          same = await sameFileContent(src, dest);
        } catch {
          same = false;
        }
        if (same) return { dest, same: true };
        continue;
      }
    } catch {
      return { dest, same: false };
    }
  }
  return { dest: path.join(folder, `${base}-${Date.now()}${ext}`), same: false };
}

/** 标签里不能带逗号（库内标签用逗号分隔），换行也压成空格 */
function cleanTag(value) {
  return String(value || '')
    .replace(/[,，\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function splitTags(value) {
  return String(value || '')
    .split(',')
    .map((t) => cleanTag(t))
    .filter(Boolean);
}

function mergeTags(existing, extra) {
  const out = [];
  for (const t of [...splitTags(existing), ...extra.map(cleanTag)]) {
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

/**
 * 重跑同一编码时，把目标文件夹里不属于本次分组的旧文件移到 .stale 子目录。
 * 只移动、不删除：上一次误分进来的条码/下一组产品图都能找回。
 * destFiles 为空时不动，避免把整个文件夹清空。
 */
async function moveStaleFiles(folder, destFiles, dateDir, folderName) {
  if (!destFiles.length) return { moved: 0, errors: [] };
  let exists;
  try {
    exists = (await fsp.stat(folder)).isDirectory();
  } catch {
    return { moved: 0, errors: [] };
  }
  if (!exists) return { moved: 0, errors: [] };

  // 按「相对编码夹的路径」保留本次文件；旧版可能多套了一层「新建文件夹」，
  // 只比 basename 会漏清嵌套旧图，也可能在不同子目录同名文件上误判。
  const keep = new Set(
    destFiles.map((p) => path.relative(folder, p).split(path.sep).join('/').toLowerCase())
  );
  /** @type {{ abs: string, rel: string }[]} */
  const stale = [];
  const walk = async (dir, relPrefix = '') => {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        await walk(abs, rel);
      } else if (e.isFile() && !keep.has(rel.toLowerCase())) {
        stale.push({ abs, rel });
      }
    }
  };
  await walk(folder);
  if (!stale.length) return { moved: 0, errors: [] };

  const staleDir = path.join(dateDir, '.stale', `${folderName}-${Date.now()}`);
  await fsp.mkdir(staleDir, { recursive: true });
  const errors = [];
  let moved = 0;
  for (const { abs: oldAbs, rel } of stale) {
    // 保留旧相对层级，避免不同子目录的同名文件在 .stale 里互相覆盖
    const targetAbs = path.join(staleDir, rel);
    try {
      await fsp.mkdir(path.dirname(targetAbs), { recursive: true });
      const { dest: newAbs } = await resolveDest(path.dirname(targetAbs), oldAbs);
      await fsp.rename(oldAbs, newAbs);
      // 如果这张图之前已经入过库，把 abs_path 跟着改到 .stale，避免库内记录变成「文件缺失」
      try {
        db.prepare('UPDATE images SET abs_path = ? WHERE abs_path = ?').run(newAbs, oldAbs);
      } catch {
        /* 老库结构/唯一索引冲突时忽略：文件已移动，库记录最多显示缺失 */
      }
      moved++;
    } catch (err) {
      errors.push({ file: rel, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { moved, errors };
}

/**
 * 把复制出来的图片登记进当前图库，并挂到指定文件夹。
 * 只登记、不移动文件：abs_path 仍指向输出目录，图库文件夹是虚拟层级。
 * 已经登记过的路径（重复保存）只补标签/文件夹，不重复入库。
 */
async function importImageToFolder(absPath, folderId, tags, generation) {
  // 路径已在库里（重复入库 / 建夹时入过、入库步再点一次）：只补标签和文件夹关联。
  // 必须放在 ingest 前面：ingest 即使 INSERT OR IGNORE 失败，也已经做了整图解码和
  // 全文件 MD5 —— 实测 4926 张 / 26.5GB 全部重复时还要白读一遍盘、等 5 分多钟。
  const attachExisting = (row) => {
    const merged = mergeTags(row.tags, tags);
    setTags(row.id, merged);
    linkImageToFolder(row.id, folderId);
    return { ok: true, id: row.id, duplicate: true };
  };
  const known = db.prepare('SELECT id, tags FROM images WHERE abs_path = ?').get(absPath);
  if (known?.id) return attachExisting(known);

  let result;
  try {
    result = await ingest({
      absPath,
      source: 'barcode',
      tags: tags.join(','),
      // 产品图之间常常非常相似，pHash / CLIP 查重会把同组图误杀；这里按路径去重即可
      skipPhashDupe: true,
      // 用户明确选择的拍摄图不该被「小于 30KB / 短边 800」门槛拦掉
      skipQuality: true,
      // 也不该因为智能评分低被丢掉：条码分组已经是人工确认过的产品图
      skipAiFilter: true,
      libGeneration: generation,
    });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (result?.ok && result.id) {
    linkImageToFolder(result.id, folderId);
    return { ok: true, id: result.id, duplicate: false };
  }
  // 并发导入时另一条流程（目录监听 / 批量导入）刚好先插入：找到原记录合并标签并挂文件夹
  const row = db.prepare('SELECT id, tags FROM images WHERE abs_path = ?').get(absPath);
  if (row?.id) return attachExisting(row);
  return { ok: false, error: result?.reason || '入库失败' };
}

/**
 * 源文件若已被图库监听登记（用户通常直接在素材库目录上扫描），建夹复制时就把
 * 品名/编码标签合并到源图。标签承诺的是「写进每张产品图」，不能只等第 8 步
 * 给 D 盘副本入库；否则用户没点入库或副本在库外时，在图库里永远搜不到品名。
 * 未登记的源文件跳过，副本仍由 importImageToFolder 在入库时写同一套标签。
 */
function tagKnownImage(absPath, tags) {
  if (!tags?.length) return;
  const row = db.prepare('SELECT id, tags FROM images WHERE abs_path = ?').get(absPath);
  if (!row?.id) return;
  const merged = mergeTags(row.tags, tags);
  if (merged.join(',') === String(row.tags || '')) return;
  setTags(row.id, merged);
}

/**
 * 条码组标签：品名 / 运营 / 完整编码 / 主 SKU，去重并清洗。
 * 「建夹时给源图补标签」「建夹时入库」「第 8 步入库」共用这一份口径。
 * @param {{productName?:string, operator?:string, code?:string, mainSku?:string}} g
 */
function barcodeTags(g) {
  const mainSku = cleanTag(g.mainSku) || String(g.code || '').match(/^(\d{4,6})/)?.[1] || '';
  return [
    ...new Set(
      [cleanTag(g.productName), cleanTag(g.operator), cleanTag(g.code), cleanTag(mainSku)].filter(Boolean)
    ),
  ];
}

/** 输出目录 = 根/日期；用户把日期文件夹本身选成了根时不再套同名一层。 */
function outputDateDir(root, dateFolderName) {
  const base = path.basename(root);
  if (base && base.toLowerCase() === String(dateFolderName || '').toLowerCase()) return root;
  return path.join(root, dateFolderName);
}

/**
 * 条码组 → 图库虚拟目录 + 标签。
 * 「建夹时顺手入库」和「建完夹再点入库」是同一个落点，只允许这一套拼法，
 * 否则两条路的文件夹层级 / 标签规则会慢慢漂移。
 * @param {number|null} dateFolderId 日期层文件夹 id
 * @param {{sub?:string, folderName:string, productName?:string, operator?:string, code?:string, mainSku?:string}} g
 *   sub 为已按路径段清洗、用 / 连接的多级分类（可为空）
 */
function barcodeLibraryTarget(dateFolderId, g) {
  const sub = String(g.sub || '');
  const libraryFolderId = ensureFolderPath(
    dateFolderId,
    sub ? `${sub}/${g.folderName}` : g.folderName
  );
  return { libraryFolderId, tags: barcodeTags(g) };
}

export function register(app, ctx) {
  const { asyncRoute, sseBroadcast } = ctx;
  /** 输出目录一有外部改动就推给前端（同一目录只挂一次监听） */
  const notifyOnChange = (dir) => watchOutputDir(dir, sseBroadcast);

  /* 扫描源目录：判黄 + OCR + 分组，不写任何文件。
   * 带 scanId 时通过 SSE 推「已处理 X/Y」，并可用 /api/barcode/scan/cancel 中途停掉。 */
  const scanJobs = new Map();
  /**
   * 扫描结果按 scanId 暂存。
   * 5000 张的目录光 OCR 就要十几分钟，前端 HTTP 一定先超时 —— 以前超时等于这次扫描白做，
   * 用户得再点一遍、再等一遍。现在结果留在这里，前端超时后改问
   * GET /api/barcode/scan/result 取回，点一次就够。
   */
  const scanResults = new Map();
  const SCAN_RESULT_TTL = 60 * 60 * 1000;
  const rememberScan = (scanId, payload) => {
    scanResults.set(scanId, { ...payload, at: Date.now() });
    for (const [k, v] of scanResults) {
      if (Date.now() - v.at > SCAN_RESULT_TTL) scanResults.delete(k);
    }
    while (scanResults.size > 6) scanResults.delete(scanResults.keys().next().value);
  };
  // apply / import 动辄十分钟以上，前端 10 分钟超时不能等于任务失败：
  // 按 applyId/importId 留住结果，前端超时后改轮询取回，不用重跑。
  const longResults = new Map();
  const longActive = new Set();
  const rememberLong = (key, payload) => {
    if (!key) return;
    longResults.set(key, { ...payload, at: Date.now() });
    for (const [k, v] of longResults) {
      if (Date.now() - v.at > SCAN_RESULT_TTL) longResults.delete(k);
    }
    while (longResults.size > 8) longResults.delete(longResults.keys().next().value);
  };
  const trackLong = (key, res) => {
    if (!key) return;
    longActive.add(key);
    const done = () => longActive.delete(key);
    res.on('finish', done);
    res.on('close', done);
  };
  const longResultHandler = (kind) => (req, res) => {
    const id = String(req.query?.id || '').slice(0, 96);
    if (!id) return res.status(400).json({ error: `缺少 ${kind}Id` });
    const hit = longResults.get(id);
    if (hit) {
      return res.json({
        done: true,
        running: longActive.has(id),
        result: hit.result || null,
        error: hit.error || '',
      });
    }
    if (longActive.has(id)) return res.json({ done: false, running: true });
    res.json({ done: true, running: false, error: '任务已中断或失败，请重试' });
  };
  app.post(
    '/api/barcode/scan',
    asyncRoute(async (req, res) => {
      const dir = assertSourceDir(req.body?.dir);
      const lang = typeof req.body?.lang === 'string' ? req.body.lang : '';
      const scanId = String(req.body?.scanId || '').slice(0, 64) || `scan-${Date.now()}`;
      const job = { cancelled: false, startedAt: Date.now() };
      scanJobs.set(scanId, job);
      const emit = (payload) => {
        try {
          sseBroadcast('barcode-scan', { scanId, dir, elapsedMs: Date.now() - job.startedAt, ...payload });
        } catch {
          /* 广播失败不影响扫描 */
        }
      };
      emit({ phase: 'start', done: 0, total: 0 });
      try {
        const result = await scanDir(dir, {
          lang,
          isCancelled: () => job.cancelled,
          onProgress: (p) => emit(p),
        });
        emit({ phase: 'done', done: 1, total: 1 });
        rememberScan(scanId, { result });
        res.json(result);
      } catch (err) {
        if (err instanceof ScanCancelledError || err?.name === 'ScanCancelledError') {
          emit({ phase: 'cancelled', done: 0, total: 0 });
          rememberScan(scanId, { cancelled: true });
          return res.status(499).json({ error: '扫描已取消', code: 'cancelled' });
        }
        emit({ phase: 'error', done: 0, total: 0 });
        rememberScan(scanId, { error: err instanceof Error ? err.message : String(err) });
        throw err;
      } finally {
        scanJobs.delete(scanId);
      }
    })
  );

  /* 取回已扫完的结果：前端请求超时后用 scanId 来这里续取（done=false 表示还在跑） */
  app.get(
    '/api/barcode/scan/result',
    asyncRoute(async (req, res) => {
      const scanId = String(req.query?.scanId || '').slice(0, 64);
      if (!scanId) return res.status(400).json({ error: '缺少 scanId' });
      const hit = scanResults.get(scanId);
      const running = scanJobs.has(scanId);
      if (!hit) return res.json({ done: false, running });
      res.json({
        done: true,
        running,
        cancelled: hit.cancelled === true,
        error: hit.error || '',
        result: hit.result || null,
      });
    })
  );

  /* 中途停止扫描：把对应 scanId 标记成已取消，OCR 循环会在下一张前退出 */
  app.post(
    '/api/barcode/scan/cancel',
    asyncRoute(async (req, res) => {
      const scanId = String(req.body?.scanId || '');
      const job = scanJobs.get(scanId);
      if (job) job.cancelled = true;
      res.json({ ok: true, cancelled: !!job });
    })
  );

  /* 学习输出根目录已有的日期命名格式（20261114 / 2026-11-14 …） */
  app.get(
    '/api/barcode/date-folder',
    asyncRoute(async (req, res) => {
      const date = String(req.query?.date || '').trim();
      if (!DATE_RE.test(date)) return res.status(400).json({ error: '日期格式必须是 YYYY-MM-DD' });
      const raw = String(req.query?.root || '').trim();
      if (!raw) return res.status(400).json({ error: '缺少输出根目录' });
      let root;
      try {
        root = assertFolder(raw, '输出根目录');
      } catch {
        // 目录还没建也能给默认值，不阻塞用户
        return res.json({ ok: true, date, name: date, learned: false, key: '', label: '', count: 0, samples: [] });
      }
      const names = await collectNamingSamples(root);
      res.json({ ok: true, date, ...suggestDateFolder(names, date) });
    })
  );

  /* 递归列出产品文件夹与图片数：用户选一个「已整理好的父文件夹」直接编号/入库/上传/出报表。
   * 返回值里 name 是末级文件夹名（当 SKU 用），rel 是相对路径（拼磁盘路径用）。 */
  app.get(
    '/api/barcode/subfolders',
    asyncRoute(async (req, res) => {
      let dir;
      try {
        dir = assertFolder(req.query?.dir, '文件夹');
      } catch (err) {
        return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
      // 用户选定「已整理好的文件夹」后也盯着它：外部改名/删图要能同步回页面
      notifyOnChange(dir);
      res.json({ ok: true, dir, folders: await listSubfolders(dir) });
    })
  );

  app.get('/api/barcode/apply/result', longResultHandler('apply'));
  app.get('/api/barcode/import/result', longResultHandler('import'));

  /* 按确认后的编码复制产品图 */
  app.post(
    '/api/barcode/apply',
    asyncRoute(async (req, res) => {
      const dir = assertSourceDir(req.body?.dir);
      const root = assertWritableDir(req.body?.root, '输出根目录');
      const date = String(req.body?.date ?? '').trim();
      if (!DATE_RE.test(date)) return res.status(400).json({ error: '日期格式必须是 YYYY-MM-DD' });
      // 输出目录若在源目录里（或反过来），下次递归扫描会把自己的产物再扫进来
      if (isInside(dir, root) || isInside(root, dir)) {
        return res.status(400).json({ error: '输出根目录不能与源目录相同或互相包含' });
      }

      const input = Array.isArray(req.body?.groups) ? req.body.groups : [];
      if (!input.length) return res.status(400).json({ error: '没有可复制的分组' });

      const importToLibrary = req.body?.importToLibrary === true;
      const cleanStale = req.body?.cleanStale === true;
      const applyId = String(req.body?.applyId || '');
      trackLong(applyId, res);
      // 4926 张复制要 6 分钟：进度推给前端，避免只剩一个「创建中…」转圈
      const totalToCopy = input.reduce(
        (n, g) => n + (g?.skip ? 0 : Array.isArray(g?.files) ? g.files.length : 0),
        0
      );
      let processed = 0;
      let lastApplyPush = 0;
      const pushApply = (force = false) => {
        if (!applyId) return;
        const now = Date.now();
        if (!force && now - lastApplyPush < 300) return;
        lastApplyPush = now;
        sseBroadcast('barcode-apply', { applyId, done: processed, total: totalToCopy });
      };
      let parentFolderId = null;
      if (importToLibrary && req.body?.parentFolderId != null) {
        const pid = Number(req.body.parentFolderId);
        if (!Number.isInteger(pid) || pid <= 0) {
          return res.status(400).json({ error: '入库父文件夹不合法' });
        }
        const exists = db.prepare('SELECT id FROM folders WHERE id = ?').get(pid);
        if (!exists) return res.status(400).json({ error: '入库父文件夹不存在，请重新选择' });
        parentFolderId = pid;
      }

      const dateFolderName = safeCodeName(req.body?.dateFolder) || date;
      const dateDir = outputDateDir(root, dateFolderName);
      // 落一条可追溯的日志：出过「8 个编码被写进同一层」的事故，事后要能对上当时用的目录和分组
      console.log(
        `[barcode] 创建文件夹 → ${dateDir}（源 ${dir}，${input.length} 组，入库=${importToLibrary ? '是' : '否'}）`
      );
      await fsp.mkdir(dateDir, { recursive: true });
      // 从这一刻起盯着这个日期目录：用户去资源管理器改文件夹，页面要能收到通知
      notifyOnChange(dateDir);
      // 入库层级：当前选中的文件夹 / 日期文件夹 /（可选分类）/ 编码；只建虚拟夹，不移动已复制的文件
      const dateFolderId = importToLibrary ? ensureFolderUnderParent(parentFolderId, dateFolderName) : null;

      /**
       * 同编码合并到同一个文件夹（不再加 -2 后缀）。
       * 合并后「清理旧文件」必须等所有组都复制完、按文件夹做一次，
       * 否则第二组会把第一组刚复制进来的图当成旧文件移走。
       */
      const folderDest = new Map();
      const results = [];
      let totalCopied = 0;
      let importedTotal = 0;
      let importSkippedTotal = 0;
      let cleanedTotal = 0;
      // 库代数在请求入口取一次：放在循环里重新取，就等于永远等于当前值，
      // 用户处理到一半切库时后排的组会直接写进新库（ingest 的跨库守卫失效）。
      const generation = getLibraryGeneration();

      // 组间并发 4：逐组串行复制 26GB 要七分多钟，主要时间是盘上 copyFile 的等待；
      // 同编码的多组共用同一个文件夹，靠 folderLocks 串行，避免同名落点互相踩。
      const folderLocks = new Map();
      const runInFolder = (folder, fn) => {
        const prev = folderLocks.get(folder) || Promise.resolve();
        const cur = prev.then(fn, fn);
        folderLocks.set(
          folder,
          cur.then(
            () => {},
            () => {}
          )
        );
        return cur;
      };
      const applyWorkers = workerCount(6, 3, 4);
      const positions = [];
      await mapLimit(input, applyWorkers, async (g, sourceIndex) => {
        if (g?.skip) return;
        const code = safeCodeName(g?.code);
        if (!code) {
          positions.push({
            sourceIndex,
            row: {
              sourceIndex,
              code: '',
              folder: '',
              copied: 0,
              skipped: 0,
              errors: [{ file: '', error: '编码为空，已跳过该组' }],
              imported: 0,
              importSkipped: 0,
              importErrors: [],
              libraryFolderId: null,
              cleaned: 0,
              cleanErrors: [],
            },
          });
          return;
        }
        // 分类可能是多级（10月/20261009）：逐段清洗后用 / 连接，保留层级
        const sub = String(g.subfolder || '')
          .split(/[\\/]+/)
          .map(safeCodeName)
          .filter(Boolean)
          .join('/');
        // 同编码直接落到同一个文件夹：重复的图跳过，不同的图并进来
        const folderName = code;
        const folderBase = sub ? path.join(dateDir, sub) : dateDir;
        const folder = path.join(folderBase, folderName);
        let copied = 0;
        let skipped = 0;
        const errors = [];
        /** 复制到输出目录的最终路径；同名同内容跳过的也算，重复保存时仍要补标签 */
        const destFiles = [];
        const list = Array.isArray(g.files) ? g.files : [];
        // 整组共享的来源目录（常见的「新建文件夹」）不进输出层级；真正分叉的子目录保留
        const commonDir = commonDirPrefix(list);
        const groupTags = barcodeTags(g);
        await runInFolder(folder, async () => {
          await fsp.mkdir(folder, { recursive: true });
          for (const rel of list) {
            processed += 1;
            pushApply();
            const src = path.resolve(dir, String(rel));
            if (!isInside(dir, src) || src === dir) {
              errors.push({ file: String(rel), error: '文件不在源目录内' });
              continue;
            }
            try {
              const st = await fsp.stat(src);
              if (!st.isFile()) {
                errors.push({ file: String(rel), error: '不是文件' });
                continue;
              }
              // 源目录是多级嵌套时保留「公共层之外」的相对子目录，避免不同机位同名文件覆盖；
              // 但所有文件都在同一个无意义来源夹（新建文件夹）时，编码夹下直接放图片。
              const relDir = path.dirname(String(rel));
              const keptDir =
                relDir && relDir !== '.' && relDir !== '/'
                  ? commonDir
                    ? path.relative(commonDir, relDir)
                    : relDir
                  : '';
              const destDir = keptDir && keptDir !== '.' ? path.join(folder, keptDir) : folder;
              if (destDir !== folder) await fsp.mkdir(destDir, { recursive: true });
              const { dest, same } = await resolveDest(destDir, src, st.size);
              if (same) {
                skipped++;
                destFiles.push(dest);
              } else {
                await fsp.copyFile(src, dest);
                copied++;
                destFiles.push(dest);
              }
              // 源图已在图库监听库里：立刻补品名/编码标签，不必等副本入库
              try {
                tagKnownImage(src, groupTags);
              } catch (tagErr) {
                console.warn('[barcode] 源图标签写入失败', rel, tagErr?.message || tagErr);
              }
            } catch (err) {
              errors.push({ file: String(rel), error: err instanceof Error ? err.message : String(err) });
            }
          }
        });
        totalCopied += copied;
        // 记到合并表：同编码的多个组要等全部复制完再统一清理旧文件
        const slot = folderDest.get(folder) || { destFiles: [], folderBase, folderName, row: null };
        for (const dest of destFiles) slot.destFiles.push(dest);
        folderDest.set(folder, slot);

        let imported = 0;
        let importSkipped = 0;
        const importErrors = [];
        let libraryFolderId = null;
        if (importToLibrary && dateFolderId) {
          try {
            const target = barcodeLibraryTarget(dateFolderId, {
              sub,
              folderName,
              productName: g.productName,
              operator: g.operator,
              code: g.code,
              mainSku: g.mainSku,
            });
            libraryFolderId = target.libraryFolderId;
            // 并发 4：建文件夹时顺手入库，几百张一串行同样会慢到像卡死
            await mapLimit(destFiles, 4, async (dest) => {
              const r = await importImageToFolder(dest, libraryFolderId, target.tags, generation);
              if (r.ok) {
                if (r.duplicate) importSkipped++;
                else imported++;
              } else {
                importErrors.push({ file: path.basename(dest), error: r.error || '入库失败' });
              }
            });
            importErrors.sort((a, b) => naturalCompare(a.file, b.file));
          } catch (err) {
            importErrors.push({ file: '', error: err instanceof Error ? err.message : String(err) });
          }
        }
        importedTotal += imported;
        importSkippedTotal += importSkipped;

        const row = {
          sourceIndex,
          code: folderName,
          subfolder: sub,
          folder,
          copied,
          skipped,
          errors,
          imported,
          importSkipped,
          importErrors,
          libraryFolderId,
          cleaned: 0,
          cleanErrors: [],
        };
        // 同编码多组并发时谁先回来不一定：清理统计挂到 sourceIndex 最小的那组，结果不受完成顺序影响
        if (!slot.row || sourceIndex < slot.row.sourceIndex) slot.row = row;
        positions.push({ sourceIndex, row });
      });
      positions.sort((a, b) => a.sourceIndex - b.sourceIndex);
      for (const p of positions) results.push(p.row);

      // 合并后按文件夹清一次：destFiles 取并集，第一组的图不会被第二组挪走
      if (cleanStale) {
        for (const [folder, slot] of folderDest) {
          const r = await moveStaleFiles(folder, [...new Set(slot.destFiles)], slot.folderBase, slot.folderName);
          cleanedTotal += r.moved;
          // 旧版可能多套了一层「新建文件夹」；文件移走后把空目录一并清掉
          if (r.moved) await pruneEmptyDirs(folder);
          if (!slot.row) continue;
          slot.row.cleaned = r.moved;
          slot.row.cleanErrors = r.errors;
        }
      }

      pushApply(true);
      const applyPayload = {
        ok: true,
        dateDir,
        totalCopied,
        results,
        importedTotal,
        importSkippedTotal,
        cleanedTotal,
        importedToLibrary: importToLibrary,
      };
      rememberLong(applyId, { result: applyPayload });
      res.json(applyPayload);
    })
  );

  /* 检查 eBay 图片是否为 1:1（只读，不修改文件） */
  app.post(
    '/api/barcode/ratio',
    asyncRoute(async (req, res) => {
      const input = Array.isArray(req.body?.items) ? req.body.items : [];
      if (!input.length) return res.status(400).json({ error: '没有要检查的文件夹' });

      const items = [];
      // 先把所有文件夹的任务摊平成一条队列再统一并发：一个夹平均只有十几张，
      // 按夹串行时 16 路并发大部分时间吃不饱；摊平后 238 个夹也能持续压满。
      const slots = [];
      for (const it of input) {
        const code = String(it?.code || '').trim();
        let dir;
        try {
          dir = assertFolder(it?.dir);
        } catch (err) {
          const pos = items.push(null) - 1;
          items[pos] = {
            code,
            dir: String(it?.dir || ''),
            total: 0,
            notSquare: [],
            errors: [{ file: '', error: err instanceof Error ? err.message : String(err) }],
          };
          continue;
        }

        let names;
        try {
          names = Array.isArray(it?.files) && it.files.length ? it.files.map(String) : await listImageFilesDeep(dir);
        } catch (err) {
          const pos = items.push(null) - 1;
          items[pos] = {
            code,
            dir,
            total: 0,
            notSquare: [],
            errors: [{ file: '', error: err instanceof Error ? err.message : String(err) }],
          };
          continue;
        }
        const pos = items.push(null) - 1;
        const slot = { pos, code, dir, names, notSquare: [], errors: [] };
        slots.push(slot);
        items[pos] = { code, dir, total: names.length, notSquare: slot.notSquare, errors: slot.errors };
      }
      const tasks = [];
      for (const slot of slots) {
        for (const name of slot.names) {
          const abs = safeChildRel(slot.dir, name);
          if (!abs) slot.errors.push({ file: String(name), error: '文件名不合法或不是图片' });
          else tasks.push({ slot, name, abs });
        }
      }
      await mapLimit(tasks, workerCount(1, 8, 16), async ({ slot, name, abs }) => {
        try {
          const { width, height } = await imageSize(abs);
          if (!width || !height) slot.notSquare.push({ file: String(name), width: 0, height: 0, unknown: true });
          else if (width !== height) slot.notSquare.push({ file: String(name), width, height });
        } catch (err) {
          slot.errors.push({ file: String(name), error: err instanceof Error ? err.message : String(err) });
        }
      });
      for (const slot of slots) {
        slot.notSquare.sort((a, b) => naturalCompare(a.file, b.file));
        slot.errors.sort((a, b) => naturalCompare(a.file, b.file));
      }
      res.json({ items });
    })
  );

  /* 居中裁成 1:1：原地覆盖，先写临时文件再 rename，避免裁一半留下坏图 */
  app.post(
    '/api/barcode/crop',
    asyncRoute(async (req, res) => {
      const input = Array.isArray(req.body?.items) ? req.body.items : [];
      if (!input.length) return res.status(400).json({ error: '没有要裁剪的文件夹' });

      const items = [];
      // 同样摊平所有文件夹再统一并发 8 路：每张独立临时文件，互不干扰，小夹也不会让并发空转
      const slots = [];
      for (const it of input) {
        const code = String(it?.code || '').trim();
        let dir;
        try {
          dir = assertFolder(it?.dir);
        } catch (err) {
          const pos = items.push(null) - 1;
          items[pos] = {
            code,
            dir: String(it?.dir || ''),
            cropped: [],
            errors: [{ file: '', error: err instanceof Error ? err.message : String(err) }],
          };
          continue;
        }

        let names;
        try {
          names = Array.isArray(it?.files) && it.files.length ? it.files.map(String) : await listImageFilesDeep(dir);
        } catch (err) {
          const pos = items.push(null) - 1;
          items[pos] = {
            code,
            dir,
            cropped: [],
            errors: [{ file: '', error: err instanceof Error ? err.message : String(err) }],
          };
          continue;
        }
        const pos = items.push(null) - 1;
        const slot = { code, dir, names, cropped: [], errors: [] };
        slots.push(slot);
        items[pos] = { code, dir, cropped: slot.cropped, errors: slot.errors };
      }
      const tasks = [];
      for (const slot of slots) {
        for (const name of slot.names) {
          const abs = safeChildRel(slot.dir, name);
          if (!abs) slot.errors.push({ file: String(name), error: '文件名不合法或不是图片' });
          else tasks.push({ slot, name, abs });
        }
      }
      await mapLimit(tasks, workerCount(3, 4, 8), async ({ slot, name, abs }) => {
        try {
          const { width, height } = await imageSize(abs);
          if (!width || !height) {
            slot.errors.push({ file: String(name), error: '读不到图片尺寸' });
            return;
          }
          const side = Math.min(width, height);
          if (width === side && height === side) return;
          // 居中 1:1 = edit.js 的 centerRect（同一套居中算法，别再各写一遍），
          // 再吸附到 16px 网格（最多挪 15px），这样几千张图的批量裁剪每张都是无损裁剪，
          // 而不是重编码。只对 JPEG 有意义：PNG/WebP 没有 DCT 网格，吸附只是白丢几像素。
          const c = snapRectToMcu(
            centerRect(width, height, 1, 1),
            width,
            height,
            formatOfExt(path.extname(abs).toLowerCase())
          );
          const finalName = await cropAndReplace(abs, c.left, c.top, c.width, c.height, name);
          slot.cropped.push(finalName);
        } catch (err) {
          slot.errors.push({ file: String(name), error: err instanceof Error ? err.message : String(err) });
        }
      });
      for (const slot of slots) {
        slot.cropped.sort(naturalCompare);
        slot.errors.sort((a, b) => naturalCompare(a.file, b.file));
      }
      res.json({ items });
    })
  );

  /* 批量裁切台：按每张图各自的裁切框原地覆盖（文件夹图片还没入库、没有图库 id） */
  app.post(
    '/api/barcode/crop-rects',
    asyncRoute(async (req, res) => {
      const input = Array.isArray(req.body?.items) ? req.body.items : [];
      if (!input.length) return res.status(400).json({ error: '没有要裁剪的图片' });

      const items = [];
      for (const it of input) {
        const code = String(it?.code || '').trim();
        const file = String(it?.file || '').trim();
        let dir;
        try {
          dir = assertFolder(it?.dir);
        } catch (err) {
          items.push({ code, file, cropped: false, error: err instanceof Error ? err.message : String(err) });
          continue;
        }
        const abs = safeChildRel(dir, file);
        if (!abs) {
          items.push({ code, file, cropped: false, error: '文件名不合法或不是图片' });
          continue;
        }
        try {
          const r = it?.rect || {};
          const num = (v, lo, hi, dflt) => {
            const n = Number(v);
            return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
          };
          // 允许负数/超过 1：这就是「向外扩图」，超出的部分用纯色补齐
          const x = num(r.x, -1.5, 2.5, 0);
          const y = num(r.y, -1.5, 2.5, 0);
          const w = num(r.w, 0.01, 3, 1);
          const h = num(r.h, 0.01, 3, 1);
          const fill = parseFillColor(it?.fill);
          const masks = parseMasks(it?.masks);
          const outside =
            x < -1e-6 || y < -1e-6 || x + w > 1 + 1e-6 || y + h > 1 + 1e-6;
          // 扩图或补色才走合成路径；纯内裁保持原来的快速路径（行为完全不变）
          if (outside || masks.length) {
            const out = await composeAndReplace(abs, { x, y, w, h }, fill, masks, items.length);
            items.push({
              code,
              file: out.file,
              cropped: true,
              width: out.width,
              height: out.height,
              extended: outside,
              painted: masks.length > 0,
            });
            continue;
          }
          const { width, height } = await imageSize(abs);
          if (!width || !height) throw new Error('读不到图片尺寸');
          const left = Math.round(x * width);
          const top = Math.round(y * height);
          const cw = Math.max(1, Math.min(width - left, Math.round(w * width)));
          const ch = Math.max(1, Math.min(height - top, Math.round(h * height)));
          // HEIC 会被落成同名 .jpg，所以返回的是最终文件名
          const finalName = await cropAndReplace(abs, left, top, cw, ch, items.length);
          items.push({ code, file: finalName, cropped: true, width: cw, height: ch });
        } catch (err) {
          items.push({ code, file, cropped: false, error: err instanceof Error ? err.message : String(err) });
        }
      }
      res.json({ items });
    })
  );

  /**
   * 批量白平衡 / 调色（按文件夹）。
   * items: [{ code, dir, files?: string[], params }] —— 一个文件夹一条，各自一套参数；
   * 像素算法与图库调色一致，原地覆盖，尺寸不变（写回后 1:1 检查依旧有效）。
   */
  app.post(
    '/api/barcode/adjust',
    asyncRoute(async (req, res) => {
      const input = Array.isArray(req.body?.items) ? req.body.items : [];
      if (!input.length) return res.status(400).json({ error: '没有要调色的文件夹' });

      const items = [];
      let total = 0;
      for (const it of input) {
        const code = String(it?.code || '').trim();
        let dir;
        try {
          dir = assertFolder(it?.dir);
        } catch (err) {
          items.push({
            code,
            dir: String(it?.dir || ''),
            files: 0,
            failures: [{ file: '', error: err instanceof Error ? err.message : String(err) }],
          });
          continue;
        }
        let params;
        try {
          params = normalizeAdjust(it?.params || {});
          if (isEmptyAdjust(params)) throw new Error('这个文件夹还没有调色参数');
        } catch (err) {
          items.push({
            code,
            dir,
            files: 0,
            failures: [{ file: '', error: err instanceof Error ? err.message : String(err) }],
          });
          continue;
        }

        let names;
        try {
          const asked = Array.isArray(it?.files) ? it.files.map((f) => String(f || '')) : [];
          names = asked.length ? asked : await listImageFilesDeep(dir);
        } catch (err) {
          items.push({
            code,
            dir,
            files: 0,
            failures: [{ file: '', error: err instanceof Error ? err.message : String(err) }],
          });
          continue;
        }
        if (!names.length) {
          items.push({ code, dir, files: 0, failures: [{ file: '', error: '文件夹里没有图片' }] });
          continue;
        }

        const failures = [];
        const renamed = [];
        let files = 0;
        // 并发 4：单张要做一次整图解码 + 逐像素重算 + 重编码，再高只会抢内存
        await mapLimit(names, 4, async (name, i) => {
          const abs = safeChildRel(dir, name);
          if (!abs) {
            failures.push({ file: name, error: '文件名不合法或不是图片' });
            return;
          }
          try {
            const finalName = await adjustAndReplace(abs, params, i);
            files += 1;
            // HEIC 会落成同名 .jpg：把改名结果告诉前端，缩略图地址要跟着换
            if (finalName !== name) renamed.push({ from: name, to: finalName });
          } catch (err) {
            failures.push({ file: name, error: err instanceof Error ? err.message : String(err) });
          }
        });
        failures.sort((a, b) => naturalCompare(a.file, b.file));
        total += files;
        items.push({ code, dir, files, failures, renamed });
      }
      // 这里不广播 barcode 事件：一次「应用到全部」会按夹发几百个请求，
      // 每来一个都让页面重读全部文件夹/图片清单会把界面拖死。前端调色台自己维护状态，
      // 回到「图片编号」时那一步的 effect 会重新读盘。
      res.json({ items, total });
    })
  );

  /* 编号前列出产品文件夹里的图片，让用户自己选哪五张排最前 */
  app.get(
    '/api/barcode/folder-images',
    asyncRoute(async (req, res) => {
      let dir;
      try {
        dir = assertFolder(req.query?.dir);
      } catch (err) {
        return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
      res.json({ files: await listImageFilesDeep(dir) });
    })
  );

  /* 批量版：已整理好的历史文件夹动辄几百上千个产品夹，逐个发请求会把页面拖死 */
  app.post(
    '/api/barcode/folder-images',
    asyncRoute(async (req, res) => {
      const dirs = (Array.isArray(req.body?.dirs) ? req.body.dirs : [])
        .map((d) => String(d || ''))
        .filter(Boolean)
        .slice(0, 500);
      if (!dirs.length) return res.status(400).json({ error: '没有要读取的文件夹' });
      const results = new Array(dirs.length);
      // 并发 8：只是 readdir，不需要更激进
      await mapLimit(dirs, 8, async (raw, i) => {
        try {
          const dir = assertFolder(raw);
          results[i] = { dir, files: await listImageFilesDeep(dir) };
        } catch (err) {
          results[i] = {
            dir: raw,
            files: [],
            error: err instanceof Error ? err.message : String(err),
          };
        }
      });
      res.json({ results });
    })
  );

  /* 调整图片归属：把放错文件夹的图挪到另一个产品文件夹（入库前用最稳） */
  app.post(
    '/api/barcode/move-image',
    asyncRoute(async (req, res) => {
      const from = assertFolder(req.body?.from, '来源文件夹');
      const to = assertFolder(req.body?.to, '目标文件夹');
      if (from.toLowerCase() === to.toLowerCase()) {
        return res.status(400).json({ error: '来源文件夹和目标文件夹相同' });
      }
      const list = (Array.isArray(req.body?.files) ? req.body.files : [req.body?.file])
        .map((v) => String(v || ''))
        .filter(Boolean)
        .slice(0, 200);
      if (!list.length) return res.status(400).json({ error: '没有选中要移动的图片' });

      const moved = [];
      const errors = [];
      for (const raw of list) {
        // 允许 a/b/1.jpg 这种子目录相对路径：编号前也可能把机位子目录里的图换组
        const rel = String(raw || '').trim().replace(/\\/g, '/');
        const srcPath = safeChildRel(from, rel);
        if (!srcPath) {
          errors.push({ file: rel, error: '文件名不合法或不是图片' });
          continue;
        }
        try {
          const st = await fsp.stat(srcPath);
          if (!st.isFile()) throw new Error('不是文件');
          // 目标同名时加 (2)，绝不覆盖已有图片；子目录里的图落到目标夹根，后续编号会统一摊平
          const { dest } = await resolveDest(to, srcPath, st.size);
          try {
            await fsp.rename(srcPath, dest);
          } catch (renameErr) {
            // 跨盘移动 rename 会报 EXDEV：退回「复制 + 删源」，仍不加压缩/不改文件
            if (/** @type {any} */ (renameErr)?.code !== 'EXDEV') throw renameErr;
            await fsp.copyFile(srcPath, dest);
            try {
              await fsp.unlink(srcPath);
            } catch (unlinkErr) {
              await fsp.rm(dest, { force: true }).catch(() => {});
              throw unlinkErr;
            }
          }
          moved.push(path.basename(dest));
        } catch (err) {
          errors.push({ file: rel, error: err instanceof Error ? err.message : String(err) });
        }
      }
      // 两个目录都变了：通知页面重读图片列表
      notifyOnChange(from);
      notifyOnChange(to);
      res.json({ ok: true, moved, errors });
    })
  );

  /* 图片编号：按用户选定顺序（默认拍摄顺序）重命名成 1.jpg / 2.jpg… */
  app.post(
    '/api/barcode/number',
    asyncRoute(async (req, res) => {
      const input = Array.isArray(req.body?.folders) ? req.body.folders : [];
      if (!input.length) return res.status(400).json({ error: '没有要编号的文件夹' });

      const results = [];
      for (const it of input) {
        const code = String(it?.code || '').trim();
        let dir;
        try {
          dir = assertFolder(it?.dir);
        } catch (err) {
          results.push({
            code,
            dir: String(it?.dir || ''),
            files: [],
            errors: [{ file: '', error: err instanceof Error ? err.message : String(err) }],
          });
          continue;
        }

        const onDisk = await listImageFilesDeep(dir);
        // 用户选定顺序优先：每个产品最多 5 张排最前，其余按自然序跟随；没传 files 时维持旧行为。
        // 前端已经限制 5 张，这里再截一次，避免手工调接口传入更多顺序。
        const requested = Array.isArray(it?.files)
          ? it.files.map((n) => String(n || '').trim()).filter(Boolean)
          : [];
        let names = onDisk;
        if (requested.length) {
          const seen = new Set();
          const picked = [];
          for (const name of requested) {
            if (picked.length >= 5) break;
            if (!safeChildRel(dir, name) || !onDisk.includes(name) || seen.has(name)) continue;
            seen.add(name);
            picked.push(name);
          }
          if (picked.length) names = [...picked, ...onDisk.filter((n) => !seen.has(n))];
        }
        const errors = [];
        const temps = [];
        /** 已经改成最终名的目标文件：失败回滚时得先删掉，否则还原会覆盖成旧图 */
        const done = [];
        /** 本次改名映射（原名绝对路径 → 最终名绝对路径），成功后同步图库记录的 abs_path */
        const moves = [];
        const stamp = Date.now();
        // 两段式改名：先全部改成临时名，避免 1.jpg 已存在时互相覆盖。
        // 源里可能有多级子目录：最终都落到编码夹根（1.jpg…N.jpg），保证入库/上传的顺序唯一可靠
        try {
          for (let i = 0; i < names.length; i++) {
            const name = names[i];
            const tmp = path.join(dir, `.num-${stamp}-${i}${path.extname(name).toLowerCase()}`);
            await fsp.rename(path.join(dir, name), tmp);
            temps.push({ tmp, name });
          }
          for (let i = 0; i < temps.length; i++) {
            const target = `${i + 1}${path.extname(temps[i].name).toLowerCase()}`;
            const abs = path.join(dir, target);
            await fsp.rename(temps[i].tmp, abs);
            done.push(abs);
            moves.push({ from: path.join(dir, temps[i].name), to: abs });
            temps[i].tmp = '';
          }
          // 图片都提到根了，把空出来的子目录清掉，别在输出里留下空壳
          await pruneEmptyDirs(dir);
        } catch (err) {
          errors.push({ file: '', error: err instanceof Error ? err.message : String(err) });
          // 先删掉本次已经落成的最终名（1.jpg…）：它们就是这次改名造出来的，
          // 不删的话下面把原名还原回去时，`1.jpg → 1.jpg` 会把刚写好的新图盖成旧图
          for (const abs of done) {
            try {
              await fsp.rm(abs, { force: true });
            } catch {
              /* 删不掉就继续，至少临时文件还能还原 */
            }
          }
          // 尽力恢复：还没落到最终名的临时文件改回原名
          for (const t of temps) {
            if (!t.tmp) continue;
            try {
              await fsp.rename(t.tmp, path.join(dir, t.name));
            } catch {
              /* 恢复失败时保留临时名，至少文件还在 */
            }
          }
        }
        // 库内输出在编号前就可能被静默入库 / 监听登记过了：改名后不跟着改 abs_path，
        // 那些记录会立刻变成「文件缺失」，标签也跟着丢。这里按 原名 → 新名 同步过去；
        // 目标名已有一条旧记录（上次编号留下的）就把标签并进去，别留两条指向同一张图
        if (!errors.length && moves.length) {
          try {
            const byExact = db.prepare('SELECT id, tags FROM images WHERE abs_path = ?');
            const byLower = db.prepare('SELECT id, tags FROM images WHERE lower(abs_path) = lower(?) LIMIT 1');
            const updPath = db.prepare('UPDATE images SET abs_path = ? WHERE id = ?');
            const delRow = db.prepare('DELETE FROM images WHERE id = ?');
            withTransaction(() => {
              for (const m of moves) {
                const from = byExact.get(m.from) || byLower.get(m.from);
                if (!from?.id) continue;
                const to = byExact.get(m.to) || byLower.get(m.to);
                if (to?.id && to.id !== from.id) {
                  const extra = String(from.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
                  const merged = mergeTags(to.tags, extra);
                  if (merged.join(',') !== String(to.tags || '')) setTags(to.id, merged);
                  delRow.run(from.id);
                } else {
                  updPath.run(m.to, from.id);
                }
              }
            });
          } catch (err) {
            // 同步失败不影响改名本身；断链的记录仍可通过重新入库补回
            console.warn('[barcode] 编号后同步图库路径失败', err?.message || err);
          }
        }
        results.push({ code, dir, files: await listImageFilesDeep(dir), errors });
      }
      res.json({ results });
    })
  );

  /* 入库：把已编号的文件夹登记进图库，并写产品名 / 完整编码 / 主 SKU 标签 */
  app.post(
    '/api/barcode/import',
    asyncRoute(async (req, res) => {
      const root = assertWritableDir(req.body?.root, '输出根目录');
      const date = String(req.body?.date ?? '').trim();
      if (!DATE_RE.test(date)) return res.status(400).json({ error: '日期格式必须是 YYYY-MM-DD' });
      const input = Array.isArray(req.body?.groups) ? req.body.groups : [];
      if (!input.length) return res.status(400).json({ error: '没有可入库的分组' });

      let parentFolderId = null;
      if (req.body?.parentFolderId != null) {
        const pid = Number(req.body.parentFolderId);
        if (!Number.isInteger(pid) || pid <= 0) {
          return res.status(400).json({ error: '入库父文件夹不合法' });
        }
        const exists = db.prepare('SELECT id FROM folders WHERE id = ?').get(pid);
        if (!exists) return res.status(400).json({ error: '入库父文件夹不存在，请重新选择' });
        parentFolderId = pid;
      }

      const dateFolderName = safeCodeName(req.body?.dateFolder) || date;
      const dateDir = outputDateDir(root, dateFolderName);
      await fsp.mkdir(dateDir, { recursive: true });
      notifyOnChange(dateDir);
      // 输出根目录本身就在当前库的素材目录里（例如 D:\李伟\11月）时，
      // 图库层级按磁盘层级落位（11月/20261127/编码），别挂到侧栏选中的文件夹下：
      // 监听器已经按磁盘路径把图归好夹，再建一条平行层级会让同一张图在库里出现两处。
      const libRoot = String(getActiveLibrary()?.root_path || '').trim();
      let rootSegs = null;
      if (libRoot) {
        const rel = path.relative(path.resolve(libRoot), path.resolve(root));
        if (!rel) rootSegs = [];
        else if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
          rootSegs = rel.split(path.sep).filter(Boolean);
        }
      }
      let baseParentId = parentFolderId;
      if (rootSegs) {
        baseParentId = null;
        for (const seg of rootSegs) {
          baseParentId = ensureFolderUnderParent(baseParentId, safeCodeName(seg) || seg);
        }
      }
      // 图库层级：库内磁盘层级（或选中的文件夹）/ 日期文件夹 /（可选分类）/ 编码
      // root 本身就在库里且末级就是日期文件夹时，复用那一层，别再套同名一层
      const rootLastSeg = rootSegs?.length
        ? safeCodeName(rootSegs[rootSegs.length - 1]) || rootSegs[rootSegs.length - 1]
        : '';
      const rootIsDateDir = !!rootLastSeg && rootLastSeg.toLowerCase() === dateFolderName.toLowerCase();
      const dateFolderId = rootIsDateDir ? baseParentId : ensureFolderUnderParent(baseParentId, dateFolderName);

      const results = [];
      let importedTotal = 0;
      let importSkippedTotal = 0;
      // 同上：代数只取一次，中途切库就整批失败，不能把记录写进另一个库
      const generation = getLibraryGeneration();

      // 进度推送：前端按 importId 收「入库 1234/5678」。几千张时不推的话，
      // 界面会长时间停在「正在登记到图库…」，用户只能以为卡死了。
      const importId = String(req.body?.importId || '').slice(0, 64);
      trackLong(importId, res);
      let lastEmit = 0;
      const emitProgress = (done, total) => {
        if (!importId) return;
        const now = Date.now();
        if (now - lastEmit < 400 && done < total) return;
        lastEmit = now;
        try {
          sseBroadcast('barcode-import', { importId, done, total });
        } catch {
          /* 推送失败不影响入库 */
        }
      };

      // 第一步：校验 + 建图库层级 + 列文件（纯读目录，很快）
      const jobs = [];
      for (const g of input) {
        const code = safeCodeName(g?.code);
        const folderInput = String(g?.folder || '');
        if (!code) {
          results.push({
            code: '',
            folder: folderInput,
            imported: 0,
            importSkipped: 0,
            importErrors: [{ file: '', error: '编码为空，已跳过该组' }],
            libraryFolderId: null,
          });
          jobs.push(null);
          continue;
        }

        let folder;
        try {
          folder = assertFolder(folderInput);
        } catch (err) {
          results.push({
            code,
            folder: folderInput,
            imported: 0,
            importSkipped: 0,
            importErrors: [{ file: '', error: err instanceof Error ? err.message : String(err) }],
            libraryFolderId: null,
          });
          jobs.push(null);
          continue;
        }
        // 只允许入库「输出根目录/日期」下面的文件夹，避免误把源图登记进库
        if (!isInside(dateDir, folder) || folder === dateDir) {
          results.push({
            code,
            folder,
            imported: 0,
            importSkipped: 0,
            importErrors: [{ file: '', error: '文件夹不在「输出根目录/日期」下' }],
            libraryFolderId: null,
          });
          jobs.push(null);
          continue;
        }

        const job = {
          index: results.length,
          folder,
          code,
          names: [],
          importErrors: [],
          libraryFolderId: null,
          imported: 0,
          importSkipped: 0,
        };
        results.push(null); // 占位，保持与入参同序
        jobs.push(job);
        try {
          job.names = await listImageFilesDeep(folder);
        } catch (err) {
          job.importErrors.push({ file: '', error: err instanceof Error ? err.message : String(err) });
          continue;
        }
        if (!job.names.length) {
          job.importErrors.push({ file: '', error: '文件夹里没有图片' });
          continue;
        }
        const folderName = path.basename(folder);
        // 已选文件夹可能多级嵌套：分类/日期/编码 逐级落位，别把中间层拍平。
        // 分类段与建夹路径同一套清洗规则（apply 里也是逐段 safeCodeName）。
        const sub = String(g.subfolder || '')
          .split(/[\\/]+/)
          .map(safeCodeName)
          .filter(Boolean)
          .join('/');
        const target = barcodeLibraryTarget(dateFolderId, {
          sub,
          folderName,
          productName: g.productName,
          operator: g.operator,
          code: g.code,
          mainSku: g.mainSku,
        });
        job.libraryFolderId = target.libraryFolderId;
        job.tags = target.tags;
      }

      // 第二步：真正入库。单张要做一次整图解码 + 缩略图编码，串行跑几千张要十几分钟；
      // 并发 4 让 IO 与编码重叠，同时不至于把内存和 CPU 抢爆。
      const tasks = [];
      for (const job of jobs) {
        if (!job || !job.names.length) continue;
        for (const name of job.names) tasks.push({ job, name });
      }
      let done = 0;
      emitProgress(0, tasks.length);
      // 入库单张要整图解码 + 缩略图 + 主色，按核数把并发从 4 提到最多 8 路
      let switchedLibrary = false;
      await mapLimit(tasks, workerCount(3, 3, 8), async ({ job, name }) => {
        if (switchedLibrary) return;
        // 长任务中途切库：别把剩下几千张逐张报成「失败」，直接整批中止并明确告知
        if (getLibraryGeneration() !== generation) {
          switchedLibrary = true;
          return;
        }
        try {
          const r = await importImageToFolder(
            path.join(job.folder, name),
            job.libraryFolderId,
            job.tags,
            generation
          );
          if (r.ok) {
            if (r.duplicate) job.importSkipped++;
            else job.imported++;
          } else {
            job.importErrors.push({ file: name, error: r.error || '入库失败' });
          }
        } catch (err) {
          job.importErrors.push({ file: name, error: err instanceof Error ? err.message : String(err) });
        } finally {
          done++;
          emitProgress(done, tasks.length);
        }
      });
      if (switchedLibrary) {
        const msg = '入库中途切换了图库，本批已中止；已登记的图片保留在原图库，切回后可重新点入库（已存在的会跳过）';
        rememberLong(importId, { error: msg });
        return res.status(409).json({ error: msg, code: 'library_switched' });
      }

      for (const job of jobs) {
        if (!job) continue;
        // 单张失败按文件名排序：并发完成顺序不稳定，别让错误列表跟着乱跳
        job.importErrors.sort((a, b) => naturalCompare(a.file, b.file));
        importedTotal += job.imported;
        importSkippedTotal += job.importSkipped;
        results[job.index] = {
          code: job.code,
          folder: job.folder,
          imported: job.imported,
          importSkipped: job.importSkipped,
          importErrors: job.importErrors,
          libraryFolderId: job.libraryFolderId,
        };
      }
      emitProgress(tasks.length, tasks.length);

      const importPayload = {
        ok: true,
        dateDir,
        importedTotal,
        importSkippedTotal,
        results,
        // 实际落位的图库层级（库内时是磁盘相对层级，否则是选中的父文件夹 + 日期）
        insideLibrary: !!rootSegs,
        importPath: rootSegs
          ? rootIsDateDir
            ? rootSegs
            : rootSegs.concat(dateFolderName)
          : [dateFolderName],
      };
      rememberLong(importId, { result: importPayload });
      res.json(importPayload);
    })
  );

  /* 缩略图：源目录不在图库里，按绝对路径 + 相对文件名即时生成 */
  app.get(
    '/api/barcode/thumb',
    asyncRoute(async (req, res) => {
      const dir = String(req.query.dir || '').trim();
      const name = String(req.query.name || '').trim();
      if (!dir || !name) return res.status(400).json({ error: '缺少 dir 或 name 参数' });
      if (!path.isAbsolute(dir)) return res.status(400).json({ error: 'dir 必须是绝对路径' });

      let root;
      try {
        root = fs.realpathSync(dir);
      } catch {
        return res.status(404).json({ error: '目录不存在' });
      }
      if (name.includes('..') || path.isAbsolute(name)) {
        return res.status(400).json({ error: '文件名不合法' });
      }
      const abs = path.resolve(root, name);
      if (!isInside(root, abs)) return res.status(400).json({ error: '文件名不合法' });
      if (!PHOTO_EXTS.has(path.extname(abs).toLowerCase())) {
        return res.status(415).json({ error: '不支持的图片格式' });
      }

      // 双击看大图时前端会传 max（如 2400）；普通缩略图保持 240，避免浪费带宽
      const maxRaw = Number.parseInt(String(req.query.max || ''), 10);
      const max = Number.isFinite(maxRaw) ? Math.min(3000, Math.max(64, maxRaw)) : 240;

      let st;
      try {
        st = await fsp.stat(abs);
      } catch {
        return res.status(404).json({ error: '文件不存在' });
      }

      const quality = max > 480 ? 86 : 72;
      const cacheFile = previewCacheFile(abs, st, max, quality);
      res.set('Content-Type', 'image/jpeg');
      // 大图预览不缓存：服务端升级后不能继续拿旧的 240px 缓存
      res.set('Cache-Control', max > 480 ? 'private, no-store' : 'private, max-age=3600');

      // 命中的话就是一次读文件：精调的缩略图条有几十张图，
      // 全部走 sharp 解码会把 CPU 占满，大图永远排在队尾
      const hit = await readPreview(cacheFile);
      if (hit) return res.send(hit);

      try {
        const buf = await encodePreview(
          sharp(abs, { failOn: 'none' })
            .rotate()
            .resize(max, max, { fit: 'inside', withoutEnlargement: true }),
          'jpeg',
          quality
        ).toBuffer();
        void writePreview(cacheFile, buf);
        res.send(buf);
      } catch {
        res.status(404).json({ error: '无法生成预览' });
      }
    })
  );

  /*
   * 重读指定的条码照片：只跑解码 + OCR，不改任何文件。
   *
   * 核对页里偶尔有一组读歪了（少一位、没读到），以前只能整目录重扫一遍
   * —— 几百张又要等好几分钟。这里让用户选中那几张单独重读。
   */
  app.post(
    '/api/barcode/redecode',
    asyncRoute(async (req, res) => {
      const items = Array.isArray(req.body?.items) ? req.body.items : [];
      if (!items.length) return res.status(400).json({ error: '没有要重读的条码照片' });
      if (items.length > 50) return res.status(400).json({ error: '一次最多重读 50 张，请分批处理' });
      const lang = String(req.body?.lang || '');

      const out = [];
      for (const it of items) {
        const dir = String(it?.dir || '').trim();
        const file = String(it?.file || '').trim();
        if (!dir || !file) {
          out.push({ dir, file, ok: false, error: '缺少目录或文件名' });
          continue;
        }
        let abs;
        try {
          abs = fs.realpathSync(path.resolve(dir, file));
        } catch {
          out.push({ dir, file, ok: false, error: '文件不存在' });
          continue;
        }
        // 只允许读传进来的目录里的文件，别让接口变成任意路径读取器
        if (!isInside(dir, abs)) {
          out.push({ dir, file, ok: false, error: '文件不在该目录内' });
          continue;
        }
        try {
          const parsed = await readLabelPhoto(abs, lang);
          out.push({
            dir,
            file,
            ok: true,
            code: String(parsed?.code || ''),
            candidates: Array.isArray(parsed?.candidates) ? parsed.candidates : [],
            rawText: String(parsed?.rawText || ''),
            barcodeText: String(parsed?.barcodeText || ''),
            codeSource: String(parsed?.codeSource || ''),
          });
        } catch (err) {
          out.push({ dir, file, ok: false, error: err?.message || '重读失败' });
        }
      }
      res.json({ items: out });
    })
  );

  /*
   * 把条码照片移出源目录（data/barcode-trash）。
   *
   * 建好产品文件夹后，这张只用来读编码的照片就没用了；直接删太狠，
   * 先挪到单独目录存着，误删还能捞回来。
   * 不用 storage/trash：那个目录由图库回收站按数据库记录管理，
   * 塞一张没登记的图进去会让两边的清空逻辑对不上。
   */
  app.post(
    '/api/barcode/trash-file',
    asyncRoute(async (req, res) => {
      const dir = String(req.body?.dir || '').trim();
      const file = String(req.body?.file || '').trim();
      if (!dir || !file) return res.status(400).json({ error: '缺少目录或文件名' });
      let abs;
      try {
        abs = fs.realpathSync(path.resolve(dir, file));
      } catch {
        return res.status(404).json({ error: '文件不存在' });
      }
      if (!isInside(dir, abs)) return res.status(400).json({ error: '文件不在该目录内' });

      const destDir = path.join(DATA_DIR, 'barcode-trash');
      await fsp.mkdir(destDir, { recursive: true });
      const dest = path.join(destDir, `${Date.now()}-${path.basename(abs)}`);
      try {
        await fsp.rename(abs, dest);
      } catch {
        // 跨盘符 rename 会失败：复制后删源
        await fsp.copyFile(abs, dest);
        await fsp.unlink(abs);
      }
      res.json({ ok: true, movedTo: dest });
    })
  );
}
