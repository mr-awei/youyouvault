// @ts-check
/**
 * 图片类型分析：增强前先判断「这是什么图」，再决定用哪条算法。
 *
 * 为什么必须自动判断：AI 超分不是万能药——
 * - 截图 / 文档 / 纯色图形：AI 会把文字边缘重绘成糊块，插值 + 保边锐化反而更准；
 * - 动漫 / 插画：线条是主体，需要更强的边缘锐化，不能按照片的柔和参数；
 * - 产品白底图：主体边缘要干净，不能出现 Real-ESRGAN 的纹理幻觉；
 * - 夜景 / 高噪点：先抑噪再超分，否则模型会把噪点当细节放大。
 *
 * 指标全部在缩略图上算（长边 256），单张几毫秒，不会拖慢批量任务。
 */
import os from 'node:os';
import sharp from 'sharp';

/**
 * @typedef {'photo'|'anime'|'screenshot'|'document'|'graphic'|'product'|'lowlight'|'noisy'} ImageKind
 * @typedef {{
 *   kind: ImageKind, label: string, confidence: number, width: number, height: number,
 *   brightness: number, saturation: number, colorfulness: number, edgeRatio: number,
 *   flatRatio: number, noise: number, whiteRatio: number, colorVariety: number, hasAlpha: boolean,
 *   dominantColor: string, orientation: '横图'|'竖图'|'方图'
 * }} ImageProfile
 * @typedef {{
 *   model: string, kind: string, label: string, confidence: number,
 *   detail: number, denoise: boolean, brighten: number, reason: string
 * }} AutoPlan
 */

/** @type {Record<ImageKind, string>} */
const LABELS = {
  photo: '照片',
  anime: '动漫 / 插画',
  screenshot: '截图 / 界面',
  document: '文档 / 文字',
  graphic: '图形 / 标志',
  product: '产品图 / 白底',
  lowlight: '夜景 / 暗光',
  noisy: '高噪点',
};

const clamp01 = (n) => Math.max(0, Math.min(1, n));

/**
 * 分析一张图。只看像素统计，不跑模型，所以可以在「开始增强」前同步决策。
 * @param {string} absPath
 * @returns {Promise<ImageProfile>}
 */
