// @ts-check
/**
 * 内置 AI 超分（Real-ESRGAN / ONNX）：真正重建细节，而不是把像素插值撑大。
 *
 * 为什么要有这一层：
 * 项目原来的默认模型 sharp-standard 只是 lanczos3 resize + 很轻的 unsharp mask，
 * 放大后「糊还是糊」。GitHub 上经过实战检验的通用照片方案是 Real-ESRGAN
 * （xinntao/Real-ESRGAN，BSD-3-Clause）：RRDBNet / SRVGGNetCompact 在合成退化
 * 数据上训练，能补出纹理与边缘，而不只是放大像素。
 *
 * 这里按官方推理脚本的关键做法落地：
 *  1. 分块推理（tile）+ 超过感受野的 overlap padding，只写回核心，消除接缝；
 *  2. 4× 网络输出按倍数做盒式降采样得到 2× 结果，避免先生成整张 4× 图再缩；
 *  3. 推理完成后再做「亮度通道自适应锐化 + 大半径局部对比」，只动 Y 不动色度，
 *     避免 RGB 通道各自 unsharp 造成偏色，也用阈值防止放大噪点。
 *
 * 模型文件不随安装包分发：首次使用按 sha256 校验后下载到 MODEL_CACHE_DIR，
 * 之后离线可用。失败会抛错让调用方回退，绝不假装「增强成功」。
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { MODEL_CACHE_DIR } from '../config.js';
import { downloadModelFile, verifyModelFileDetailed } from '../model-fetch.js';
import { createOrtSession, FORM } from './onnx-device.js';

/**
 * 模型清单。哈希来自 HuggingFace 文件树 LFS oid / 多次 resolve 下载实测，
 * 与 server/model-pins.json 中的可信清单一致（pinKey 用「仓库/文件」避免串号）。
 */
export const SR_ONNX_MODELS = Object.freeze([
  {
    id: 'realesrgan-x4',
    label: '照片细节重建（Real-ESRGAN 4×）',
    desc: 'RRDBNet 重建纹理与边缘，细节最丰富；首次使用自动下载约 34MB 模型',
    file: 'realesrgan_x4plus_w16.onnx',
    repoPath: 'realesrgan_x4plus_w16.onnx',
    pinKey: 'openpixels-app/browser-models/realesrgan_x4plus_w16.onnx',
    bytes: 33_724_311,
    sha256: '29fbb9bc95708f9f63966804a389be77fe060dbdda882402bd1592a10908d364',
    /** x4plus 是 RRDBNet（23 个 RRDB），感受野远大于 compact 模型，padding 给足 */
    pad: 32,
    /** GPU 上 256、CPU 上 128，避免单块内存爆掉 */
    tileGpu: 256,
    tileCpu: 128,
  },
  {
    id: 'realesrgan-fast',
    label: '快速细节重建（Real-ESRGAN v3）',
    desc: 'SRVGGNetCompact 轻量模型，CPU 也能在可接受时间内补细节；首次自动下载约 5MB',
    file: 'realesr_general_x4v3.onnx',
    repoPath: 'realesr_general_x4v3.onnx',
    pinKey: 'openpixels-app/browser-models/realesr_general_x4v3.onnx',
    bytes: 4_866_422,
    sha256: '0e121299bf9b23a764d3f9e2120d0d0727d5ac5032e03a46cb78d28bcc7c6872',
    pad: 24,
    tileGpu: 256,
    tileCpu: 160,
  },
  {
    id: 'realesrgan-anime',
    label: '动漫线条重建（Real-ESRGAN anime 6B 4×）',
    desc: '二次元专用 6B 网络：线条干净、平涂不被纹理化，照片模型在插画上会「涂抹」；首次自动下载约 9MB',
    file: 'realesrgan_x4plus_anime_6b_w16.onnx',
    repoPath: 'realesrgan_x4plus_anime_6b_w16.onnx',
    pinKey: 'openpixels-app/browser-models/realesrgan_x4plus_anime_6b_w16.onnx',
    bytes: 9_023_048,
    sha256: '26e4edb17ecd25676f58ffca1af3352cbd928bd4bc2eaec1461b7b72be0a2c41',
    /** anime6B 是紧凑 RRDBNet，感受野比 x4plus 小，padding 给 16 就够 */
    pad: 16,
    tileGpu: 256,
    tileCpu: 192,
  },
]);

