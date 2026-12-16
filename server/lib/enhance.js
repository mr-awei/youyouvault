// @ts-check
// 画质增强：内置模型清单、标准档位判定、本地/AI 超分调用、线上增强服务与连通性测试（从 library.js 拆出）
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { db, getSettings } from '../db.js';
import { httpFetch } from '../http.js';
import { invalidateQuality } from '../quality.js';
import { removeThumbFiles } from '../thumbs.js';
import { pushEditBackup } from './undo.js';
import { aiModelOf, communityModelOf, cuganInstalled, isAiModel, isCommunityModel, listCuganModels, runUpscale } from '../ai-upscale.js';
import { runSr, srModelOf } from '../sr-deep.js';
import { computePHash } from '../phash.js';
import { isHighQualityTarget, planUpscaleStages } from './upscale-plan.js';
import { runSrOnnx } from './onnx-superres.js';
import { analyzeImageProfile, resolveAutoPlan } from './image-profile.js';
import { classifyContent } from './content-kind.js';
import * as clip from '../clip.js';
import * as dino from './dino.js';
import { getImage, indexPhash, removeFileRetry, toDTO, translateError, writeFileAtomic } from '../library.js';
import { encodeBest, readSource } from './image-encode.js';


/** 内置增强模型。
 *
 *  前两档是**真正的 AI 超分**（Real-ESRGAN，ONNX Runtime）：用神经网络重建纹理与边缘，
 *  再做亮度通道锐化 + 局部对比；模型首次使用按 sha256 校验后下载，之后离线可用，
 *  不需要另外安装 Vulkan 运行库。参考 xinntao/Real-ESRGAN（BSD-3-Clause）官方推理脚本：
 *  分块推理 + overlap 去接缝、4× 输出盒式降采样、只在 Y 通道做 unsharp / clarity。
 *  后四档是传统的 sharp 插值 + 锐化，作为离线 / 低配环境的回退，并如实标注
 *  「插值放大（非 AI 超分）」——以前默认就是插值，用户以为已经增强，结果只是像素变多。 */
export const ENHANCE_MODELS = [
  { id: 'auto', label: '自动（按图片类型选算法）', desc: '先识别照片/动漫/截图/文档/产品图/暗光/噪点，再自动选 AI 超分或插值，并调整锐化强度', engine: 'auto', engineLabel: '自动分析 → 最优算法' },
  { id: 'onnxsr-realesrgan', label: 'AI 细节重建（照片）', desc: 'Real-ESRGAN 4× 重建纹理与边缘，自动下载模型（约 34MB），之后离线可用', engine: 'onnx-sr', engineLabel: 'AI 超分 + 锐化（首次自动下载模型）', srModel: 'realesrgan-x4' },
  { id: 'onnxsr-anime', label: 'AI 线条重建（动漫 / 插画）', desc: 'Real-ESRGAN anime 6B 专用网络：线条干净、平涂不涂抹；首次自动下载约 9MB', engine: 'onnx-sr', engineLabel: 'AI 超分 + 锐化（首次自动下载模型）', srModel: 'realesrgan-anime' },
  { id: 'onnxsr-fast', label: 'AI 细节重建（快速）', desc: '轻量 Real-ESRGAN v3，CPU 也能较快补出细节；首次自动下载约 5MB', engine: 'onnx-sr', engineLabel: 'AI 超分 + 锐化（首次自动下载模型）', srModel: 'realesrgan-fast' },
  { id: 'sharp-standard', label: '标准增强（插值）', desc: '通用清晰放大，保留细节，适合大多数照片', engine: 'resample', engineLabel: '插值放大（非 AI 超分）', kernel: 'lanczos3', sharpen: 0.6, blur: 0 },
  { id: 'sharp-anime', label: '二次元增强（插值）', desc: '保边去糊，线条更利落，适合插画/写真', engine: 'resample', engineLabel: '插值放大（非 AI 超分）', kernel: 'lanczos3', sharpen: 1.0, blur: 0 },
  { id: 'sharp-soft', label: '柔和增强（插值）', desc: '照片风，抑制噪点与锯齿，过渡更平滑', engine: 'resample', engineLabel: '插值放大（非 AI 超分）', kernel: 'cubic', sharpen: 0.2, blur: 0.5 },
  { id: 'sharp-detail', label: '细节强化（插值）', desc: '锐度更强，观感更锐利（可能略显生硬）', engine: 'resample', engineLabel: '插值放大（非 AI 超分）', kernel: 'lanczos3', sharpen: 1.4, blur: 0 },
];

/**
 * 单张处理的内存保护上限（不是画质上限）。
 * 用户想放大到多大都行（8K / 自定义 12000px 都可以），但一张图解码 + 编码各占一份
 * 内存，超过约 1.8 亿像素时单张就要几个 GB，进程必崩。超限时**明确报错并给出数字**，
 * 而不是像以前那样悄悄把目标砍到 5000 万像素——那会让用户以为「我设的 8K 生效了」。
 */
