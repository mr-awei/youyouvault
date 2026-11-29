import { IconCamera, IconEyedropper } from './Icons';
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Filters, ViewMode } from '../types';
import { BUCKET_LABELS, ORIENTATION_LABELS, SOURCE_LABELS, desktop } from '../api';
import { IconColumns, IconFolder, IconGrid, IconSearch } from './Icons';
import { THUMB_DEFAULT, THUMB_MAX, THUMB_MIN, THUMB_PRESETS, clampThumbWidth, thumbPresetOf } from '../lib/thumb-size';
import ColorPad from './ColorPad';
import i18n from '../i18n';

interface Props {
  filters: Filters;
  onChange: (patch: Partial<Filters>) => void;
  tags: { tag: string; count: number }[];
  viewMode: ViewMode;
  onViewMode: (mode: ViewMode) => void;
  /** 缩略图尺寸滑块（列宽 px） */
  colWidth?: number;
  onColWidth?: (w: number) => void;
  hideFavorite?: boolean;
  /** 当前在文件夹里：排序下拉才提供「手动排序」（顺序存在 image_folders.sort_order） */
  canManualSort?: boolean;
  onMarkAllSeen?: () => void;
}

/** 「待整理」智能视图（Eagle 式固定入口） */
const PENDING_LABEL: Record<string, string> = {
  inbox: i18n.t('k7c3f1b01'),
  noFolder: i18n.t('kb77b7afb'),
  noTags: i18n.t('k78e16a87'),
  noRating: i18n.t('kd0648c72'),
};

/** 支持入库的素材类型（Eagle 多格式） */
const KINDS: { key: string; label: string }[] = [
  { key: 'image', label: i18n.t('k20def794') },
  { key: 'gif', label: 'GIF' },
  { key: 'video', label: i18n.t('k7fcf42ed') },
  { key: 'audio', label: i18n.t('k726dd5df') },
  { key: 'font', label: i18n.t('k8456bc40') },
  { key: 'pdf', label: 'PDF' },
  { key: 'office', label: 'Office' },
  { key: 'model', label: i18n.t('kd9b444f7') },
];

const BUCKETS = ['sd', 'fhd', '2k', '4k'];
/** 12 个色相区间 + 黑白灰（粗筛快捷键）。
 *  区间 i 对应色相 [i*30, (i+1)*30)：0红 1橙 2黄 3黄绿 4绿 5青绿 6青 7蓝 8靛 9紫 10品红 11玫粉 */
const HUES: { v: string; c: string; label: string }[] = [
  { v: '0', c: '#ff4d4d', label: i18n.t('kd088e652') },
  { v: '1', c: '#ff9a4d', label: i18n.t('kb990b42b') },
  { v: '2', c: '#ffe04d', label: i18n.t('k12401e34') },
  { v: '3', c: '#c8ff4d', label: i18n.t('k84a6ec5a') },
  { v: '4', c: '#4dff6a', label: i18n.t('k806c4388') },
  { v: '5', c: '#4dffcf', label: i18n.t('k795167fa') },
  { v: '6', c: '#4defff', label: i18n.t('k1ca69c4b') },
  { v: '7', c: '#4da6ff', label: i18n.t('k2fc8da52') },
  { v: '8', c: '#5c4dff', label: i18n.t('k78f51aff') },
  { v: '9', c: '#a64dff', label: i18n.t('k34e66c72') },
  { v: '10', c: '#ff4dd2', label: i18n.t('ka2f8c821') },
  { v: '11', c: '#ff4d88', label: i18n.t('kd0c283b0') },
];

/** 缩略图档位的中文名（档位数值来自 lib/thumb-size） */
const PRESET_LABEL: Record<string, string> = {
  xs: i18n.t('k391b8fa9'),
  sm: i18n.t('k412419fc'),
  md: i18n.t('kaed1dfbc'),
  lg: i18n.t('k6bed0cda'),
  xl: i18n.t('kab18e30c'),
};

/** 下拉筛选（Google Photos / Eagle 的通行做法）：
 *  入口按钮常驻一行、选项收进弹出面板，激活时按钮显示徽标，不再平铺占位。 */
function Drop(props: {
  label: string;
  open: boolean;
  onToggle: () => void;
  active?: boolean;
  badge?: number;
  swatch?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="fdrop">
      <button
        type="button"
        className={`fdrop-btn${props.active ? ' on' : ''}${props.open ? ' open' : ''}`}
        onClick={props.onToggle}
      >
        {props.swatch && <span className="fdrop-swatch" style={{ background: props.swatch }} />}
        {props.label}
        {!!props.badge && <span className="fdrop-badge">{props.badge}</span>}
        <span className="fdrop-caret">▾</span>
      </button>
      {props.open && <div className="fdrop-panel">{props.children}</div>}
    </div>
  );
}