export async function analyzeImageProfile(absPath) {
  const img = sharp(absPath, { failOn: 'none' });
  const meta = await img.metadata();
  const { data, info } = await img
    .clone()
    .resize(256, 256, { fit: 'inside', withoutEnlargement: true })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const w = info.width;
  const h = info.height;
  const n = w * h;
  const luma = new Float32Array(n);
  let sumL = 0;
  let satSum = 0;
  let rgSum = 0;
  let ybSum = 0;
  let rg2 = 0;
  let yb2 = 0;
  let white = 0;
  // 唯一色数（每通道 5bit 量化）：照片有大量渐变与噪声，插画/截图的色块数量级更少。
  // 这是把「高饱和照片」和「动漫插画」分开最有效的一招。
  const bins = new Set();
  // 主色：只在「有饱和度」的像素上统计色相，避免白底/灰背景把结论带偏
  const hueBins = new Array(12).fill(0);
  for (let i = 0; i < n; i++) {
    const r = data[i * 3];
    const g = data[i * 3 + 1];
    const b = data[i * 3 + 2];
    const y = 0.299 * r + 0.587 * g + 0.114 * b;
    luma[i] = y;
    sumL += y;
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    satSum += mx ? (mx - mn) / mx : 0;
    // Hasler-Süsstrunk 色彩丰富度：对「灰度但有色偏」和「真的鲜艳」区分得很开
    const rg = r - g;
    const yb = 0.5 * (r + g) - b;
    rgSum += rg;
    ybSum += yb;
    rg2 += rg * rg;
    yb2 += yb * yb;
    if (mn > 238) white++;
    bins.add(((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3));
    if (mx > 50 && mx - mn > 36) {
      let hue;
      if (mx === r) hue = ((g - b) / (mx - mn)) % 6;
      else if (mx === g) hue = (b - r) / (mx - mn) + 2;
      else hue = (r - g) / (mx - mn) + 4;
      hue = (hue * 60 + 360) % 360;
      hueBins[Math.min(11, Math.floor(hue / 30))]++;
    }
  }
  const brightness = sumL / n;
  const saturation = satSum / n;
  const rgMean = rgSum / n;
  const ybMean = ybSum / n;
  const rgStd = Math.sqrt(Math.max(0, rg2 / n - rgMean * rgMean));
  const ybStd = Math.sqrt(Math.max(0, yb2 / n - ybMean * ybMean));
  const colorfulness = Math.sqrt(rgStd * rgStd + ybStd * ybStd) + 0.3 * Math.sqrt(rgMean * rgMean + ybMean * ybMean);

  // 3×3 盒式模糊，拿原图 - 模糊当高频；只在平坦区分噪声，避免把真实边缘算成噪点
  const blur = new Float32Array(n);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0;
      let c = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          const yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          s += luma[yy * w + xx];
          c++;
        }
      }
      blur[y * w + x] = s / c;
    }
  }
  let edge = 0;
  let flat = 0;
  let noiseSum = 0;
  let noiseCount = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = luma[i + 1] - luma[i - 1];
      const gy = luma[i + w] - luma[i - w];
      const mag = Math.hypot(gx, gy);
      if (mag > 24) edge++;
      if (mag < 6) {
        flat++;
        noiseSum += Math.abs(luma[i] - blur[i]);
        noiseCount++;
      }
    }
  }
  const inner = Math.max(1, (w - 2) * (h - 2));
  const edgeRatio = edge / inner;
  const flatRatio = flat / inner;
  // 噪声只在「平坦且不黑」的区域统计：纯黑背景的量化误差不是噪点
  const noise = noiseCount ? noiseSum / noiseCount : 0;
  const whiteRatio = white / n;
  const colorVariety = bins.size / 32768;
  const hasAlpha = Boolean(meta.hasAlpha);
  const HUE_NAMES = ['红色', '橙色', '黄色', '黄绿', '绿色', '青绿', '青色', '蓝色', '靛蓝', '紫色', '洋红', '粉色'];
  const hueTotal = hueBins.reduce((a, b) => a + b, 0);
  let dominantColor = '低饱和';
  if (hueTotal > n * 0.02) {
    let best = 0;
    for (let i = 1; i < hueBins.length; i++) if (hueBins[i] > hueBins[best]) best = i;
    dominantColor = HUE_NAMES[best];
  }
  const ratio = (meta.width || w) / (meta.height || h);
  const orientation = ratio > 1.15 ? '横图' : ratio < 0.87 ? '竖图' : '方图';

  /** @type {ImageKind} */
  let kind = 'photo';
  let confidence = 0.6;
  if (whiteRatio > 0.42 && saturation < 0.16 && edgeRatio > 0.015) {
    // 白底 + 大量细笔画：扫描件 / 文档 / 表格
    kind = 'document';
    confidence = clamp01(0.65 + whiteRatio * 0.4);
  } else if (whiteRatio > 0.28 && saturation < 0.42 && edgeRatio > 0.02 && edgeRatio < 0.16) {
    // 白底 + 一个清晰主体：产品图 / 白底商拍
    kind = 'product';
    confidence = clamp01(0.55 + whiteRatio * 0.4);
  } else if (flatRatio > 0.62 && edgeRatio < 0.11 && saturation < 0.25) {
    // 大面积纯色 + 细线框：界面截图
    kind = 'screenshot';
    confidence = clamp01(0.6 + flatRatio * 0.3);
  } else if (brightness < 58) {
    // 暗光必须排在截图/图形前面：夜景也常常「平坦 + 少边缘」
    kind = 'lowlight';
    confidence = clamp01(0.6 + (58 - brightness) / 100);
  } else if (noise > 3.5 && edgeRatio < 0.12) {
    kind = 'noisy';
    confidence = clamp01(0.55 + (noise - 3.5) / 12);
  } else if (saturation > 0.34 && colorfulness > 42 && flatRatio > 0.45 && colorVariety < 0.035) {
    // 唯一色数必须够低：舞台照/霓虹灯照片饱和度也很高，但渐变和噪声让色数远超插画
    kind = 'anime';
    confidence = clamp01(0.55 + (0.035 - colorVariety) * 8);
  } else if (flatRatio > 0.8 && colorfulness < 12) {
    kind = 'graphic';
    confidence = 0.7;
  }

  return {
    kind,
    label: LABELS[kind],
    confidence: Number(confidence.toFixed(2)),
    width: meta.width || w,
    height: meta.height || h,
    brightness: Number(brightness.toFixed(1)),
    saturation: Number(saturation.toFixed(3)),
    colorfulness: Number(colorfulness.toFixed(1)),
    edgeRatio: Number(edgeRatio.toFixed(3)),
    flatRatio: Number(flatRatio.toFixed(3)),
    noise: Number(noise.toFixed(2)),
    whiteRatio: Number(whiteRatio.toFixed(3)),
    colorVariety: Number(colorVariety.toFixed(3)),
    dominantColor,
    orientation,
    hasAlpha,
  };
}

