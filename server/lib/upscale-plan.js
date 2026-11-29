// @ts-check
/**
 * 多轮渐进放大规划（纯函数，便于单测）。
 *
 * 一次性把 1080p 拉到 8K（4 倍）会让插值 / 超分模型在单轮里“猜”太多像素，
 * 细节发糊、边缘出现涂抹和伪影。高画质目标改成多轮小倍率渐进放大：
 * 每一轮只放大 1.4~2 倍，最后再精确贴合到目标尺寸，失真明显更小。
 */

/** 4K 及以上算高画质：必须多轮，不能一轮拉到位 */
export function isHighQualityTarget(width, height) {
  const w = Math.max(0, Number(width) || 0);
  const h = Math.max(0, Number(height) || 0);
  return w >= 3840 || h >= 2160;
}

/**
 * @param {object} opts
 * @param {number} opts.curW
 * @param {number} opts.curH
 * @param {number} opts.targetW
 * @param {number} opts.targetH
 * @param {number} [opts.maxPerPass] 单轮最大倍率（AI 4×、插值 2×）
 * @param {number} [opts.maxRounds]
 * @param {number} [opts.minRounds] 高画质至少跑几轮
 * @param {boolean} [opts.integerScale] AI 引擎只接受整数倍率
 * @param {number} [opts.guardPixels] 单轮产物像素上限（内存保护）
 * @returns {{width:number,height:number,scale:number}[]} 每一轮的目标尺寸
 */
export function planUpscaleStages({
  curW,
  curH,
  targetW,
  targetH,
  maxPerPass = 2,
  maxRounds = 8,
  minRounds = 1,
  integerScale = false,
  guardPixels = Number.POSITIVE_INFINITY,
}) {
  const w = Math.max(1, Math.round(Number(curW) || 1));
  const h = Math.max(1, Math.round(Number(curH) || 1));
  const tw = Math.max(1, Math.round(Number(targetW) || 1));
  const th = Math.max(1, Math.round(Number(targetH) || 1));
  const needed = Math.max(tw / w, th / h);
  if (needed <= 1.02) return [];

  // 把总倍率平均拆到 n 轮，每轮倍率尽量小；整数倍率（AI）向上取整后产物可能略超目标，
  // 最后由 sharp 精确贴合，误差只会是几个百分点。
  const idealRounds = Math.ceil(Math.log(needed) / Math.log(Math.max(1.01, maxPerPass)));
  const rounds = Math.min(maxRounds, Math.max(minRounds, idealRounds));
  const factor = Math.pow(needed, 1 / rounds);
  const scale = integerScale
    ? Math.max(2, Math.min(maxPerPass, Math.ceil(factor)))
    : Math.min(maxPerPass, factor);

  const stages = [];
  let cw = w;
  let ch = h;
  for (let i = 0; i < rounds; i += 1) {
    const nextW = Math.round(cw * scale);
    const nextH = Math.round(ch * scale);
    if (nextW * nextH > guardPixels) break; // 内存保护：剩下的一点点交给最后的精确贴合
    stages.push({ width: nextW, height: nextH, scale });
    cw = nextW;
    ch = nextH;
    if (Math.max(tw / cw, th / ch) <= 1.02) break;
  }
  return stages;
}
