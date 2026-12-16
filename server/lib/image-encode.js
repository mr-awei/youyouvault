// @ts-check
/**
 * 全库唯一的图片编码出口。
 *
 * 全部图片只有两种用途，各一套实现，禁止再来第三套：
 *   - 成品：写回原文件、导出、合成（encodeBest / encodeForExport）
 *   - 预览：缩略图、派生缓存（encodePreview）
 *
 * 成品档的硬要求：不降画质、不丢 DPI/EXIF。
 *   像素质量：JPEG q100 + 4:4:4（量化表全 1，误差 ≤1）、PNG 无损、WebP q100、
 *            AVIF q90、TIFF q100。不用 mozjpeg：这一档它慢 20 倍却几乎不省体积。
 *   元数据：EXIF / ICC 从源字节整段搬运（copyJpegMeta），DPI 走 withMetadata，
 *          方向一律归 1（像素已摆正，留旧 orientation 会被别的软件二次旋转）。
 *
 * 为什么不靠 sharp 的 withMetadata 扛 EXIF：raw 重建的管线（裁剪、调色、擦除、
 * 超分）根本没有输入元数据，withMetadata 无事可做 —— 那正是"裁剪完 DPI 变 96、
 * 相机信息全丢"的根因。搬运段是按字节复制，跟画幅变没变无关，一条路通吃。
 */

import fsp from 'node:fs/promises';

/** 扩展名 → sharp 编码器名。全库只有这一张对照表。 */
const EXT_FORMAT = {
  jpg: 'jpeg',
  jpeg: 'jpeg',
  jpe: 'jpeg',
  png: 'png',
  webp: 'webp',
  avif: 'avif',
  tif: 'tiff',
  tiff: 'tiff',
  heic: 'heif',
  heif: 'heif',
  gif: 'gif',
};

/** @param {string} ext 带不带点都行 */
export function formatOfExt(ext) {
  return EXT_FORMAT[String(ext || '').replace(/^\./, '').toLowerCase()] || '';
}

/** @param {string} p 路径或文件名 */
export function formatOfPath(p) {
  const m = /\.([a-z0-9]+)$/i.exec(String(p || ''));
  return m ? formatOfExt(m[1]) : '';
}

/* ---------------- 元数据搬运（只对 JPEG 有意义） ---------------- */

const isAppSegment = (marker) => marker >= 0xe0 && marker <= 0xef;

/**
 * 把源 JPEG 的 EXIF / ICC 段整段搬进目标 JPEG。
 * 目标里原有的同类段先删掉，避免出现两套 EXIF（解码器只认第一套，可能刚好是旧的）。
 * @param {Buffer} src 源图字节（通常是原图）
 * @param {Buffer} dst 新编码出来的字节
 * @param {number} orientation 写回的方向值，默认 1（像素已摆正）
 * @returns {Buffer}
 */
export function copyJpegMeta(src, dst, orientation = 1) {
  if (!Buffer.isBuffer(src) || !Buffer.isBuffer(dst)) return dst;
  const srcMeta = readMetaSegments(src);
  if (!srcMeta.exif && !srcMeta.icc) return dst;
  const keepExif = patchOrientation(srcMeta.exif, orientation);
  const dstMeta = readMetaSegments(dst);
  /** @type {Buffer[]} */
  const parts = [Buffer.from([0xff, 0xd8])]; // SOI
  if (keepExif) parts.push(keepExif);
  if (srcMeta.icc) parts.push(srcMeta.icc);
  parts.push(...dstMeta.rest);
  return Buffer.concat(parts);
}

/**
 * 拆出 JPEG 的头部段：第一个 SOS 之前的全部段。
 * @param {Buffer} buf
 */
function readMetaSegments(buf) {
  /** @type {Buffer[]} */
  const rest = [];
  /** @type {Buffer|null} */
  let exif = null;
  /** @type {Buffer|null} */
  let icc = null;
  let i = 2; // 跳过 SOI
  let bodyStart = buf.length;
  while (i + 3 < buf.length) {
    if (buf[i] !== 0xff) break;
    const marker = buf[i + 1];
    if (marker === 0xda || marker === 0xd9) {
      bodyStart = i;
      break;
    }
    if (marker === 0xff) {
      i += 1; // 填充字节
      continue;
    }
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd8) || marker === 0x01) {
      i += 2; // 无长度的独立标记
      continue;
    }
    const len = buf.readUInt16BE(i + 2);
    const end = i + 2 + len;
    if (len < 2 || end > buf.length) break;
    const seg = buf.subarray(i, end);
    if (marker === 0xe1 && isExifSegment(seg)) exif = seg;
    else if (marker === 0xe2 && isIccSegment(seg)) icc = seg;
    else if (!isAppSegment(marker)) rest.push(seg); // 丢掉目标里已有的 APP1/APP2（会被源替换）
    i = end;
  }
  // SOS 之后的压缩数据原样保留
  rest.push(buf.subarray(bodyStart));
  return { exif, icc, rest };
}

function isExifSegment(seg) {
  return seg.length > 10 && seg.toString('latin1', 4, 8) === 'Exif';
}

function isIccSegment(seg) {
  return seg.length > 16 && seg.toString('latin1', 4, 15) === 'ICC_PROFILE';
}

/**
 * 把 EXIF 里的 Orientation(0x0112) 改成目标值。
 * 找不到 IFD0 或该 tag 就原样返回，绝不让元数据搬运影响图片本身。
 * @param {Buffer|null} seg APP1 段
 * @param {number} value
 */