const MEMORY_GUARD_PIXELS = 180_000_000;

/** 单张图最多连跑几轮 AI 超分（4×4×4 = 64 倍）；再多只是拿算力换噪点 */
const MAX_AI_ROUNDS = 3;

function exceedsGuard(w, h) {
  return Math.max(0, w) * Math.max(0, h) > MEMORY_GUARD_PIXELS;
}

/** 目标尺寸可行性检查：超内存保护线就带着具体数字报错 */
function assertTargetFeasible(w, h) {
  const px = Math.max(0, w) * Math.max(0, h);
  if (px > MEMORY_GUARD_PIXELS) {
    throw new Error(
      `目标 ${w}×${h}（约 ${(px / 1e6).toFixed(1)} 百万像素）超出单张处理上限 ` +
        `（约 ${(MEMORY_GUARD_PIXELS / 1e6).toFixed(0)} 百万像素，这是内存保护，不是画质限制），请调低目标分辨率`
    );
  }
}

/**
 * 「已达标、未做任何改动」的统一返回：带上 noop 标记。
 * 以前这里直接返回 toDTO(row)，调用方分不清「真的放大了」和「什么都没做」，
 * 前端就会弹「已增强至 1920×1080」而画面毫无变化；批量任务还把它算成成功。
 * 标记只用于调用方判断，路由会剥掉，不进 ImageItem。
 */
function unchangedResult(row) {
  return { ...toDTO(row), noop: true };
}

/** 摆正后的显示尺寸：EXIF Orientation 5~8 的图，宽高与原始像素相反 */
function displayDims(meta, row) {
  const w = Number(meta?.width) || Number(row?.width) || 0;
  const h = Number(meta?.height) || Number(row?.height) || 0;
  const o = Number(meta?.orientation || 1);
  return o >= 5 && o <= 8 ? { w: h, h: w } : { w, h };
}

/** 带方向标记的图先摆正成无 EXIF 的 PNG，交给只认像素的模型/管线 */
async function uprightSource(row, meta, tag) {
  if (Number(meta?.orientation || 1) <= 1) return '';
  const out = `${row.abs_path}.upright-${tag}.png`;
  await sharp(row.abs_path, { failOn: 'none' }).rotate().png().toFile(out);
  return out;
}

/** 标准预设：键 -> 目标分辨率（宽 × 高）。低于该尺寸的图片视为「待增强」 */
export const ENHANCE_STANDARDS = {
  '480p': { width: 854, height: 480, label: '480P（854×480）' },
  '720p': { width: 1280, height: 720, label: '720P（1280×720）' },
  '1080p': { width: 1920, height: 1080, label: '1080P（1920×1080）' },
  '2k': { width: 2560, height: 1440, label: '2K（2560×1440）' },
  '4k': { width: 3840, height: 2160, label: '4K（3840×2160）' },
  '5k': { width: 5120, height: 2880, label: '5K（5120×2880）' },
  '8k': { width: 7680, height: 4320, label: '8K（7680×4320）' },
  custom: { width: 0, height: 0, label: '自定义' },
};

export function getStandardResolution(standardKey, enhanceCfg = {}) {
  const key = ENHANCE_STANDARDS[standardKey] ? standardKey : '1080p';
  if (key === 'custom') {
    // 自定义不再有上限（用户想 8K、10K 都行），只兜住非法值：
    // 0/NaN/负数会把 resize 算成 1px 或 NaN，直接毁原图
    return {
      width: Math.max(64, Math.round(Number(enhanceCfg.customWidth) || 1920)),
      height: Math.max(64, Math.round(Number(enhanceCfg.customHeight) || 1080)),
    };
  }
  return { width: ENHANCE_STANDARDS[key].width, height: ENHANCE_STANDARDS[key].height };
}

/** 低于标准的图片总数 */
export function countBelowStandard(standardKey) {
  const target = getStandardResolution(standardKey, getSettings().enhance || {});
  return db.prepare('SELECT COUNT(*) AS c FROM images WHERE width < ? OR height < ?').get(target.width, target.height).c;
}

/** 低于标准的图片（自动收录），升序排列（最小的优先处理） */
export function listBelowStandard(standardKey, limit = 1200) {
  const target = getStandardResolution(standardKey, getSettings().enhance || {});
  const rows = db
    .prepare('SELECT * FROM images WHERE width < ? OR height < ? ORDER BY width * height ASC LIMIT ?')
    .all(target.width, target.height, limit);
  return rows.map(toDTO);
}

/**
 * 本地增强：按目标标准动态放大，锐化后写回原文件（与 rotateImage 一样覆盖原图）。
 * 其他软件打开即为增强后的效果；同步更新宽高 / 大小 / pHash / 缩略图。
 */
