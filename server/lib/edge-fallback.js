// @ts-check
/**
 * 扩图兜底：贴边的主体不能拿去延展。
 *
 * 边缘延展对「背景贴着边」是最优解，但主体（产品、箱体、桌腿）正好压在图片边上时，
 * 延展会把主体拉成一条条色带。所以先量一下这条边：
 *
 *   - 取这条边线上的像素，算中位数颜色（就是这条边的背景色）；
 *   - 统计偏离中位数太远的像素占比（主体 / 深色阴影）；
 *   - 占比超过阈值 → 这条边整条退回纯色（用中位数），不再延展。
 *
 * 阈值与 web/src/lib/edge-fallback.ts 完全一致（40 / 12%），否则预览和成品会对不上。
 */

/** RGB 欧氏距离超过它就算「偏离背景」 */
export const EDGE_TOLERANCE = 40;
/** 离群占比超过它就整条边退回纯色 */
export const EDGE_OUTLIER_RATIO = 0.12;

const hex = (r, g, b) =>
  `#${[r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;

const median = (list) => {
  if (!list.length) return 0;
  const arr = [...list].sort((a, b) => a - b);
  return arr[arr.length >> 1];
};

/**
 * 判断一条边是不是被主体压住。
 *
 * @param {Buffer|Uint8Array} data raw 像素（RGBA 或 RGB）
 * @param {number} W 原图宽
 * @param {number} H 原图高
 * @param {number} chn 通道数（3 / 4）
 * @param {'l'|'r'|'t'|'b'} side
 * @returns {{ color: string, solid: boolean, ratio: number }}
 */
export function edgeFallback(data, W, H, chn, side) {
  const n = side === 'l' || side === 'r' ? H : W;
  const step = Math.max(1, Math.floor(n / 240));
  const rs = [];
  const gs = [];
  const bs = [];
  for (let i = 0; i < n; i += step) {
    const x = side === 'l' ? 0 : side === 'r' ? W - 1 : i;
    const y = side === 't' ? 0 : side === 'b' ? H - 1 : i;
    const p = (y * W + x) * chn;
    rs.push(data[p]);
    gs.push(data[p + 1]);
    bs.push(data[p + 2]);
  }
  if (!rs.length) return { color: '#ffffff', solid: true, ratio: 1 };

  const mr = median(rs);
  const mg = median(gs);
  const mb = median(bs);
  let outliers = 0;
  for (let i = 0; i < rs.length; i++) {
    const d = Math.hypot(rs[i] - mr, gs[i] - mg, bs[i] - mb);
    if (d > EDGE_TOLERANCE) outliers += 1;
  }
  const ratio = outliers / rs.length;
  return { color: hex(mr, mg, mb), solid: ratio > EDGE_OUTLIER_RATIO, ratio };
}
