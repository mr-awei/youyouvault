// @ts-check
/**
 * 裁剪 = 只改长宽像素，不动画质。
 *
 * 以前每条裁剪链路各写一套 sharp 管线，编码质量各不相同（有的根本没写编码参数，
 * 落到 sharp 默认的 JPEG 80），用户看到的后果是：
 *   DSC08524.JPG 6000×4000 / 8.21MB → 裁成 4000×4000 只剩 733KB，
 *   DPI 从 350 掉成 96、相机信息整段丢失 —— 裁一刀等于重新压了一次图。
 *
 * 现在的策略（按优先级）：
 *   1. JPEG + 裁切框落在 iMCU(16px) 网格上 + 无旋转/无重采样
 *      → jpegtran -crop -perfect：DCT 系数级裁剪，像素零损失，EXIF/DPI 原样保留，
 *        文件大小只随像素数量等比下降；
 *   2. 其余情况（任意像素框 / 翻转方向 / 需要重采样）
 *      → sharp 重编码，但用最高质量档（JPEG q100 + 4:4:4 无色度抽样），
 *        并 withMetadata() 把 EXIF、DPI、ICC 一并带走，肉眼看不出差别；
 *   3. PNG 走无损，WebP/AVIF/TIFF 走各自的无损/最高档。
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import jpegtranPkg from 'jpegtran-bin';
import sharp from 'sharp';

const jpegtran = typeof jpegtranPkg === 'string' ? jpegtranPkg : jpegtranPkg.default;

/** iMCU 边长：4:2:0 是 16，其余抽样方式也都整除 16，所以 16 对齐对所有 JPEG 都安全 */
const MCU = 16;

/** 按格式给最高质量档编码（裁剪专用：宁可文件大一点，也不许掉画质、不许丢 DPI/EXIF） */
export function encodeCrop(pipeline, format) {
  // withMetadata：EXIF / DPI / ICC 原样写回（rotate() 之后方向标记会被置为 1，不会二次旋转）
  const p = pipeline.withMetadata();
  if (format === 'png') return p.png({ compressionLevel: 9 }).toBuffer({ resolveWithObject: true });
  if (format === 'webp') return p.webp({ quality: 100, smartSubsample: false }).toBuffer({ resolveWithObject: true });
  if (format === 'avif') return p.avif({ quality: 90 }).toBuffer({ resolveWithObject: true });
  if (format === 'tiff') return p.tiff({ quality: 100 }).toBuffer({ resolveWithObject: true });
  // 4:4:4 = 不做色度抽样；q100 = 量化表全 1。这一档的像素误差在 1 以内，相当于「视觉无损」。
  // 不用 mozjpeg：它在这一档要多花 20 倍时间（16MP 5.2s → 0.27s）却几乎不省体积。
  return p.jpeg({ quality: 100, chromaSubsampling: '4:4:4' }).toBuffer({ resolveWithObject: true });
}