function patchOrientation(seg, value) {
  if (!seg) return null;
  const out = Buffer.from(seg);
  const tiff = out.indexOf('Exif\0\0', 0, 'latin1');
  if (tiff < 0) return out;
  const base = tiff + 6;
  const little = out.toString('latin1', base, base + 2) === 'II';
  try {
    const u16 = (o) => (little ? out.readUInt16LE(o) : out.readUInt16BE(o));
    const u32 = (o) => (little ? out.readUInt32LE(o) : out.readUInt32BE(o));
    const ifd0 = base + u32(base + 4);
    const count = u16(ifd0);
    for (let k = 0; k < count; k += 1) {
      const entry = ifd0 + 2 + k * 12;
      if (entry + 12 > out.length) break;
      if (u16(entry) !== 0x0112) continue;
      if (little) out.writeUInt16LE(value, entry + 8);
      else out.writeUInt16BE(value, entry + 8);
      out.writeUInt16LE(0, entry + 10); // SHORT 占 2 字节，值域后两字节清零
      break;
    }
  } catch {
    /* 结构怪异的 EXIF 只跳过补丁，段本身照样搬 */
  }
  return out;
}

/* ---------------- 编码器 ---------------- */

/**
 * 挂上唯一一套"最高质量"编码参数。
 * @param {import('sharp').Sharp} pipeline
 * @param {string} format
 */
function withBestEncoder(pipeline, format) {
  if (format === 'png') return pipeline.png({ compressionLevel: 9 });
  if (format === 'webp') return pipeline.webp({ quality: 100, smartSubsample: false, effort: 6 });
  if (format === 'avif') return pipeline.avif({ quality: 90 });
  if (format === 'tiff') return pipeline.tiff({ quality: 100 });
  if (format === 'heif') return pipeline.heif({ quality: 100 });
  return pipeline.jpeg({ quality: 100, chromaSubsampling: '4:4:4' });
}

/**
 * 成品编码：写回原文件、合成、烘焙一律走这里。
 * @param {import('sharp').Sharp} pipeline 已套好像素操作（旋转 / 裁剪 / 调色…）
 * @param {string} format 目标格式（'jpeg'|'png'|'webp'|'avif'|'tiff'…）
 * @param {{density?:number, exifFrom?:Buffer}} [opts]
 *   density：DPI，缺省时沿用管线输入的元数据；raw 重建的管线必须显式给。
 *   exifFrom：源图字节，用来整段搬运 EXIF / ICC。
 * @returns {Promise<{data:Buffer, info:import('sharp').OutputInfo}>}
 */
export async function encodeBest(pipeline, format, opts = {}) {
  const meta = opts.density ? { density: Math.round(opts.density), orientation: 1 } : { orientation: 1 };
  const { data, info } = await withBestEncoder(pipeline.withMetadata(meta), format).toBuffer({
    resolveWithObject: true,
  });
  if (format !== 'jpeg' || !opts.exifFrom) return { data, info };
  return { data: copyJpegMeta(opts.exifFrom, data, 1), info };
}

/**
 * 预览编码：缩略图、派生缓存等"反正要缩小"的场合。
 * 这些图从不当成品用，所以有损档反而是对的（体积小、解码快），
 * 但全库也只允许有这一处有损参数。
 * @param {import('sharp').Sharp} pipeline
 * @param {string} [format]
 * @param {number} [quality] 82 是"缩略图上肉眼看不出"的常用档
 */
export function encodePreview(pipeline, format = 'jpeg', quality = 82) {
  if (format === 'png') return pipeline.png({ compressionLevel: 6 });
  if (format === 'webp') return pipeline.webp({ quality });
  if (format === 'avif') return pipeline.avif({ quality });
  return pipeline.jpeg({ quality, mozjpeg: true, progressive: true });
}

/**
 * 导出转码：质量由用户在导出面板里选（默认最高档），一律保 EXIF/DPI。
 * @param {import('sharp').Sharp} pipeline
 * @param {string} format
 * @param {{quality?:number, exifFrom?:Buffer, density?:number}} [opts]
 */
export async function encodeForExport(pipeline, format, opts = {}) {
  const q = Math.min(100, Math.max(40, Math.round(Number(opts.quality) || 100)));
  // 导出管线的调用方都先 .rotate() 摆正了像素：方向必须归 1，
  // 否则带 Orientation=6/8 的原图导出后会被看图软件按旧标记再转 90°。
  const meta = {
    orientation: 1,
    ...(opts.density ? { density: Math.round(opts.density) } : {}),
  };
  let p = pipeline.withMetadata(meta);
  if (format === 'png') p = p.png({ compressionLevel: 9 });
  else if (format === 'webp') p = p.webp({ quality: q });
  else if (format === 'avif') p = p.avif({ quality: Math.min(90, q) });
  else if (format === 'tiff') p = p.tiff({ quality: q });
  else p = p.jpeg({ quality: q, chromaSubsampling: q >= 95 ? '4:4:4' : '4:2:0' });
  const { data, info } = await p.toBuffer({ resolveWithObject: true });
  if (format !== 'jpeg' || !opts.exifFrom) return { data, info };
  return { data: copyJpegMeta(opts.exifFrom, data), info };
}

/** 读源字节（元数据搬运要用）；读失败就当没有源，不影响出图 */
export async function readSource(src) {
  if (Buffer.isBuffer(src)) return src;
  if (!src) return null;
  try {
    return await fsp.readFile(String(src));
  } catch {
    return null;
  }
}