const MODEL_DIR = path.join(MODEL_CACHE_DIR, 'realesrgan-onnx');

/** 内置模型 id 与 ONNX 模型定义的映射 */
export function srOnnxModelOf(modelId) {
  const raw = String(modelId || '');
  const id = raw.startsWith('onnxsr:') ? raw.slice(7) : raw;
  return SR_ONNX_MODELS.find((m) => m.id === id) || null;
}

export function isOnnxSrModel(modelId) {
  return !!srOnnxModelOf(modelId);
}

function modelPath(def) {
  return path.join(MODEL_DIR, def.file);
}

/** 模型是否已可用（体积 + 哈希可信） */
export async function srOnnxStatus() {
  return Promise.all(
    SR_ONNX_MODELS.map(async (m) => {
      const file = modelPath(m);
      const check = await verifyModelFileDetailed(file, { minBytes: Math.floor(m.bytes * 0.9), sha256: m.sha256 });
      return {
        id: m.id,
        label: m.label,
        desc: m.desc,
        downloaded: check.ok,
        verified: check.verified,
        bytes: m.bytes,
        path: check.ok ? file : '',
      };
    })
  );
}

/** 镜像顺序：国内镜像优先（实测可达），HuggingFace 官方兜底 */
function mirrors() {
  return [
    'https://hf-mirror.com/openpixels-app/browser-models/resolve/main/',
    'https://huggingface.co/openpixels-app/browser-models/resolve/main/',
  ];
}

/** 确保模型在本地；已存在且可信则直接返回路径 */
export async function ensureSrOnnxModel(modelId, onProgress, signal) {
  const def = srOnnxModelOf(modelId);
  if (!def) throw new Error('未知的 ONNX 超分模型');
  const dest = modelPath(def);
  const check = await verifyModelFileDetailed(dest, { minBytes: Math.floor(def.bytes * 0.9), sha256: def.sha256 });
  if (check.ok) return { path: dest, def, downloaded: false };

  await fsp.mkdir(MODEL_DIR, { recursive: true });
  await downloadModelFile({
    mirrors: mirrors(),
    repoPath: def.repoPath,
    pinKey: def.pinKey,
    dest,
    minBytes: Math.floor(def.bytes * 0.9),
    maxBytes: Math.floor(def.bytes * 1.1),
    sha256: def.sha256,
    onProgress: (p) => onProgress?.(p * 0.15, { phase: 'download', indeterminate: false }),
    signal,
    allowPrivate: false,
  });
  return { path: dest, def, downloaded: true };
}

/** 会话缓存：同一轮增强里多张图复用，避免反复加载 34MB 权重 */
const sessions = new Map();

async function getSession(file, def) {
  const cached = sessions.get(def.id);
  if (cached) return cached;
  // 顶层不 import：onnxruntime-node 的原生 DLL 链在缺 VC++ 的机器上会直接崩服务
  const ort = await import('onnxruntime-node');
  // 这几份权重都是 fp32：整图能落在显卡上，实测比 CPU 快一倍多
  const session = await createOrtSession(ort, file, `Real-ESRGAN ${def.id}`, { form: FORM.float });
  sessions.set(def.id, session);
  return session;
}

/** 释放会话（切库 / 卸载模型时调用） */
export async function releaseSrOnnxSessions() {
  for (const [id, s] of sessions) {
    try {
      await s.release?.();
    } catch {
      /* 释放失败不影响主流程 */
    }
    sessions.delete(id);
  }
}

/**
 * 把 RGB 像素转成 NCHW float32 [0,1]。
 * 这里不复制整张图的 float 版本 —— 只处理一个 tile，内存与 tile 大小同阶。
 */
function tileToTensor(src, x, y, w, h, iw) {
  const n = w * h;
  const data = new Float32Array(n * 3);
  for (let row = 0; row < h; row += 1) {
    let si = ((y + row) * iw + x) * 3;
    let di = row * w;
    for (let col = 0; col < w; col += 1) {
      const inv = 1 / 255;
      data[di] = src[si] * inv;
      data[di + n] = src[si + 1] * inv;
      data[di + n * 2] = src[si + 2] * inv;
      si += 3;
      di += 1;
    }
  }
  return data;
}

