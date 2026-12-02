/**
 * 画笔 / 套索的「相邻背景色」取色。
 *
 * 一张图里背景往往不止一种颜色：产品放在白桌面上、另一侧是灰墙，或者背景本身有渐变。
 * 整张图只估一个色会把 A 处的补色涂到 B 处，所以这里改成**按这一笔周围**取色：
 *
 * - 画笔：沿路径向两侧的环带取样，笔迹本身不参与；
 * - 套索：沿多边形轮廓向外侧取样，选区内部不参与。
 *
 * 取样结果先找出现最多的颜色（量化成 16 级箱），箱占比太低时退回中位数 ——
 * 背景通常是一大片同色，众数比中位数更不容易被环带里的小块主体带偏；
 * 真遇上杂色环带就退回中位数，至少不会挑出一个刺眼的颜色。
 */

export type Pt = [number, number];

export interface SampleMask {
  kind: 'brush' | 'poly';
  points: Pt[];
  /** 画笔粗细（相对图宽） */
  width?: number;
}

/** 夹到 0~max：画布外的采样点取最近的边缘像素 */
const clampPx = (v: number, max: number) => (v < 0 ? 0 : v > max ? max : v);

/** 沿折线按固定步长取点，同时给出该处的单位法线（左法线） */
function walkPath(
  points: Pt[],
  closed: boolean,
  step: number,
  cb: (x: number, y: number, nx: number, ny: number) => void
) {
  const n = points.length;
  const segs = closed ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const a = points[i];
    const b = points[(i + 1) % n];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len < 1e-9) continue;
    const nx = -dy / len;
    const ny = dx / len;
    const steps = Math.max(1, Math.ceil(len / step));
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      cb(a[0] + dx * t, a[1] + dy * t, nx, ny);
    }
  }
}

/** 多边形有符号面积：正 = 顺时针（屏幕坐标 y 向下） */
function signedArea(points: Pt[]) {
  let s = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s / 2;
}

const toHex = (r: number, g: number, b: number) =>
  `#${[r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;

/** 环带里出现最多的颜色；挑不出来（纯杂色）就用中位数 */
function pickColor(samples: number[]): string | null {
  const total = samples.length / 3;
  if (!total) return null;
  // samples 是三通道平铺的数组
  const bins = new Map<number, { n: number; r: number; g: number; b: number }>();
  for (let i = 0; i < samples.length; i += 3) {
    const r = samples[i];
    const g = samples[i + 1];
    const b = samples[i + 2];
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const hit = bins.get(key);
    if (hit) {
      hit.n += 1;
      hit.r += r;
      hit.g += g;
      hit.b += b;
    } else {
      bins.set(key, { n: 1, r, g, b });
    }
  }
  let best: { n: number; r: number; g: number; b: number } | null = null;
  for (const v of bins.values()) if (!best || v.n > best.n) best = v;
  // 15% 以上认为「这就是背景色」；再低说明环带里没有主导色
  if (best && best.n / total >= 0.15) return toHex(best.r / best.n, best.g / best.n, best.b / best.n);

  const med = (pick: (i: number) => number) => {
    const arr: number[] = [];
    for (let i = 0; i < samples.length; i += 3) arr.push(pick(i));
    arr.sort((a, b) => a - b);
    return arr[arr.length >> 1];
  };
  return toHex(med((i) => samples[i]), med((i) => samples[i + 1]), med((i) => samples[i + 2]));
}

/**
 * 取蒙版周围的背景色，返回 `#rrggbb`；采样不到（命中画布外 / 没有像素）返回 null，
 * 调用方回退到全局填充色。
 *
 * @param data RGBA 像素，长度 = size × size × 4
 * @param size 采样画布的边长（正方形）
 * @param mask 归一化坐标的笔触 / 选区
 * @param padPx 取样环带距蒙版边缘的像素距离（采样画布坐标系）
 */
export function sampleBackgroundColor(
  data: Uint8ClampedArray | number[],
  size: number,
  mask: SampleMask,
  padPx = 2
): string | null {
  const pts = mask.points;
  if (!pts.length || size <= 0) return null;
  const samples: number[] = [];
  /**
   * 传进来的是归一化坐标，这里才换成像素。
   * 点在原图外（涂抹落在扩图区上）就夹到最近的边缘像素 —— 扩出来的区域显示的正是这圈边缘色，
   * 所以「相邻背景色」在扩图区里也说得通。
   */
  const push = (nx: number, ny: number) => {
    const x = clampPx(nx * (size - 1), size - 1);
    const y = clampPx(ny * (size - 1), size - 1);
    const i = (Math.round(y) * size + Math.round(x)) * 4;
    if ((data[i + 3] ?? 255) < 8) return;
    samples.push(data[i], data[i + 1], data[i + 2]);
  };

  if (mask.kind === 'brush') {
    const w = Math.max(0.002, mask.width || 0.03);
    const r = (w * size) / 2;
    // 两圈环带：贴边一圈、再外扩一点，样本翻倍但不碰笔迹本身
    const rings = [r + padPx, r + padPx * 2.5];
    const ring = (x: number, y: number) => {
      for (const d of rings) {
        for (let k = 0; k < 8; k++) {
          const a = (Math.PI * 2 * k) / 8;
          push(x + (Math.cos(a) * d) / size, y + (Math.sin(a) * d) / size);
        }
      }
    };
    if (pts.length === 1) ring(pts[0][0], pts[0][1]);
    else walkPath(pts, false, Math.max(1 / size, Math.min(0.01, w / 2)), ring);
  } else {
    if (pts.length < 3) {
      // 未闭合的套索按折线处理：两侧各取一条带
      walkPath(pts, false, 2 / size, (x, y, nx, ny) => {
        for (const d of [padPx, padPx * 2]) {
          push(x + (nx * d) / size, y + (ny * d) / size);
          push(x - (nx * d) / size, y - (ny * d) / size);
        }
      });
    } else {
      const dir = signedArea(pts) >= 0 ? -1 : 1; // 外法线 = 左法线 × dir
      walkPath(pts, true, 2 / size, (x, y, nx, ny) => {
        for (const d of [padPx, padPx * 2]) {
          push(x + (nx * dir * d) / size, y + (ny * dir * d) / size);
        }
      });
    }
  }
  return pickColor(samples);
}