/** 画质增强（对外入口）：统一把底层报错翻译成可读提示 */
export async function enhanceImage(id, modelId, opts = {}) {
  const row = getImage(id);
  if (!row || !row.abs_path) throw new Error('图片不存在');
  try {
    return await enhanceImageInner(id, modelId, opts);
  } catch (err) {
    throw translateError(err, row.abs_path);
  }
}

/**
 * 把库记录与磁盘文件重新同步（文件被手动替换 / 修改后调用）：
 * 更新宽高、体积、pHash，重建深度特征与清晰度缓存，并删除过期缩略图。
 * @returns 是否发生过变化
 */
export async function resyncImageMeta(id) {
  const row = getImage(id);
  if (!row || !row.abs_path || !fs.existsSync(row.abs_path)) return false;
  const meta = await sharp(row.abs_path, { failOn: 'none' }).metadata();
  const stat = fs.statSync(row.abs_path);
  const unchanged =
    meta.width === row.width && meta.height === row.height && stat.size === row.size_bytes;
  if (unchanged) return false;
  const phash = await computePHash(row.abs_path).catch(() => '');
  // fs_mtime 同步更新：列表 API 拿它当缩略图/原图 URL 的缓存版本号，
  // 不更新的话文件被替换后浏览器会一直用旧缓存
  db.prepare(
    'UPDATE images SET width = ?, height = ?, size_bytes = ?, phash = ?, fs_mtime = ? WHERE id = ?'
  ).run(meta.width || 0, meta.height || 0, stat.size, phash, Math.round(stat.mtimeMs / 1000), id);
  if (phash) indexPhash(id, phash);
  if (clip.clipReady()) clip.reembed(id, row.abs_path);
  if (dino.dinoReady()) dino.reembed(id, row.abs_path);
  invalidateQuality(id);
  await removeThumbFiles(id, row.thumb);
  return true;
}

/**
 * 「自动」入口：先分析图片类型，再委托给具体算法。
 * 分析只看缩略图像素统计（几毫秒），不会为了判断类型再读一遍大图。
 */
async function enhanceImageInner(id, modelId, opts = {}) {
  if (modelId !== 'auto') return enhanceImageCore(id, modelId, opts);
  const row = getImage(id);
  if (!row || !row.abs_path) throw new Error('图片不存在');
  if (!fs.existsSync(row.abs_path)) throw new Error('本地文件不存在（可能已被移动或删除）');
  const profile = await analyzeImageProfile(row.abs_path);
  // 内容识别依赖 CLIP 文本塔；没装/没加载完就退回纯像素类型，不为了增强强行下载模型
  let content = null;
  if (clip.clipReady() && clip.textEncoderReady()) {
    try {
      content = await classifyContent(row.abs_path);
    } catch (err) {
      console.warn('[enhance] 内容识别失败，回退像素分类：', err?.message || err);
    }
  }
  const plan = resolveAutoPlan(profile, content);
  const result = await enhanceImageCore(id, plan.model, {
    ...opts,
    detail: plan.detail,
    denoise: plan.denoise,
    brighten: plan.brighten,
  });
  return {
    ...result,
    auto: {
      ...plan,
      content: content
        ? { kind: content.kind, label: content.label, confidence: content.confidence }
        : null,
    },
  };
}