/**
 * 把一个 tile 的 4× 输出写进目标缓冲。
 * scale=4 直接拷；scale=2 把 4×4 块平均成 2×2（等价于低通抗锯齿下采样）。
 */
function writeTile(out, ow, outTile, tw4, th4, dx, dy, sx, sy, scale) {
  if (scale === 4) {
    for (let y = 0; y < th4; y += 1) {
      const srcRow = (sy + y) * tw4 * 3;
      const dstRow = (dy + y) * ow * 3;
      out.set(outTile.subarray(srcRow, srcRow + tw4 * 3), dstRow + dx * 3);
    }
    return;
  }
  // 2×：每个输出像素由 2×2 个 4× 像素平均（盒式低通，避免直接抽点产生锯齿）
  for (let y = 0; y < th4; y += 2) {
    for (let x = 0; x < tw4; x += 2) {
      const oi = ((dy + y / 2) * ow + dx + x / 2) * 3;
      for (let c = 0; c < 3; c += 1) {
        const a = ((y * tw4 + x) * 3) + c;
        const b = ((y * tw4 + x + 1) * 3) + c;
        const d = (((y + 1) * tw4 + x) * 3) + c;
        const e = (((y + 1) * tw4 + x + 1) * 3) + c;
        out[oi + c] = (outTile[a] + outTile[b] + outTile[d] + outTile[e]) / 4;
      }
    }
  }
}

/**
 * 亮度通道后处理：细半径 unsharp + 大半径 local contrast（clarity）。
 *
 * 直接对 RGB 三通道 sharpen 会改变色相（尤其皮肤/天空），因此只在 Y 上做，
 * Cb/Cr 原样保留。阈值让平坦区域和噪点不被放大，只强化真正有结构的边缘。
 */
export async function finishDetail(raw, width, height, opts = {}) {
  const { fineSigma = 1.1, fineAmount = 0.38, fineThreshold = 2.5, claritySigma = 9, clarityAmount = 0.16, clarityThreshold = 4 } = opts;
  const n = width * height;
  const y = new Uint8Array(n);
  const cb = new Uint8Array(n);
  const cr = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    const r = raw[i * 3];
    const g = raw[i * 3 + 1];
    const b = raw[i * 3 + 2];
    // BT.601，整数近似，速度足够且不会引入浮点累积误差
    y[i] = (77 * r + 150 * g + 29 * b + 128) >> 8;
    cb[i] = ((-43 * r - 85 * g + 128 * b + 128) >> 8) + 128;
    cr[i] = ((128 * r - 107 * g - 21 * b + 128) >> 8) + 128;
  }

  const blurPlane = async (plane, sigma) =>
    sharp(Buffer.from(plane), { raw: { width, height, channels: 1 } }).blur(sigma).raw().toBuffer();

  const fine = await blurPlane(y, fineSigma);
  const clarity = await blurPlane(y, claritySigma);
  for (let i = 0; i < n; i += 1) {
    const yy = y[i];
    const hi = yy - fine[i];
    const lo = yy - clarity[i];
    const add =
      (Math.abs(hi) > fineThreshold ? hi * fineAmount : 0) +
      (Math.abs(lo) > clarityThreshold ? lo * clarityAmount : 0);
    const ny = Math.max(0, Math.min(255, Math.round(yy + add)));
    // YCbCr → RGB
    const c = ny - 128;
    const d = cb[i] - 128;
    const e = cr[i] - 128;
    raw[i * 3] = Math.max(0, Math.min(255, ny + ((359 * e + 128) >> 8)));
    raw[i * 3 + 1] = Math.max(0, Math.min(255, ny - ((88 * d + 183 * e + 128) >> 8)));
    raw[i * 3 + 2] = Math.max(0, Math.min(255, ny + ((454 * d + 128) >> 8)));
    void c;
  }
  return raw;
}

