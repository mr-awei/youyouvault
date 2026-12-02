/**
 * 扩图预览的「边缘延展」几何。
 *
 * 以前扩出来的区域是**一块纯色**：颜色再准，背景只要有渐变或暗角，接缝处一定有色差。
 * 现在改成把原图最外一列 / 一行的像素向外拉伸：紧挨着边缘的那条线完全连续，
 * 明暗、饱和度跟着边缘一起走，不再依赖「取一个颜色」。
 *
 * 一共 8 块：4 条边 + 4 个角。每块内部放一张同尺寸的图，用 transform 把
 * 「1 像素宽的边线」放大成整块 —— 缩放是以那条边线为原点做的，所以除了这条线，
 * 其余内容都溢出到容器外被裁掉，不会露出图片中间（主体）的内容。
 *
 * 坐标系与裁切台一致：都是格子内的像素坐标（左上角为 0）。
 */

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface EdgePatch {
  key: string;
  /** 容器（裁到这一块） */
  box: Rect;
  /** 里面那张原图的位置与尺寸（始终是 frame 大小） */
  img: Rect;
  transform: string;
  transformOrigin: string;
}

/** 小于这个宽度就不画了（多半是四舍五入的浮点误差） */
const MIN = 0.5;

export interface EdgeBands {
  l: number;
  r: number;
  t: number;
  b: number;
}

/** 四条边各自被扩出去多少（没扩的是 0） */
export function edgeBands(frame: Rect, out: Rect): EdgeBands {
  if (!(frame.width > 1) || !(frame.height > 1)) return { l: 0, r: 0, t: 0, b: 0 };
  return {
    l: Math.max(0, frame.left - out.left),
    r: Math.max(0, out.left + out.width - (frame.left + frame.width)),
    t: Math.max(0, frame.top - out.top),
    b: Math.max(0, out.top + out.height - (frame.top + frame.height)),
  };
}

/**
 * 判定为「主体贴边」的边，退回纯色时该盖住哪一块。
 * 铺满整条带（含两端的角），所以角部由后画的纯色覆盖，不会露出延展出来的主体条纹。
 */
export function solidBands(
  frame: Rect,
  out: Rect,
  solid: { l?: boolean; r?: boolean; t?: boolean; b?: boolean }
): { key: string; box: Rect }[] {
  const b = edgeBands(frame, out);
  const fR = frame.left + frame.width;
  const fB = frame.top + frame.height;
  const list: { key: string; box: Rect }[] = [];
  if (solid.l && b.l >= MIN) {
    list.push({ key: 'sl', box: { left: out.left, top: out.top, width: b.l, height: out.height } });
  }
  if (solid.r && b.r >= MIN) {
    list.push({ key: 'sr', box: { left: fR, top: out.top, width: b.r, height: out.height } });
  }
  if (solid.t && b.t >= MIN) {
    list.push({ key: 'st', box: { left: out.left, top: out.top, width: out.width, height: b.t } });
  }
  if (solid.b && b.b >= MIN) {
    list.push({ key: 'sb', box: { left: out.left, top: fB, width: out.width, height: b.b } });
  }
  return list;
}

export function edgePatches(frame: Rect, out: Rect): EdgePatch[] {
  // 图还没加载 / 尺寸为 0 时不做任何事
  if (!(frame.width > 1) || !(frame.height > 1)) return [];
  const fR = frame.left + frame.width;
  const fB = frame.top + frame.height;
  const oR = out.left + out.width;
  const oB = out.top + out.height;
  const { l: bandL, r: bandR, t: bandT, b: bandB } = edgeBands(frame, out);
  if (bandL < MIN && bandR < MIN && bandT < MIN && bandB < MIN) return [];

  const W = frame.width;
  const H = frame.height;
  // 原图放在容器里的位置：默认对齐；左/右带纵向对齐、上/下带横向对齐，所以不缩放另一轴
  const at = (left: number, top: number): Rect => ({ left, top, width: W, height: H });
  /** 最右一列的局部 x（缩放原点），最下一行的局部 y */
  const lastX = W - 1;
  const lastY = H - 1;

  const patches: EdgePatch[] = [];
  // —— 四条边 ——
  if (bandL >= MIN) {
    patches.push({
      key: 'l',
      box: { left: out.left, top: frame.top, width: bandL, height: H },
      img: at(1 - W, 0),
      transform: `scaleX(${bandL})`,
      transformOrigin: `${lastX}px 0px`,
    });
  }
  if (bandR >= MIN) {
    patches.push({
      key: 'r',
      box: { left: fR, top: frame.top, width: bandR, height: H },
      img: at(0, 0),
      transform: `scaleX(${bandR})`,
      transformOrigin: '0px 0px',
    });
  }
  if (bandT >= MIN) {
    patches.push({
      key: 't',
      box: { left: frame.left, top: out.top, width: W, height: bandT },
      img: at(0, 1 - H),
      transform: `scaleY(${bandT})`,
      transformOrigin: `0px ${lastY}px`,
    });
  }
  if (bandB >= MIN) {
    patches.push({
      key: 'b',
      box: { left: frame.left, top: fB, width: W, height: bandB },
      img: at(0, 0),
      transform: `scaleY(${bandB})`,
      transformOrigin: '0px 0px',
    });
  }
  // —— 四个角：用角上那一个像素往两边拉 ——
  if (bandL >= MIN && bandT >= MIN) {
    patches.push({
      key: 'lt',
      box: { left: out.left, top: out.top, width: bandL, height: bandT },
      img: at(0, 0),
      transform: `scaleX(${bandL}) scaleY(${bandT})`,
      transformOrigin: '0px 0px',
    });
  }
  if (bandR >= MIN && bandT >= MIN) {
    patches.push({
      key: 'rt',
      box: { left: fR, top: out.top, width: bandR, height: bandT },
      img: at(1 - W, 0),
      transform: `scaleX(${bandR}) scaleY(${bandT})`,
      transformOrigin: `${lastX}px 0px`,
    });
  }
  if (bandL >= MIN && bandB >= MIN) {
    patches.push({
      key: 'lb',
      box: { left: out.left, top: fB, width: bandL, height: bandB },
      img: at(0, 1 - H),
      transform: `scaleX(${bandL}) scaleY(${bandB})`,
      transformOrigin: `0px ${lastY}px`,
    });
  }
  if (bandR >= MIN && bandB >= MIN) {
    patches.push({
      key: 'rb',
      box: { left: fR, top: fB, width: bandR, height: bandB },
      img: at(1 - W, 1 - H),
      transform: `scaleX(${bandR}) scaleY(${bandB})`,
      transformOrigin: `${lastX}px ${lastY}px`,
    });
  }
  return patches;
}