async function enhanceImageCore(id, modelId, opts = {}) {
  // 磁盘文件可能被手动替换过：先与库记录同步，否则会用旧尺寸误判「已达标」
  await resyncImageMeta(id);
  const row = getImage(id);
  if (!row || !row.abs_path) throw new Error('图片不存在');
  if (!fs.existsSync(row.abs_path)) throw new Error('本地文件不存在（可能已被移动或删除）');

  const settings = getSettings();
  const target = getStandardResolution(
    opts.standard || settings.enhance?.standard || '1080p',
    settings.enhance || {}
  );

  // 内置 AI 超分（默认）：Real-ESRGAN / ONNX，真正重建细节
  const builtin = ENHANCE_MODELS.find((m) => m.id === modelId);
  if (builtin?.engine === 'onnx-sr') {
    return enhanceImageOnnxSr(id, row, target, builtin, opts.onProgress, opts);
  }

  // 真·AI 超分走独立分支：内置 Real-ESRGAN / 社区 ESRGAN 模型 / Real-CUGAN / Transformer（Swin2SR）
  const isAiUpscale =
    isAiModel(modelId) ||
    isCommunityModel(modelId) ||
    String(modelId || '').startsWith('cugan:') ||
    String(modelId || '').startsWith('onnx:');
  if (String(modelId || '').startsWith('onnx:')) {
    return enhanceImageTransformer(id, row, target, modelId, opts.onProgress);
  }
  if (isAiUpscale) return enhanceImageAi(id, row, target, modelId, opts.onProgress);

  const meta = await sharp(row.abs_path, { failOn: 'none' }).metadata();
  const format = meta.format || 'jpeg';
  const { w: curW, h: curH } = displayDims(meta, row);

  const model =
    ENHANCE_MODELS.find((m) => m.id === modelId && m.engine === 'resample') ||
    ENHANCE_MODELS.find((m) => m.engine === 'resample');
  // 放大到「刚好达到目标分辨率」所需的倍数。倍率完全由用户设定，不再被
  // 倍率上限或像素上限截断——只守内存保护线（超了带数字报错）
  const needed = Math.max(target.width / (curW || 1), target.height / (curH || 1));
  if (needed <= 1.001) return unchangedResult(row); // 已达标，无需增强（noop 让前端如实提示）

  const newW = Math.round(curW * needed);
  const newH = Math.round(curH * needed);
  assertTargetFeasible(newW, newH);
  const kernel = /** @type {keyof import('sharp').KernelEnum} */ (String(model.kernel || 'lanczos3'));
  /**
   * 高画质（4K/8K）分多轮小倍率渐进放大：单轮 lanczos 一次拉 4 倍会把边缘糊成一片，
   * 每轮只放 1.4~2 倍、锐化只在最后一轮做，既保留结构又不会累积光晕。
   */
  const highQuality = isHighQualityTarget(target.width, target.height);
  const stages = planUpscaleStages({
    curW,
    curH,
    targetW: target.width,
    targetH: target.height,
    maxPerPass: 2,
    minRounds: highQuality && needed > 1.2 ? 2 : 1,
    guardPixels: MEMORY_GUARD_PIXELS,
  });
  /** @type {string|Buffer} */
  let source = row.abs_path;
  /** @type {Buffer<ArrayBufferLike>} */
  let data = Buffer.alloc(0);
  /** @type {any} */
  let info = null;
  // 增强是成品写回：像素重建后 EXIF/DPI 只能靠源字节搬回来
  const srcBuf = await readSource(row.abs_path);
  if (!stages.length) {
    // 理论上 needed>1.001 就会产出阶段；这里只是防御（例如尺寸异常）
    stages.push({ width: newW, height: newH, scale: needed });
  }
  for (let i = 0; i < stages.length; i += 1) {
    const s = stages[i];
    const last = i === stages.length - 1;
    let pipeline = sharp(source, { failOn: 'none' }).rotate().resize(s.width, s.height, { kernel });
    if (last) {
      // 锐化只做最后一轮：中间轮锐化会被下一轮重采样放大成光晕
      if (model.sharpen) pipeline = pipeline.sharpen({ sigma: model.sharpen, m1: 0.5, m2: 0.2 });
      if (model.blur) pipeline = pipeline.blur(model.blur);
      const out = await encodeBest(pipeline, format, { density: meta.density, exifFrom: srcBuf });
      data = out.data;
      info = out.info;
    } else {
      // 中间产物用无损 PNG，避免一轮 JPEG 压缩把下一轮的素材先弄脏
      const out = await pipeline.png().toBuffer({ resolveWithObject: true });
      data = out.data;
      info = out.info;
    }
    source = data; // 下一轮直接吃上一轮的像素
    if (typeof opts.onProgress === 'function') {
      opts.onProgress(Math.min(0.95, ((i + 1) / stages.length) * 0.9), { indeterminate: false });
    }
  }
  return await writeEnhancedBuffer(id, row, data, info);
}

/**
 * 内置 AI 超分（Real-ESRGAN / ONNX）。
 *
 * 与 sharp 插值路径的本质区别：每一轮都跑真正的超分网络重建纹理与边缘，
 * 而不是把像素拉大再 unsharp。高画质目标按整数倍分轮（2×/4×），
 * 最后用 lanczos3 精确贴合目标尺寸；锐化 / 局部对比由 runSrOnnx 在最后一轮做。
 */
