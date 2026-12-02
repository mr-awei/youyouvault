/**
 * 扩图兜底的判定：贴边的主体不能拿去延展。
 *
 * 边缘延展对「背景贴着边」是最优解，但如果主体（产品、箱体、桌腿）正好压在图片边上，
 * 直接延展会把主体拉成一条条色带。所以先量一下这条边：
 *
 *   - 取这一条边线上的像素，算出中位数颜色（就是这条边的背景色）；
 *   - 统计离这个中位数太远的像素占比（主体 / 深色阴影）；
 *   - 占比超过阈值 → 这条边整条退回纯色（用中位数），不再延展。
 *
 * 阈值按 RGB 欧氏距离算：白底上的黑色产品距离 400+，一眼就分得开；
 * 背景自己的渐变 / 暗角一般只有 5~20，不会被误判。
 */

export type EdgeSide = 'l' | 'r' | 't' | 'b';

export interface EdgeSample {
  /** 这条边的背景色（#rrggbb） */
  color: string;
  /** true = 这条边被主体占据太多，扩图应该退回纯色 */
  solid: boolean;
  /** 离群像素占比，0~1，便于调试 / 打日志 */
  ratio: number;
}

/** RGB 欧氏距离超过它就算「偏离背景」 */
export const EDGE_TOLERANCE = 40;
/** 离群占比超过它就整条边退回纯色 */
export const EDGE_OUTLIER_RATIO = 0.12;

const hex = (r: number, g: number, b: number) =>
  `#${[r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;

const median = (list: number[]) => {
  if (!list.length) return 0;
  const arr = [...list].sort((a, b) => a - b);
  return arr[arr.length >> 1];
};

/**
 * 判定一条边。
 *
 * @param data RGBA 像素，长度 = size × size × 4
 * @param size 采样画布边长
 * @param side l / r / t / b
 */
export function edgeFallback(
  data: Uint8ClampedArray | number[],
  size: number,
  side: EdgeSide
): EdgeSample {
  const n = size;
  // 一条边可能有几千像素，隔几个取一个就够判断占比了
  const step = Math.max(1, Math.floor(n / 240));
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  for (let i = 0; i < n; i += step) {
    const x = side === 'l' ? 0 : side === 'r' ? n - 1 : i;
    const y = side === 't' ? 0 : side === 'b' ? n - 1 : i;
    const p = (y * size + x) * 4;
    // 透明像素不算数（圆形遮罩或 PNG 留白）
    if ((data[p + 3] ?? 255) < 8) continue;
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
