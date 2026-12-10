import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { EditJobStatus } from '../types';
import { api } from '../api';
import { useJobProgress } from '../hooks/useJobProgress';
import CropOverlay, { initialRect, type CropRect } from './CropOverlay';
import CropSettings, {
  cropOutputSize,
  cropRatioStr,
  defaultCropControls,
  ratioWH,
  type CropControlState,
  type CropPresetKey,
} from './CropSettings';
import SaveModeBlock, { SAVE_MODE_DEFAULT, type SaveModeState } from './SaveModeBlock';
import { IconClose, IconExpand } from './Icons';
import { confirmDialog } from './Dialogs';
import { sampleBackgroundColor } from '../lib/paint-fill';
import { edgePatches, solidBands } from '../lib/edge-extend';
import { edgeFallback } from '../lib/edge-fallback';
import { useDiscardGuard } from '../hooks/useDiscardGuard';
import i18n from '../i18n';

/** 裁切台要用的最小图片信息（来自当前页选中项） */
export interface CropItem {
  id: number;
  title: string;
  thumb: string;
  url: string;
  width: number;
  height: number;
  /**
   * 条码流程专用：图片还在输出文件夹里、尚未入库，没有图库 id。
   * 有这个字段时走 /api/barcode/crop-rects 按路径裁，不走图库的批量编辑任务。
   */
  source?: { dir: string; file: string; code: string };
  /** 分组键（条码流程里就是产品文件夹/编码），用于按文件夹分块显示与逐个保存 */
  group?: string;
}

/** 五档预览尺寸；默认「中小」，最小 140、最大 760 之间可无级拖动 */
const CELL_PRESETS = [
  { key: 180, label: i18n.t('k391b8fa9') },
  { key: 300, label: i18n.t('k412419fc') },
  { key: 420, label: i18n.t('kaed1dfbc') },
  { key: 560, label: i18n.t('k6bed0cda') },
  { key: 720, label: i18n.t('kab18e30c') },
];
const CELL_MIN = 140;
const CELL_MAX = 760;
const CELL_STEP = 10;
const CELL_DEFAULT = 300; // 中小

/** 吸管放大镜的尺寸与放大倍数（8 倍：一个像素 = 8px 方格，够看清边缘像素） */
const LOUPE_SIZE = 88;
const LOUPE_ZOOM = 8;

/** Ctrl + 滚轮缩放的上限与每格倍率（1.15 一格，滚几下手感不至于失控） */
const ZOOM_MAX = 8;
const ZOOM_STEP = 1.15;

/**
 * 吸管光标：24×24 双描边 SVG（白底 + 黑芯），热点落在笔尖 (2,22)。
 *
 * 之前吸管工具用的是系统 crosshair：扩图区是纯黑/纯白底，一根细线几乎看不见，
 * 用户的第一反应就是「鼠标没了」。而且没有吸管形状，也看不出当前是取色状态。
 * data URI 里的光标最大 32×32，24×24 在 Windows 的 100%/150% 缩放下都清晰。
 */
const PICK_CURSOR = `url("data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke-linecap="round" stroke-linejoin="round">' +
    '<g stroke="#ffffff" stroke-width="4.2"><path d="m13.4 6.6 4 4M3.8 20.2l4.4-1 9.9-9.9a2.8 2.8 0 0 0-4-4l-9.9 9.9z"/></g>' +
    '<g stroke="#101014" stroke-width="1.6"><path d="m13.4 6.6 4 4M3.8 20.2l4.4-1 9.9-9.9a2.8 2.8 0 0 0-4-4l-9.9 9.9z"/></g>' +
    '</svg>'
)}") 2 22, crosshair`;

/** 手选色预设：白底商品图占绝大多数，先用一组灰阶，省得每次去调色板里挑 */
const PRESET_FILLS = ['#ffffff', '#f7f7f7', '#ededed', '#e0e0e0', '#cccccc', '#b0b0b0', '#8a8a8a', '#141414'];

const aspectOf = (it: { width: number; height: number }) => (it.width > 0 && it.height > 0 ? it.width / it.height : 1);

/**
 * 构图工具。扩图/补色/裁切是同一件事的三种操作，所以放在同一层：
 * - rect：拖动方框（按住 Shift 才能拖到原图外面 = 扩图）
 * - brush / lasso：涂掉条码、胶带这类穿帮
 * - pick：吸管取色（扩出来的区域和涂抹都用这个颜色）
 */
export type PaintTool = 'rect' | 'brush' | 'lasso' | 'pick';

/**
 * 每个工具的一句话说明，直接显示在按钮下面。
 * 之前只有光标形状变化（吸管在图片外还是普通箭头），点了工具看不出有没有生效。
 */
const TOOL_HINTS: Record<PaintTool, string> = {
  rect: '选框：拖动方框调构图；要拖出图片外面（扩图）得按住 Shift',
  brush: '画笔：按住涂抹穿帮处，用填充色盖住',
  lasso: '套索：按住拖一圈或逐点圈选（双击闭合），松手 1 秒后填色；Ctrl+滚轮放大，空格+拖动平移',
  pick: '吸管：在画面上点一下取色；鼠标只要在这个窗口里就是吸管，取完还是吸管',
};

/** 一笔涂抹；坐标相对原图归一化（0~1），扩图后依然贴在主体上 */
export interface PaintMask {
  kind: 'brush' | 'poly';
  points: [number, number][];
  /** 画笔粗细：相对原图宽度 */
  width?: number;
  /**
   * 这一笔自己的颜色（自动填色时从周围背景取到的）。
   * 不填就用全局填充色；带了这个字段，重涂不同区域时各用各的背景色。
   */
  color?: string;
}

/** 套索松手后等这么久再落成填充：这段时间只显示黑色虚线轨迹，一眼能看清圈到哪 */
const LASSO_SETTLE_MS = 1000;

/** 一步可撤销的操作；undo / redo 都存快照，不依赖调用时的闭包 */
type HistoryStep = { undo: () => void; redo: () => void };
/** 撤销栈上限：再多也没人一步步退回去，占内存 */
const HISTORY_MAX = 100;

/** 每边允许向外扩的比例（22%）；再大画布会很难看，也容易误拖 */
const EXPAND_MAX = 0.22;