async function enhanceImageOnnxSr(id, row, target, model, onProgress, tuning = {}) {
  const meta = await sharp(row.abs_path, { failOn: 'none' }).metadata();
  const format = meta.format || 'jpeg';
  const { w: curW, h: curH } = displayDims(meta, row);
  const needed = Math.max(target.width / (curW || 1), target.height / (curH || 1));
  if (needed <= 1.001) return unchangedResult(row);
  assertTargetFeasible(Math.round(curW * needed), Math.round(curH * needed));

  const highQuality = isHighQualityTarget(target.width, target.height);
  const planned = planUpscaleStages({
    curW,
    curH,
    targetW: target.width,
    targetH: target.height,
    maxPerPass: 4,
    maxRounds: MAX_AI_ROUNDS,
    minRounds: highQuality && needed > 1.2 ? 2 : 1,
    integerScale: true,
    guardPixels: MEMORY_GUARD_PIXELS,
  });
  // ONNX 模型固定 4× 输出，2× 用盒式降采样；3× 向上取到 4× 再由最终贴合收敛。
  const stages = planned.map((s) => ({ ...s, scale: s.scale >= 3 ? 4 : 2 }));

  const tmps = [];
  try {
    // 自动模式的前处理：暗光先提亮、噪点图先抑噪，再交给超分网络。
    // 直接让网络吃噪点，会把噪点当纹理一起放大。
    let source = row.abs_path;
    const pre = [];
    if (tuning.brighten && Math.abs(Number(tuning.brighten) - 1) > 0.01) {
      const out = `${row.abs_path}.onnxsr-pre.png`;
      await sharp(row.abs_path, { failOn: 'none' })
        .rotate()
        .modulate({ brightness: Number(tuning.brighten) })
        .png()
        .toFile(out);
      pre.push(out);
      source = out;
    }
    if (tuning.denoise) {
      const out = `${row.abs_path}.onnxsr-denoise.png`;
      await sharp(source, { failOn: 'none' }).rotate().median(1).png().toFile(out);
      pre.push(out);
      source = out;
    }
    tmps.push(...pre);
    let inputPath = source;
    let stageW = curW;
    let stageH = curH;
    for (let i = 0; i < stages.length; i += 1) {
      const s = stages[i];
      const tmp = `${row.abs_path}.onnxsr-r${i}.png`;
      const last = i === stages.length - 1;
      await runSrOnnx({
        modelId: model.srModel,
        inputPath,
        outputPath: tmp,
        scale: /** @type {2|4} */ (s.scale),
        finish: last,
        detail: Number(tuning.detail) || 1,
        onProgress: (p, extra) =>
          typeof onProgress === 'function' ? onProgress(Math.min(0.99, (i + p) / stages.length), extra) : undefined,
      });
      tmps.push(tmp);
      const m = await sharp(tmp, { failOn: 'none' }).metadata();
      inputPath = tmp;
      stageW = m.width || stageW * s.scale;
      stageH = m.height || stageH * s.scale;
    }

    const f = Math.max(target.width / stageW, target.height / stageH);
    let pipeline = sharp(inputPath, { failOn: 'none' });
    if (Math.abs(f - 1) > 0.01) {
      pipeline = pipeline.resize(Math.max(1, Math.round(stageW * f)), Math.max(1, Math.round(stageH * f)), {
        kernel: 'lanczos3',
      });
    }
    // 成品写回统一走成品编码器：q100/4:4:4 + 原图 EXIF/DPI（以前这里是 q92，放大后再压一道）
    const { data, info } = await encodeBest(pipeline, format, {
      density: meta.density,
      exifFrom: await readSource(row.abs_path),
    });
    return await writeEnhancedBuffer(id, row, data, info);
  } finally {
    for (const t of tmps) {
      try {
        await removeFileRetry(t);
      } catch (err) {
        console.warn('[enhance] 清理临时文件失败：', err?.message || err);
      }
    }
  }
}

/**
 * Transformer 系超分（Swin2SR）：重建更自然、伪影更少，但比 ESRGAN/CUGAN 慢一个量级。
 * 流程：Swin2SR 放大 → sharp 精确贴合到「刚好达到标准」→ 覆盖原文件。
 */
async function enhanceImageTransformer(id, row, target, modelId, onProgress) {
  const model = srModelOf(modelId);
  if (!model) throw new Error('未指定 Transformer 超分模型');
  const meta = await sharp(row.abs_path, { failOn: 'none' }).metadata();
  const format = meta.format || 'jpeg';
  const { w: curW, h: curH } = displayDims(meta, row);

  const needed = Math.max(target.width / (curW || 1), target.height / (curH || 1));
  if (needed <= 1.001) return unchangedResult(row);
  assertTargetFeasible(
    Math.round(curW * needed),
    Math.round(curH * needed)
  );

  const tmpOut = `${row.abs_path}.sr-out.png`;
  let upright = '';
  try {
    // 外部超分脚本只认像素：带 Orientation 的原图必须先摆正，否则成品会被当成 direction=1 歪着写回
    upright = await uprightSource(row, meta, 'sr');
    const { width, height } = await runSr({
      repo: model.repo,
      inputPath: upright || row.abs_path,
      outputPath: tmpOut,
      onProgress,
    });
    const f = Math.max(target.width / width, target.height / height);
    let pipeline = sharp(tmpOut, { failOn: 'none' });
    if (Math.abs(f - 1) > 0.01) {
      pipeline = pipeline.resize(Math.max(1, Math.round(width * f)), Math.max(1, Math.round(height * f)), {
        kernel: 'lanczos3',
      });
    }
    // 成品写回统一走成品编码器：q100/4:4:4 + 原图 EXIF/DPI（以前这里是 q92，放大后再压一道）
    const { data, info } = await encodeBest(pipeline, format, {
      density: meta.density,
      exifFrom: await readSource(row.abs_path),
    });
    return await writeEnhancedBuffer(id, row, data, info);
  } finally {
    // 清理失败只记日志：掩盖掉真正的超分错误会让问题完全没法排查
    for (const t of [tmpOut, upright].filter(Boolean)) {
      try {
        await removeFileRetry(t);
      } catch (err) {
        console.warn('[enhance] 清理临时文件失败：', err?.message || err);
      }
    }
  }
}