/**
 * 按类型给「最优模型 + 后处理参数」。
 *
 * 关掉 AI 的两种场景很关键：文字多的截图/文档，AI 会把小字重绘成错字；
 * 纯色图形没有纹理可重建，跑 34MB 模型只是浪费时间和显存。
 *
 * content 来自 CLIP 内容识别（人物/风景/产品…）。有它时以内容为准：
 * 白底人像很可能同时命中「白底 + 主体」的像素规则，但绝不能按产品图处理。
 * @param {ImageProfile} p
 * @param {{kind:string, label:string, confidence:number}|null} [content]
 * @returns {AutoPlan}
 */
export function resolveAutoPlan(p, content = null) {
  const ramGB = os.totalmem() / 1024 ** 3;
  // 34MB 的 Real-ESRGAN 在 12GB 以下内存的机器上容易和浏览器互相挤爆，弱机退快速档
  const photoModel = ramGB >= 12 ? 'onnxsr-realesrgan' : 'onnxsr-fast';
  const ck = content?.kind || '';
  /** @type {(model:string, detail:number, reason:string, label?:string) => AutoPlan} */
  const make = (model, detail, reason, label) => ({
    model,
    kind: ck || p.kind,
    label: label || content?.label || p.label,
    confidence: content?.confidence ?? p.confidence,
    detail,
    denoise: false,
    brighten: 1,
    reason,
  });

  let plan;
  if (ck === 'document') {
    plan = make('sharp-standard', 1, '文档/截图：改用插值保边，避免 AI 重绘小字', '文档');
  } else if (ck === 'person') {
    plan = make(photoModel, 1, '人物：AI 重建皮肤与发丝，锐化保持克制，避免毛孔噪点被放大', '人物');
  } else if (ck === 'landscape') {
    plan = make(photoModel, 1.05, '风景：AI 重建远景纹理与边缘，轻微加强清晰度', '风景');
  } else if (ck === 'product') {
    plan = make('onnxsr-fast', 1.15, '产品图：AI 补细节，同时加强主体边缘，避免发灰', '产品');
  } else if (ck === 'anime' || (!ck && p.kind === 'anime')) {
    // 动漫/插画用 anime6B 专用网络：照片模型会把平涂涂成油彩、把线条磨圆
    plan = make('onnxsr-anime', 1.2, '动漫/插画：anime 6B 专用网络重建线条，再适度锐化', '动漫');
  } else if (ck) {
    plan = make(photoModel, 1, `${content?.label || '画面'}：AI 重建纹理与边缘，再做亮度通道锐化`, content?.label);
  } else if (p.kind === 'document' || p.kind === 'screenshot' || p.kind === 'graphic') {
    plan = make('sharp-standard', 1, '截图/图形：没有可重建的纹理，插值 + 锐化更干净');
  } else if (p.kind === 'product') {
    // 没有内容识别时不下「产品」结论，只当作白底照片处理，宁可少打标也不要打错
    plan = make(photoModel, 1.1, '白底主体：AI 重建纹理与边缘，并加强主体清晰度', '白底图');
  } else if (p.kind === 'lowlight') {
    plan = make(photoModel, 0.9, '暗光：先提亮再超分，锐化收一点避免放大噪点');
  } else if (p.kind === 'noisy') {
    plan = make('onnxsr-fast', 0.8, '高噪点：先轻度抑噪再超分，降低锐化避免噪点被当细节');
  } else {
    plan = make(photoModel, 1, '照片：AI 重建纹理与边缘，再做亮度通道锐化');
  }

  // 技术缺陷是「修饰」而不是「类型」：人物/产品同样可能暗、可能噪
  if (p.kind === 'lowlight') {
    plan.brighten = 1.08;
    plan.detail = Math.min(plan.detail, 0.95);
    plan.reason += '；先提亮再超分';
  }
  if (p.kind === 'noisy') {
    plan.denoise = true;
    plan.detail = Math.min(plan.detail, 0.85);
    plan.reason += '；先抑噪再超分';
  }
  return plan;
}