function runJpegtran(args) {
  return new Promise((resolve, reject) => {
    execFile(
      jpegtran,
      args,
      { windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (err, _stdout, stderr) => {
        if (err) reject(new Error(String(stderr || err.message || 'jpegtran 执行失败').trim()));
        else resolve(true);
      }
    );
  });
}

/** 裁切框清洗：夹到图内、至少 1px、整数 */
function normalizeRect(rect, W, H) {
  const left = Math.max(0, Math.min(W - 1, Math.round(Number(rect?.left) || 0)));
  const top = Math.max(0, Math.min(H - 1, Math.round(Number(rect?.top) || 0)));
  const width = Math.max(1, Math.min(W - left, Math.round(Number(rect?.width) || W)));
  const height = Math.max(1, Math.min(H - top, Math.round(Number(rect?.height) || H)));
  return { left, top, width, height };
}

const alignedForMcu = (r) =>
  r.left % MCU === 0 && r.top % MCU === 0 && r.width % MCU === 0 && r.height % MCU === 0;

/** 小于这个边长的图不做对齐吸附：15px 在 200px 的图上就是 7%，肉眼看得出来 */
const SNAP_MIN_SIDE = 256;

/**
 * 把「按规则算出来的」裁切框吸附到 16px 网格（最多挪/缩 15px），
 * 这样 1:1 居中、4:3 这类程序自己定的框也能走 jpegtran 无损裁剪，
 * 不必为了对齐去重编码 —— 既不掉画质，体积也不会反常变大。
 *
 * 只给规则框用：用户在界面上手拖的框一律原样执行（所见即所得）。
 * @param {{left:number,top:number,width:number,height:number}} rect
 * @param {number} W 摆正后的宽
 * @param {number} H 摆正后的高
 * @param {string} [format] 原图格式；只有 JPEG 有 16px 的 DCT 网格，
 *   PNG/WebP 之类的吸附换不来无损裁剪，只会白丢几像素，所以直接不吸附。
 */
export function snapRectToMcu(rect, W, H, format = 'jpeg') {
  if (format !== 'jpeg') return rect;
  if (W < SNAP_MIN_SIDE || H < SNAP_MIN_SIDE) return rect;
  const floor16 = (v) => Math.floor(v / MCU) * MCU;
  const width = floor16(Math.min(rect.width, W));
  const height = floor16(Math.min(rect.height, H));
  if (width < MCU || height < MCU) return rect;
  // 在原来的框里居中吸附，避免裁切结果整块往左上偏
  const left = Math.max(0, Math.min(floor16(rect.left + (rect.width - width) / 2), floor16(W - width)));
  const top = Math.max(0, Math.min(floor16(rect.top + (rect.height - height) / 2), floor16(H - height)));
  return { left, top, width, height };
}

/**
 * 无损（DCT 级）裁剪：只有「JPEG + 方向正常 + 16px 对齐」才可能，其余返回 null。
 * 结果会再验一次尺寸，jpegtran 版本差异导致的不完美输出一律作废、交回重编码兜底。
 */
async function tryLosslessJpeg(srcPath, rect, meta) {
  if (meta.format !== 'jpeg') return null;
  if (Number(meta.pages || 1) > 1) return null; // 多页 JPEG（MPO）不裁，避免只留下第一页
  const orientation = Number(meta.orientation || 1);
  if (orientation >= 2 && orientation <= 8) return null; // 有方向标记：坐标系不是原图像素，交给重编码
  if (!alignedForMcu(rect)) return null;
  if (!fs.existsSync(jpegtran)) return null;

  const tmp = path.join(os.tmpdir(), `tuku-crop-${process.pid}-${Date.now()}.jpg`);
  try {
    await runJpegtran([
      '-crop',
      `${rect.width}x${rect.height}+${rect.left}+${rect.top}`,
      '-copy',
      'all', // EXIF / DPI / ICC / 注释全部原样带走
      '-perfect', // 只要不是精确对齐就报错，绝不悄悄挪动裁剪框
      '-outfile',
      tmp,
      srcPath,
    ]);
    const out = await sharp(tmp, { failOn: 'none' }).metadata();
    if (Number(out.width) !== rect.width || Number(out.height) !== rect.height) return null;
    const data = await fsp.readFile(tmp);
    if (!data.length) return null;
    return { data, width: rect.width, height: rect.height, format: 'jpeg', lossless: true };
  } catch {
    return null; // 对齐失败 / 二进制不可用 / 图片格式怪异 → 交给 q100 兜底
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

/**
 * 裁剪一张图，返回编码后的数据。
 * @param {string} srcPath 原图绝对路径
 * @param {{left:number,top:number,width:number,height:number}} rect 像素框（已按显示方向摆正）
 * @param {{format?:string}} [opts] format 缺省按原图格式
 * @returns {Promise<{data:Buffer,width:number,height:number,format:string,lossless:boolean}>}
 */
export async function cropImageData(srcPath, rect, opts = {}) {
  // WebP 例外：libwebp 的解码器会把源文件映射住，读一次之后这个进程既不能改名也不能删除它
  // —— 原地裁剪就成了「永远 EPERM」。这类格式先读进 Buffer，后面一律不再碰路径。
  // 其它格式（JPEG/PNG/AVIF…）读一下就放开，继续走路径，省掉一次整车读。
  const holdPath = String(path.extname(srcPath)).toLowerCase() === '.webp';
  const input = holdPath ? await fsp.readFile(srcPath) : srcPath;
  const meta = await sharp(input, { failOn: 'none' }).metadata();
  const rawW = Number(meta.width || 0);
  const rawH = Number(meta.height || 0);
  if (!rawW || !rawH) throw new Error('无法读取图片尺寸');
  // 传进来的框是「显示方向」的坐标：orientation 5~8 会把宽高对调，
  // 判断越界/整图必须用摆正后的尺寸，否则竖拍图会被从右边/下边截掉一段。
  const swapped = Number(meta.orientation || 1) >= 5 && Number(meta.orientation || 1) <= 8;
  const W = swapped ? rawH : rawW;
  const H = swapped ? rawW : rawH;
  const format = String(opts.format || meta.format || 'jpeg');
  const r = normalizeRect(rect, W, H);
  // 框等于整图：不裁（避免无意义重编码）
  if (r.left === 0 && r.top === 0 && r.width === W && r.height === H) {
    const data = await fsp.readFile(srcPath);
    return { data, width: W, height: H, format, lossless: true };
  }

  const lossless = await tryLosslessJpeg(srcPath, r, meta);
  if (lossless) return lossless;

  // 重编码一律从内存里的那份数据出发（WebP 已在上面读成 Buffer）：
  // 不再让解码器碰源文件，写回时才能正常改名覆盖。
  const pipeline = sharp(input, { failOn: 'none' }).rotate().extract(r);
  const { data, info } = await encodeCrop(pipeline, format);
  return { data, width: info.width, height: info.height, format, lossless: false };
}

/**
 * 原地裁剪（先写同目录临时文件再替换，避免裁一半留下坏图）。
 * @param {string} srcPath
 * @param {{left:number,top:number,width:number,height:number}} rect
 * @param {{format?:string, tag?:string, replace?:(tmp:string,target:string)=>Promise<void>}} [opts]
 * @returns {Promise<{width:number,height:number,lossless:boolean}>}
 */
export async function cropFileInPlace(srcPath, rect, opts = {}) {
  const out = await cropImageData(srcPath, rect, opts);
  const ext = path.extname(srcPath) || '.jpg';
  const tmp = path.join(
    path.dirname(srcPath),
    `.crop-${Date.now()}-${opts.tag ?? 0}${ext}`
  );
  try {
    await fsp.writeFile(tmp, out.data);
    if (opts.replace) await opts.replace(tmp, srcPath);
    else await fsp.rename(tmp, srcPath);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  return { width: out.width, height: out.height, lossless: out.lossless };
}