/** 解析模型标识：esrgan:<社区模型名> / cugan:<模型名> / 内置 ai-realesrgan-* */
function parseAiModel(modelId) {
  if (isCommunityModel(modelId)) {
    const m = communityModelOf(modelId);
    return { engine: 'realesrgan', name: m.name, scalable: false, maxScale: m.scale };
  }
  if (String(modelId).startsWith('cugan:')) {
    const name = String(modelId).slice(6);
    return { engine: 'realcugan', name, scalable: false, maxScale: 4 };
  }
  const builtin = aiModelOf(modelId);
  return { engine: 'realesrgan', name: builtin.name, scalable: builtin.scalable, maxScale: builtin.maxScale || 4 };
}

/** 压缩噪点 / 低质图的判据：每像素字节数越低，说明 JPEG 压缩越狠、噪点越重 */
function isNoisyImage(row, curW, curH) {
  const px = Math.max(1, (curW || row.width) * (curH || row.height));
  const bpp = (row.size_bytes || 0) / px;
  return bpp < 0.3; // 典型高质量 JPEG 约 0.5~1.5 B/像素
}

/**
 * 单次超分：返回 { outPath, isTemp }。denoise / conservative 只有 Real-CUGAN 引擎才用。
 * @param {{engine?:string, name?:string, scale?:number, denoise?:number, conservative?:boolean}} spec
 */
async function runOneStage({ engine, name, scale, denoise, conservative }, inputPath, curW, curH, onProgress, tag = '') {
  // tag 区分「第几轮」：多轮超分时若同名，后一轮会覆盖正在读的上一轮产物
  const tmpOut = `${inputPath}.stage-${engine}${tag}.png`;
  const tile = curW * curH > 1_500_000 ? 256 : 0;
  await runUpscale({ inputPath, outputPath: tmpOut, modelName: name, scale, tile, onProgress, engine, denoise, conservative });
  return tmpOut;
}

/**
 * AI 超分增强：
 * - 噪点重 / 压缩狠的图（bpp < 0.3）且已装 Real-CUGAN → 两级流程：
 *   ① Real-CUGAN 2× 降噪（保守修复，先把 JPEG 噪点压掉）
 *   ② 主模型（默认 NMKD-Siax 200k）补到「刚好达到标准」
 * - 其余图单级：主模型放大 → sharp 精确贴合到标准 → 覆盖原文件
 */
