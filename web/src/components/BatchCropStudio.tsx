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

const aspectOf = (it: { width: number; height: number }) => (it.width > 0 && it.height > 0 ? it.width / it.height : 1);

/**
 * 构图工具。扩图/补色/裁切是同一件事的三种操作，所以放在同一层：
 * - rect：拖动方框（框可以拖到原图外面 = 扩图）
 * - brush / lasso：涂掉条码、胶带这类穿帮
 * - pick：吸管取色（扩出来的区域和涂抹都用这个颜色）
 */
export type PaintTool = 'rect' | 'brush' | 'lasso' | 'pick';

/** 一笔涂抹；坐标相对原图归一化（0~1），扩图后依然贴在主体上 */
export interface PaintMask {
  kind: 'brush' | 'poly';
  points: [number, number][];
  /** 画笔粗细：相对原图宽度 */
  width?: number;
}

/** 每边允许向外扩的比例（22%）；再大画布会很难看，也容易误拖 */
const EXPAND_MAX = 0.22;

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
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
  onColor,
  onAutoColor,
  onMasks,
  onPaintFocus,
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
  const frame = { left: (cell - iw) / 2, top: (cell - ih) / 2, width: iw, height: ih };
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

  const fillColor = color || '#ffffff';
  const outRect = {
    left: frame.left + rect.x * frame.width,
    top: frame.top + rect.y * frame.height,
    width: Math.max(1, rect.w * frame.width),
    height: Math.max(1, rect.h * frame.height),
  };
  // 涂抹预览：已提交的 + 正在画的 + 套索的橡皮筋
  const previewMasks: PaintMask[] = [...(masks || [])];
  if (drawing) previewMasks.push(drawing);
  if (lasso.length > 1) {
    // 自由圈选时 lasso 已经跟着指针长；逐点取点时才需要把 hover 接成橡皮筋
    previewMasks.push({
      kind: 'poly',
      points: lassoDownRef.current || !hover ? lasso : [...lasso, hover],
    });
  }
  const svgPoints = (pts: [number, number][]) =>
    pts
      .map((p) => `${(frame.left + p[0] * frame.width).toFixed(1)},${(frame.top + p[1] * frame.height).toFixed(1)}`)
      .join(' ');

  /** 画面坐标 → 原图归一化坐标（涂抹只落在原图上，不会涂到扩出来的空白里） */
  const toNorm = (e: React.PointerEvent): [number, number] => {
    const box = boxRef.current;
    if (!box) return [0, 0];
    const b = box.getBoundingClientRect();
    const x = (e.clientX - b.left - frame.left) / Math.max(1, frame.width);
    const y = (e.clientY - b.top - frame.top) / Math.max(1, frame.height);
    return [clamp01(x), clamp01(y)];
  };

  /** 吸管：从图片真实像素取色（1×1 画布 + 负偏移，避免为大图建大画布） */
  const pickAt = (nx: number, ny: number) => {
    const img = imgRef.current;
    if (!img || !onColor) return;
    const W = img.naturalWidth;
    const H = img.naturalHeight;
    if (!W || !H) return;
    try {
      const c = document.createElement('canvas');
      c.width = 1;
      c.height = 1;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;
      ctx.drawImage(img, -Math.round(nx * W), -Math.round(ny * H));
      const d = ctx.getImageData(0, 0, 1, 1).data;
      onColor(hexOfRgb(d[0], d[1], d[2]));
    } catch {
      /* 取不到色（极少见）就保持当前颜色 */
    }
  };

  /** 自动背景色：取四边一圈像素的中位数，避开主体和阴影的干扰 */
  const estimateBg = () => {
    const img = imgRef.current;
    if (!img || !onAutoColor) return;
    try {
      const S = 64;
      const c = document.createElement('canvas');
      c.width = S;
      c.height = S;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;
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
      if (!rs.length) return;
      const med = (a: number[]) => a.sort((p, q) => p - q)[a.length >> 1];
      onAutoColor(hexOfRgb(med(rs), med(gs), med(bs)));
    } catch {
      /* 取不到就保持默认白 */
    }
  };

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
    // 涂抹也要用背景色盖：没扩图时上面的 effect 不会估色，这里按需补一次
    if (!color && !bgTriedRef.current && tool !== 'pick') {
      bgTriedRef.current = true;
      estimateBg();
    }
    if (tool === 'pick') {
      pickAt(pt[0], pt[1]);
      return;
    }
    if (tool === 'brush') {
      const m: PaintMask = { kind: 'brush', points: [pt], width: brushSize || 0.03 };
      setDrawing(m);
      return;
    }
    // 套索：按住拖一圈（松手闭合）和逐点点击（双击闭合）都支持
    lassoDownRef.current = true;
    lassoTapRef.current = 1;
    setLasso((prev) => [...prev, pt]);
    setHover(pt);
  };

  const onMove = (e: React.PointerEvent) => {
    if (!painting) return;
    const pt = toNorm(e);
    if (tool === 'lasso') {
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
      // 拖出来的一圈：松手就闭合，不用再双击
      if (lassoTapRef.current >= 3) closeLasso();
      lassoTapRef.current = 0;
      return;
    }
    if (tool !== 'brush') return;
    const cur = drawingRef.current;
    setDrawing(null);
    if (!cur || !onMasks) return;
    // 只点了一下：补一个极近的点，服务端才认这一笔（单点画不出 polyline）
    const points: [number, number][] =
      cur.points.length === 1
        ? [cur.points[0], [clamp01(cur.points[0][0] + 0.001), cur.points[0][1]]]
        : cur.points;
    onMasks([...(masks || []), { ...cur, points }]);
  };

  /** 双击闭合套索 */
  const closeLasso = () => {
    const pts = lassoRef.current;
    setLasso([]);
    setHover(null);
    if (pts.length < 3 || !onMasks) return;
    onMasks([...(masks || []), { kind: 'poly', points: pts }]);
  };

  return (
    <div className="cs-cell" style={{ width: cell }}>
      <div className="cs-box" ref={boxRef} style={{ width: cell, height: cell }}>
        {/* 扩图底色：整块铺在图片底下（照片自己盖住中间），一张图只多一个 div */}
        {allowExpand && extended && (
          <div
            style={{
              position: 'absolute',
              left: outRect.left,
              top: outRect.top,
              width: outRect.width,
              height: outRect.height,
              background: fillColor,
            }}
          />
        )}
        <img
          className="cs-img"
          ref={imgRef}
          src={item.thumb || item.url}
          alt=""
          draggable={false}
          onLoad={() => setImgReady(true)}
          style={{ left: frame.left, top: frame.top, width: frame.width, height: frame.height }}
        />
        {/* 实时预览层：涂抹用 SVG 画（不用 canvas：几百个格子各开一张 canvas 会吃掉几百 MB） */}
        {((allowExpand && extended) || previewMasks.length > 0) && (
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
            <defs>
              {/* 涂抹只落在原图上，画到边也不许溢到扩出来的补色里 */}
              <clipPath id={`cs-clip-${item.id}`}>
                <rect x={frame.left} y={frame.top} width={frame.width} height={frame.height} />
              </clipPath>
            </defs>
            <g clipPath={`url(#cs-clip-${item.id})`}>
              {previewMasks.map((m, i) => {
                if (m.kind === 'poly') {
                  return <polygon key={i} points={svgPoints(m.points)} fill={fillColor} />;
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
                      fill={fillColor}
                    />
                  );
                }
                return (
                  <polyline
                    key={i}
                    points={svgPoints(m.points)}
                    fill="none"
                    stroke={fillColor}
                    strokeWidth={sw}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                );
              })}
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
        />
        {/* 画笔/套索/吸管的操作层：盖在选框之上，切回「选框」才能拖框 */}
        {painting && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              zIndex: 45,
              cursor: 'crosshair',
              touchAction: 'none',
            }}
            onPointerDown={onDown}
            onPointerMove={onMove}
            onPointerUp={onUp}
            onPointerCancel={onUp}
            onDoubleClick={(e) => {
              if (tool === 'lasso') {
                e.preventDefault();
                closeLasso();
              }
            }}
          />
        )}
      </div>
      <div className="cs-cap">
        <span className="cs-idx">{index + 1}</span>
        <span className="cs-name" title={item.title}>
          {item.title}
        </span>
        <span className="cs-size" title={item.source ? `原图 ${item.width}×${item.height}` : undefined}>
          {item.source ? `${item.width}×${item.height} → ` : ''}
          {outW}×{outH}
          {extended ? ' 扩' : ''}
          {painted ? ' 补' : ''}
        </span>
        <button
          className={`cs-focus-btn${autoFocus ? ' on' : ''}`}
          title={i18n.t('k9db2c088')}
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
  /** 画笔粗细：相对原图宽度（0.005~0.2） */
  const [brushSize, setBrushSize] = useState(0.03);
  /** 用户手动吸的填充色 */
  const [colors, setColors] = useState<Record<number, string>>({});
  /** 软件自动算出来的背景色（取图片四边中位数） */
  const [autoColors, setAutoColors] = useState<Record<number, string>>({});
  /** 每张图的涂抹（画笔 + 套索） */
  const [masks, setMasks] = useState<Record<number, PaintMask[]>>({});
  /** 最近涂过的那张：撤销/清除都针对它 */
  const [lastPaint, setLastPaint] = useState<number | null>(null);
  /** 批量扩图：向四周扩百分之几 */
  const [growPct, setGrowPct] = useState(4);
  /** 递增触发「每张各自重算背景色」 */
  const [autoTick, setAutoTick] = useState(0);
  const [focusBusy, setFocusBusy] = useState(false);
  const [focusDone, setFocusDone] = useState(0);
  const [save, setSave] = useState<SaveModeState>(SAVE_MODE_DEFAULT);
  const [job, setJob] = useState<EditJobStatus | null>(null);
  const [starting, setStarting] = useState(false);
  const startedRef = useRef(false);
  const errCount = useRef(0);
  const [pollErr, setPollErr] = useState('');
  // 同步锁：starting 是 state，确认弹窗 await 期间它还没生效，连点两次会起两个任务
  const startLock = useRef(false);

  const ratio = useMemo(() => ratioWH(ctl), [ctl]);
  const ratioStr = cropRatioStr(ctl);
  const autoFocus = ctl.autoFocus;
  const patchCtl = useCallback((p: Partial<CropControlState>) => setCtl((s) => ({ ...s, ...p })), []);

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

  // Esc 关闭（任务运行中不关，避免以为停了）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !running) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [running, onClose]);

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
        const label = subset?.length ? `「${subset[0].group || subset[0].source?.code || ''}」` : '';
        const r = await api.barcodeCropRects(
          folderItems.map((it) => ({
            code: it.source!.code,
            dir: it.source!.dir,
            file: it.source!.file,
            rect: plan[it.id],
            // 扩图填色 + 涂抹：和裁切一起提交，服务端一次合成，不是三步
            fill: colors[it.id] || autoColors[it.id] || '#ffffff',
            masks: masks[it.id] || [],
          }))
        );
        const failed = r.items.filter((x) => !x.cropped);
        onToast?.(
          failed.length
            ? `已保存${label} ${r.items.length - failed.length} 张；${failed.length} 张未生效（多为文件被资源管理器占用）：${failed
                .slice(0, 3)
                .map((x) => `${x.file}：${x.error || '未知错误'}`)
                .join('；')}${failed.length > 3 ? ' 等' : ''}`
            : `已保存${label} ${r.items.length} 张，全部完成`,
          failed.length ? 'error' : 'info'
        );
        // 按文件夹回传「真的写了几张」：成功的不止一张时要能只上传这些文件夹
        const okKeys = new Set(r.items.filter((x) => x.cropped).map((x) => `${x.code}|${x.file}`));
        const byDir = new Map<string, { dir: string; code: string; files: number }>();
        for (const it of folderItems) {
          const src = it.source!;
          if (!okKeys.has(`${src.code}|${src.file}`)) continue;
          const key = src.dir.toLowerCase();
          const row = byDir.get(key) || { dir: src.dir, code: src.code, files: 0 };
          row.files += 1;
          byDir.set(key, row);
        }
        onSaved?.([...byDir.values()]);
        onDone?.();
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
    } catch (err) {
      onToast?.((err as Error).message || i18n.t('k551ac61d'));
    } finally {
      startLock.current = false;
      setStarting(false);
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
    setRects((prev) => {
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
      return next;
    });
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
        onChange={(r) => setRects((p) => ({ ...p, [it.id]: r }))}
        onFocus={() => void runFocus([it], ratio.w, ratio.h)}
        allowExpand={folderMode}
        color={colors[it.id] || autoColors[it.id]}
        masks={masks[it.id]}
        tool={folderMode ? tool : 'rect'}
        brushSize={brushSize}
        onColor={(hex) => setColors((p) => ({ ...p, [it.id]: hex }))}
        onAutoColor={(hex) => setAutoColors((p) => (p[it.id] ? p : { ...p, [it.id]: hex }))}
        onMasks={(list2) => setMasks((p) => ({ ...p, [it.id]: list2 }))}
        onPaintFocus={() => setLastPaint(it.id)}
        autoTick={autoTick}
      />
    ));

  return createPortal(
    <div className="crop-studio">
      <div className="cs-bar">
        <IconExpand />
        <b>{i18n.t('k46641593')}</b>
        <span className="cs-count">已选 {ids.length} 张</span>
        {focusBusy ? (
          <span className="cs-focus-state">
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
        <button className="btn sm ghost cs-close" onClick={onClose} disabled={running} title={i18n.t('k01aadfea')}>
          <IconClose />
        </button>
      </div>

      <div className="cs-main">
        <div className="cs-grid-wrap">
          {groups.length ? (
            groups.map((g, gi) => {
              const offset = groups.slice(0, gi).reduce((n, x) => n + x.list.length, 0);
              return (
                <div className="cs-group" key={`${g.key}-${gi}`}>
                  <div className="cs-group-head">
                    <b>{g.key || '未分组'}</b>
                    <span className="cs-hint">{g.list.length} 张</span>
                    <button
                      className="btn sm primary"
                      disabled={starting || running}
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
                  { key: 'rect' as PaintTool, label: '选框/扩图', title: '拖动方框；把边框拖到图片外面就是扩图' },
                  { key: 'brush' as PaintTool, label: '画笔', title: '按住涂抹穿帮处（条码、胶带），用填充色盖住' },
                  { key: 'lasso' as PaintTool, label: '套索', title: '逐点圈选，双击闭合' },
                  { key: 'pick' as PaintTool, label: '吸管', title: '在画面上点一下取颜色' },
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
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 8 }}>
                <span className="hint">填充色</span>
                <input
                  type="color"
                  value={(() => {
                    const id = lastPaint ?? items[0]?.id;
                    return (id != null && colors[id]) || (id != null && autoColors[id]) || '#ffffff';
                  })()}
                  disabled={running}
                  onChange={(e) => {
                    const id = lastPaint ?? items[0]?.id;
                    if (id == null) return;
                    const hex = e.target.value;
                    setColors((p) => ({ ...p, [id]: hex }));
                  }}
                  style={{ width: 40, height: 24, padding: 0, border: '1px solid var(--border)', borderRadius: 4 }}
                />
                <button
                  className="btn xs ghost"
                  disabled={running}
                  title="清除手选颜色，回到软件从图片边缘算出来的背景色"
                  onClick={() => {
                    const id = lastPaint ?? items[0]?.id;
                    if (id == null) return;
                    setColors((p) => {
                      const next = { ...p };
                      delete next[id];
                      return next;
                    });
                  }}
                >
                  自动
                </button>
                <span className="hint">粗细</span>
                <input
                  type="range"
                  min={0.005}
                  max={0.2}
                  step={0.005}
                  value={brushSize}
                  disabled={running}
                  onChange={(e) => setBrushSize(Number(e.target.value))}
                  style={{ width: 90 }}
                  title={`画笔粗细 ${Math.round(brushSize * 100)}% 图宽`}
                />
              </div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 8 }}>
                <button
                  className="btn xs"
                  disabled={running || lastPaint == null || !(masks[lastPaint] || []).length}
                  onClick={() => {
                    if (lastPaint == null) return;
                    setMasks((p) => ({ ...p, [lastPaint]: (p[lastPaint] || []).slice(0, -1) }));
                  }}
                >
                  撤销一笔
                </button>
                <button
                  className="btn xs ghost"
                  disabled={running || lastPaint == null || !(masks[lastPaint] || []).length}
                  onClick={() => {
                    if (lastPaint == null) return;
                    setMasks((p) => {
                      const next = { ...p };
                      delete next[lastPaint];
                      return next;
                    });
                  }}
                >
                  清空这张涂抹
                </button>
                <span className="hint" title="涂抹与裁切一起保存，覆盖原文件">
                  {lastPaint != null
                    ? `当前：${items.find((x) => x.id === lastPaint)?.title || ''}`
                    : '先在图上涂抹'}
                </span>
              </div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 8 }}>
                <span className="hint">全部扩</span>
                <input
                  type="range"
                  min={0}
                  max={20}
                  step={1}
                  value={growPct}
                  disabled={running}
                  onChange={(e) => setGrowPct(Number(e.target.value))}
                  style={{ width: 80 }}
                  title="每张都按自己的框向四周扩"
                />
                <span className="hint">{growPct}%</span>
                <button className="btn xs" disabled={running || !growPct} onClick={() => growAll(growPct)}>
                  批量扩图
                </button>
                <button
                  className="btn xs ghost"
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
                把选框边框拖到图片外面就是扩图，扩出来的部分用「填充色」补齐（默认取图片边缘自动算的背景色，
                可以用吸管在画面上取）；条码/胶带这类穿帮用画笔或套索盖掉。效果实时显示，保存时和裁切一起写回。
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
            <div className="job-banner cs-job">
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

          <div className="cs-foot">
            <button className="btn sm ghost" onClick={onClose} disabled={running}>
              {running ? i18n.t('k5e59fed7') : i18n.t('kb15d9127')}
            </button>
            {running ? (
              <button className="btn sm danger" onClick={cancel}>
                {i18n.t('k095e938e')}
              </button>
            ) : (
              <button className="btn sm primary" disabled={starting || !ids.length} onClick={() => void start()}>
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