const hexOfRgb = (r: number, g: number, b: number) =>
  `#${[r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;

/** 单张缩略图 + 独立裁切框（框铺在图片真实显示区域内，等比 letterbox） */
function CropCell({
  item,
  cell,
  ratio,
  rect,
  index,
  autoFocus,
  onChange,
  onFocus,
  allowExpand = false,
  color,
  masks,
  tool = 'rect',
  brushSize,
  autoFill = true,
  onColor,
  onAutoColor,
  onMasks,
  onPaintFocus,
  onCommit,
  autoTick = 0,
}: {
  item: CropItem;
  cell: number;
  ratio: string;
  rect: CropRect;
  index: number;
  autoFocus: boolean;
  onChange: (r: CropRect) => void;
  onFocus: () => void;
  /** 递增即「这张重新算一遍背景色」 */
  autoTick?: number;
  /** 条码流程：允许扩图与补色 */
  allowExpand?: boolean;
  /** 扩图填充色 / 涂抹色 */
  color?: string;
  masks?: PaintMask[];
  tool?: PaintTool;
  /** 画笔粗细（相对原图宽度） */
  brushSize?: number;
  /** 自动填色：画笔 / 套索各取自己周围的背景色，而不是整张图一个颜色 */
  autoFill?: boolean;
  /** 拖框结束（松手）时回调：往撤销栈记一步 */
  onCommit?: () => void;
  onColor?: (hex: string) => void;
  onAutoColor?: (hex: string) => void;
  onMasks?: (list: PaintMask[]) => void;
  onPaintFocus?: () => void;
}) {
  const aspect = aspectOf(item);
  const ex = allowExpand ? EXPAND_MAX : 0;
  // 允许扩图时给四周留出余量，框拖出去后能看到扩出来的颜色
  const usable = cell / (1 + 2 * ex);
  let iw = usable;
  let ih = usable / aspect;
  if (ih > usable) {
    ih = usable;
    iw = usable * aspect;
  }
  const baseFrame = { left: (cell - iw) / 2, top: (cell - ih) / 2, width: iw, height: ih };
  /**
   * 缩放 / 平移视图（Ctrl + 滚轮缩放，空格 + 拖动平移）。
   * z=1 且没平移就是普通的 contain 摆放；panX/panY 是相对「居中位置」的像素偏移。
   * 套索要沿着条码、胶带的边缘走，1:1 显示下几个像素就圈歪，所以必须能放大精修。
   */
  const [view, setView] = useState({ z: 1, panX: 0, panY: 0 });
  const zoomed = view.z > 1.0001;
  /**
   * 缩放只改「图片摆在格子里哪一块」这一个量 —— 扩图补色、涂抹 SVG、裁切框全都从 frame
   * 反推坐标，所以放大以后它们自动跟着走，不用各自再算一遍变换。
   */
  const frame = useMemo(() => {
    const { left: bl, top: bt, width: bw, height: bh } = baseFrame;
    if (view.z <= 1.0001) return { left: bl, top: bt, width: bw, height: bh };
    const sw = bw * view.z;
    const sh = bh * view.z;
    const wantLeft = (cell - sw) / 2 + view.panX;
    const wantTop = (cell - sh) / 2 + view.panY;
    // 图比格子大时允许平移，但不能把图片边缘挪进格子里（会露出底色）；比格子小时锁定居中
    const left = sw >= cell ? Math.min(0, Math.max(cell - sw, wantLeft)) : (cell - sw) / 2;
    const top = sh >= cell ? Math.min(0, Math.max(cell - sh, wantTop)) : (cell - sh) / 2;
    return { left, top, width: sw, height: sh };
  }, [view, cell, baseFrame.left, baseFrame.top, baseFrame.width, baseFrame.height]);
  const outW = Math.round(rect.w * (item.width || 0));
  const outH = Math.round(rect.h * (item.height || 0));
  // 框超出原图 = 需要扩图
  const extended =
    rect.x < -1e-6 || rect.y < -1e-6 || rect.x + rect.w > 1 + 1e-6 || rect.y + rect.h > 1 + 1e-6;
  const painted = (masks?.length || 0) > 0;

  const boxRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [imgReady, setImgReady] = useState(false);
  /** 正在画的一笔（不提交，只为实时预览） */
  const [drawing, setDrawing] = useState<PaintMask | null>(null);
  /** 套索：已点的顶点（点完双击闭合） */
  const [lasso, setLasso] = useState<[number, number][]>([]);
  const [hover, setHover] = useState<[number, number] | null>(null);
  /**
   * 吸管放大镜只给「鼠标真的在上面」的那一格挂载。
   * 条码流程动辄几百张图，给每一格都建一张 88×88 画布是白吃几十 MB 内存。
   */
  const [loupeOn, setLoupeOn] = useState(false);
  /** 吸管放大镜：位置与像素都直接改 DOM，不走 state —— 每移动一像素就重渲染整格（含 SVG 蒙版）太贵 */
  const loupeRef = useRef<HTMLDivElement | null>(null);
  /** 取色用的 1×1 画布：放大镜每次 pointermove 都要读一次像素，别每次都新建 */
  const pxCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const loupeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const loupeHexRef = useRef<HTMLSpanElement | null>(null);
  const drawingRef = useRef<PaintMask | null>(null);
  drawingRef.current = drawing;
  const lassoRef = useRef<[number, number][]>([]);
  lassoRef.current = lasso;
  /** 套索是否按下（按下 = 自由圈选，松手闭合；没按下 = 逐点 + 双击闭合） */
  const lassoDownRef = useRef(false);
  /** 本次按下之后追加了几个采样点：>=3 说明用户是在拖一圈，而不是连点取点 */
  const lassoTapRef = useRef(0);
  /** 这张图是否已经按需估过背景色（涂抹时用） */
  const bgTriedRef = useRef(false);
  /** 定时器回调里拿不到新的 props，提交时统一从这份 ref 取 */
  const masksRef = useRef<PaintMask[]>(masks || []);
  masksRef.current = masks || [];
  const onMasksRef = useRef(onMasks);
  onMasksRef.current = onMasks;
  /** 取样画布：128×128 足够判断背景色，比按原图分辨率读像素省几十倍内存 */
  const sampleRef = useRef<HTMLCanvasElement | null>(null);
  /** 另一张取样画布：只画原图，用来判断四条边是不是被主体压住（不含已补的色） */
  const edgeSampleRef = useRef<HTMLCanvasElement | null>(null);
  /** 套索松手后的落定定时器，以及这段时间里等待提交的选区 */
  const lassoTimerRef = useRef<number | null>(null);
  const pendingLassoRef = useRef<{ points: [number, number][]; color?: string } | null>(null);

  const fillColor = color || '#ffffff';
  const outRect = {
    left: frame.left + rect.x * frame.width,
    top: frame.top + rect.y * frame.height,
    width: Math.max(1, rect.w * frame.width),
    height: Math.max(1, rect.h * frame.height),
  };
  // 涂抹预览：已提交的 + 正在画的（套索落定前只画虚线，不参与填充）
  const previewMasks: PaintMask[] = [...(masks || [])];
  if (drawing) previewMasks.push(drawing);
  /** 套索轨迹：拖动中跟着指针长，松手后保留到落定，全程只画黑色虚线 */
  const lassoPath =
    lasso.length > 1 ? (lassoDownRef.current || !hover ? lasso : [...lasso, hover]) : [];
  /** 每一笔用自己的颜色；没带颜色（手动模式）就跟全局填充色走 */
  const maskColor = (m: PaintMask) => m.color || fillColor;
  /**
   * 放大到 2 倍以上换大图：缩略图在几倍放大下就是一团马赛克，沿着条码边缘圈就没意义了。
   * 只换当前这一格 —— 几百张一起换大图会把内存吃穿。
   */
  const imgSrc = view.z >= 2 && item.url ? item.url : item.thumb || item.url;

  /**
   * 四条边的判定：主体贴边（离这条边的背景色太远）就不延展，整条边退回纯色，
   * 否则产品会被拉成一条条色带。这里和保存时后端用的是同一套阈值。
   */
  const edgeSample = useMemo(() => {
    // 只有真的扩出去了才需要判边：677 个格子每个都读一遍像素没必要
    if (!allowExpand || !imgReady || !extended) return null;
    const img = imgRef.current;
    if (!img || !img.naturalWidth) return null;
    const S = 128;
    try {
      let c = edgeSampleRef.current;
      if (!c) {
        c = document.createElement('canvas');
        c.width = S;
        c.height = S;
        edgeSampleRef.current = c;
      }
      const ctx = c.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.clearRect(0, 0, S, S);
      ctx.drawImage(img, 0, 0, S, S);
      const { data } = ctx.getImageData(0, 0, S, S);
      return {
        l: edgeFallback(data, S, 'l'),
        r: edgeFallback(data, S, 'r'),
        t: edgeFallback(data, S, 't'),
        b: edgeFallback(data, S, 'b'),
      };
    } catch {
      // 读不到像素就全按延展走（延展本身也是安全的）
      return null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowExpand, imgReady, extended]);
  const svgPoints = (pts: [number, number][]) =>
    pts
      .map((p) => `${(frame.left + p[0] * frame.width).toFixed(1)},${(frame.top + p[1] * frame.height).toFixed(1)}`)
      .join(' ');

  /**
   * 画面坐标 → 原图归一化坐标。
   *
   * 允许落在 [0,1] 之外：扩出来的区域也在原图坐标系里有位置（负值 / 大于 1），
   * 这样补色才能盖到扩图区上。上限收到裁切框，画到框外反正也看不见。
   */
  const toNormXY = (clientX: number, clientY: number): [number, number] => {
    const box = boxRef.current;
    if (!box) return [0, 0];
    const b = box.getBoundingClientRect();
    const x = (clientX - b.left - frame.left) / Math.max(1, frame.width);
    const y = (clientY - b.top - frame.top) / Math.max(1, frame.height);
    const lo = rect.x;
    const hi = rect.x + rect.w;
    const loY = rect.y;
    const hiY = rect.y + rect.h;
    return [
      Math.min(hi, Math.max(lo, x)),
      Math.min(hiY, Math.max(loY, y)),
    ];
  };

  const toNorm = (e: React.PointerEvent): [number, number] => toNormXY(e.clientX, e.clientY);

  /** 读原图某一点的真实像素色（归一化坐标）；取不到返回 null */
  const readPixel = (nx: number, ny: number): string | null => {
    const img = imgRef.current;
    if (!img) return null;
    const W = img.naturalWidth;
    const H = img.naturalHeight;
    if (!W || !H) return null;
    try {
      let c = pxCanvasRef.current;
      if (!c) {
        c = document.createElement('canvas');
        c.width = 1;
        c.height = 1;
        pxCanvasRef.current = c;
      }
      const ctx = c.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.clearRect(0, 0, 1, 1);
      // 点在扩图区上时夹到最近的边缘像素：那里显示的正是这圈颜色
      const px = Math.min(W - 1, Math.max(0, Math.round(nx * W)));
      const py = Math.min(H - 1, Math.max(0, Math.round(ny * H)));
      ctx.drawImage(img, -px, -py);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return hexOfRgb(d[0], d[1], d[2]);
    } catch {
      return null;
    }
  };

  /** 吸管取色：读到就写回去（取不到色就保持当前颜色） */
  const pickAt = (nx: number, ny: number) => {
    const hex = readPixel(nx, ny);
    if (hex && onColor) onColor(hex);
  };

  const hideLoupe = () => {
    if (loupeRef.current) loupeRef.current.style.display = 'none';
  };

  /**
   * 吸管放大镜：跟着指针显示周围的像素与色号。
   * 只改 DOM（left/top/文字 + canvas 像素），不触发 React 渲染 —— 一格里还有 SVG 蒙版和一堆图块，
   * 每次 pointermove 重渲染一次的话，几百张图的网格会直接卡死。
   */
  const moveLoupe = (clientX: number, clientY: number) => {
    const box = boxRef.current;
    const img = imgRef.current;
    const wrap = loupeRef.current;
    const cv = loupeCanvasRef.current;
    if (!box || !img || !wrap || !cv) return;
    const pt = toNormXY(clientX, clientY);
    const hex = readPixel(pt[0], pt[1]);
    if (!hex) return hideLoupe();
    const b = box.getBoundingClientRect();
    const x = clientX - b.left;
    const y = clientY - b.top;
    const off = 16;
    // 贴边时翻到另一侧，否则放大镜会被格子边缘裁掉
    const left = x + off + LOUPE_SIZE > b.width ? x - off - LOUPE_SIZE : x + off;
    const top = y + off + LOUPE_SIZE + 20 > b.height ? y - off - LOUPE_SIZE - 20 : y + off;
    wrap.style.display = 'block';
    wrap.style.left = `${Math.max(2, left)}px`;
    wrap.style.top = `${Math.max(2, top)}px`;
    if (loupeHexRef.current) loupeHexRef.current.textContent = hex.toUpperCase();

    const ctx = cv.getContext('2d');
    if (!ctx) return;
    const W = img.naturalWidth;
    const H = img.naturalHeight;
    const SRC = Math.max(1, LOUPE_SIZE / LOUPE_ZOOM);
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, LOUPE_SIZE, LOUPE_SIZE);
    const sx = Math.min(Math.max(0, pt[0] * W - SRC / 2), Math.max(0, W - SRC));
    const sy = Math.min(Math.max(0, pt[1] * H - SRC / 2), Math.max(0, H - SRC));
    ctx.drawImage(img, sx, sy, Math.min(SRC, W), Math.min(SRC, H), 0, 0, LOUPE_SIZE, LOUPE_SIZE);
    // 中心十字：标出「点下去取的就是这一像素」
    ctx.strokeStyle = 'rgba(255,255,255,.85)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(LOUPE_SIZE / 2 + 0.5, 0);
    ctx.lineTo(LOUPE_SIZE / 2 + 0.5, LOUPE_SIZE);
    ctx.moveTo(0, LOUPE_SIZE / 2 + 0.5);
    ctx.lineTo(LOUPE_SIZE, LOUPE_SIZE / 2 + 0.5);
    ctx.stroke();
  };

  /**
   * 自动背景色：取四边一圈像素的中位数，避开主体和阴影的干扰。
   * 返回值供「落笔时还没有可用颜色」的场合同步用（见 onDown），避免这一笔先用白色画下去。
   */
  const estimateBg = (): string | null => {
    const img = imgRef.current;
    if (!img || !onAutoColor) return null;
    try {
      const S = 64;
      const c = document.createElement('canvas');
      c.width = S;
      c.height = S;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(img, 0, 0, S, S);
      const { data } = ctx.getImageData(0, 0, S, S);
      const rs: number[] = [];
      const gs: number[] = [];
      const bs: number[] = [];
      const pad = 5;
      for (let y = 0; y < S; y++) {
        for (let x = 0; x < S; x++) {
          if (x >= pad && x < S - pad && y >= pad && y < S - pad) continue;
          const i = (y * S + x) * 4;
          rs.push(data[i]);
          gs.push(data[i + 1]);
          bs.push(data[i + 2]);
        }
      }
      if (!rs.length) return null;
      const med = (a: number[]) => a.sort((p, q) => p - q)[a.length >> 1];
      const hex = hexOfRgb(med(rs), med(gs), med(bs));
      onAutoColor(hex);
      return hex;
    } catch {
      /* 取不到就保持默认白 */
      return null;
    }
  };

  /**
   * 这一笔周围长什么样：把原图和**已经补过的色**一起画到 128×128 上再取样。
   * 取的是「用户看到的画面」而不是穿帮的原图 —— 在旧补色旁边再涂，取到的就是补上去的那块背景色。
   */
  const neighborColor = (mask: PaintMask): string | undefined => {
    const img = imgRef.current;
    if (!img || !img.naturalWidth) return undefined;
    const S = 128;
    try {
      let c = sampleRef.current;
      if (!c) {
        c = document.createElement('canvas');
        c.width = S;
        c.height = S;
        sampleRef.current = c;
      }
      const ctx = c.getContext('2d', { willReadFrequently: true });
      if (!ctx) return undefined;
      ctx.clearRect(0, 0, S, S);
      ctx.drawImage(img, 0, 0, S, S);
      for (const m of masksRef.current) {
        const col = m.color || fillColor;
        ctx.fillStyle = col;
        ctx.strokeStyle = col;
        ctx.beginPath();
        m.points.forEach((p, i) => (i ? ctx.lineTo(p[0] * S, p[1] * S) : ctx.moveTo(p[0] * S, p[1] * S)));
        if (m.kind === 'brush') {
          ctx.lineWidth = Math.max(1, (m.width || 0.03) * S);
          ctx.lineCap = 'round';
          ctx.lineJoin = 'round';
          if (m.points.length === 1) ctx.lineTo(m.points[0][0] * S + 0.1, m.points[0][1] * S);
          ctx.stroke();
        } else if (m.points.length > 2) {
          ctx.closePath();
          ctx.fill();
        }
      }
      const { data } = ctx.getImageData(0, 0, S, S);
      return sampleBackgroundColor(data, S, mask) || undefined;
    } catch {
      /* 取不到色（画布被污染等）就回退全局填充色 */
      return undefined;
    }
  };

  /** 清掉落定定时器（不动待提交的数据） */
  const clearLassoTimer = () => {
    if (lassoTimerRef.current != null) {
      window.clearTimeout(lassoTimerRef.current);
      lassoTimerRef.current = null;
    }
  };

  /** 待提交的套索立即落定：清虚线、把这一圈变成补色 */
  const commitPendingLasso = () => {
    const p = pendingLassoRef.current;
    clearLassoTimer();
    pendingLassoRef.current = null;
    if (!p) return;
    setLasso([]);
    setHover(null);
    onMasksRef.current?.([...masksRef.current, { kind: 'poly', points: p.points, color: p.color }]);
  };

  /**
   * 套索松手：先留 1 秒，这段时间只显示黑色虚线轨迹。
   * 用户看到的是「圈完 → 虚线停一下 → 变成填充」，而不是松手瞬间糊上一块色。
   */
  const settleLasso = (points: [number, number][]) => {
    // 与画笔同理：这一圈的颜色在落定时就定死，后面再取色不会把已填好的区域改掉
    const color = (autoFill ? neighborColor({ kind: 'poly', points }) : '') || fillColor;
    pendingLassoRef.current = { points, color };
    clearLassoTimer();
    lassoTimerRef.current = window.setTimeout(commitPendingLasso, LASSO_SETTLE_MS);
  };

  // 卸载时别把定时器留着：关窗后回调里 setState 只会刷警告
  useEffect(() => () => clearLassoTimer(), []);

  /** 缩放/平移要读「当前摆放」，但 effect 闭包里的值会过期，统一走 ref */
  const frameRef = useRef(frame);
  frameRef.current = frame;
  const baseFrameRef = useRef(baseFrame);
  baseFrameRef.current = baseFrame;
  const viewRef = useRef(view);
  viewRef.current = view;
  const cellRef = useRef(cell);
  cellRef.current = cell;

  /**
   * Ctrl + 滚轮缩放：锚点跟着指针，放大时指针底下那个像素不动。
   *
   * 必须走原生监听 + passive:false —— React 的 onWheel 是 passive 的，preventDefault 拦不住
   * 浏览器自己的整页缩放（Ctrl+滚轮在浏览器里正好就是缩放页面）。
   */
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const onWheel = (ev: WheelEvent) => {
      // 不按 Ctrl 就什么都不做：滚轮还是留给页面滚动，别把网格滚没了
      if (!ev.ctrlKey) return;
      ev.preventDefault();
      const b = el.getBoundingClientRect();
      const mx = ev.clientX - b.left;
      const my = ev.clientY - b.top;
      const cur = viewRef.current;
      const f = frameRef.current;
      const { width: bw, height: bh } = baseFrameRef.current;
      const c = cellRef.current;
      const z = Math.min(ZOOM_MAX, Math.max(1, cur.z * (ev.deltaY > 0 ? 1 / ZOOM_STEP : ZOOM_STEP)));
      if (z <= 1.0001) {
        setView({ z: 1, panX: 0, panY: 0 });
        return;
      }
      // 缩放前后指针下的那个像素要贴在同一处：按比例把当前摆放往外撑
      const k = z / cur.z;
      const left = mx - (mx - f.left) * k;
      const top = my - (my - f.top) * k;
      setView({ z, panX: left - (c - bw * z) / 2, panY: top - (c - bh * z) / 2 });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // 格子大小变了，锚点坐标就失效了：直接回到整图，免得那一格莫名其妙偏到角上
  useEffect(() => {
    setView({ z: 1, panX: 0, panY: 0 });
  }, [cell]);

  /** 平移手势：按下时记下当时的偏移，拖动按屏幕位移直接搬（1:1，格子本身没被缩放） */
  const panRef = useRef<{ sx: number; sy: number; panX: number; panY: number } | null>(null);
  const [panning, setPanning] = useState(false);
  /** 停手：松空格、切窗口、松鼠标都要走这里，否则抓手状态会卡住 */
  const stopPan = () => {
    panRef.current = null;
    setPanning(false);
  };
  const onPanDown = (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    panRef.current = {
      sx: e.clientX,
      sy: e.clientY,
      panX: viewRef.current.panX,
      panY: viewRef.current.panY,
    };
    setPanning(true);
  };
  const onPanMove = (e: React.PointerEvent) => {
    const p = panRef.current;
    if (!p) return;
    setView((v) => ({ ...v, panX: p.panX + (e.clientX - p.sx), panY: p.panY + (e.clientY - p.sy) }));
  };

  /**
   * 空格 = 临时抓手。
   *
   * 监听是常驻的（每个格子一份，但回调只读 ref、不做 setState，不放大就立刻返回），
   * 这样「先按住空格再滚轮放大」也能直接接着拖，不用重新按一次。
   */
  const [spaceDown, setSpaceDown] = useState(false);
  const zoomedRef = useRef(zoomed);
  zoomedRef.current = zoomed;
  useEffect(() => {
    const typing = (t: EventTarget | null) => {
      const el = t as HTMLElement | null;
      const tag = el?.tagName?.toLowerCase();
      return tag === 'input' || tag === 'textarea' || !!el?.isContentEditable;
    };
    const down = (e: KeyboardEvent) => {
      // 没放大就没有可平移的余量，空格还给页面滚动作数
      if (e.code !== 'Space' || !zoomedRef.current || typing(e.target)) return;
      // 放大时空格是「抓画面」，别顺手把网格滚走
      e.preventDefault();
      if (!e.repeat) setSpaceDown(true);
    };
    const up = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      // 拖着拖着松开空格：平移层会被卸载，指针捕获也就没了，手动收尾
      stopPan();
      setSpaceDown(false);
    };
    // 切到别的窗口时收不到 keyup：不主动清掉，抓手会一直卡着
    const blur = () => {
      stopPan();
      setSpaceDown(false);
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
    };
    // stopPan 只改 ref / state，不依赖别的值
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 缩回 1 倍：平移状态一并清掉，别让抓手残留在那张图上
  useEffect(() => {
    if (zoomed) return;
    stopPan();
    setSpaceDown(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoomed]);

  // 换了工具就别等了：那一圈立刻落定，否则用户切走再保存会丢掉这一笔
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (tool !== 'lasso' && pendingLassoRef.current) commitPendingLasso();
  }, [tool]);

  // 只在真的扩出去了才估背景色：几百个格子都算一遍没必要，缩略图解码也省下来
  useEffect(() => {
    if (!allowExpand || !imgReady || color || !extended) return;
    estimateBg();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowExpand, imgReady, color, extended]);

  // 「按图自动取背景」：用户点了就每张各自重算一次
  useEffect(() => {
    if (!autoTick || !allowExpand || !imgReady) return;
    estimateBg();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoTick, allowExpand, imgReady]);

  const painting = tool === 'brush' || tool === 'lasso' || tool === 'pick';

  const onDown = (e: React.PointerEvent) => {
    if (!painting) return;
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const pt = toNorm(e);
    onPaintFocus?.();
    // 涂抹也要用背景色盖：没扩图时上面的 effect 不会估色，这里按需补一次。
    // 顺手拿返回值当这一笔的兜底色 —— 只 setState 的话要等下一帧才生效，
    // 这一笔会先用白色画下去，等自动色回来时颜色已经定死了。
    let fallback = fillColor;
    if (!color && !bgTriedRef.current && tool !== 'pick') {
      bgTriedRef.current = true;
      fallback = estimateBg() || fallback;
    }
    if (tool === 'pick') {
      pickAt(pt[0], pt[1]);
      // 点完把放大镜留在原地：用户能看到「取到的就是这个色」，不用再移回去核对
      moveLoupe(e.clientX, e.clientY);
      return;
    }
    if (tool === 'brush') {
      const m: PaintMask = { kind: 'brush', points: [pt], width: brushSize || 0.03 };
      // 按下就把颜色定死，整笔一个色（后端一笔也只认一个色）。
      // 手动模式也必须当场写进 mask：只靠「跟着全局填充色走」的话，
      // 用户接着用吸管取下面的颜色时，上面补好的那块会一起变色 —— 上下两块被一个色绑死。
      const c = (autoFill ? neighborColor(m) : '') || fallback;
      setDrawing({ ...m, color: c });
      return;
    }
    // 上一圈还在等落定就直接收了，别把它丢了
    if (pendingLassoRef.current) commitPendingLasso();
    // 套索：按住拖一圈（松手落定）和逐点点击（双击落定）都支持
    lassoDownRef.current = true;
    lassoTapRef.current = 1;
    setLasso((prev) => [...prev, pt]);
    setHover(pt);
  };

  const onMove = (e: React.PointerEvent) => {
    if (!painting) return;
    const pt = toNorm(e);
    // 吸管：只跟放大镜，不留下任何图形
    if (tool === 'pick') {
      moveLoupe(e.clientX, e.clientY);
      return;
    }
    if (tool === 'lasso') {
      // 已经圈完在等落定的那 1 秒：鼠标只是路过，别把虚线又拉出一条尾巴
      if (pendingLassoRef.current) return;
      setHover(pt);
      const cur = lassoRef.current;
      // 没按下只是把橡皮筋接到指针；按下才是在自由圈选
      if (!lassoDownRef.current || !cur.length) return;
      const last = cur[cur.length - 1];
      // 采样太密只会让 SVG 变大，0.8% 一个点足够
      if (Math.hypot(pt[0] - last[0], pt[1] - last[1]) < 0.008) return;
      lassoTapRef.current += 1;
      setLasso([...cur, pt]);
      return;
    }
    if (tool !== 'brush' || !drawingRef.current) return;
    const cur = drawingRef.current;
    const last = cur.points[cur.points.length - 1];
    // 采样太密只会让 SVG 变大，1% 一个点足够
    if (Math.hypot(pt[0] - last[0], pt[1] - last[1]) < 0.006) return;
    const next: PaintMask = { ...cur, points: [...cur.points, pt] };
    setDrawing(next);
  };

  const onUp = () => {
    if (tool === 'lasso') {
      lassoDownRef.current = false;
      // 拖出来的一圈：松手就收（虚线先留 1 秒再落成填充），不用再双击
      if (lassoTapRef.current >= 3) closeLasso();
      lassoTapRef.current = 0;
      return;
    }
    if (tool !== 'brush') return;
    const cur = drawingRef.current;
    setDrawing(null);
    if (!cur || !onMasks) return;
    // 只点了一下：补一个极近的点，服务端才认这一笔（单点画不出 polyline）。
    // 不能再 clamp 到 0~1，否则在扩图区点的这一下会被拉回原图里
    const points: [number, number][] =
      cur.points.length === 1
        ? [cur.points[0], [cur.points[0][0] + 0.001, cur.points[0][1]]]
        : cur.points;
    onMasks([...masksRef.current, { ...cur, points }]);
  };

  /** 双击闭合 / 松手落定套索：虚线留 1 秒，再由定时器落成填充 */
  const closeLasso = () => {
    const pts = lassoRef.current;
    setHover(null);
    if (pts.length < 3) {
      setLasso([]);
      return;
    }
    settleLasso(pts);
  };

  return (
    <div
      className="cs-cell"
      style={{ width: cell }}
      onPointerDownCapture={(e) => {
        // Alt + 点击 = 临时吸管：不用先切工具，取完色还留在原来的工具上
        if (!allowExpand || !e.altKey || !onColor) return;
        e.preventDefault();
        e.stopPropagation();
        // 和吸管工具一样，「当前：xxx」跟色块要指向刚取过色的这张图
        onPaintFocus?.();
        const b = boxRef.current?.getBoundingClientRect();
        if (!b) return;
        pickAt(
          (e.clientX - b.left - frame.left) / Math.max(1, frame.width),
          (e.clientY - b.top - frame.top) / Math.max(1, frame.height)
        );
      }}
    >
      <div className="cs-box" ref={boxRef} style={{ width: cell, height: cell }}>
        {/* 扩图区：优先把原图最外一圈像素向外拉伸（颜色 / 亮度 / 饱和度连续）；
            哪条边被主体压着（偏离背景色太多）就整条退回纯色，免得把产品拉成条纹 */}
        {allowExpand &&
          extended &&
          (() => {
            const solid = {
              l: !!edgeSample?.l.solid,
              r: !!edgeSample?.r.solid,
              t: !!edgeSample?.t.solid,
              b: !!edgeSample?.b.solid,
            };
            const sideOf = (k: string) => k[k.length - 1] as 'l' | 'r' | 't' | 'b';
            const isSolidPatch = (key: string) =>
              key.split('').some((ch) => solid[ch as 'l' | 'r' | 't' | 'b']);
            return (
              <>
                {edgePatches(frame, outRect)
                  .filter((p) => !isSolidPatch(p.key))
                  .map((p) => (
                    <div
                      key={p.key}
                      style={{
                        position: 'absolute',
                        ...p.box,
                        overflow: 'hidden',
                        pointerEvents: 'none',
                      }}
                    >
                      <img
                        src={imgSrc}
                        alt=""
                        draggable={false}
                        style={{
                          position: 'absolute',
                          ...p.img,
                          maxWidth: 'none',
                          maxHeight: 'none',
                          transform: p.transform,
                          transformOrigin: p.transformOrigin,
                        }}
                      />
                    </div>
                  ))}
                {solidBands(frame, outRect, solid).map((s) => (
                  <div
                    key={s.key}
                    title="这条边有主体压着，改用这条边的背景色补齐"
                    style={{
                      position: 'absolute',
                      ...s.box,
                      background: edgeSample ? edgeSample[sideOf(s.key)].color : fillColor,
                      pointerEvents: 'none',
                    }}
                  />
                ))}
              </>
            );
          })()}
        <img
          className="cs-img"
          ref={imgRef}
          src={imgSrc}
          alt=""
          draggable={false}
          onLoad={() => setImgReady(true)}
          style={{ left: frame.left, top: frame.top, width: frame.width, height: frame.height }}
        />
        {/* 实时预览层：涂抹用 SVG 画（不用 canvas：几百个格子各开一张 canvas 会吃掉几百 MB） */}
        {((allowExpand && extended) || previewMasks.length > 0 || lassoPath.length > 1) && (
          <svg
            style={{
              position: 'absolute',
              left: 0,
              top: 0,
              width: cell,
              height: cell,
              pointerEvents: 'none',
              zIndex: 20,
            }}
            viewBox={`0 0 ${cell} ${cell}`}
          >
            {/* 不裁到原图：补色可以画到扩出来的区域上，超出格子自然被裁掉 */}
            <g>
              {previewMasks.map((m, i) => {
                const col = maskColor(m);
                if (m.kind === 'poly') {
                  // 后画的盖住先画的：对已填色区域再圈一次，就是用新颜色重新填
                  return <polygon key={i} points={svgPoints(m.points)} fill={col} />;
                }
                const sw = Math.max(1, (m.width || 0.03) * frame.width);
                // 刚按下还没移动：一个点画不出线，画个圆点，抬笔时手感才对得上
                if (m.points.length < 2) {
                  const p = m.points[0];
                  return (
                    <circle
                      key={i}
                      cx={frame.left + p[0] * frame.width}
                      cy={frame.top + p[1] * frame.height}
                      r={sw / 2}
                      fill={col}
                    />
                  );
                }
                return (
                  <polyline
                    key={i}
                    points={svgPoints(m.points)}
                    fill="none"
                    stroke={col}
                    strokeWidth={sw}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                );
              })}
              {/* 套索轨迹：落定前只画黑色虚线，松手 1 秒后才变成上面的填充。
                  深色照片上纯黑虚线看不见，所以垫一条半透明白色底衬（还是虚线为主体） */}
              {lassoPath.length > 1 && (
                <>
                  <polyline
                    points={svgPoints(lassoPath)}
                    fill="none"
                    stroke="rgba(255,255,255,.72)"
                    strokeWidth={3}
                    strokeDasharray="6 4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <polyline
                    points={svgPoints(lassoPath)}
                    fill="none"
                    stroke="rgba(0,0,0,.82)"
                    strokeWidth={1.5}
                    strokeDasharray="6 4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </>
              )}
            </g>
            {/* 原图边界：扩出去以后能看清哪块是照片、哪块是补的 */}
            {allowExpand && extended && (
              <rect
                x={frame.left}
                y={frame.top}
                width={frame.width}
                height={frame.height}
                fill="none"
                stroke="rgba(255,255,255,.6)"
                strokeDasharray="5 4"
              />
            )}
          </svg>
        )}
        <CropOverlay
          frame={frame}
          imageAspect={aspect}
          ratio={ratio}
          value={rect}
          onChange={onChange}
          expand={ex}
          onCommit={onCommit}
        />
        {/* 吸管放大镜：默认隐藏，取色时跟着指针走（位置/像素都直接改 DOM） */}
        {tool === 'pick' && loupeOn && (
          <div ref={loupeRef} className="cs-loupe" style={{ display: 'none' }}>
            <canvas ref={loupeCanvasRef} width={LOUPE_SIZE} height={LOUPE_SIZE} />
            <span ref={loupeHexRef} className="cs-loupe-hex" />
          </div>
        )}
        {/* 画笔/套索/吸管的操作层：盖在选框之上，切回「选框」才能拖框 */}
        {painting && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              zIndex: 45,
              // 吸管给专用光标：系统 crosshair 在黑底扩图区上几乎看不见，会被当成「鼠标没了」；
              // 按住空格时先告诉用户「现在是抓手，拖就行」
              cursor: zoomed && spaceDown ? 'grab' : tool === 'pick' ? PICK_CURSOR : 'crosshair',
              touchAction: 'none',
            }}
            onPointerDown={onDown}
            onPointerMove={onMove}
            onPointerUp={onUp}
            onPointerCancel={onUp}
            onPointerEnter={() => {
              if (tool === 'pick') setLoupeOn(true);
            }}
            onPointerLeave={() => {
              setLoupeOn(false);
              hideLoupe();
            }}
            onDoubleClick={(e) => {
              if (tool === 'lasso') {
                e.preventDefault();
                closeLasso();
              }
            }}
          />
        )}
        {/* 空格 + 拖动 = 平移。只在放大后挂，且盖在涂抹层之上：按住空格时优先接手手势 */}
        {zoomed && spaceDown && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              zIndex: 55,
              cursor: panning ? 'grabbing' : 'grab',
              touchAction: 'none',
            }}
            onPointerDown={onPanDown}
            onPointerMove={onPanMove}
            onPointerUp={stopPan}
            onPointerCancel={stopPan}
          />
        )}
        {/* 放大徽标：放在最上层，一眼看出现在是放大状态，点一下回整图 */}
        {zoomed && (
          <button
            type="button"
            className="cs-zoom-badge"
            title="当前放大倍数（Ctrl + 滚轮缩放，空格 + 拖动平移）；点一下回到整图"
            onClick={() => setView({ z: 1, panX: 0, panY: 0 })}
          >
            {view.z.toFixed(1)}×
          </button>
        )}
      </div>
      <div className="cs-cap">
        <span className="cs-idx" title="序号：按列表顺序，从 1 开始">
          {index + 1}
        </span>
        <span className="cs-name" title={item.title}>
          {item.title}
        </span>
        <span
          className="cs-size"
          title={[
            item.source ? `原图 ${item.width}×${item.height}` : '',
            `输出 ${outW}×${outH}（框内这部分裁出来就这么大）`,
            extended ? '扩：选框超出原图，四周会按边缘像素补背景' : '',
            painted ? '补：这张有画笔或套索补色' : '',
          ]
            .filter(Boolean)
            .join(' · ')}
        >
          {item.source ? `${item.width}×${item.height} → ` : ''}
          {outW}×{outH}
          {extended ? ' 扩' : ''}
          {painted ? ' 补' : ''}
        </span>
        <button
          className={`cs-focus-btn${autoFocus ? ' on' : ''}`}
          title={i18n.t('k9db2c088')}
          aria-label={i18n.t('k9db2c088')}
          onClick={onFocus}
          type="button"
        >
          ◎
        </button>
      </div>
    </div>
  );
}

interface Props {
  items: CropItem[];
  onClose: () => void;
  onToast?: (msg: string, kind?: 'info' | 'error') => void;
  /** 任务结束：刷新列表，让卡片拿到新尺寸/新缩略图 */
  onDone?: () => void;
  /** 条码 1:1 流程传 1:1；图库里沿用原来的 4:3 默认值 */
  defaultRatio?: CropPresetKey;
  /** 按 group 分块显示，每块可单独保存（条码流程按产品文件夹分） */
  grouped?: boolean;
  /**
   * 文件夹模式保存完回调：哪些文件夹真的被改写了、各几张。
   * 上层据此只上传改动过的文件夹，并给用户一份「改了哪些 / 哪些本来就合格」的清单。
   */
  onSaved?: (folders: { dir: string; code: string; files: number }[]) => void;
}

/**
 * 批量裁切台（对齐 Eagle 的批量裁剪）：
 * - 网格里每张图各自一个可拖拽/缩放的裁切框，所见即所裁
 * - 比例预设 1:1 / 4:3 / 3:2 / 16:9，竖版（3:4、9:16）由「竖版」按钮翻面，也可自由输入比例与输出长宽
 * - 「自动检测图像焦点」按显著度（轮廓 + 肤色 + 饱和度）把每张的框放到主体上
 * 处理走服务端异步任务（逐张独立 rect），进度轮询 /api/edit/job。
 */
export default function BatchCropStudio({
  items,
  onClose,
  onToast,
  onDone,
  defaultRatio,
  grouped,
  onSaved,
}: Props) {
  const [cell, setCell] = useState(CELL_DEFAULT);
  const [ctl, setCtl] = useState<CropControlState>(() => defaultCropControls(defaultRatio || '4:3'));
  const [rects, setRects] = useState<Record<number, CropRect>>({});
  /** 构图工具（扩图/涂抹/吸管）：只有条码文件夹模式才给用 */
  const [tool, setTool] = useState<PaintTool>('rect');
  /** 1~4 切工具：几百张图逐张点按钮太慢 */
  const toolKeys: Record<string, PaintTool> = { '1': 'rect', '2': 'brush', '3': 'lasso', '4': 'pick' };
  /** 画笔粗细：相对原图宽度（0.005~0.2） */
  const [brushSize, setBrushSize] = useState(0.03);
  /** 自动填色：画笔/套索各取自己周围的背景色，默认开 */
  const [autoFill, setAutoFill] = useState(true);
  /** 用户手动吸的填充色 */
  const [colors, setColors] = useState<Record<number, string>>({});
  /** 软件自动算出来的背景色（取图片四边中位数） */
  const [autoColors, setAutoColors] = useState<Record<number, string>>({});
  /** 每张图的涂抹（画笔 + 套索） */
  const [masks, setMasks] = useState<Record<number, PaintMask[]>>({});
  /** 最近涂过的那张：清除、显示当前色都针对它 */
  const [lastPaint, setLastPaint] = useState<number | null>(null);
  /**
   * 手选色的取色面板是否展开，以及十六进制输入草稿。
   *
   * 为什么不用原生 <input type="color">：桌面端（Electron）里它弹出的取色器带一个「吸管」按钮，
   * 那个按钮走的是 Chromium 的浏览器级取色服务，Electron 没实现 —— 点下去取色器不出现，
   * 系统光标却被隐藏掉，用户看到的就是「没有吸管、连鼠标都没了」，只能切窗口才恢复。
   * 这里改成自带的色板 + 十六进制输入，取色需求交给真正的「吸管」工具（在图上取）。
   */
  const [fillPanelOpen, setFillPanelOpen] = useState(false);
  const [hexDraft, setHexDraft] = useState('');
  /** 撤销 / 重做：按时间顺序记下「涂抹」和「改色」，Ctrl+Z 依次回退 */
  const undoRef = useRef<HistoryStep[]>([]);
  const redoRef = useRef<HistoryStep[]>([]);
  /** 只用来在栈变化后触发重渲染（按钮可用状态） */
  const [histVer, setHistVer] = useState(0);

  const pushStep = (step: HistoryStep) => {
    undoRef.current.push(step);
    if (undoRef.current.length > HISTORY_MAX) undoRef.current.shift();
    // 新的操作之后，原来的「重做」就作废了
    redoRef.current = [];
    setHistVer((v) => v + 1);
  };

  const doUndo = () => {
    const step = undoRef.current.pop();
    if (!step) return;
    step.undo();
    redoRef.current.push(step);
    setHistVer((v) => v + 1);
  };

  const doRedo = () => {
    const step = redoRef.current.pop();
    if (!step) return;
    step.redo();
    undoRef.current.push(step);
    setHistVer((v) => v + 1);
  };

  /** 涂抹变更（新增一笔 / 清空）：记一步历史，Ctrl+Z 能退回来 */
  const applyMasks = (id: number, next: PaintMask[]) => {
    const prev = masks[id] || [];
    if (prev === next) return;
    pushStep({
      undo: () => setMasks((p) => ({ ...p, [id]: prev })),
      redo: () => setMasks((p) => ({ ...p, [id]: next })),
    });
    setMasks((p) => ({ ...p, [id]: next }));
  };

  /** 改色（吸管 / 手选）：也记一步，取错色能退回去 */
  const applyColor = (id: number, hex: string | null) => {
    // 手动取色就是「我就要这个颜色」：自动填色会按笔触周围重新取样，把选好的色盖掉，
    // 所以取色时顺手关掉它（勾选框会同步取消，用户看得见，不会以为没生效）
    if (hex) setAutoFill(false);
    const prev = colors[id];
    if ((prev ?? null) === hex) return;
    const write = (v: string | undefined) => (p: Record<number, string>) => {
      const n = { ...p };
      if (v === undefined) delete n[id];
      else n[id] = v;
      return n;
    };
    pushStep({
      undo: () => setColors(write(prev)),
      redo: () => setColors(write(hex ?? undefined)),
    });
    setColors(write(hex ?? undefined));
  };

  const canUndo = histVer >= 0 && undoRef.current.length > 0;
  const canRedo = histVer >= 0 && redoRef.current.length > 0;

  /**
   * 拖框：一次拖拽只记一步。
   * CropOverlay 拖动时每帧都 onChange，所以按下时先存一份旧框，松手（onCommit）时再比一次 ——
   * 没变就不记（只是点了一下选框内部）。
   */
  const rectsRef = useRef(rects);
  rectsRef.current = rects;
  const rectBeforeRef = useRef<{ id: number; rect: CropRect } | null>(null);

  const onRectChange = (id: number, r: CropRect) => {
    if (!rectBeforeRef.current || rectBeforeRef.current.id !== id) {
      rectBeforeRef.current = { id, rect: rectsRef.current[id] ?? r };
    }
    setRects((p) => ({ ...p, [id]: r }));
  };

  const commitRect = (id: number) => {
    const before = rectBeforeRef.current;
    rectBeforeRef.current = null;
    if (!before || before.id !== id) return;
    const now = rectsRef.current[id];
    if (!now) return;
    const changed =
      Math.abs(before.rect.x - now.x) > 1e-6 ||
      Math.abs(before.rect.y - now.y) > 1e-6 ||
      Math.abs(before.rect.w - now.w) > 1e-6 ||
      Math.abs(before.rect.h - now.h) > 1e-6;
    if (!changed) return;
    pushStep({
      undo: () => setRects((p) => ({ ...p, [id]: before.rect })),
      redo: () => setRects((p) => ({ ...p, [id]: now })),
    });
  };
  /** 批量扩图：向四周扩百分之几 */
  const [growPct, setGrowPct] = useState(4);
  /** 递增触发「每张各自重算背景色」 */
  const [autoTick, setAutoTick] = useState(0);
  const [focusBusy, setFocusBusy] = useState(false);
  const [focusDone, setFocusDone] = useState(0);
  const [save, setSave] = useState<SaveModeState>(SAVE_MODE_DEFAULT);
  const [job, setJob] = useState<EditJobStatus | null>(null);
  const [starting, setStarting] = useState(false);
  /**
   * 文件夹模式的写回进度：图库任务有后端 job 的 done/total，
   * 原地覆盖这条路是自己按文件夹串行跑的，得自己记「第几个夹 / 共几个夹」。
   */
  const [applyRun, setApplyRun] = useState<{
    done: number;
    total: number;
    files: number;
    totalFiles: number;
    label: string;
  } | null>(null);
  /** 构图网格当前滚到第几个文件夹 */
  const gridWrapRef = useRef<HTMLDivElement | null>(null);
  const [groupPos, setGroupPos] = useState({ idx: 0, total: 0, key: '' });
  const startedRef = useRef(false);
  const errCount = useRef(0);
  const [pollErr, setPollErr] = useState('');
  // 同步锁：starting 是 state，确认弹窗 await 期间它还没生效，连点两次会起两个任务
  const startLock = useRef(false);

  const ratio = useMemo(() => ratioWH(ctl), [ctl]);
  const ratioStr = cropRatioStr(ctl);
  const autoFocus = ctl.autoFocus;
  const patchCtl = useCallback((p: Partial<CropControlState>) => setCtl((s) => ({ ...s, ...p })), []);

  /**
   * 手选色的目标图与当前色：涂抹面板所有「当前色」都按这一份显示。
   * 优先最近涂过的那张，没涂过就第一张 —— 和「当前：xxx」那行保持同一口径。
   */
  const fillTargetId = lastPaint ?? items[0]?.id ?? null;
  const fillColorNow =
    (fillTargetId != null && colors[fillTargetId]) ||
    (fillTargetId != null && autoColors[fillTargetId]) ||
    '#ffffff';

  /** 十六进制输入提交：容忍省略 # 与大小写；不合法就忽略，别把半个色号写进去 */
  const commitHex = () => {
    const m = /^#?([0-9a-f]{6})$/i.exec(hexDraft.trim());
    if (!m || fillTargetId == null) return;
    applyColor(fillTargetId, `#${m[1].toLowerCase()}`);
    setFillPanelOpen(false);
  };

  const ids = useMemo(() => items.map((i) => i.id), [items]);
  /** 条码流程按产品文件夹分块；保持 items 原有顺序 */
  const groups = useMemo(() => {
    if (!grouped) return [];
    const map = new Map<string, CropItem[]>();
    for (const it of items) {
      const key = it.group || '';
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(it);
    }
    return [...map.entries()].map(([key, list]) => ({ key, list }));
  }, [grouped, items]);

  // 滚动时记录「当前在第几个文件夹」：三百多组连着滚，顶栏得有个位置感
  useEffect(() => {
    if (!grouped) return;
    const wrap = gridWrapRef.current;
    if (!wrap) return;
    let raf = 0;
    const measure = () => {
      raf = 0;
      const els = [...wrap.querySelectorAll<HTMLElement>('.cs-group')];
      if (!els.length) return;
      const base = wrap.getBoundingClientRect().top;
      let idx = 0;
      for (let i = 0; i < els.length; i += 1) {
        // 上沿已经越过容器顶部的那一组，就是「当前」组
        if (els[i].getBoundingClientRect().top - base <= 12) idx = i;
        else break;
      }
      setGroupPos({ idx: idx + 1, total: els.length, key: els[idx].dataset.groupKey || '' });
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(measure);
    };
    measure();
    wrap.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      wrap.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [grouped, groups.length]);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const ratioRef = useRef(ratio);
  ratioRef.current = ratio;

  /** 全部框回到居中最大（比例变化时用） */
  const centerAll = useCallback((r: string) => {
    const next: Record<number, CropRect> = {};
    for (const it of itemsRef.current) next[it.id] = initialRect(r, aspectOf(it));
    setRects(next);
  }, []);

  /* 焦点检测：并发 4 张，逐张回填；序号守卫防止换比例后旧结果覆盖新框 */
  const focusSeq = useRef(0);
  const runFocus = useCallback(async (list: CropItem[], rw: number, rh: number) => {
    if (!list.length) return;
    const my = ++focusSeq.current;
    setFocusBusy(true);
    setFocusDone(0);
    let cursor = 0;
    let done = 0;
    const worker = async () => {
      for (;;) {
        const i = cursor++;
        if (i >= list.length) return;
        const it = list[i];
        // 文件夹图片没有图库 id，自动对焦接口用不了；保留用户的居中框即可
        if (it.source) {
          done += 1;
          if (my === focusSeq.current) setFocusDone(done);
          continue;
        }
        try {
          const r = await api.imageFocus(it.id, `${rw}:${rh}`);
          if (my !== focusSeq.current) return;
          setRects((p) => ({ ...p, [it.id]: r.rect }));
        } catch {
          /* 单张失败：保持居中框，不打断整批 */
        }
        done += 1;
        if (my === focusSeq.current) setFocusDone(done);
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, list.length) }, worker));
    if (my === focusSeq.current) setFocusBusy(false);
  }, []);

  // 比例/横竖/图片集合变化：框回到居中；开着自动对焦就重新检测
  const listKey = ids.join(',');
  useEffect(() => {
    centerAll(ratioStr);
    if (autoFocus) void runFocus(itemsRef.current, ratio.w, ratio.h);
    // autoFocus 故意不进依赖：勾选时单独触发一次，避免每次改比例被重复拉起
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ratioStr, listKey]);

  const running = !!job?.running;
  /** 条码流程：所有图片都在文件夹里，裁切原地覆盖，不走图库任务/保存方式 */
  const folderMode = items.some((it) => it.source);

  /**
   * 构图台的键盘操作（鼠标点按钮太慢）：
   *   1~4        选框 / 画笔 / 套索 / 吸管
   *   Alt + 点击  临时吸管，取完色还留在原来的工具上
   *   Ctrl+Z     撤销上一步（涂抹一笔、吸管改色都算）
   *   Ctrl+Shift+Z / Ctrl+Y 重做
   *   [ ]        画笔变细 / 变粗
   *   F          自动填色开关
   * 在输入框里打字时不抢键。
   */
  useEffect(() => {
    if (!folderMode) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName?.toLowerCase();
      const typing =
        tag === 'input' || tag === 'textarea' || tag === 'select' || !!el?.isContentEditable;

      // 撤销 / 重做：输入框里交给浏览器自己处理
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !typing) {
        const k = e.key.toLowerCase();
        if (k === 'z') {
          e.preventDefault();
          if (e.shiftKey) doRedo();
          else doUndo();
          return;
        }
        if (k === 'y') {
          e.preventDefault();
          doRedo();
          return;
        }
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (typing || running) return;

      if (e.key === '[' || e.key === ']') {
        e.preventDefault();
        setBrushSize((v) => {
          const next = e.key === ']' ? v * 1.25 : v * 0.8;
          return Math.min(0.2, Math.max(0.005, Number(next.toFixed(3))));
        });
        return;
      }
      if (e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setAutoFill((v) => !v);
        return;
      }
      const next = toolKeys[e.key];
      if (!next) return;
      e.preventDefault();
      setTool(next);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // toolKeys 是每次渲染新建的字面量，内容固定，不必进依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folderMode, running]);

  // 进度走 SSE job 快照；连续 10s 收不到推送才低频兜底拉接口
  const applyStatus = useCallback(
    (s: EditJobStatus) => {
      errCount.current = 0;
      setPollErr('');
      setJob(s);
      if (!s.running && startedRef.current) {
        startedRef.current = false;
        onDone?.();
        onToast?.(
          s.cancelled
            ? i18n.t('k6281234f', { p0: s.done, p1: s.failed })
            : i18n.t('kff0fde31', { p0: s.done, p1: s.failed ? i18n.t('kfb601e6f', { p0: s.failed }) : '' })
        );
      }
    },
    [onDone, onToast]
  );

  const pollOnce = useCallback(async () => {
    try {
      applyStatus(await api.editJob());
    } catch (err) {
      errCount.current += 1;
      if (errCount.current >= 3) setPollErr((err as Error).message || i18n.t('ke033d67c'));
    }
  }, [applyStatus]);

  useJobProgress((d) => {
    if (d?.edit) applyStatus(d.edit as EditJobStatus);
  }, pollOnce, running);

  /**
   * 关窗前先确认：框、扩图、涂抹都还在内存里，直接走人就是白干。
   *
   * 「有没有未保存内容」用整份状态做快照对比 —— 拖框、扩图、涂抹、取色、改比例都算；
   * 保存成功后把快照刷新一次，所以存完再按 Esc 不会被多问一遍。
   */
  const savedSigRef = useRef<string | null>(null);
  const stateSig = JSON.stringify([rects, masks, colors, ctl]);
  if (savedSigRef.current === null) savedSigRef.current = stateSig;
  const guardClose = useDiscardGuard(stateSig !== savedSigRef.current, onClose, {
    detail: '改过的选框、扩图和涂抹都还没写回文件，退出后需要重新做一遍。',
  });
  /**
   * 关窗统一入口。这里要挡住的是 starting —— 正在本地发写回请求（条码流程是一条同步长请求），
   * 中途关掉，请求照样会跑完，但 onSaved / onDone 的回调就没人接了：
   * 上层不知道哪几个文件夹已经改写，接着上传就会漏图。
   *
   * running（图库任务）不拦：任务在服务端逐张跑，进度在任务列表里，关窗口不影响结果 ——
   * 底部按钮的 title 一直是这么写的，拦着反而自相矛盾。
   * 但拦住时不能一声不响：以前按钮 disabled、Esc 直接 return，用户看到的就是「点了没反应」。
   */
  const requestClose = () => {
    if (import.meta.env.DEV) {
      console.info('[crop] requestClose', {
        starting,
        running,
        dirty: stateSig !== savedSigRef.current,
      });
    }
    /*
     * 这里**不再**用 isAppDialogOpen() 提前 return。
     * 那是个模块级布尔，只要有一条路径没复位就会永久为 true，关闭按钮从此点了完全没反应 ——
     * 而且它是静默的，连提示都没有。确认框真开着时，它的遮罩本来就会把点击吃掉，走不到这里。
     */
    if (starting) {
      onToast?.('正在写回图片，等这一轮跑完再关；中途关掉，程序会不知道哪些图已经改了，上传会漏', 'info');
      return;
    }
    guardClose();
  };

  // Esc 关闭（任务运行中不关，避免以为停了）：和按钮走同一个 requestClose，写回中会 toast 说明
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 输入框里的 Esc是「取消这次输入」（比如色号打错了），不该把整个裁切窗口关掉、丢掉所有框
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || el?.isContentEditable) return;
      if (e.key !== 'Escape') return;
      /*
       * 这里不再查 isAppDialogOpen()：对话框开着时，DialogHost 的 Esc 监听（更早注册）
       * 已经 stopImmediatePropagation 把它吃掉了，轮不到这里。
       * 而那个模块级标记只要漏复位一次，就会让 Esc 永久失效 —— 用户看到的就是「按了没反应」。
       */
      e.stopPropagation();
      requestClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
    // requestClose 每次渲染都是新函数，闭包里捕获的是那一刻的 state，所以 starting 变了必须重挂
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, starting, onClose, stateSig]);

  /** subset = 只保存某个文件夹（条码流程按文件夹分块保存） */
  const start = async (subset?: CropItem[]) => {
    if (startLock.current || starting || running) return;
    const list = subset && subset.length ? subset : itemsRef.current;
    const listIds = list.map((it) => it.id);
    if (!listIds.length) return;
    // 副本目录留空 = 每张存到各自原图旁边（后端兜底），不再拦着用户先选目录
    const plan: Record<number, CropRect> = {};
    for (const it of list) {
      plan[it.id] = rects[it.id] || initialRect(ratioStr, aspectOf(it));
    }
    const out = cropOutputSize(ctl);
    // 先同步上锁再确认：确认框还开着时第二次点击必须被挡掉，
    // 否则两个任务同时写同一批原文件，互相覆盖中间结果
    startLock.current = true;
    setStarting(true);
    try {
      // 批量覆盖原图：一次点错就是 N 个文件被重写，必须先确认
      if (save.saveMode === 'overwrite') {
        const ok = await confirmDialog(i18n.t('kded21324', { p0: listIds.length }));
        if (!ok) return;
      }
      // 文件夹模式：按每张图自己的框裁，原地覆盖。没有图库任务，直接请求后收尾。
      if (folderMode) {
        const folderItems = list.filter((it) => it.source);
        // 一次全量提交时前端没有任何中间态：481 张要写十几秒，界面只有「正在写回…」，
        // 用户不知道跑到哪了。按文件夹分批提交，进度条才能报「第几 / 共几个夹」。
        const byCode = new Map<string, CropItem[]>();
        for (const it of folderItems) {
          const key = it.group || it.source!.code || '';
          if (!byCode.has(key)) byCode.set(key, []);
          byCode.get(key)!.push(it);
        }
        const chunks = [...byCode.entries()];
        const totalFiles = folderItems.length;
        const okKeys = new Set<string>();
        const byDir = new Map<string, { dir: string; code: string; files: number }>();
        const failedItems: { file: string; error?: string }[] = [];
        let savedFiles = 0;
        for (let i = 0; i < chunks.length; i++) {
          const [code, its] = chunks[i];
          setApplyRun({ done: i, total: chunks.length, files: savedFiles, totalFiles, label: code });
          try {
            const r = await api.barcodeCropRects(
              its.map((it) => ({
                code: it.source!.code,
                dir: it.source!.dir,
                file: it.source!.file,
                rect: plan[it.id],
                // 扩图填色 + 涂抹：和裁切一起提交，服务端一次合成，不是三步
                fill: colors[it.id] || autoColors[it.id] || '#ffffff',
                masks: masks[it.id] || [],
              }))
            );
            for (const x of r.items) {
              if (x.cropped) okKeys.add(`${x.code}|${x.file}`);
              else failedItems.push({ file: x.file, error: x.error });
            }
          } catch (err) {
            // 单个文件夹失败不该把整批中断：记下来继续跑下一个
            const msg = (err as Error).message || '未知错误';
            for (const it of its) failedItems.push({ file: it.source!.file, error: msg });
          }
          for (const it of its) {
            const src = it.source!;
            if (!okKeys.has(`${src.code}|${src.file}`)) continue;
            const key = src.dir.toLowerCase();
            const row = byDir.get(key) || { dir: src.dir, code: src.code, files: 0 };
            row.files += 1;
            byDir.set(key, row);
            savedFiles += 1;
          }
          setApplyRun({ done: i + 1, total: chunks.length, files: savedFiles, totalFiles, label: code });
        }
        const label = subset?.length ? `「${subset[0].group || subset[0].source?.code || ''}」` : '';
        onToast?.(
          failedItems.length
            ? `已保存${label} ${savedFiles} 张；${failedItems.length} 张未生效（多为文件被资源管理器占用）：${failedItems
                .slice(0, 3)
                .map((x) => `${x.file}：${x.error || '未知错误'}`)
                .join('；')}${failedItems.length > 3 ? ' 等' : ''}`
            : `已保存${label} ${savedFiles} 张，全部完成`,
          failedItems.length ? 'error' : 'info'
        );
        onSaved?.([...byDir.values()]);
        onDone?.();
        // 存过了就刷新「未保存」快照：接着 Esc 退出不该再被问一遍
        savedSigRef.current = stateSig;
        // 按文件夹逐个保存时保持窗口打开，方便接着处理下一个文件夹
        if (!grouped) onClose();
        return;
      }
      const r = await api.batchEdit(listIds, 'crop', {
        ratio: ratioStr,
        rects: plan,
        outWidth: out ? out.w : 0,
        outHeight: out ? out.h : 0,
        saveMode: save.saveMode,
        targetDir: save.saveMode === 'copy' ? save.targetDir.trim() : '',
        addToLibrary: save.addToLibrary,
      });
      setJob(r.job);
      startedRef.current = true;
      // 任务已提交，改动交给了后端：之后的 Esc 不再提示「未保存」
      savedSigRef.current = stateSig;
    } catch (err) {
      onToast?.((err as Error).message || i18n.t('k551ac61d'));
    } finally {
      startLock.current = false;
      setStarting(false);
      setApplyRun(null);
    }
  };

  const cancel = async () => {
    try {
      setJob(await api.cancelEditJob());
    } catch {
      /* 忽略 */
    }
  };

  const pct = job && job.total ? Math.round(((job.done + job.failed) / job.total) * 100) : 0;

  /** 批量扩图：每张按自己的框向外扩 x%，中心不动、比例不变（真的会补背景色） */
  const growAll = (pct: number) => {
    const k = Math.max(0, Math.min(20, pct)) / 100;
    const span = 1 + 2 * EXPAND_MAX;
    const prev = rectsRef.current;
    const next = { ...prev };
    for (const it of itemsRef.current) {
      const r = next[it.id] || initialRect(ratioStr, aspectOf(it));
      let w = r.w * (1 + 2 * k);
      let h = r.h * (1 + 2 * k);
      if (w > span) {
        const s = span / w;
        w = span;
        h *= s;
      }
      if (h > span) {
        const s = span / h;
        h = span;
        w *= s;
      }
      const cx = r.x + r.w / 2;
      const cy = r.y + r.h / 2;
      next[it.id] = {
        x: Math.min(1 + EXPAND_MAX - w, Math.max(-EXPAND_MAX, cx - w / 2)),
        y: Math.min(1 + EXPAND_MAX - h, Math.max(-EXPAND_MAX, cy - h / 2)),
        w,
        h,
      };
    }
    pushStep({ undo: () => setRects(prev), redo: () => setRects(next) });
    setRects(next);
    onToast?.(`已把 ${itemsRef.current.length} 张的选框向四周扩了 ${k * 100}%`, 'info');
  };

  const renderCells = (list: CropItem[], offset = 0) =>
    list.map((it, i) => (
      <CropCell
        key={it.id}
        item={it}
        cell={cell}
        ratio={ratioStr}
        rect={rects[it.id] || initialRect(ratioStr, aspectOf(it))}
        index={offset + i}
        autoFocus={autoFocus}
        onChange={(r) => onRectChange(it.id, r)}
        onCommit={() => commitRect(it.id)}
        onFocus={() => void runFocus([it], ratio.w, ratio.h)}
        allowExpand={folderMode}
        color={colors[it.id] || autoColors[it.id]}
        masks={masks[it.id]}
        tool={folderMode ? tool : 'rect'}
        brushSize={brushSize}
        autoFill={autoFill}
        onColor={(hex) => applyColor(it.id, hex)}
        onAutoColor={(hex) => setAutoColors((p) => (p[it.id] ? p : { ...p, [it.id]: hex }))}
        onMasks={(list2) => applyMasks(it.id, list2)}
        onPaintFocus={() => setLastPaint(it.id)}
        autoTick={autoTick}
      />
    ));

  return createPortal(
    // 吸管模式下整个窗口都是吸管光标：鼠标还没移到图片上也能看出工具已经切过来了
    <div className="crop-studio" style={tool === 'pick' ? { cursor: PICK_CURSOR } : undefined}>
      <div className="cs-bar">
        <IconExpand />
        <b>{i18n.t('k46641593')}</b>
        <span className="cs-count" title="这次要处理的图片数量（列表里选中的这些），裁切 / 扩图 / 涂抹都只作用在它们身上">
          已选 {ids.length} 张
        </span>
        {/* 三百多组一起滚的时候，根本不知道自己翻到哪了 —— 报个位置 */}
        {grouped && groupPos.total > 0 && (
          <span className="cs-hint" title="当前滚动到第几个文件夹">
            第 {groupPos.idx}/{groupPos.total} 个文件夹{groupPos.key ? `：${groupPos.key}` : ''}
          </span>
        )}
        {focusBusy ? (
          <span
            className="cs-focus-state"
            title="正在逐张找主体：按轮廓、饱和度和对比度把选框挪到主体上，齐了才可保存"
          >
            <span className="spinner" /> 检测焦点 {focusDone}/{ids.length}
          </span>
        ) : (
          <span className="cs-hint">{i18n.t('k51f909aa')}</span>
        )}
        <div className="cs-zoom">
          {/* 无级缩放：直接在滑块上拖，五档只是「常用位置」的快捷按钮 */}
          <input
            className="cs-zoom-slider"
            type="range"
            min={CELL_MIN}
            max={CELL_MAX}
            step={CELL_STEP}
            value={cell}
            onChange={(e) => setCell(Number(e.target.value))}
            title={i18n.t('k067ab9fa', { p0: cell })}
            aria-label={i18n.t('k93e9e235')}
          />
          {CELL_PRESETS.map((s) => (
            <button
              key={s.key}
              className={`btn sm${cell === s.key ? ' primary' : ''}`}
              onClick={() => setCell(s.key)}
              title={i18n.t('k0a3fe6f1', { p0: s.label, p1: s.key })}
            >
              {s.label}
            </button>
          ))}
        </div>
        <button
          className="btn sm ghost cs-close"
          onClick={requestClose}
          title={starting ? '正在写回图片，等这一轮跑完再关（中途关掉，上传会漏）' : i18n.t('k01aadfea')}
        >
          <IconClose />
        </button>
      </div>

      <div className="cs-main">
        <div className="cs-grid-wrap" ref={gridWrapRef}>
          {groups.length ? (
            groups.map((g, gi) => {
              const offset = groups.slice(0, gi).reduce((n, x) => n + x.list.length, 0);
              return (
                <div className="cs-group" key={`${g.key}-${gi}`} data-group-key={g.key || ''}>
                  <div className="cs-group-head">
                    <b>{g.key || '未分组'}</b>
                    <span className="cs-hint" title="这一组有几张图（按产品文件夹分组，可单独保存）">
                      {g.list.length} 张
                    </span>
                    <button
                      className="btn sm primary"
                      disabled={starting || running}
                      title={`只保存「${g.key || '未分组'}」这 ${g.list.length} 张，别的组先不动；写回方式见下方说明`}
                      onClick={() => void start(g.list)}
                    >
                      保存此文件夹
                    </button>
                  </div>
                  <div className="cs-grid">{renderCells(g.list, offset)}</div>
                </div>
              );
            })
          ) : (
            <div className="cs-grid">
              {renderCells(items)}
              {items.length === 0 && <p className="cs-empty">{i18n.t('k1e646b81')}</p>}
            </div>
          )}
        </div>

        <div className="cs-side">
          {/* 构图工具：裁切 / 扩图 / 补色 是同一个动作，工具并排放，不拆成三个步骤 */}
          {folderMode && (
            <div className="cs-sec">
              <div className="cs-sec-title">构图工具</div>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                {[
                  { key: 'rect' as PaintTool, label: '选框/扩图', title: '拖动方框；按住 Shift 把边框拖到图片外面才是扩图（快捷键 1）' },
                  { key: 'brush' as PaintTool, label: '画笔', title: '按住涂抹穿帮处（条码、胶带），用填充色盖住；重涂会盖掉之前的颜色（快捷键 2）' },
                  { key: 'lasso' as PaintTool, label: '套索', title: '按住拖一圈或逐点圈选（双击闭合）；松手后虚线停 1 秒再填色；Ctrl+滚轮放大精修（快捷键 3）' },
                  {
                    key: 'pick' as PaintTool,
                    label: '吸管',
                    title: '在画面上点一下取颜色（4）；任何工具下按住 Alt 点画面也能临时取色',
                  },
                ].map((t) => (
                  <button
                    key={t.key}
                    className={`btn sm${tool === t.key ? ' primary' : ''}`}
                    title={t.title}
                    disabled={running}
                    onClick={() => setTool(t.key)}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
              {/* 当前工具做什么：只靠光标形状变化，用户经常看不出工具到底切没切过来 */}
              <div className="cs-tool-now" title={TOOL_HINTS[tool]}>
                <span className="cs-tool-dot" />
                {TOOL_HINTS[tool]}
              </div>
              <label
                className="hint"
                title="画笔 / 套索各取自己周围的背景色，不是整张图一个颜色（关掉就统一用下面的手选色）；用吸管或色板取色时会自动关掉它；F 键切换"
                style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8, cursor: 'pointer' }}
              >
                <input
                  type="checkbox"
                  checked={autoFill}
                  disabled={running}
                  onChange={(e) => setAutoFill(e.target.checked)}
                  style={{ margin: 0 }}
                />
                自动填色（取相邻背景色）
              </label>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 8, flexWrap: 'wrap' }}>
                <span
                  className="hint"
                  style={{ whiteSpace: 'nowrap' }}
                  title="涂抹用的颜色；扩图不走单色，直接延续原图边缘像素"
                >
                  手选色
                </span>
                <button
                  type="button"
                  className="cs-swatch"
                  disabled={running}
                  title="选填充色：预设灰阶、输入色号，或点「在图上取色」用吸管"
                  aria-label="选填充色"
                  style={{ background: fillColorNow }}
                  onClick={() => {
                    setHexDraft(fillColorNow.replace('#', '').toUpperCase());
                    setFillPanelOpen((v) => !v);
                  }}
                />
                <button
                  className="btn xs ghost"
                  style={{ whiteSpace: 'nowrap' }}
                  disabled={running}
                  title="清除手选颜色，回到软件从图片边缘算出来的背景色"
                  onClick={() => {
                    if (fillTargetId == null) return;
                    applyColor(fillTargetId, null);
                  }}
                >
                  自动
                </button>
              </div>
              {/* 自带色板：不走原生取色器（桌面端那里的吸管按钮点下去会吞掉鼠标光标） */}
              {fillPanelOpen && (
                <div className="cs-palette">
                  <div className="cs-palette-row">
                    {PRESET_FILLS.map((c) => (
                      <button
                        key={c}
                        type="button"
                        className="cs-palette-dot"
                        title={c.toUpperCase()}
                        style={{ background: c }}
                        onClick={() => {
                          if (fillTargetId != null) applyColor(fillTargetId, c);
                          setFillPanelOpen(false);
                        }}
                      />
                    ))}
                  </div>
                  <div className="cs-palette-row">
                    <input
                      className="cs-palette-hex"
                      value={hexDraft}
                      spellCheck={false}
                      placeholder="FFFFFF"
                      title="十六进制色号，不带 #（例如 FFFFFF 纯白、141414 近黑），回车确认"
                      aria-label="十六进制色号"
                      onChange={(e) => setHexDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') commitHex();
                        if (e.key === 'Escape') setFillPanelOpen(false);
                      }}
                    />
                    <button className="btn xs" type="button" title="套用输入的色号" onClick={commitHex}>
                      确定
                    </button>
                    <button
                      className="btn xs ghost"
                      type="button"
                      title="切换到吸管工具，直接在图片上点色（4）"
                      onClick={() => {
                        setTool('pick');
                        setFillPanelOpen(false);
                      }}
                    >
                      在图上取色
                    </button>
                  </div>
                </div>
              )}
              {/* 粗细单独一行：和色块挤在一起时滑块会被压到只剩几像素 */}
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 6 }}>
                <span className="hint" style={{ whiteSpace: 'nowrap' }} title="画笔笔头宽度，按图宽的百分比算（和显示大小无关）">
                  粗细
                </span>
                <input
                  type="range"
                  min={0.005}
                  max={0.2}
                  step={0.005}
                  value={brushSize}
                  disabled={running}
                  onChange={(e) => setBrushSize(Number(e.target.value))}
                  style={{ flex: 1, minWidth: 60 }}
                  title={`画笔粗细 ${Math.round(brushSize * 100)}% 图宽（[ ] 变细 / 变粗）`}
                />
                <span className="hint" style={{ width: 34, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                  {Math.round(brushSize * 100)}%
                </span>
              </div>
              <div className="hint" style={{ marginTop: 10, fontWeight: 600, color: 'var(--text)' }}>
                涂抹
              </div>
              <div className="hint" style={{ marginTop: 2, lineHeight: 1.6 }}>
                画笔涂条码、胶带这类穿帮，套索圈一块区域填色。都只改「当前」那一张（最近涂过或取过色的），
                涂抹可以和裁切、扩图一起保存，改错了用撤销退回。
              </div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 4, flexWrap: 'wrap' }}>
                <button
                  className="btn xs"
                  style={{ whiteSpace: 'nowrap' }}
                  disabled={running || !canUndo}
                  onClick={doUndo}
                  title="撤销上一步：涂抹一笔、吸管改色都算（Ctrl+Z）"
                >
                  撤销
                </button>
                <button
                  className="btn xs ghost"
                  style={{ whiteSpace: 'nowrap' }}
                  disabled={running || !canRedo}
                  onClick={doRedo}
                  title="重做（Ctrl+Shift+Z / Ctrl+Y）"
                >
                  重做
                </button>
                <button
                  className="btn xs ghost"
                  style={{ whiteSpace: 'nowrap' }}
                  disabled={running || lastPaint == null || !(masks[lastPaint] || []).length}
                  onClick={() => {
                    if (lastPaint == null) return;
                    applyMasks(lastPaint, []);
                  }}
                  title="清空这张图的全部涂抹（Ctrl+Z 可撤销）"
                >
                  清空这张涂抹
                </button>
              </div>
              {/* 当前操作的是哪张图：单独一行，名字长了省略，别把按钮挤变形 */}
              <div
                className="hint"
                style={{ marginTop: 4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                title={
                  lastPaint != null ? items.find((x) => x.id === lastPaint)?.title || '' : '先在图上涂抹'
                }
              >
                {lastPaint != null
                  ? `当前：${items.find((x) => x.id === lastPaint)?.title || ''}`
                  : '先在图上涂抹'}
              </div>
              <div className="hint" style={{ marginTop: 10, fontWeight: 600, color: 'var(--text)' }}>
                扩图
              </div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 4 }}>
                <span className="hint" style={{ whiteSpace: 'nowrap' }}>
                  全部扩
                </span>
                <input
                  type="range"
                  min={0}
                  max={20}
                  step={1}
                  value={growPct}
                  disabled={running}
                  onChange={(e) => setGrowPct(Number(e.target.value))}
                  style={{ flex: 1, minWidth: 60 }}
                  title={`每张都按自己的选框向外扩 ${growPct}%：中心不动、比例不变，扩出来的部分真的会按原图边缘补色`}
                  aria-label="批量扩图百分比"
                />
                <span className="hint" style={{ width: 34, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                  {growPct}%
                </span>
              </div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 6, flexWrap: 'wrap' }}>
                <button
                  className="btn xs"
                  style={{ whiteSpace: 'nowrap' }}
                  disabled={running || !growPct}
                  title={`把上面的 ${growPct}% 套用到所有图（记一步，可撤销）`}
                  onClick={() => growAll(growPct)}
                >
                  批量扩图
                </button>
                <button
                  className="btn xs ghost"
                  style={{ whiteSpace: 'nowrap' }}
                  disabled={running}
                  title="清掉手选颜色，每张各自取图片边缘的中位色（不同光线的夹子也不会串）"
                  onClick={() => {
                    setColors({});
                    // 清掉旧的自动色：否则 onAutoColor 的「已有就不覆盖」会让重算白跑
                    setAutoColors({});
                    setAutoTick((t) => t + 1);
                    onToast?.('已改为按图自动取背景色', 'info');
                  }}
                >
                  按图自动取背景
                </button>
              </div>
              <div className="hint" style={{ marginTop: 8, lineHeight: 1.6 }}>
                按住 Shift 再把选框边框拖到图片外面就是扩图：扩出来的部分直接延续原图边缘的像素，
                颜色、亮度、饱和度都跟着边缘走，接缝处不会有色差。
                不按 Shift 时画框被限制在原图内，贴着边缘微调不会误扩出补色。
                条码/胶带这类穿帮用画笔或套索盖掉，颜色默认取笔触周围的背景色（也能用吸管手选）。
                每一笔的颜色落笔时就定下，之后再取别的颜色只影响后面的涂抹。
                效果实时显示，保存时和裁切一起写回。
                <br />
                套索圈不细的地方：按住 Ctrl 滚轮放大（指针处放大），放大后按住空格拖动画面找位置，点图上的倍数徽标回整图。
                <br />
                缩略图下面那行：<b>1200×900</b> 是输出像素，「扩」= 选框超出原图会补边，「补」= 有涂抹补色，<b>◎</b> = 按当前比例重新取景这张。
                <br />
                快捷键：1 选框 / 2 画笔 / 3 套索 / 4 吸管 · Shift+拖动 扩图 · Ctrl+滚轮 缩放 · 空格+拖动 平移 · Alt+点击 临时取色 · Ctrl+Z 撤销 · Ctrl+Shift+Z 重做 · [ ] 调粗细 · F 自动填色
              </div>
            </div>
          )}

          <CropSettings
            value={ctl}
            onChange={(p) => {
              patchCtl(p);
              if (p.autoFocus) void runFocus(itemsRef.current, ratio.w, ratio.h);
            }}
            disabled={running}
            busy={focusBusy}
            onCenter={() => centerAll(ratioStr)}
            onFocus={() => void runFocus(itemsRef.current, ratio.w, ratio.h)}
          />

          {!folderMode && (
            <div className="cs-sec">
              <div className="cs-sec-title">{i18n.t('k9b15e2d9')}</div>
              <SaveModeBlock
                value={save}
                onChange={(p) => setSave((s) => ({ ...s, ...p }))}
                disabled={running}
                count={ids.length}
                overwriteHint={i18n.t('k075c1f81', { p0: ids.length })}
              />
            </div>
          )}
          {folderMode && (
            <div className="hint" style={{ margin: '10px 0', lineHeight: 1.7 }}>
              条码流程：按产品文件夹分块，每块可单独保存；裁完直接覆盖原文件，比例用左侧 1:1，框可逐张拖动。
              列表里只有不符合 1:1 的图，符合要求的文件不会被写回（保存完会告诉你改动了哪些文件夹）。
            </div>
          )}

          {job && job.total > 0 && (
            <div
              className="job-banner cs-job"
              title="处理在服务端逐张跑；这个窗口可以关掉，进度会留在任务列表里"
            >
              <span className={job.running ? 'spinner' : ''} />
              <span>
                {job.running
                  ? `${job.label} · ${job.currentTitle || ''}`
                  : `${job.label}${job.cancelled ? i18n.t('k37f7c09e') : i18n.t('kf64a9820')}`}
              </span>
              <span className="job-meta">
                {job.done + job.failed} / {job.total}（{pct}%）{job.failed ? i18n.t('k1b84532a', { p0: job.failed }) : ''}
              </span>
            </div>
          )}

          {pollErr && running && (
            <div className="cs-job" style={{ color: 'var(--err, #e5484d)', fontSize: 12 }}>
              进度读取失败：{pollErr}（仍在重试）
            </div>
          )}

          {/* 原地覆盖的进度：按文件夹串行写，这里显示第几个夹、第几张 */}
          {applyRun && (
            <div className="cs-job" style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, fontSize: 12 }}>
                <b>
                  正在写回 {applyRun.done}/{applyRun.total} 个文件夹
                  {applyRun.label ? `（当前：${applyRun.label}）` : ''}
                </b>
                <span style={{ color: 'var(--muted)' }}>
                  {applyRun.files}/{applyRun.totalFiles} 张
                </span>
              </div>
              <div className="run-progress">
                <i
                  style={{
                    width: `${applyRun.total ? Math.round((applyRun.done / applyRun.total) * 100) : 0}%`,
                  }}
                />
              </div>
            </div>
          )}

          <div className="cs-foot">
            <button
              className="btn sm ghost"
              title={
                running
                  ? '任务在后台继续跑，关掉这个窗口不影响结果'
                  : starting
                    ? '正在写回图片，等这一轮跑完再关（中途关掉，上传会漏）'
                    : '关掉这个窗口；改过但没保存会先弹确认（Esc）'
              }
              onClick={requestClose}
            >
              {/* 写回中直接写在按钮上，不用 hover 也知道为什么关不掉 */}
              {starting
                ? applyRun
                  ? `正在写回 ${applyRun.done}/${applyRun.total}…`
                  : '正在写回…'
                : i18n.t('kb15d9127')}
            </button>
            {running ? (
              <button
                className="btn sm danger"
                title="停掉还没处理的图；已经写完的保留，不会回滚"
                onClick={cancel}
              >
                {i18n.t('k095e938e')}
              </button>
            ) : (
              <button
                className="btn sm primary"
                disabled={starting || !ids.length}
                title={
                  folderMode
                    ? `按文件夹覆盖写回 ${ids.length} 张原图（只处理不符合 1:1 的那些）`
                    : save.saveMode === 'copy'
                      ? `另存 ${ids.length} 张副本，原图不动`
                      : `直接覆盖 ${ids.length} 张原图，裁掉的部分无法恢复`
                }
                onClick={() => void start()}
              >
                {starting
                  ? folderMode
                    ? '裁切中…'
                    : i18n.t('kf6196bb1')
                  : folderMode
                    ? `保存全部 ${ids.length} 张并覆盖`
                    : save.saveMode === 'copy'
                      ? i18n.t('k36bd39f5', { p0: ids.length })
                      : i18n.t('k12f2d5c1', { p0: ids.length })}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