async function enhanceImageAi(id, row, target, modelId, onProgress) {
  const spec = parseAiModel(modelId);
  const meta = await sharp(row.abs_path, { failOn: 'none' }).metadata();
  const format = meta.format || 'jpeg';
  const { w: curW, h: curH } = displayDims(meta, row);

  const needed = Math.max(target.width / (curW || 1), target.height / (curH || 1));
  if (needed <= 1.001) return unchangedResult(row);
  assertTargetFeasible(Math.round(curW * needed), Math.round(curH * needed));

  // 两级：先降噪再放大（Real-CUGAN 可用 + 判定为噪点重的图）
  const cuganModels = cuganInstalled() ? listCuganModels() : [];
  const preDenoise = isNoisyImage(row, curW, curH) && cuganModels.length > 0;

  const tmps = [];
  try {
    // 外部放大模型只吃像素：先摆正成 PNG，避免 Orientation 被丢掉/方向写反
    const upright = await uprightSource(row, meta, 'ai');
    if (upright) tmps.push(upright);
    let inputPath = upright || row.abs_path;
    let stageW = curW;
    let stageH = curH;

    if (preDenoise) {
      // 2× 模型优先（包内 2× 模型通常支持多档降噪），找不到就用第一个
      const twoX = cuganModels.find((m) => /2x/i.test(m)) || cuganModels[0];
      const denoised = await runOneStage(
        { engine: 'realcugan', name: twoX, scale: 2, denoise: 2, conservative: true },
        inputPath,
        stageW,
        stageH,
        onProgress
      );
      tmps.push(denoised);
      const dm = await sharp(denoised, { failOn: 'none' }).metadata();
      inputPath = denoised;
      stageW = dm.width || stageW * 2;
      stageH = dm.height || stageH * 2;
    }

    // 主模型：单次推理只吃整数 2/3/4 倍。目标是 8K（往往 4 倍以上）时**连跑多轮**，
    // 而不是跑完 4 倍就把剩下的交给 sharp 拉伸——那等于「AI 只做了一半」，
    // 用户把目标从 4K 调到 8K 时看到的提升会明显不成比例。
    let rest = Math.max(target.width / (stageW || 1), target.height / (stageH || 1));
    let round = 0;
    while (rest > 1.02 && round < MAX_AI_ROUNDS) {
      const aiScale = spec.scalable ? Math.max(2, Math.min(4, Math.ceil(rest))) : Math.min(spec.maxScale, 4);
      // 中间产物超内存保护线就收手，剩下交给最终的 sharp 精确贴合（结果尺寸仍然准确）
      if (exceedsGuard(stageW * aiScale, stageH * aiScale)) break;
      const upscaled = await runOneStage(
        { engine: spec.engine, name: spec.name, scale: aiScale },
        inputPath,
        stageW,
        stageH,
        onProgress,
        round ? `-r${round}` : ''
      );
      tmps.push(upscaled);
      const upMeta = await sharp(upscaled, { failOn: 'none' }).metadata();
      inputPath = upscaled;
      stageW = upMeta.width || stageW * aiScale;
      stageH = upMeta.height || stageH * aiScale;
      rest = Math.max(target.width / (stageW || 1), target.height / (stageH || 1));
      round += 1;
    }

    // 精确贴合到标准
    const f = Math.max(target.width / stageW, target.height / stageH);
    let pipeline = sharp(inputPath, { failOn: 'none' });
    if (Math.abs(f - 1) > 0.01) {
      pipeline = pipeline.resize(Math.max(1, Math.round(stageW * f)), Math.max(1, Math.round(stageH * f)), {
        kernel: 'lanczos3',
      });
    }
    // 成品写回统一走成品编码器（q100/4:4:4 + 原图 EXIF/DPI）
    const { data, info } = await encodeBest(pipeline, format, {
      density: meta.density,
      exifFrom: await readSource(row.abs_path),
    });
    return await writeEnhancedBuffer(id, row, data, info);
  } finally {
    for (const t of tmps) {
      try {
        await removeFileRetry(t);
      } catch (err) {
        console.warn('[enhance] 清理临时文件失败：', err?.message || err);
      }
    }
  }
}

/**
 * 覆盖写回后的缓存版本号：与 edit.js 的 persistEdit 同一理由——
 * 原图/缩略图是 7 天强缓存，DTO 的 ?v= 取自 fs_mtime，不刷新就永远看不到新图
 */
function bumpFsMtime(row) {
  let v = Number(row.fs_mtime || 0) + 1;
  try {
    v = Math.max(Math.round(fs.statSync(row.abs_path).mtimeMs / 1000), v);
  } catch {
    /* 用递增兜底 */
  }
  return v;
}

/** 把 Buffer 写回原文件，复用增强后的元数据更新逻辑 */
async function writeEnhancedBuffer(id, row, data, info) {
  // 覆盖前留原件，支持撤销（增强同样不可逆）
  await pushEditBackup(row, 'enhance');
  await writeFileAtomic(row.abs_path, data);
  const newHash = await computePHash(data).catch(() => '');
  db.prepare(
    'UPDATE images SET width = ?, height = ?, size_bytes = ?, phash = ?, fs_mtime = ? WHERE id = ?'
  ).run(info.width, info.height, data.length, newHash, bumpFsMtime(row), id);
  if (newHash) indexPhash(id, newHash);
  if (clip.clipReady()) clip.reembed(id, row.abs_path);
  if (dino.dinoReady()) dino.reembed(id, row.abs_path); // 内容已改变，重建深度特征
  invalidateQuality(id); // 清晰度缓存同步失效，下次分组时重算
  await removeThumbFiles(id, row.thumb);
  return toDTO(getImage(id));
}

/** 按 "a.b.c" 路径取嵌套字段 */
function getByPath(obj, p) {
  return String(p)
    .split('.')
    .filter(Boolean)
    .reduce((acc, k) => (acc == null ? acc : acc[k]), obj);
}

/**
 * 手工拼 multipart 表单体。
 * 不用 FormData：Electron 的 net.fetch 走 Chromium 实现，与 Node 的 FormData/File 不互通。
 */
function buildMultipart(parts, file) {
  const boundary = `----TuKuEnhance${crypto.randomBytes(12).toString('hex')}`;
  const chunks = [];
  for (const p of parts) {
    chunks.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${p.key}"\r\n\r\n${p.value}\r\n`, 'utf8')
    );
  }
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.filename}"\r\n` +
        `Content-Type: ${file.mime}\r\n\r\n`,
      'utf8'
    )
  );
  chunks.push(file.buffer);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

/**
 * 调用线上增强服务：上传 → （可选）取回结果地址 → 下载结果。
 * 走 httpFetch（桌面端用 Electron 网络栈，自动跟随应用内代理设置）。
 */