/**
 * 三种展示方式：前两种「图片展开」，第三种「按文件夹收纳」（Eagle 式）。
 * 列表视图按用户要求从切换组移除：一行一张看不出画面，整理场景由侧栏与筛选器承担。
 */
const VIEW_MODES: { key: ViewMode; label: string; hint: string; icon: React.ReactNode }[] = [
  { key: 'masonry', label: i18n.t('kf290f3bb'), hint: i18n.t('k3f32a10c'), icon: <IconColumns /> },
  { key: 'grid', label: i18n.t('k16bf955c'), hint: i18n.t('k98de8f0c'), icon: <IconGrid /> },
  {
    key: 'folder',
    label: i18n.t('kd74309f0'),
    hint: i18n.t('k68587abd'),
    icon: <IconFolder />,
  },
];

/** 分段式视图切换：三个入口收在一组里，顶部不再散落一排小方块 */
function ViewSwitch({ value, onChange }: { value: ViewMode; onChange: (m: ViewMode) => void }) {
  return (
    <div className="view-switch" role="group" aria-label={i18n.t('kcde2cca4')}>
      {VIEW_MODES.map((m) => (
        <button
          key={m.key}
          type="button"
          className={`view-btn${value === m.key ? ' on' : ''}`}
          aria-label={m.hint}
          aria-pressed={value === m.key}
          title={m.hint}
          data-view-mode={m.key}
          onClick={() => onChange(m.key)}
        >
          {m.icon}
        </button>
      ))}
    </div>
  );
}

/** 取 colorHex（多色用逗号分隔）里的第一个颜色；色盘与色号输入只编辑这一个 */
function primaryColor(hex?: string): string {
  return (String(hex || '').split(',')[0] || '').trim() || '#f97316';
}