/**
 * 运行一次 4× 超分并缩到 scale（2 或 4）。
 * @param {{modelId:string, inputPath:string, outputPath:string, scale:2|4, onProgress?:Function, signal?:AbortSignal, finish?:boolean, detail?:number}} opts
 * @returns {Promise<{width:number,height:number}>}
 */
export async function runSrOnnx({ modelId, inputPath, outputPath, scale = 4, onProgress, signal, finish = true, detail = 1 }) {
  const { path: file, def } = await ensureSrOnnxModel(modelId, onProgress, signal);
  const session = await getSession(file, def);

  const src = await sharp(inputPath, { failOn: 'none' })
    .rotate()
    .removeAlpha()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
  const iw = src.info.width;
  const ih = src.info.height;
  const outW = Math.round(iw * scale);
  const outH = Math.round(ih * scale);
  const out = Buffer.alloc(outW * outH * 3);

  const isCpu = String(session?.executionProviders?.[0] || '').toLowerCase() === 'cpu';
  const tile = isCpu ? def.tileCpu : def.tileGpu;
  const pad = def.pad;
  const cols = Math.ceil(iw / tile);
  const rows = Math.ceil(ih / tile);
  const total = Math.max(1, cols * rows);
  let done = 0;

  for (let ty = 0; ty < ih; ty += tile) {
    for (let tx = 0; tx < iw; tx += tile) {
      if (signal?.aborted) throw new Error('已取消增强');
      const x0 = tx;
      const y0 = ty;
      const x1 = Math.min(iw, tx + tile);
      const y1 = Math.min(ih, ty + tile);
      const ax = Math.max(0, x0 - pad);
      const ay = Math.max(0, y0 - pad);
      const bx = Math.min(iw, x1 + pad);
      const by = Math.min(ih, y1 + pad);
      const pw = bx - ax;
      const ph = by - ay;

      const tensorData = tileToTensor(src.data, ax, ay, pw, ph, iw);
      const ort = await import('onnxruntime-node');
      const results = await session.run({ input: new ort.Tensor('float32', tensorData, [1, 3, ph, pw]) });
      const outTensor = results[session.outputNames?.[0]] || results[Object.keys(results)[0]];
      if (!outTensor?.data) throw new Error('超分模型未返回图像数据');

      // 4× 输出按 CHW 还原成交错 RGB（只保留 tile 核心，四周 padding 不写回）
      const rw = pw * 4;
      const rh = ph * 4;
      const plane = rw * rh;
      const core = Buffer.alloc((x1 - x0) * 4 * (y1 - y0) * 4 * 3);
      const cw = (x1 - x0) * 4;
      const ch = (y1 - y0) * 4;
      const od = outTensor.data;
      for (let y = 0; y < ch; y += 1) {
        for (let x = 0; x < cw; x += 1) {
          const sy = y + (y0 - ay) * 4;
          const sx = x + (x0 - ax) * 4;
          const si = sy * rw + sx;
          const di = (y * cw + x) * 3;
          // 模型输出值可能略微越界，夹一下防止 8bit 转换回绕
          core[di] = Math.max(0, Math.min(255, Math.round(od[si] * 255)));
          core[di + 1] = Math.max(0, Math.min(255, Math.round(od[si + plane] * 255)));
          core[di + 2] = Math.max(0, Math.min(255, Math.round(od[si + plane * 2] * 255)));
        }
      }
      writeTile(out, outW, core, cw, ch, x0 * scale, y0 * scale, 0, 0, scale);

      done += 1;
      onProgress?.(0.15 + (done / total) * 0.82, {
        phase: 'inference',
        indeterminate: false,
        tile: `${done}/${total}`,
      });
    }
  }

  // 细节后处理只在最终图上做一次；中间轮做会把光晕累积放大
  if (finish) {
    // detail 由自动分类给：动漫/产品图调高线条锐度，噪点图调低避免放大颗粒
    const strength = Math.max(0.4, Math.min(1.6, Number(detail) || 1));
    await finishDetail(out, outW, outH, {
      fineAmount: 0.38 * strength,
      clarityAmount: 0.16 * strength,
    });
  }
  await sharp(out, { raw: { width: outW, height: outH, channels: 3 } }).png().toFile(outputPath);
  onProgress?.(1, { phase: 'done', indeterminate: false });
  return { width: outW, height: outH };
}