async function callRemoteService(service, buf, mime) {
  if (!service?.uploadUrl) throw new Error('未配置上传地址');

  /** @type {Record<string,string>} */
  const headers = {};
  if (service.apiKey) headers.Authorization = `Bearer ${service.apiKey}`;
  for (const h of service.headers || []) {
    if (h && h.key) headers[h.key] = h.value;
  }

  const method = service.method || 'POST';
  let body;
  if (service.bodyMode === 'binary') {
    headers['Content-Type'] = mime;
    body = buf;
  } else {
    const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
    const mp = buildMultipart(service.params || [], {
      field: service.fileField || 'file',
      filename: `image.${ext}`, // 固定 ASCII 文件名，避免中文名在部分服务端出问题
      mime,
      buffer: buf,
    });
    headers['Content-Type'] = mp.contentType;
    body = mp.body;
  }

  // 线上增强服务常是用户自建的（本机 / 局域网），这条通道显式允许私网地址；
  // 其余出站请求仍然默认拒绝，避免把「用户可控 URL」变成内网探测器。
  const up = await httpFetch(service.uploadUrl, { method, headers, body }, { allowPrivate: true });
  const status = up.status;
  if (!up.ok) {
    const text = await up.text().catch(() => '');
    throw new Error(`上传失败（HTTP ${status}）：${text.slice(0, 240)}`);
  }

  let resultBuf;
  if ((service.resultType || 'json') === 'direct') {
    resultBuf = Buffer.from(await up.arrayBuffer());
  } else {
    const text = await up.text().catch(() => '');
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`服务未返回 JSON：${text.slice(0, 240)}`);
    }
    const url = service.resultUrlPath
      ? getByPath(json, service.resultUrlPath)
      : json.url || json.result || json.output || json.output_url;
    if (!url) throw new Error(`未找到结果地址（可在服务配置里指定字段路径）：${text.slice(0, 240)}`);
    const dl = await httpFetch(
      String(url),
      { headers: service.apiKey ? { Authorization: `Bearer ${service.apiKey}` } : {} },
      { allowPrivate: true }
    );
    if (!dl.ok) throw new Error(`下载结果失败（HTTP ${dl.status}）`);
    resultBuf = Buffer.from(await dl.arrayBuffer());
  }

  if (!resultBuf?.length) throw new Error('服务返回内容为空');
  const info = await sharp(resultBuf, { failOn: 'none' }).metadata().catch(() => null);
  if (!info?.width) throw new Error(`返回内容不是可识别的图片（${resultBuf.length} 字节）`);
  return { resultBuf, info };
}

/**
 * 线上增强：软件负责「上传图片 → 设置参数 → 下载结果 → 覆盖原文件」全流程。
 * service 配置见 web 端「设置 → 画质增强 → 线上增强服务」。
 */
export async function enhanceImageRemote(id, service) {
  const row = getImage(id);
  if (!row || !row.abs_path) throw new Error('图片不存在');
  try {
    return await enhanceImageRemoteInner(id, service);
  } catch (err) {
    throw translateError(err, row.abs_path);
  }
}

async function enhanceImageRemoteInner(id, service) {
  const row = getImage(id);
  if (!row || !row.abs_path) throw new Error('图片不存在');
  if (!fs.existsSync(row.abs_path)) throw new Error('本地文件不存在（可能已被移动或删除）');

  const buf = await fsp.readFile(row.abs_path);
  const meta = await sharp(row.abs_path, { failOn: 'none' }).metadata();
  const mime = meta.format === 'png' ? 'image/png' : meta.format === 'webp' ? 'image/webp' : 'image/jpeg';

  const { resultBuf, info } = await callRemoteService(service, buf, mime);
  // 写入统一交给 writeEnhancedBuffer（避免重复写同一文件、加大被占用概率）
  return writeEnhancedBuffer(id, row, resultBuf, {
    width: info.width || row.width,
    height: info.height || row.height,
  });
}

/** 连通性测试：用一张合成小图走完整流程，返回耗时与返回体摘要（不触碰任何真实图片） */
export async function testRemoteService(service) {
  const buf = await sharp({
    create: { width: 64, height: 64, channels: 3, background: { r: 120, g: 60, b: 160 } },
  })
    .jpeg({ quality: 85 })
    .toBuffer();
  const t0 = Date.now();
  try {
    const { resultBuf, info } = await callRemoteService(service, buf, 'image/jpeg');
    return {
      ok: true,
      elapsed: Date.now() - t0,
      bytes: resultBuf.length,
      width: info.width,
      height: info.height,
      message: `成功：返回 ${info.width}×${info.height}（${Math.round(resultBuf.length / 1024)} KB）`,
    };
  } catch (err) {
    return { ok: false, elapsed: Date.now() - t0, message: String(err.message || err) };
  }
}