export default function FilterBar({
  filters,
  onChange,
  tags,
  viewMode,
  onViewMode,
  colWidth,
  onColWidth,
  hideFavorite,
  canManualSort,
  onMarkAllSeen,
}: Props) {
  /** 类型下拉的标签在调用点翻译 */
  const kinds = KINDS.map((k) => ({ key: k.key, label: k.label }));
  /** 当前列宽（收进合法区间，老 localStorage 里的小值也不会让滑块越界） */
  const curW = clampThumbWidth(colWidth ?? THUMB_DEFAULT);
  const toggleIn = (key: 'source' | 'bucket', value: string) => {
    const list = filters[key];
    onChange({ [key]: list.includes(value) ? list.filter((v) => v !== value) : [...list, value] } as Partial<Filters>);
  };

  const [openKey, setOpenKey] = useState<string | null>(null);
  const toggleDrop = (key: string) => setOpenKey((cur) => (cur === key ? null : key));
  const rootRef = useRef<HTMLDivElement>(null);

  // 图库只剩本地导入与手机投送两类来源
  const sources = ['local', 'lan'];
  const labels: Record<string, string> = { local: i18n.t('ke2d96131'), lan: i18n.t('k102f36ba') };

  // 点击面板外 / Esc 关闭
  useEffect(() => {
    if (!openKey) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpenKey(null);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpenKey(null);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [openKey]);

  const selectedHues = filters.hue ? filters.hue.split(',').filter(Boolean) : [];

  /** 色系快筛：多选即取并集（后端 hue 用逗号串存，'gray' 表示无彩度图） */
  const toggleHue = (v: string) => {
    const next = selectedHues.includes(v) ? selectedHues.filter((x) => x !== v) : [...selectedHues, v];
    onChange({ hue: next.join(',') });
  };

  // 颜色旗标筛选（与「画面色系」是两回事：这里筛的是用户自己打的流程标记）
  const selectedLabels = filters.colorLabel ? filters.colorLabel.split(',').filter(Boolean) : [];
  const toggleColorLabel = (v: string) => {
    const next = selectedLabels.includes(v)
      ? selectedLabels.filter((x) => x !== v)
      : [...selectedLabels, v];
    onChange({ colorLabel: next.join(',') });
  };
  const COLOR_FLAGS = [
    { key: 'red', hex: '#e5484d', label: i18n.t('k7c3f1b09') },
    { key: 'orange', hex: '#f76b15', label: i18n.t('k7c3f1b0a') },
    { key: 'yellow', hex: '#e2a300', label: i18n.t('k7c3f1b0b') },
    { key: 'green', hex: '#30a46c', label: i18n.t('k7c3f1b0c') },
    { key: 'blue', hex: '#3b82f6', label: i18n.t('k7c3f1b0d') },
    { key: 'purple', hex: '#8b5cf6', label: i18n.t('k7c3f1b0e') },
    { key: 'gray', hex: '#8b8b8b', label: i18n.t('k7c3f1b0f') },
  ];

  /* 颜色草稿：色盘拖动/选色高频变化，静止 150ms 后才提交筛选（与「停下即搜」一致）。
   * 用 useEffect 去抖（与智能检索页同款），比“事件内 setTimeout”更稳，不会被卸载清理误清。 */
  /** 取 colorHex（可能含逗号分隔的多色）里的第一个颜色作为色盘/输入框的值 */
  const [draft, setDraft] = useState({ hex: primaryColor(filters.colorHex), tol: filters.colorTol ?? 48 });
  const interactedRef = useRef(false);
  // 色号输入框的文本（允许中间态如 "ff4"，凑满 6 位合法十六进制才提交筛选）
  const [hexText, setHexText] = useState(primaryColor(filters.colorHex).replace('#', ''));
  // 屏幕吸管（桌面端）：截图覆盖层实现「左键取色 / 右键取消」；浏览器端退回 EyeDropper API
  const eyeDropperOk = typeof (window as { EyeDropper?: unknown }).EyeDropper === 'function';
  const [picking, setPicking] = useState(false);
  // 截图取色：url 为已裁剪好的窗口区域截图（主进程返回），铺满窗口即 1:1 对齐
  const [cap, setCap] = useState<{ url: string } | null>(null);
  const capPixels = useRef<{ w: number; h: number; data: Uint8ClampedArray } | null>(null); // 截图像素缓存
  const [liveHex, setLiveHex] = useState('');
  const [pickPos, setPickPos] = useState({ x: 0, y: 0 });
  const eyeRef = useRef<{ open: () => Promise<{ sRGBHex: string }> } | null>(null);

  // 打开颜色下拉时预构建吸管实例，消除首次点击的 ~1-2s 启动延迟（仅 EyeDropper 备用路径用）
  useEffect(() => {
    if (openKey !== 'color' || !eyeDropperOk || eyeRef.current) return;
    // @ts-expect-error EyeDropper 是较新的标准 API
    eyeRef.current = new window.EyeDropper();
  }, [openKey, eyeDropperOk]);

  const applyPicked = (hex: string) => {
    interactedRef.current = true;
    setHexText(hex.replace('#', '').toLowerCase());
    setDraft((d) => ({ ...d, hex: hex.toLowerCase() }));
  };
  // 从截图像素缓存取某屏幕坐标的颜色
  const sampleFromCache = (clientX: number, clientY: number): string => {
    const img = document.querySelector<HTMLImageElement>('.screen-picker img');
    if (!img || !capPixels.current) return '';
    const rect = img.getBoundingClientRect();
    const px = Math.floor(((clientX - rect.left) / rect.width) * capPixels.current.w);
    const py = Math.floor(((clientY - rect.top) / rect.height) * capPixels.current.h);
    if (px < 0 || py < 0 || px >= capPixels.current.w || py >= capPixels.current.h) return '';
    const i = (py * capPixels.current.w + px) * 4;
    const d = capPixels.current.data;
    return `#${[d[i], d[i + 1], d[i + 2]].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
  };
  const startPick = async () => {
    setPicking(true);
    try {
      // 先收起颜色下拉：否则截图里是整个色盘面板，挡住后面的照片没法取色
      setOpenKey(null);
      await new Promise((r) => setTimeout(r, 150)); // 等下拉收起动画结束并重新绘制
      const r = await desktop?.screenCapture?.();
      if (!r?.dataUrl) {
        // 桌面端截图不可用时退回 EyeDropper（浏览器模式）
        if (eyeDropperOk) {
          // @ts-expect-error EyeDropper 是较新的标准 API
          const { sRGBHex } = await new window.EyeDropper().open();
          applyPicked(sRGBHex);
        }
        return;
      }
      capPixels.current = null;
      setCap({ url: r.dataUrl });
    } finally {
      setPicking(false);
    }
  };

  // 取色覆盖层：Esc 取消
  useEffect(() => {
    if (!cap) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCap(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [cap]);
  // 搜索词草稿 + 250ms 防抖：逐键提交会每键打一次全量列表查询（FTS + COUNT），
  // 停顿后再查；外部重置（清除筛选 / chips）时同步回输入框
  const [qDraft, setQDraft] = useState(filters.q);
  useEffect(() => {
    setQDraft(filters.q);
  }, [filters.q]);
  useEffect(() => {
    if (qDraft === filters.q) return;
    const t = setTimeout(() => onChange({ q: qDraft }), 250);
    return () => clearTimeout(t);
  }, [qDraft]);

  // 外部筛选变化（清空 / 来自大图“找同色系”等）时同步草稿，并清掉“已交互”标记
  useEffect(() => {
    const first = primaryColor(filters.colorHex);
    setDraft({ hex: first, tol: filters.colorTol ?? 48 });
    setHexText(first.replace('#', '').toLowerCase());
    if (!filters.colorHex) interactedRef.current = false;
  }, [filters.colorHex, filters.colorTol]);
  // 拖动/选色后静止 150ms 提交：多色组合时只替换第一个颜色，其余保留
  useEffect(() => {
    if (!interactedRef.current) return;
    const t = setTimeout(() => {
      const list = String(filters.colorHex || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const next = list.length > 1 ? [draft.hex, ...list.slice(1)] : [draft.hex];
      onChange({ colorHex: next.join(','), colorTol: draft.tol, hue: '' });
    }, 150);
    return () => clearTimeout(t);
  }, [draft.hex, draft.tol]);

  // 多色组合：colorHex 用逗号分隔多个颜色（每个颜色都要出现在画面里才算命中）
  const colorList = (filters.colorHex || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  /* 已生效筛选 → 可移除 chips（有筛选时才出现，不占常驻空间） */
  const chips: { label: string; swatch?: string; clear: () => void }[] = [];
  if (filters.favorite !== 'all')
    chips.push({
      label: filters.favorite === 'yes' ? i18n.t('k934ebd87') : i18n.t('k1a994188'),
      clear: () => onChange({ favorite: 'all' }),
    });
  filters.source.forEach((s) =>
    chips.push({
      label: i18n.t('k9cc375b3', { p0: SOURCE_LABELS[s] || s }),
      clear: () => onChange({ source: filters.source.filter((x) => x !== s) }),
    })
  );
  if (filters.orientation !== 'all')
    chips.push({
      label: i18n.t('k203475ef', { p0: ORIENTATION_LABELS[filters.orientation] }),
      clear: () => onChange({ orientation: 'all' }),
    });
  if ((filters.seen || 'all') !== 'all')
    chips.push({
      label: filters.seen === 'unseen' ? i18n.t('kb588550f') : i18n.t('ke047c4cd'),
      clear: () => onChange({ seen: 'all' }),
    });
  if (filters.minRating)
    chips.push({ label: `${'★'.repeat(filters.minRating)}+`, clear: () => onChange({ minRating: 0 }) });
  filters.bucket.forEach((b) =>
    chips.push({ label: BUCKET_LABELS[b] || b, clear: () => onChange({ bucket: filters.bucket.filter((x) => x !== b) }) })
  );
  if (colorList.length)
    chips.push({
      label:
        colorList.length > 1
          ? i18n.t('kd4a1b7d4', { p0: colorList.length, p1: colorList.map((c) => c.toUpperCase()).join(' + ') })
          : colorList[0].toUpperCase(),
      swatch: colorList[0],
      clear: () => onChange({ colorHex: '' }),
    });
  if (selectedHues.length) {
    const h = HUES.find((x) => x.v === selectedHues[0]);
    const label =
      selectedHues.length > 1
        ? i18n.t('k13886c89', { p0: selectedHues.length })
        : h
          ? i18n.t('k018ce117', { p0: h.label })
          : i18n.t('k4b90efb3');
    chips.push({ label, clear: () => onChange({ hue: '' }) });
  }
  if (filters.kind && filters.kind !== 'all') {
    const k = kinds.find((x) => x.key === filters.kind);
    chips.push({
      label: i18n.t('k1a24a352', { p0: k?.label || filters.kind }),
      clear: () => onChange({ kind: 'all' }),
    });
  }
  if (filters.pending) {
    const pending = PENDING_LABEL[filters.pending];
    chips.push({
      label: pending ? pending : i18n.t('ke723910f'),
      clear: () => onChange({ pending: '' }),
    });
  }

  if (filters.colorLabel) {
    const names = filters.colorLabel
      .split(',')
      .map((k) => COLOR_FLAGS.find((c) => c.key === k)?.label)
      .filter(Boolean)
      .join('、');
    chips.push({ label: `${i18n.t('k7c3f1b03')} · ${names}`, clear: () => onChange({ colorLabel: '' }) });
  }

  const resetAll = () =>
    onChange({
      favorite: 'all',
      source: [],
      bucket: [],
      orientation: 'all',
      seen: 'all',
      minRating: 0,
      hue: '',
      colorHex: '',
      kind: 'all',
      pending: '',
      colorLabel: '',
    });

  return (
    <div data-tour="filterbar">
      <div className={`toolbar toolbar-main${viewMode === 'folder' ? ' folder-mode-bar' : ''}`}>
        {viewMode === 'folder' ? (
          <div className="folder-mode-tip">
            {i18n.t('kd662de96')}
          </div>
        ) : (
          <>
        <div className="search-box">
          <span className="icon">
            <IconSearch />
          </span>
          <input
            className="input"
            placeholder={i18n.t('k0ea0e973')}
            title={
              i18n.t('kd6c6ee90') +
              '\n' +
              i18n.t('k0c9155d1') +
                  i18n.t('kac9443ff') +
                  i18n.t('k6a152be3') +
                  i18n.t('k58fa5654') +
                  i18n.t('k74f2541d') +
                  i18n.t('k68fbf778')
            }
            value={qDraft}
            onChange={(e) => setQDraft(e.target.value)}
          />
        </div>

        <select
          className="select"
          value={filters.sort}
          onChange={(e) => onChange({ sort: e.target.value })}
        >
          <option value="newest">{i18n.t('kb6a079ce')}</option>
          <option value="name">{i18n.t('kc1791e45')}</option>
          <option value="nameDesc">{i18n.t('k556fa041')}</option>
          <option value="recommend">{i18n.t('k65a98423')}</option>
          <option value="rating">{i18n.t('k949950d3')}</option>
          <option value="smart">{i18n.t('kd2013939')}</option>
          <option value="worst">{i18n.t('k71c071af')}</option>
          <option value="oldest">{i18n.t('kea4518f8')}</option>
          <option value="resolution">{i18n.t('k53f1230d')}</option>
          <option value="largest">{i18n.t('kf31cc09e')}</option>
          <option value="random">{i18n.t('k3bde446e')}</option>
          {(canManualSort || filters.sort === 'manual') && (
            <option value="manual" disabled={!canManualSort}>
              {i18n.t('k8c60391a')}
            </option>
          )}
        </select>

        <select className="select" value={filters.tag} onChange={(e) => onChange({ tag: e.target.value })}>
          <option value="">{i18n.t('k37c39667')}</option>
          {tags.map((tg) => (
            <option key={tg.tag} value={tg.tag}>
              {tg.tag}（{tg.count}）
            </option>
          ))}
        </select>

          </>
        )}
        <div className="toolbar-tools">
          {desktop?.captureScreenshot && (
            <button
              className="btn sm"
              title={i18n.t('ke9579eaa')}
              onClick={() => {
                // 统一入口：桌面端由主进程抓底图，浏览器端给提示
                if (desktop?.grabScreen) window.dispatchEvent(new Event('tuku:screenshot'));
                else void desktop?.captureScreenshot?.();
              }}
            >
              <IconCamera size={13} />
            </button>
          )}
          {/* Eagle 式缩略图尺寸：五档预设 + 无极滑块，只在图片展开的缩略视图下可用 */}
          {onColWidth && viewMode !== 'folder' && (
            <div className="thumb-size-group">
              <div className="thumb-presets" role="group" aria-label={i18n.t('k79eba84b')}>
                {THUMB_PRESETS.map((p) => {
                  const label = PRESET_LABEL[p.key] ?? p.label;
                  return (
                    <button
                      key={p.key}
                      type="button"
                      className={`thumb-preset${thumbPresetOf(curW)?.key === p.key ? ' on' : ''}`}
                      onClick={() => onColWidth(p.width)}
                      title={i18n.t('kcb168277', { p0: label, p1: p.width })}
                      aria-pressed={thumbPresetOf(curW)?.key === p.key}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
              <input
                className="thumb-size"
                type="range"
                min={THUMB_MIN}
                max={THUMB_MAX}
                step={1}
                value={curW}
                onChange={(e) => onColWidth(Number(e.target.value))}
                title={i18n.t('k4afd892b', { p0: curW })}
                aria-label={i18n.t('k6e3ed07f')}
              />
            </div>
          )}
          <ViewSwitch value={viewMode} onChange={onViewMode} />
        </div>
      </div>

      {viewMode !== 'folder' && (
        <>
      <div className="toolbar toolbar-filters" ref={rootRef}>
        {!hideFavorite && (
          <Drop label={i18n.t('kae336cd0')} active={filters.favorite !== 'all'} open={openKey === 'fav'} onToggle={() => toggleDrop('fav')}>
            {(['all', 'yes', 'no'] as const).map((v) => (
              <button
                key={v}
                className={`chip${filters.favorite === v ? ' active' : ''}`}
                onClick={() => onChange({ favorite: v })}
              >
                {v === 'all' ? i18n.t('ka8b0c204') : v === 'yes' ? i18n.t('k934ebd87') : i18n.t('k1a994188')}
              </button>
            ))}
          </Drop>
        )}

        <Drop
          label={i18n.t('k26ca20b1')}
          active={!!filters.source.length}
          badge={filters.source.length || undefined}
          open={openKey === 'source'}
          onToggle={() => toggleDrop('source')}
        >
          {sources.map((s) => (
            <button
              key={s}
              className={`chip${filters.source.includes(s) ? ' active' : ''}`}
              onClick={() => toggleIn('source', s)}
            >
              {labels[s] || SOURCE_LABELS[s] || s}
            </button>
          ))}
        </Drop>

        <Drop
          label={i18n.t('kc9cf5c3e')}
          active={filters.orientation !== 'all'}
          open={openKey === 'orient'}
          onToggle={() => toggleDrop('orient')}
        >
          {(['portrait', 'landscape', 'square'] as const).map((o) => (
            <button
              key={o}
              className={`chip${filters.orientation === o ? ' active' : ''}`}
              onClick={() => onChange({ orientation: filters.orientation === o ? 'all' : o })}
            >
              {ORIENTATION_LABELS[o]}
            </button>
          ))}
        </Drop>

        <Drop
          label={i18n.t('k9c5c5cdb')}
          active={(filters.seen || 'all') !== 'all'}
          open={openKey === 'seen'}
          onToggle={() => toggleDrop('seen')}
        >
          {(['all', 'unseen', 'seen'] as const).map((v) => (
            <button
              key={v}
              className={`chip${(filters.seen || 'all') === v ? ' active' : ''}`}
              onClick={() => onChange({ seen: v })}
              title={v === 'unseen' ? i18n.t('k749adfb7') : undefined}
            >
              {v === 'all' ? i18n.t('ka8b0c204') : v === 'unseen' ? i18n.t('kb588550f') : i18n.t('ke047c4cd')}
            </button>
          ))}
          {onMarkAllSeen && filters.seen === 'unseen' && (
            <button
              className="chip ghost-chip"
              onClick={onMarkAllSeen}
              title={i18n.t('k397e7d02')}
            >
              {i18n.t('k5f182f24')}
            </button>
          )}
        </Drop>

        <Drop
          label={i18n.t('k5f510057')}
          active={!!filters.minRating}
          open={openKey === 'rating'}
          onToggle={() => toggleDrop('rating')}
        >
          {[0, 3, 4, 5].map((n) => (
            <button
              key={n}
              className={`chip${(filters.minRating || 0) === n ? ' active' : ''}`}
              onClick={() => onChange({ minRating: n })}
              title={n === 0 ? i18n.t('ke10ea519') : i18n.t('k74a013fe', { p0: n })}
            >
              {n === 0 ? i18n.t('k8441b348') : `${'★'.repeat(n)}+`}
            </button>
          ))}
        </Drop>

        <Drop
          label={i18n.t('k874a5816')}
          active={!!filters.bucket.length}
          badge={filters.bucket.length || undefined}
          open={openKey === 'bucket'}
          onToggle={() => toggleDrop('bucket')}
        >
          {BUCKETS.map((b) => (
            <button
              key={b}
              className={`chip${filters.bucket.includes(b) ? ' active' : ''}`}
              onClick={() => toggleIn('bucket', b)}
            >
              {BUCKET_LABELS[b]}
            </button>
          ))}
        </Drop>

        <Drop
          label={i18n.t('k226b0912')}
          active={!!filters.kind && filters.kind !== 'all'}
          open={openKey === 'kind'}
          onToggle={() => toggleDrop('kind')}
        >
          {[{ key: 'all', label: i18n.t('ka8b0c204') }, ...kinds].map((k) => (
            <button
              key={k.key}
              className={`chip${(filters.kind || 'all') === k.key ? ' active' : ''}`}
              onClick={() => onChange({ kind: k.key })}
            >
              {k.label}
            </button>
          ))}
        </Drop>

        <Drop
          label={i18n.t('k6b36c6f7')}
          active={colorList.length > 0 || !!selectedHues.length}
          badge={selectedHues.length || (colorList.length || undefined)}
          swatch={colorList[0] || undefined}
          open={openKey === 'color'}
          onToggle={() => toggleDrop('color')}
        >
          <div className="sec-label">{i18n.t('k93c2ce70')}</div>
          <div className="hue-row">
            {HUES.map((h) => (
              <button
                key={h.v}
                type="button"
                className={`hue-chip${selectedHues.includes(h.v) ? ' on' : ''}`}
                style={{ background: h.c }}
                title={i18n.t('k2b85fa69', { p0: h.label })}
                aria-label={i18n.t('k2b85fa69', { p0: h.label })}
                aria-pressed={selectedHues.includes(h.v)}
                onClick={() => toggleHue(h.v)}
              />
            ))}
            <button
              type="button"
              className={`chip hue-gray${selectedHues.includes('gray') ? ' active' : ''}`}
              title={i18n.t('ke3e8c240')}
              onClick={() => toggleHue('gray')}
            >
              {i18n.t('k4b90efb3')}
            </button>
          </div>
          <div className="sec-label" style={{ marginTop: 14 }}>
            {i18n.t('k7c3f1b03')}
          </div>
          <div className="hue-row">
            {COLOR_FLAGS.map((c) => (
              <button
                key={c.key}
                type="button"
                className={`hue-chip${selectedLabels.includes(c.key) ? ' on' : ''}`}
                style={{ background: c.hex }}
                title={c.label}
                aria-label={c.label}
                aria-pressed={selectedLabels.includes(c.key)}
                onClick={() => toggleColorLabel(c.key)}
              />
            ))}
          </div>
          <div className="sec-label" style={{ marginTop: 14 }}>
            {i18n.t('kca8096f2')}
          </div>
          <div className="cpad-sm">
            <ColorPad
              value={draft.hex}
              onChange={(hex) => {
                interactedRef.current = true;
                setHexText(hex.replace('#', '').toLowerCase());
                setDraft((d) => ({ ...d, hex }));
              }}
            />
          </div>
          {/* 色号输入 + 屏幕吸管（Eagle / 设计工具同款交互；吸管用 Chrome EyeDropper API） */}
          <div style={{ display: 'flex', gap: 6, marginTop: 8, alignItems: 'center' }}>
            <span
              style={{
                padding: '5px 8px',
                border: '1px solid var(--border, rgba(0,0,0,.15))',
                borderRadius: 7,
                fontSize: 12,
                color: 'var(--muted)',
              }}
            >
              #
            </span>
            <input
              className="input"
              value={hexText}
              placeholder="RRGGBB"
              maxLength={6}
              spellCheck={false}
              style={{ width: 86, fontFamily: 'monospace', textTransform: 'uppercase', padding: '5px 8px' }}
              onChange={(e) => {
                const v = e.target.value.replace(/[^0-9a-fA-F]/g, '').slice(0, 6);
                setHexText(v.toLowerCase());
                if (/^[0-9a-fA-F]{6}$/.test(v)) {
                  interactedRef.current = true;
                  setDraft((d) => ({ ...d, hex: `#${v.toLowerCase()}` }));
                }
              }}
            />
            <button
              className="btn sm"
              disabled={picking || (!desktop && !eyeDropperOk)}
              title={i18n.t('kd40d0078')}
              onClick={startPick}
            >
              {picking ? i18n.t('k6ebd1c8e') : (<><IconEyedropper size={13} /> {i18n.t('ke705a4cd')}</>)}
            </button>
          </div>
          {/* 多色组合：最多 3 个颜色，命中要求每个颜色都在画面里（Eagle 式配色搜索） */}
          <div className="sec-label" style={{ marginTop: 14 }}>
            {i18n.t('kd4a1b7d1')}
          </div>
          <div className="hue-row">
            {colorList.map((c) => (
              <button
                key={c}
                type="button"
                className="hue-chip on"
                style={{ background: c, color: '#fff', fontSize: 11, lineHeight: 1, textShadow: '0 1px 2px rgba(0,0,0,.7)' }}
                title={i18n.t('kd4a1b7d3', { p0: c.toUpperCase() })}
                aria-label={i18n.t('kd4a1b7d3', { p0: c.toUpperCase() })}
                onClick={() => onChange({ colorHex: colorList.filter((x) => x !== c).join(',') })}
              >
                ×
              </button>
            ))}
            <button
              type="button"
              className="chip"
              disabled={colorList.length >= 3 || colorList.includes(draft.hex)}
              onClick={() => onChange({ colorHex: [...colorList, draft.hex].join(','), colorTol: draft.tol, hue: '' })}
            >
              {i18n.t('kd4a1b7d2')}
            </button>
          </div>
          {cap && (
            <div className="hint" style={{ marginTop: 6 }}>
              {i18n.t('k85f4d0a4')}
              <b>{i18n.t('k8b363070')}</b>
              {i18n.t('ka9c2527e')}
              <b>{i18n.t('k97df311b')}</b>
              {i18n.t('k9ed142aa')}
            </div>
          )}
          <label className="tol" style={{ marginTop: 10 }}>
            {i18n.t('k3777c73e')}
            <input
              type="range"
              min={0}
              max={160}
              value={160 - draft.tol}
              onChange={(e) => {
                interactedRef.current = true;
                const tol = 160 - Number(e.target.value);
                setDraft((d) => ({ ...d, tol }));
              }}
            />
            <b>{160 - draft.tol}</b>
          </label>
          {(!!filters.colorHex || !!selectedHues.length) && (
            <button className="chip ghost-chip" style={{ marginTop: 10 }} onClick={() => onChange({ colorHex: '', hue: '' })}>
              {i18n.t('kfc922882')}
            </button>
          )}
        </Drop>

        {chips.length > 0 && (
          <button className="chip ghost-chip" style={{ marginLeft: 'auto' }} onClick={resetAll}>
            {i18n.t('k4cdf84f5')}
          </button>
        )}
      </div>

      {chips.length > 0 && (
        <div className="active-chips">
          {chips.map((c, i) => (
            <button key={i} className="chip chip-active" onClick={c.clear} title={i18n.t('k8d6804eb')}>
              {c.swatch && <span className="chip-swatch" style={{ background: c.swatch }} />}
              {c.label}
              <span className="x">×</span>
            </button>
          ))}
        </div>
      )}
        </>
      )}

      {/* 截图取色覆盖层：挂到 body，避免祖先的 filter/backdrop-filter 给 fixed 造参照系 */}
      {cap &&
        createPortal(
          <div
            className="screen-picker"
            onClick={(e) => {
              const hex = sampleFromCache(e.clientX, e.clientY);
              if (hex) applyPicked(hex);
              setCap(null);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              setCap(null);
            }}
            onMouseMove={(e) => {
              setPickPos({ x: e.clientX, y: e.clientY });
              setLiveHex(sampleFromCache(e.clientX, e.clientY));
            }}
          >
            <img
              src={cap.url}
              alt=""
              draggable={false}
              ref={(el) => {
                if (!el) return;
                const build = () => {
                  if (capPixels.current || !el.naturalWidth) return;
                  const cv = document.createElement('canvas');
                  cv.width = el.naturalWidth;
                  cv.height = el.naturalHeight;
                  const ctx = cv.getContext('2d');
                  if (!ctx) return;
                  ctx.drawImage(el, 0, 0);
                  capPixels.current = {
                    w: el.naturalWidth,
                    h: el.naturalHeight,
                    data: ctx.getImageData(0, 0, el.naturalWidth, el.naturalHeight).data,
                  };
                };
                if (el.complete) build();
                else el.onload = build;
              }}
              style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', userSelect: 'none' }}
            />
            {liveHex && (
              <>
                {/* 放大镜：以鼠标为中心放大 8 倍，带十字准星（设计工具同款） */}
                <div
                  className="pick-loupe"
                  style={{
                    left: pickPos.x + 18,
                    top: pickPos.y + 18,
                    backgroundImage: `url(${cap.url})`,
                    backgroundSize: `${window.innerWidth * 8}px ${window.innerHeight * 8}px`,
                    backgroundPosition: `${-(pickPos.x * 8 - 72)}px ${-(pickPos.y * 8 - 72)}px`,
                  }}
                >
                  <span className="pick-crosshair" />
                  <span className="pick-pixel" style={{ background: liveHex }} />
                </div>
                <div className="pick-chip" style={{ left: pickPos.x + 18, top: pickPos.y + 18 + 150 }}>
                  <span className="pick-swatch" style={{ background: liveHex }} />
                  {liveHex.toUpperCase()}
                  <small>{i18n.t('kba81ff8a')}</small>
                </div>
              </>
            )}
            <div className="pick-tip">
              {i18n.t('ka8d58996')}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
