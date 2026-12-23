import React, { useEffect, useRef, useState } from 'react';
import {
  api,
  barcodeThumbUrl,
  copyText,
  downloadFile,
  isDesktop,
  omsProductFolderShotUrl,
  openFolder,
  pickFolder,
  type BarcodeApplyResponse,
  type BarcodeCropItemResult,
  type BarcodeGroup,
  type BarcodeImportResponse,
  type BarcodeNumberItemResult,
  type BarcodeRatioItemResult,
  type BarcodeScanResult,
  type OmsDesignRow,
  type OmsProductUploadResult,
  type OmsStatus,
} from '../api';
import { IconArrowUpRight, IconBarcode, IconCopy, IconFolder, IconRefresh } from '../components/Icons';
import { getApiToken } from '../api/core';
import { useLicense } from '../app/LicenseGate';
import { buildWorkReportTable } from '../lib/work-report-table';
import { folderShotLayout } from '../../../shared/work-report-layout.mjs';
import { isOmsAuthError } from '../../../shared/oms-auth.mjs';
import {
  splitGroupsAtBarcodes,
  splitUngroupedAtBarcodes,
  type BarcodeHit,
} from '../lib/barcode-group-split';
import { confirmDialog, promptDialog } from '../components/Dialogs';
import { useBeforeUnloadGuard } from '../hooks/useDiscardGuard';
import { subscribeEvents } from '../events';
import BatchCropStudio, { type CropItem } from '../components/BatchCropStudio';
import Select from '../components/Select';
import i18n from '../i18n';
import { isAdjustDefault, type AdjustParams, type FolderNode } from '../types';
import BatchWbStudio from '../components/BatchWbStudio';

interface Props {
  onToast: (msg: string, kind?: 'info' | 'error') => void;
  /** 当前侧栏选中的文件夹：入库时在它下面建「日期 / 编码」层级 */
  folderId: number | null;
  activeFolder: FolderNode | null;
  activeLibName: string;
  onLibraryChanged: () => void;
}

interface GroupEdit {
  code: string;
  skip: boolean;
  /** 条码识别出的 5 位主 SKU，完整编码回填后仍保留，便于重新查询 OMS */
  mainSku?: string;
  /** OMS 查询结果提示（找到 / 未找到 / 多条） */
  omsNote?: string;
  /** OMS 返回的待拍摄完整编码候选 */
  omsRows?: OmsDesignRow[];
  /** OMS 查询状态：找到唯一完整编码 / 多条候选 / 没有记录 / 查询失败 */
  omsState?: 'found' | 'multiple' | 'empty' | 'error';
  /** 产品名：单独一行，入库时作为标签写到该组每一张图片 */
  productName?: string;
  /** 运营/发起人：来自 OMS 设计流程 createBy，仅用于报表展示 */
  operator?: string;
}

interface UploadOutcome {
  state: 'uploading' | 'uploaded' | 'skipped' | 'mismatch' | 'error';
  uploaded: number;
  skipped: number;
  shootCount: number;
  message: string;
  /** 记录下这次用的编码与记录名称，失败后要能原样（或改名）重试 */
  sku?: string;
  expectedName?: string;
  /** 后台 displayName：名称不一致时用它预填「改成后台名称重试」 */
  omsName?: string;
}

/** 秒 → 「2分14秒」/「43秒」：扫描要跑几分钟，'134s' 看着像进度卡住了 */
function fmtElapsedCn(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s}秒`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m < 60) return r ? `${m}分${r}秒` : `${m}分`;
  const h = Math.floor(m / 60);
  return `${h}小时${m % 60}分`;
}

/**
 * 上传结果 → 列表行状态。
 * 部分图片失败（后端 200 但 failed 非空）也要报出来，否则「已上传 N 张」会让人以为全传完了。
 */
function describeUpload(res: OmsProductUploadResult): { outcome: UploadOutcome; failedParts: number } {
  const failedList = Array.isArray(res.failed) ? res.failed : [];
  const failedParts = failedList.length;
  const parts = [
    res.uploaded > 0 ? `已上传 ${res.uploaded} 张到 OMS` : `后台已有这 ${res.skipped} 张，未重复上传`,
  ];
  if (res.uploaded > 0 && res.skipped) parts.push(`跳过 ${res.skipped} 张已存在`);
  if (failedParts) {
    parts.push(
      `${failedParts} 张失败：${failedList
        .slice(0, 2)
        .map((f) => `${f.file}：${f.error}`)
        .join('；')}`
    );
  }
  return {
    failedParts,
    outcome: {
      state: failedParts ? 'error' : res.uploaded > 0 ? 'uploaded' : 'skipped',
      uploaded: res.uploaded,
      skipped: res.skipped,
      shootCount: res.shootCount,
      message: parts.join('；'),
    },
  };
}

/** 本地日期（不用 toISOString，凌晨 0-8 点会被算成前一天） */
function localToday(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 完整编码形如 45661-Y01Y0001-QD08；只有主 SKU 时没有连字符段 */
const FULL_CODE_RE = /^\d{4,6}(?:-[A-Z0-9]{2,}){2,}$/i;

function isFullCode(code: string) {
  return FULL_CODE_RE.test(String(code || '').trim());
}

/**
 * 平台判定：只看第二段的第 2、3 位，不管开头字母是什么——
 * 02 / 05 是非 eBay，其余（01、10、06、07、99…）一律 eBay，都要做 1:1。
 * 没有第二段（只有主 SKU）也按 eBay 处理。
 */
function platformOf(code: string) {
  const seg = String(code || '').trim().split('-')[1] || '';
  const flag = seg.toUpperCase().slice(1, 3);
  return flag === '02' || flag === '05' ? '非eBay' : 'eBay';
}

/**
 * 编号前是否必须人工定顺序：只有 eBay 要挑 1~5 张主图。
 * 非 eBay 只是归档用，按拍摄顺序自动编号就行，不该被「没选够前五张」卡住整条流程。
 */
function needManualPicks(code: string) {
  return platformOf(code) === 'eBay';
}

/** 十个固定步骤：识别 → 查询 → 核对 → 建夹 → 构图 → 白平衡 → 编号 → 入库 → 上传 → 报表 */
type StepKey =
  | 'scan'
  | 'resolve'
  | 'review'
  | 'copy'
  | 'ratio'
  | 'wb'
  | 'number'
  | 'import'
  | 'upload'
  | 'report';

/** 需要区分平台、可以单独圈选文件夹的步骤（共用同一排一键圈选按钮） */
type PickStep = 'ratio' | 'number' | 'import' | 'upload';

const STEP_DEFS: { key: StepKey; title: string }[] = [
  { key: 'scan', title: '识别主 SKU' },
  { key: 'resolve', title: '查询完整编码' },
  { key: 'review', title: '核对编码' },
  { key: 'copy', title: '创建文件夹' },
  { key: 'ratio', title: '1:1 构图' },
  { key: 'wb', title: '白平衡' },
  { key: 'number', title: '图片编号' },
  { key: 'import', title: '入库' },
  { key: 'upload', title: '上传 OMS' },
  { key: 'report', title: '生成 Excel' },
];

/**
 * 吸顶工具条（扫描摘要 + 手动调整分组）只在「识别 → 核对 → 建夹」这几步出现。
 * 构图之后用不到改分组，还钉着就是拿上一步的面板占地方。
 */
const GROUP_TOOL_STEPS: StepKey[] = ['scan', 'resolve', 'review', 'copy'];

/**
 * OMS 后台地址。
 * 多个候选时点开对应设计单详情，用户可以在后台核对/选择；
 * 没有具体 id 时落到「视觉设计」列表页。
 */
function omsPageUrl(baseUrl: string, mainSku?: string) {
  const base = String(baseUrl || 'https://sit.uyoyous.com').replace(/\/+$/, '');
  try {
    // 完整编码以「WMS → 视觉拍摄」页为准
    const url = new URL('/oms-test-ui/wms_shouhuo/visualShooting', `${base}/`);
    // 把主 SKU 带进 URL；同时调用处会复制到剪贴板，兼容后台暂时不读这个参数的版本
    if (mainSku) url.searchParams.set('mainSkuId', mainSku);
    return url.toString();
  } catch {
    return base;
  }
}

/**
 * 条码分文件夹：拍摄流程的起点。
 * 选源目录 → 扫描（判黄 + OCR）→ 核对编码 → 按「日期 / 编码」复制产品图。
 */
export default function BarcodeSplit({ onToast, folderId, activeFolder, activeLibName, onLibraryChanged }: Props) {
  // OMS 登录只有右上角一个入口：这里只读共享状态，登录/退出后自动跟着刷新
  const { status: license, refresh: refreshLicense } = useLicense();
  const omsLoggedIn = license?.omsLoggedIn === true;
  const [srcDir, setSrcDir] = useState('');
  const [rootDir, setRootDir] = useState('');
  // 默认今天：拍摄日期是必填项，留空会在创建文件夹 / 入库时被后端拒绝
  const [date, setDate] = useState(() => localToday());
  const [scan, setScan] = useState<BarcodeScanResult | null>(null);
  const [edits, setEdits] = useState<GroupEdit[]>([]);
  const [scanning, setScanning] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  /** 扫描进度（SSE 推送）：phase = start | filter | ocr | done | cancelled */
  const [scanProgress, setScanProgress] = useState<{
    phase: string;
    done: number;
    total: number;
    elapsedMs: number;
  } | null>(null);
  const scanIdRef = useRef('');
  /**
   * 本次扫描的图片总数（filter 阶段推的 total 才是全目录张数）。
   * ocr 阶段的 total 只是「条码照张数」，两个数放一起显示，
   * 用户才不会觉得「19/77」和核对页的「267 张」对不上。
   */
  const scanImagesRef = useRef(0);
  /**
   * 用户是否手填过「日期文件夹」。
   * 这个值也会被「按同级目录学习」异步回填，学习晚到时不能把用户刚敲的名字冲掉。
   */
  const dateFolderTouchedRef = useRef(false);
  /** 上一次扫描的源目录：换目录时清掉日期文件夹的手填标记，重新学习目录格式 */
  const lastScanDirRef = useRef('');
  /**
   * 分组结构代数：拆组 / 移图 / 并图 / 重扫都会 +1。
   * OMS 查询这类异步请求按下标回写 edits，请求飞行中分组一变下标就错位，
   * 回写会把编码写到别的组上；回来时代数对不上就直接丢弃结果。
   */
  const groupsRevRef = useRef(0);
  const [cancelling, setCancelling] = useState(false);
  const [applyMode, setApplyMode] = useState<
    | 'copy'
    | 'import'
    | 'upload'
    | 'manual-upload'
    | 'ratio'
    | 'crop'
    | 'number'
    | 'number-read'
    | 'report'
    | null
  >(null);
  const applying = applyMode !== null;
  const [cleanStale, setCleanStale] = useState(true);
  const [applied, setApplied] = useState<BarcodeApplyResponse | null>(null);
  /** 1:1 检查结果（eBay 构图） */
  const [ratios, setRatios] = useState<BarcodeRatioItemResult[] | null>(null);
  /** 自动居中裁剪结果 */
  const [cropReport, setCropReport] = useState<BarcodeCropItemResult[] | null>(null);
  /** 编号结果：1.jpg、2.jpg… */
  const [numbered, setNumbered] = useState<BarcodeNumberItemResult[] | null>(null);
  /** 入库 / 上传允许跳过：跳过也视为完成，报表步骤照常可用 */
  const [importSkipped, setImportSkipped] = useState(false);
  const [uploadSkipped, setUploadSkipped] = useState(false);
  /** 编号前：每个产品的图片、用户自己挑的前 5 张（key = 产品文件夹） */
  const [numberFiles, setNumberFiles] = useState<Record<string, string[]>>({});
  const [numberPicks, setNumberPicks] = useState<Record<string, string[]>>({});
  /** 入库的失败个数：>0 时该步骤不算完成，别让「一半成功」被当成整批做完 */
  const [importFailed, setImportFailed] = useState(0);
  /** 编号串行锁：state 更新是异步的，连点时只有 ref 拦得住 */
  const numberBusyRef = useRef(false);
  /** 正在读图片清单：读的过程中别急着报「读不到图片」 */
  const [numberReading, setNumberReading] = useState(false);
    /** 已整理好的历史文件夹可能上千个：编号行分批渲染，别一次挂上几千张缩略图 */
  const [numberRowLimit, setNumberRowLimit] = useState(60);
  /** 入库结果 */
  const [imported, setImported] = useState<BarcodeImportResponse | null>(null);
  const [uploadedOk, setUploadedOk] = useState(false);
  const [reported, setReported] = useState(false);
  const [uploads, setUploads] = useState<Record<string, UploadOutcome>>({});
  /**
   * uploads 的镜像：重试上传在异步回调里要判断「还剩几个失败的」，
   * 直接读 state 会拿到点击那一刻的旧快照（连着重试时尤其明显）。
   */
  const uploadsRef = useRef<Record<string, UploadOutcome>>({});
  useEffect(() => {
    uploadsRef.current = uploads;
  }, [uploads]);
  const [uploadProgress, setUploadProgress] = useState<{ done: number; total: number } | null>(null);
  /** 自动居中裁剪进度：几千张要跑十几分钟，必须分批发请求并显示数字 */
  const [cropProgress, setCropProgress] = useState<{ done: number; total: number } | null>(null);
  /** 入库进度（SSE barcode-import 推送）：几千张时不让吸底条一直转圈没有数字 */
  const [barcodeImportProgress, setBarcodeImportProgress] = useState<{ done: number; total: number } | null>(null);
  const importIdRef = useRef('');
  /** 库内静默登记：进行中的那次（改文件的操作先等它收尾，别读到改到一半的文件） */
  const silentImportPromiseRef = useRef<Promise<void> | null>(null);
  /** 已经自动登记过的文件夹签名（文件夹 + 编码 + 产品名 + 运营），签名变了才需要再补一次 */
  const silentDoneRef = useRef<Set<string>>(new Set());
  /** 每个签名已自动尝试的次数：真出错（坏图等）别无限重试，留给第 8 步手动处理 */
  const silentTriesRef = useRef<Map<string, number>>(new Map());
  const [silentImporting, setSilentImporting] = useState(false);
  /** 静默登记失败后的重试节拍：改一下它就让 effect 再跑一轮 */
  const [silentRetryTick, setSilentRetryTick] = useState(0);
  /** 创建文件夹 / 复制图片进度（SSE barcode-apply 推送）：几千张要复制好几分钟 */
  const [applyProgress, setApplyProgress] = useState<{ done: number; total: number } | null>(null);
  const applyIdRef = useRef('');
  const [oms, setOms] = useState<OmsStatus | null>(null);
  const [omsQuerying, setOmsQuerying] = useState(false);
  /** 日期文件夹名：默认跟 date 一致，会从输出根目录的同级目录学习命名格式 */
  const [dateFolder, setDateFolder] = useState('');
  const [dateFolderHint, setDateFolderHint] = useState<{
    learned: boolean;
    label: string;
    count: number;
    samples: string[];
  } | null>(null);
  /** 日期文件夹下一级分类：默认不开，用户勾选后才插入这一层 */
  const [subEnabled, setSubEnabled] = useState(false);
  const [subMode, setSubMode] = useState<'platform' | 'custom'>('platform');
  const [subEbay, setSubEbay] = useState('eBay');
  const [subOther, setSubOther] = useState('非eBay');
  const [subCustom, setSubCustom] = useState('产品图');
  /** 用户手动跳到某一步；null = 自动跟随第一个未完成步骤 */
  const [stepOverride, setStepOverride] = useState<StepKey | null>(null);
  /** 「来源与输出」配置区是否展开：扫描完自动收起，把屏幕让给流程 */
  const [cfgOpen, setCfgOpen] = useState(true);
  /** 手动分组：当前勾选的图片（相对源目录） */
  const [selectedFiles, setSelectedFiles] = useState<string[]>([]);
  /**
   * 吸顶：十步流程条钉在最上面，下面的工具条 / 手动分组面板钉在它下面。
   * 流程条会换行（窄窗口、长标题），高度不是常数，所以实测一次高度再喂给下面的 top。
   */
  const stepBarRef = useRef<HTMLDivElement | null>(null);
  const [stepBarH, setStepBarH] = useState(0);
  /**
   * 窄窗口只显示步骤序号（标题收进 tooltip）。
   * 1080px 下十个带标题的按钮必然折成两行，吸顶区白高一倍；序号 + ✓ 已经够认，
   * 当前步骤的全名底栏一直写着。
   */
  const [narrowSteps, setNarrowSteps] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 1180px)');
    const sync = () => setNarrowSteps(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);
  useEffect(() => {
    const el = stepBarRef.current;
    if (!el) return;
    const sync = () => setStepBarH(Math.round(el.getBoundingClientRect().height));
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const [moveTarget, setMoveTarget] = useState('ungrouped');
  /** 直接生成报表 / 上传：用户选一个「包含若干产品文件夹」的目录（支持多级嵌套） */
  const [manualDir, setManualDir] = useState('');
  /**
   * 已选文件夹里的产品夹。name = 末级文件夹名（当 SKU 用），
   * rel = 相对已选目录的路径（历史素材常是 年/月/日期/编码 多级）。
   */
  const [manualFolders, setManualFolders] = useState<{ name: string; rel: string; files: number }[]>([]);
  /** 手动目录里各 SKU 的 OMS 产品名（生成 Excel / 上传核对用） */
  const [manualNames, setManualNames] = useState<Record<string, string>>({});
  /** 工作日报运营列：SKU → OMS 设计单发起人；复制表格时按需批量查询并缓存 */
  const [operatorNames, setOperatorNames] = useState<Record<string, string>>({});
  /** 调整图片归属：来源文件夹 / 目标文件夹 / 已选图片 */
  const [moveSrc, setMoveSrc] = useState('');
  const [moveDst, setMoveDst] = useState('');
  const [moveSel, setMoveSel] = useState<string[]>([]);
  const [moving, setMoving] = useState(false);
  /** 第 5 步：复用图库里的批量裁切台，直接裁输出文件夹里还没入库的图 */
  const [cropStudioOpen, setCropStudioOpen] = useState(false);
  const [cropStudioItems, setCropStudioItems] = useState<CropItem[]>([]);
  /**
   * 用户主动关掉裁切台后，后台的 1:1 复查 / 写回收尾不该再把它弹回来。
   * 之前 checkRatios 的异步回调会在关闭请求之后 setOpen(true)，看着就是「点了关闭没反应」。
   */
  const cropDismissedRef = useRef(false);
  /**
   * 第 6 步：批量矫正白平衡。
   * 每个文件夹一套独立参数（key = 小写目录），切换文件夹不会带着上一夹的数值。
   */
  const [wbOpen, setWbOpen] = useState(false);
  /**
   * key = 小写目录。值显式允许 undefined：
   * Record<string, T> 在 strict 下会把「没这个 key」算成 T，读 map[key] 时
   * 解构/取属性就会像 2026-12-02 那次一样直接崩（Cannot destructure property ... of 'p'）。
   * 标成 T | undefined，漏写防护会变成编译错误，而不是运行时白屏。
   */
  const [wbParams, setWbParams] = useState<Record<string, AdjustParams | undefined>>({});
  const [wbApplied, setWbApplied] = useState<Record<string, { files: number }>>({});
  const [wbSkipped, setWbSkipped] = useState(false);
  /**
   * 每个步骤各自「参与哪些文件夹」。
   * 需要区分平台的步骤（1:1 构图 / 图片编号 / 入库 / 上传）都用同一排一键圈选：
   * 全选 / 只选 eBay / 只选 非eBay / 全不选，再逐个微调。
   */
  const [folderPick, setFolderPick] = useState<Record<PickStep, Record<string, boolean>>>({
    ratio: {},
    number: {},
    import: {},
    upload: {},
  });
  /**
   * 本次真正被改写过的文件夹（key = 小写目录）。
   * 300 个文件夹跑一趟，通常只有几个被裁过：上传时默认只传这些，
   * 并把「改了哪些 / 哪些本来就合格」明确告诉用户，别让人对着 307 条瞎猜。
   */
  const [changedDirs, setChangedDirs] = useState<Record<string, { code: string; files: number }>>({});
  /** 上传时只传改动过的文件夹（默认开；没有改动记录时不显示这个选项） */
  const [onlyChangedUpload, setOnlyChangedUpload] = useState(true);

  /**
   * 院内切页由 AppPages 隐藏保活，不拦跳转；这里只防关窗/刷新误丢内存进度。
   * 用户在本页右上角输入确认词主动重置时，通过 allowExitRef 放行 reload。
   */
  const allowExitRef = useRef(false);
  const flowStarted =
    !!scan ||
    !!applied ||
    !!ratios ||
    !!cropReport ||
    !!numbered ||
    !!imported ||
    edits.length > 0 ||
    manualFolders.length > 0;

  useBeforeUnloadGuard(() => flowStarted && !allowExitRef.current);
  /** 输出根目录落在哪个库内部（决定「已在库内就别重复入库」以及入库落位层级） */
  const [rootLib, setRootLib] = useState<{
    inside: { id: number; name: string; active: boolean; relPath: string[] } | null;
  } | null>(null);

  // OMS 后台地址进页面读一次；右上角登录/退出后重读，状态跟着变。
  // 退出登录时直接清空：本地不留上一个账号的任何信息，页面也不会残留「已登录」的痕迹
  useEffect(() => {
    if (!omsLoggedIn) {
      setOms(null);
      return;
    }
    let alive = true;
    api
      .omsStatus()
      .then((s) => {
        if (alive) setOms(s);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [omsLoggedIn]);

  // 扫描可能持续几十秒（每张条码都要跑一次系统 OCR），给个已耗时让用户知道没卡死
  useEffect(() => {
    if (!scanning) return;
    const started = Date.now();
    setElapsed(0);
    const timer = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 500);
    return () => clearInterval(timer);
  }, [scanning]);

  // 扫描有结果后把「来源与输出」收起：这几行配置一天只改一次，不该一直占半屏
  useEffect(() => {
    if (scan || manualDir) setCfgOpen(false);
  }, [scan, manualDir]);

  // 扫描进度：后端每处理一批就推一次，界面才有「正在干什么」的反馈
  useEffect(() => {
    const off = subscribeEvents('barcode-scan', (d) => {
      const p = d as { scanId?: string; phase?: string; done?: number; total?: number; elapsedMs?: number };
      if (!p?.scanId || p.scanId !== scanIdRef.current) return;
      // 只有 filter 阶段的 total 是「全目录图片数」，记下来给 ocr 阶段做分母说明
      if (p.phase === 'filter' && Number(p.total)) scanImagesRef.current = Number(p.total);
      setScanProgress({
        phase: String(p.phase || ''),
        done: Number(p.done) || 0,
        total: Number(p.total) || 0,
        elapsedMs: Number(p.elapsedMs) || 0,
      });
    });
    return off;
  }, []);

  // 创建文件夹（复制）进度：几千张要复制几分钟
  useEffect(() => {
    const off = subscribeEvents('barcode-apply', (d) => {
      const p = d as { applyId?: string; done?: number; total?: number };
      if (!p?.applyId || p.applyId !== applyIdRef.current) return;
      setApplyProgress({ done: Number(p.done) || 0, total: Number(p.total) || 0 });
    });
    return off;
  }, []);

  // 入库进度：几千张时后端每 400ms 推一次「已登记 X/Y」
  useEffect(() => {
    const off = subscribeEvents('barcode-import', (d) => {
      const p = d as { importId?: string; done?: number; total?: number };
      if (!p?.importId || p.importId !== importIdRef.current) return;
      setBarcodeImportProgress({ done: Number(p.done) || 0, total: Number(p.total) || 0 });
    });
    return off;
  }, []);

  // 输出根目录 / 日期变化时，学习同级目录的日期命名（20261123 vs 2026-11-23）
  useEffect(() => {
    if (!rootDir.trim() || !date) return;
    const timer = setTimeout(() => {
      api
        .barcodeDateFolder(rootDir.trim(), date)
        .then((r) => {
          if (!r?.name) return;
          // 用户自己填过就不覆盖：学习只负责给默认值，不能把刚敲的名字改回去
          if (!dateFolderTouchedRef.current) setDateFolder(r.name);
          setDateFolderHint({
            learned: !!r.learned,
            label: r.label || '',
            count: r.count || 0,
            samples: r.samples || [],
          });
        })
        .catch(() => {
          /* 学习失败不影响手填 */
        });
    }, 450);
    return () => clearTimeout(timer);
  }, [rootDir, date]);

  // 输出根目录是不是某个库（尤其当前库）的内部目录：
  // 是的话图片会被库监听按磁盘层级自动登记，再点「入库」只会多出一条平行文件夹链。
  useEffect(() => {
    const dir = rootDir.trim();
    if (!dir) {
      setRootLib(null);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      api
        .probeLibrary(dir)
        .then((r) => {
          if (alive) setRootLib({ inside: r.inside || null });
        })
        .catch(() => {
          if (alive) setRootLib(null);
        });
    }, 400);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [rootDir]);

  const chooseDir = async (apply: (v: string) => void) => {
    const dir = await pickFolder();
    if (dir) apply(dir);
  };

  /** 日期文件夹下一级分类名：没勾选时一律为空（日期/编码两层） */
  const subfolderFor = (code: string) => {
    if (!subEnabled) return '';
    if (subMode === 'custom') return subCustom.trim();
    return platformOf(code) === 'eBay' ? subEbay.trim() : subOther.trim();
  };

  const toggleSelectFile = (file: string) => {
    setSelectedFiles((prev) =>
      prev.includes(file) ? prev.filter((f) => f !== file) : [...prev, file]
    );
  };

  /** 手动分组：把勾选的图片移到未分组 / 指定组 / 新建组，保持原有拍摄顺序 */
  const moveSelectedFiles = (target: 'ungrouped' | 'new' | number) => {
    if (!scan || !selectedFiles.length) return;
    const moving = new Set(selectedFiles);
    const order = [...scan.groups.flatMap((g) => g.files), ...scan.ungrouped];
    const files = order.filter((f) => moving.has(f));
    if (!files.length) return;
    groupsRevRef.current += 1;
    setScan((prev) => {
      if (!prev) return prev;
      const groups = prev.groups.map((g) => ({ ...g, files: g.files.filter((f) => !moving.has(f)) }));
      let ungrouped = prev.ungrouped.filter((f) => !moving.has(f));
      if (target === 'ungrouped') {
        ungrouped = [...ungrouped, ...files];
      } else if (target === 'new') {
        groups.push({
          code: '',
          candidates: [],
          rawText: '',
          barcodeText: '',
          barcodeFile: '',
          files,
          warnings: [{ code: 'manual', text: '手动新建的分组，请填写编码和产品名' }],
        });
      } else if (groups[target]) {
        groups[target] = { ...groups[target], files: [...groups[target].files, ...files] };
      }
      return { ...prev, groups, ungrouped };
    });
    if (target === 'new') setEdits((prev) => [...prev, { code: '', skip: false }]);
    setSelectedFiles([]);
    // 分组变了，已复制的文件夹就作废：不然后面入库 / 上传会拿旧目录去对新分组
    if (invalidateBuiltFolders()) {
      onToast('分组已改：回第 4 步「创建文件夹」重建一次即可，不用重新扫描', 'info');
    }
  };

  /** 取手动目录里各 SKU 的 OMS 产品名；查不到就留空，不阻塞 Excel/上传 */
  const fetchManualNames = async (folders: { name: string }[]) => {
    // 并发 4：几十个文件夹时一次性打满 OMS 既慢又容易被限流
    const out: Record<string, string> = {};
    const queue = [...folders];
    const worker = async () => {
      for (;;) {
        const f = queue.shift();
        if (!f) return;
        try {
          // 末级文件夹名才是 SKU：多级嵌套时 rel 是 10月/20261009/编码，不能整串去查
          const r = await api.omsProductLookup(f.name);
          if (r.displayName) out[f.name] = r.displayName;
        } catch {
          /* 查不到就留空，不阻塞其它 SKU */
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
    return out;
  };

  // 分隔符跟随用户选的目录：macOS/Linux 上用「\」拼出来的路径在服务端 stat 不到。
  // rel 可能是多级（10月/20261009/编码），逐段拼接，避免 Windows 上混用分隔符。
  const manualFolderPath = (rel: string) => {
    const base = manualDir.replace(/[\\/]+$/, '');
    const sep = manualDir.includes('\\') ? '\\' : '/';
    return `${base}${sep}${String(rel)
      .split(/[\\/]+/)
      .filter(Boolean)
      .join(sep)}`;
  };

  /** rel 的父级（相对已选目录）：入库时作为图库层级，保留 10月/20261009 这层 */
  const manualSubfolder = (rel: string) => {
    const parts = String(rel).split(/[\\/]+/).filter(Boolean);
    return parts.length > 1 ? parts.slice(0, -1).join('/') : '';
  };

  /** 重新读已选文件夹：用户在资源管理器里增删/改名后同步列表，别拿旧名字去上传 */
  const refreshManualFolders = async () => {
    if (!manualDir) return;
    try {
      const res = await api.barcodeSubfolders(manualDir);
      setManualFolders(res.folders);
    } catch {
      /* 目录被删 / 无权限：保留旧列表，下一步操作会给明确报错 */
    }
  };

  /** 把选中的图片挪到另一个产品文件夹（放错文件夹时用，入库前调整最稳） */
  const moveImagesTo = async () => {
    if (!moveSrc || !moveDst || !moveSel.length || moving) return;
    setMoving(true);
    try {
      const res = await api.barcodeMoveImages({
        from: manualFolderPath(moveSrc),
        to: manualFolderPath(moveDst),
        files: moveSel,
      });
      setMoveSel([]);
      await refreshManualFolders();
      await ensureNumberFiles().catch(() => {});
      onToast(
        res.errors.length
          ? `已移动 ${res.moved.length} 张到 ${moveDst}，${res.errors.length} 张失败`
          : `已移动 ${res.moved.length} 张到 ${moveDst}`,
        res.errors.length ? 'error' : 'info'
      );
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setMoving(false);
    }
  };

  /** 路径的父目录 / 末级目录名：现成文件夹要当「输出根目录 + 日期文件夹」传给后端入库 */
  const pathParent = (p: string) => {
    const s = p.replace(/[\\/]+$/, '');
    const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
    return i > 0 ? s.slice(0, i) : s;
  };
  const pathBase = (p: string) => {
    const s = p.replace(/[\\/]+$/, '');
    const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
    return i >= 0 ? s.slice(i + 1) : s;
  };
  /** 输出目录 = 根/日期；根目录本身已经是同名日期文件夹时不再套一层 */
  const joinDateDir = (root: string, folder: string) => {
    const r = root.trim().replace(/[\\/]+$/, '');
    const f = folder.trim();
    if (!r) return '';
    if (f && pathBase(r).toLowerCase() === f.toLowerCase()) return r;
    return `${r}${r.includes('\\') ? '\\' : '/'}${f}`;
  };

  /**
   * 换了源（重扫 / 重建文件夹 / 换已选文件夹）：后面步骤的结果全部作废。
   * 不清的话步骤条会把上一批文件夹的结果当成这一批的（显示绿勾、自动跳步、数字对不上）。
   */
  const resetDownstream = () => {
    setRatios(null);
    setCropReport(null);
    setNumbered(null);
    setNumberFiles({});
    setNumberPicks({});
    setNumberReading(false);
    setImported(null);
    setImportFailed(0);
    setImportSkipped(false);
    setUploadSkipped(false);
    setUploads({});
    setUploadProgress(null);
    setUploadedOk(false);
    setReported(false);
    // 换了一批文件夹，上一次的「哪些被改过」/白平衡参数就不作数了
    setChangedDirs({});
    // 勾选也回到默认：新批次的文件夹虽然可能同名，但上一轮「全不选」的 false 会被继承下来，
    // 结果整批默认零参与，点主按钮只会弹「没有勾选任何文件夹」，看着像功能坏了
    setFolderPick({ ratio: {}, number: {}, import: {}, upload: {} });
    setWbParams({});
    setWbApplied({});
    setWbSkipped(false);
    // 裁切台是独立弹层，不关掉的话它还挂着上一批的路径，保存会写回已经不存在的目录
    setCropStudioOpen(false);
    setCropStudioItems([]);
  };

  /** 回到未选文件夹的初始页：整页重载最不易漏掉扫描/报表/裁切等派生状态；不删磁盘文件。 */
  const resetAllWithConfirm = async () => {
    const phrase = '重置流程';
    const answer = await promptDialog(
      '返回初始状态？',
      '',
      `请输入或粘贴“${phrase}”后确认`,
      {
        hint: '只会清空当前页面的目录选择、扫描结果和进度，不会删除源图或已生成的文件夹。',
        // 强确认框只能点显式按钮关闭；Esc/点遮罩不响应，避免误触关掉确认框。
        dismissible: false,
      }
    );
    if (answer === null) return;
    if (answer.trim() !== phrase) {
      onToast(`确认词不一致；如需重置，请准确输入“${phrase}”`, 'info');
      return;
    }
    allowExitRef.current = true;
    window.location.reload();
  };

  /**
   * 分组改了（移图 / 拆出条码组）之后，已经复制出来的文件夹是按旧分组落的盘，
   * applied.results 的 sourceIndex 也和新的组序对不上，入库 / 上传会拿错目录。
   * 这里只作废「创建文件夹」这一步，让用户回第 4 步重建一次——不用重新扫描。
   * @returns 是否真的作废了：没建过文件夹时返回 false，调用方不必提示
   */
  const invalidateBuiltFolders = () => {
    if (!applied && !Object.keys(builtGroups).length) return false;
    setApplied(null);
    setBuiltGroups({});
    resetDownstream();
    return true;
  };

  /**
   * 下游已经有结果时，清掉之前先问一句。
   * 构图检查、编号、入库、上传都可能是几百张跑出来的，误点一下「清除」就得从头再来。
   */
  const confirmResetDownstream = async () => {
    const hasResult =
      !!ratios ||
      !!cropReport ||
      !!numbered ||
      !!applied ||
      !!imported ||
      Object.keys(numberFiles).length > 0;
    if (!hasResult) return true;
    return await confirmDialog('清空后面的结果？', {
      detail: '构图检查、编号、入库、上传的结果都会作废，需要从头再跑一遍。',
    });
  };

  /** 记下「这几个文件夹的文件被改写过」：上传步骤据此只传改动过的 */
  const markChanged = (list: { dir: string; code: string; files: number }[]) => {
    const useful = list.filter((it) => it.dir && it.files > 0);
    if (!useful.length) return;
    // 又有新改动了，OMS 上那份就过期了：上传步骤得重新走一遍，
    // 否则步骤条继续挂着「已上传」的绿勾，用户以为后台已经是最新的
    setUploadedOk(false);
    setChangedDirs((prev) => {
      const next = { ...prev };
      for (const it of useful) {
        const key = it.dir.toLowerCase();
        next[key] = { code: it.code || next[key]?.code || '', files: it.files };
      }
      return next;
    });
  };

  /**
   * 选一个已经整理好的父文件夹（里面是若干 SKU 子文件夹），编号/入库/上传/报表共用。
   * 支持多级嵌套：2026/10月/20261009/编码 会一直找到最后的编码夹，中间层不会被当成 SKU。
   * target 传 null 表示不锁步骤：落在第一条还没做的步骤（通常是 1:1 检查），由步骤条自己决定。
   */
  const pickManualReportDir = async (target: StepKey | null = 'report') => {
    const dir = await pickFolder();
    if (!dir) return;
    try {
      const res = await api.barcodeSubfolders(dir);
      if (!res.folders.length) {
        onToast('这个文件夹里没有找到产品文件夹（含图片的目录），换一个包含产品图的父目录试试', 'error');
        return;
      }
      // 换成另一批文件夹时，编号/入库/上传/报表的旧结果不能带过来
      // （已扫描并建好文件夹时，现成文件夹只用于报表，别动扫描那条线的结果）
      if (!applied && res.dir !== manualDir) {
        // 换批次会清掉下游结果：先确认，手滑选错文件夹不至于把编号/入库白做
        if (!(await confirmResetDownstream())) return;
        resetDownstream();
      }
      setManualDir(res.dir);
      setManualFolders(res.folders);
      setManualNames({});
      setNumberRowLimit(60);
      setStepOverride(target);
      const nested = res.folders.filter((f) => f.rel !== f.name).length;
      onToast(
        nested
          ? `已载入 ${res.folders.length} 个产品文件夹（其中 ${nested} 个在多级子目录里）`
          : `已载入 ${res.folders.length} 个产品文件夹`,
        'info'
      );
      // 产品名只用于 Excel/核对，后台慢慢补，失败也不影响主流程
      void fetchManualNames(res.folders)
        .then(setManualNames)
        .catch(() => {});
    } catch (err) {
      onToast((err as Error).message, 'error');
    }
  };

  /** 登录失效：刷新授权状态并通知顶栏直接弹出登录框，避免只在卡片上留一句模糊错误 */
  const notifyOmsLoginRequired = (message = 'OMS 登录已失效，请重新登录后再查询') => {
    onToast(message, 'error');
    window.dispatchEvent(new CustomEvent('tuku:oms-login-required', { detail: { message } }));
    void refreshLicense(true);
  };

  /** 用 5 位主 SKU 查 OMS 待拍摄完整编码，并合并进编码框 */
  const runOmsQuery = async (skus: string[], skuOf: (i: number) => string, force = false) => {
    if (!skus.length) return;
    const rev = groupsRevRef.current;
    setOmsQuerying(true);
    try {
      const { results } = await api.omsResolve(skus, force);
      // 请求飞行中拆组 / 移图 / 重扫过：edits 的下标已经和发起时不是同一批组，
      // 照旧按下标回写会把 A 组的编码写到 B 组上，直接丢弃让用户重查。
      if (rev !== groupsRevRef.current) {
        onToast('查询期间分组变了，本次 OMS 结果已丢弃，请重新查询', 'error');
        return;
      }
      setEdits((prev) =>
        prev.map((edit, i) => {
          const sku = skuOf(i);
          const hit = sku ? results[sku] : undefined;
          if (!hit) return edit;
          if (hit.error) {
            return {
              ...edit,
              omsRows: [],
              omsState: 'error',
              omsNote: i18n.t('k8280f081', { p0: hit.error }),
            };
          }
          if (hit.total === 0) {
            return { ...edit, omsRows: [], omsState: 'empty', omsNote: i18n.t('kb70797bc') };
          }
          if (hit.total === 1 || hit.total > 1) {
            const exact = hit.rows.find(
              (r) => r.salesSku.trim().toUpperCase() === edit.code.trim().toUpperCase()
            );
            const row = hit.total === 1 ? hit.rows[0] : exact || hit.rows[0];
            return {
              ...edit,
              code: exact ? exact.salesSku : hit.total === 1 ? row.salesSku : edit.code || row.salesSku,
              omsRows: hit.rows,
              omsState: hit.total === 1 || exact ? 'found' : 'multiple',
              productName: row.productName || edit.productName,
              operator: row.operator || edit.operator,
              omsNote: `${[row.productName, row.operator].filter(Boolean).join(' · ') || '—'} · ${
                hit.total === 1 || exact ? i18n.t('ka6335ea4') : i18n.t('kfe15109b', { p0: hit.total })
              }`,
            };
          }
          return edit;
        })
      );
    } catch (err) {
      if (isOmsAuthError(err)) {
        notifyOmsLoginRequired((err as Error).message);
        if (rev === groupsRevRef.current) {
          setEdits((prev) =>
            prev.map((edit, i) => {
              const sku = skuOf(i);
              if (!sku || !skus.includes(sku)) return edit;
              return {
                ...edit,
                omsRows: [],
                omsState: 'error',
                omsNote: 'OMS 登录已失效，请重新登录后点“重查”',
              };
            })
          );
        }
      } else {
        onToast(i18n.t('k8280f081', { p0: (err as Error).message }), 'error');
      }
    } finally {
      setOmsQuerying(false);
    }
  };

  const queryOms = async (targetIndex?: number) => {
    if (!scan) return;
    // 行内「重试」按钮和顶部主按钮共用这个入口：前一次还没回来就别再发一次，
    // 否则多个请求抢着写 edits，最后落在界面上的可能是更早那次的结果
    if (omsQuerying) return;
    if (!omsLoggedIn) {
      notifyOmsLoginRequired('请先登录 OMS，登录后可单个或批量重新查询产品信息');
      return;
    }
    const skuOf = (i: number) => {
      const code = (edits[i]?.code ?? scan.groups[i]?.code ?? '').trim();
      if (/^\d{4,6}$/.test(code)) return code;
      // 已有完整编码时用前缀查，顺便补产品名
      return (edits[i]?.mainSku || code.match(/^(\d{4,6})/)?.[1] || '').trim();
    };
    const indices =
      Number.isInteger(targetIndex) && targetIndex! >= 0 && targetIndex! < scan.groups.length
        ? [targetIndex!]
        : scan.groups.map((_, i) => i);
    const skus = [...new Set(indices.map((i) => skuOf(i)).filter((c) => /^\d{4,6}$/.test(c)))];
    if (!skus.length) {
      onToast(i18n.t('kf8b2b505'), 'error');
      return;
    }
    // 用户手动点「查询 / 重查」：跳过服务端短缓存，确保后台刚补的品名/运营能立刻回来
    await runOmsQuery(skus, skuOf, true);
  };

  // 先打开流程再登录：登录成功后自动把已有分组的完整编码 / 产品名 / 运营补上
  const prevOmsLoggedInRef = useRef(omsLoggedIn);
  useEffect(() => {
    const was = prevOmsLoggedInRef.current;
    prevOmsLoggedInRef.current = omsLoggedIn;
    if (!omsLoggedIn || was) return;
    if (!scan?.groups.length || scanning) return;
    void queryOms();
    // 只在登录状态从 false → true 时触发一次；scan / scanning 取当时最新值
  }, [omsLoggedIn]);

  /** 勾选的条码照片（key = 小写目录|文件名）：用于批量「重试读取 SKU」 */
  const [reSkuSel, setReSkuSel] = useState<Set<string>>(new Set());
  const [reSkuBusy, setReSkuBusy] = useState(false);
  const pickKey = (d: string, f: string) => `${d.toLowerCase()}|${f}`;

  /**
   * 重读选中的条码照。
   * 以前某几张读歪了只能整目录重扫（几百张要等几分钟），这里只跑选中的那几张。
   */
  const retrySku = async () => {
    if (!scan || reSkuBusy || !reSkuSel.size) return;
    const rev = groupsRevRef.current;
    const items = [...reSkuSel].map((k) => {
      const cut = k.lastIndexOf('|');
      return { dir: k.slice(0, cut), file: k.slice(cut + 1) };
    });
    setReSkuBusy(true);
    try {
      const r = await api.barcodeRedecode(items);
      // 重读期间分组变了：nextGroups 是按发起时的组序算的，直接套上去会把拆组 / 移图冲掉
      if (rev !== groupsRevRef.current) {
        onToast('重读期间分组变了，本次结果已丢弃，请重新读取', 'error');
        return;
      }
      const hits = new Map(r.items.filter((x) => x.ok).map((x) => [x.file, x]));
      // 用旧 groups 的索引对齐 edits（条码文件名不变，索引就不会错位）
      const nextGroups = scan.groups.map((g) => {
        const hit = hits.get(g.barcodeFile);
        if (!hit) return g;
        return {
          ...g,
          code: hit.code || g.code,
          candidates: hit.candidates?.length ? hit.candidates : g.candidates,
          rawText: hit.rawText || g.rawText,
          barcodeText: hit.barcodeText || g.barcodeText,
        };
      });
      const nextEdits = edits.map((e, i) => {
        const g = scan.groups[i];
        const hit = g ? hits.get(g.barcodeFile) : undefined;
        if (!hit?.code) return e;
        return {
          ...e,
          code: hit.code,
          // 主 SKU 兜底：候选里第一个 5 位数
          mainSku: e.mainSku || (hit.candidates || []).find((c) => c.length === 5) || e.mainSku,
        };
      });
      setScan((prev) => (prev ? { ...prev, groups: nextGroups } : prev));
      setEdits(nextEdits);
      setReSkuSel(new Set());
      // 只 OCR 出几行字、没给出编码的不算「读到」：那多半还是拍糊了
      const got = [...hits.values()].filter((x) => x.code).length;
      onToast(
        got
          ? `已重读 ${items.length} 张，${got} 张读到了编码（有值才覆盖原编码）`
          : `已重读 ${items.length} 张，仍然没读到编码：多半是照片糊了或面单被压住，建议重拍`,
        got ? 'info' : 'error'
      );
    } catch (err) {
      onToast((err as Error).message || '重读失败', 'error');
    } finally {
      setReSkuBusy(false);
    }
  };

  /** 正在「建夹并删条码图」的那一组 */
  const [buildBusyIdx, setBuildBusyIdx] = useState<number | null>(null);
  /**
   * 单独建过夹的条码照（key = 条码文件名，值 = 输出文件夹）。
   * 这一组仍留在列表里：applied.results 的 sourceIndex 靠 scan.groups / edits 的位置对齐，
   * 从中间删一条会让后面的索引全部错位（上传时会拿错产品名）。
   */
  const [builtGroups, setBuiltGroups] = useState<Record<string, string>>({});

  /** 正在「把选中的产品图当条码重读」 */
  const [splitBusy, setSplitBusy] = useState(false);

  /**
   * 把选中的产品图当条码照片重读，拆成新组。
   *
   * 现场偶尔有送货单拍得很暗（欠曝）或者被挡住半张，自动判黄没认出来，
   * 这张条码照就留在了上一个产品的图里，后面那批产品也跟着并进了同一组。
   * 这里允许用户直接在上一个产品的缩略图里把那几张挑出来：读出编码后，
   * 该图成为新组的条码照片，它后面（同一组里）的产品图一起归到新组，
   * 跟现场「先拍条码、再拍产品」的顺序完全一致。
   *
   * 已经建过文件夹也照样允许拆：旧文件夹留在磁盘上不动，只把「已创建」这一步作废，
   * 提示用户回第 4 步重建一次（不用重新扫描——重扫会把刚调好的分组全丢掉）。
   */
  const recognizeSelectedAsBarcode = async () => {
    if (!scan || splitBusy || !selectedFiles.length) return;
    // 可处理两类：已分组里的产品图（漏识别的条码照），以及未分组里首个条码之前的图
    // （第一张条码本身没被自动认出来时，只能从这里勾选重读）
    const inGroup = new Set(scan.groups.flatMap((g) => g.files));
    const inUngrouped = new Set(scan.ungrouped);
    const items = selectedFiles
      .filter((f) => inGroup.has(f) || inUngrouped.has(f))
      .map((f) => ({ dir: scan.dir, file: f }));
    if (!items.length) {
      onToast('选中的不是可识别的图片：请勾选产品图或未分组图片后再试', 'error');
      return;
    }
    setSplitBusy(true);
    try {
      const r = await api.barcodeRedecode(items);
      const hits = new Map<string, BarcodeHit>();
      for (const x of r.items) {
        if (!x.ok || !x.code) continue;
        hits.set(x.file, {
          code: x.code,
          candidates: x.candidates,
          rawText: x.rawText,
          barcodeText: x.barcodeText,
        });
      }
      if (!hits.size) {
        onToast(`读了 ${items.length} 张，都没认出编码：多半是照片糊了或面单被挡住，换一张再试`, 'error');
        return;
      }
      // 新组通常只读到 5 位主 SKU，记下来方便随后查 OMS 补完整编码
      const mainSkuOf = (hit: { code: string; candidates?: string[] }) =>
        (hit.candidates || []).find((c) => c.length === 5) || String(hit.code || '').match(/^(\d{4,6})/)?.[1] || '';
      const makeEdit = (hit: BarcodeHit) => ({
        code: hit.code || '',
        skip: false,
        mainSku: mainSkuOf(hit),
      });
      const ungroupedSplit = splitUngroupedAtBarcodes(scan.ungrouped, hits, makeEdit);
      const split = splitGroupsAtBarcodes(scan.groups, edits, hits, makeEdit);
      const offset = ungroupedSplit.groups.length;
      const groups = [...ungroupedSplit.groups, ...split.groups];
      const nextEdits = [...ungroupedSplit.edits, ...split.edits];
      const created = [
        ...ungroupedSplit.created,
        ...split.created.map((c) => ({ ...c, index: c.index + offset })),
      ];
      const nextUngrouped = ungroupedSplit.ungrouped;
      // 条码照正好是该组第一张时，原组会变成没有产品图的空组：给个提示，跟自动分组的说法一致
      for (const g of groups) {
        if (!g.files.length && !g.warnings.some((w) => w.code === 'empty' || w.code === 'consecutive')) {
          g.warnings.push({ code: 'empty', text: '这一组没有产品图' });
        }
      }
      groupsRevRef.current += 1;
      setScan((prev) =>
        prev
          ? {
              ...prev,
              groups,
              ungrouped: nextUngrouped,
              barcodeCount: prev.barcodeCount + hits.size,
            }
          : prev
      );
      setEdits(nextEdits);
      setSelectedFiles([]);
      // 新组通常只读到 5 位主 SKU，顺手查一次 OMS 把完整编码 / 产品名补上。
      // 只查新组：byIndex 里没有的索引会拿到空串，原组的编辑不受影响。
      const byIndex = new Map(created.map((c) => [c.index, mainSkuOf(hits.get(c.file) || { code: c.code })]));
      const createdSkus = [...new Set([...byIndex.values()].filter((s) => /^\d{4,6}$/.test(s)))];
      if (omsLoggedIn && createdSkus.length) void runOmsQuery(createdSkus, (i) => byIndex.get(i) || '');
      const missed = items.length - hits.size;
      // 拆出新组等于改了分组：旧文件夹按旧组序落的盘，作废让用户回第 4 步重建
      const rebuilt = invalidateBuiltFolders();
      onToast(
        (missed
          ? `已拆出 ${hits.size} 组，还有 ${missed} 张没认出编码（仍留在原分组）`
          : `已拆出 ${hits.size} 组：选中的条码图单独成组，它后面的图一起归入新组`) +
          (rebuilt ? '；分组变了，回第 4 步「创建文件夹」重建一次即可，不用重新扫描' : ''),
        'info'
      );
    } catch (err) {
      onToast((err as Error).message || '识别失败', 'error');
    } finally {
      setSplitBusy(false);
    }
  };

  /**
   * 单个分组：编码完整时直接建文件夹，然后把条码照片移进回收站。
   * 条码照片只用来读编码，建好夹就没用了；删掉之前先放回收站，误删能捞回来。
   */
  const buildOneFolder = async (i: number) => {
    if (!scan || buildBusyIdx !== null) return;
    const g = scan.groups[i];
    if (!g) return;
    const edit = edits[i] || { code: g.code, skip: false };
    const code = String(edit.code || g.code || '').trim();
    if (!isFullCode(code)) {
      onToast('编码还不完整，先在编码框里补全再建夹', 'error');
      return;
    }
    if (!g.files.length) {
      onToast('这一组没有产品图，不用建夹', 'error');
      return;
    }
    if (!rootDir.trim()) {
      onToast('先在「来源与输出」里选输出根目录', 'error');
      return;
    }
    setBuildBusyIdx(i);
    try {
      // 已经建过一批时，补建必须落回同一批的日期目录：用输入框重算会把同批的夹子
      // 分散到两个日期目录，而入库 / 上传只认 applied.dateDir 那一个。
      const builtDateDir = String(applied?.dateDir || '').trim();
      const buildRoot = builtDateDir ? pathParent(builtDateDir) : rootDir.trim();
      const buildDateFolder = builtDateDir
        ? pathBase(builtDateDir)
        : dateFolder.trim() || date || localToday();
      const inputDir = `${rootDir.trim().replace(/[\\/]+$/, '')}|${dateFolder.trim() || date || localToday()}`;
      const batchDir = `${buildRoot.replace(/[\\/]+$/, '')}|${buildDateFolder}`;
      const locationChanged = !!builtDateDir && inputDir.toLowerCase() !== batchDir.toLowerCase();
      const result = await api.barcodeApply({
        dir: scan.dir,
        root: buildRoot,
        date: date || localToday(),
        dateFolder: buildDateFolder,
        groups: [
          {
            code,
            files: g.files,
            productName: edit.productName,
            operator: edit.operator || operatorNames[code] || '',
            mainSku: edit.mainSku,
          },
        ],
        importToLibrary: false,
        cleanStale: false,
      });
      const row = result.results[0];
      const folder = row?.folder || '';
      if (!folder) {
        const why = row?.errors?.[0]?.error || '没有复制出任何文件';
        onToast(`建夹失败：${why}`, 'error');
        return;
      }
      // 后面的 1:1 检查 / 编号 / 入库 / 上传都只认 applied.results，单个建夹也要并进去，
      // 否则这一组虽然落到磁盘上，流程里却看不见它
      setApplied((prev) => ({
        ...(prev || result),
        // 整批以最后一次建夹返回的日期目录为准，别让合并把旧值留下
        dateDir: result.dateDir,
        results: [
          ...(prev?.results || []).filter((x) => x.folder !== folder),
          { ...row, sourceIndex: i },
        ],
        totalCopied: (prev?.totalCopied || 0) + (result.totalCopied || 0),
      }));
      setBuiltGroups((prev) => ({ ...prev, [g.barcodeFile]: folder }));
      setReSkuSel((prev) => {
        const next = new Set(prev);
        next.delete(pickKey(scan.dir, g.barcodeFile));
        return next;
      });
      resetDownstream();
      let moved = true;
      try {
        await api.barcodeTrashFile(scan.dir, g.barcodeFile);
      } catch {
        // 文件被占用/权限不足时不该让「已建夹」变成「建夹失败」
        moved = false;
      }
      onToast(
        `已建夹 ${code}（${folder}）` +
          (moved
            ? '，条码照片已移出源目录（data\\barcode-trash 可找回）'
            : '；条码照片没能移出源目录，稍后手动删即可') +
          (locationChanged
            ? `；日期/根目录改过了：这批夹子仍统一建在原目录（${pathBase(builtDateDir)}），要换位置请回第 4 步整批重建`
            : ''),
        'info'
      );
    } catch (err) {
      onToast((err as Error).message || '建夹失败', 'error');
    } finally {
      setBuildBusyIdx(null);
    }
  };

  /**
 * 请求超时后按 scanId 轮询续取扫描结果。
 * 服务端把结果留在内存里（1 小时 / 最近 6 次），所以这一次扫描不会白做：
 * 用户只点了一次，超时只是换了条通道把结果拿回来。
 */
const waitScanResult = async (scanId: string) => {
  for (;;) {
    await new Promise((r) => setTimeout(r, 3000));
    const r = await api.barcodeScanResult(scanId);
    if (r.cancelled) throw new Error('扫描已取消');
    if (r.error) throw new Error(r.error);
    if (r.done && r.result) return r.result;
    // 结果没留住且服务端也没有在跑（服务重启 / 结果过期）：别无限轮询，提示重扫
    if (!r.running) throw new Error(i18n.t('kd7b3e9a1'));
  }
};

const runScan = async () => {
    if (!srcDir.trim()) {
      onToast(i18n.t('k9dca789e'), 'error');
      return;
    }
    // 已经扫描/建过夹：重扫会替换分组和全部下游结果，先确认；
    // 并且在新扫描真正返回之前不动旧状态——扫描失败/被取消时，之前整理的进度原样保留。
    if (scan || applied || manualDir) {
      const ok = await confirmDialog('重新扫描会替换当前分组和后续步骤？', {
        detail: '已确认的编码/产品名、构图/编号/入库等结果会被新扫描覆盖；磁盘上已生成的文件夹不会删除。',
      });
      if (!ok) return;
    }
    const scanId = `scan-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    scanIdRef.current = scanId;
    scanImagesRef.current = 0;
    // 新一批分组：上一批飞行中的 OMS / 重读结果一律作废
    groupsRevRef.current += 1;
    setScanning(true);
    setScanProgress({ phase: 'start', done: 0, total: 0, elapsedMs: 0 });
    setCancelling(false);
    try {
      let result: Awaited<ReturnType<typeof api.barcodeScan>>;
      try {
        result = await api.barcodeScan(srcDir.trim(), '', scanId);
      } catch (err) {
        // 大目录扫一次要十几分钟，HTTP 会先超时；服务端仍在扫，结果按 scanId 留着。
        // 这里改成轮询把结果取回来 —— 用户不需要"过一会儿再点一次"。
        if ((err as Error)?.name !== 'TimeoutError') throw err;
        onToast(i18n.t('kd6a2f1f0'), 'info');
        result = await waitScanResult(scanId);
      }
      // 新扫描成功才清旧结果（失败/取消在上面 catch 里不会走到这里，旧进度保持不动）
      if (srcDir.trim() !== lastScanDirRef.current) {
        lastScanDirRef.current = srcDir.trim();
        dateFolderTouchedRef.current = false;
        setDateFolder('');
      }
      setApplied(null);
      setBuiltGroups({});
      resetDownstream();
      setStepOverride(null);
      setSelectedFiles([]);
      setManualDir('');
      setManualFolders([]);
      setManualNames({});
      setScan(result);
      setEdits(
        result.groups.map((g) => ({
          code: g.code,
          skip: false,
          // 完整编码也能反推主 SKU 前缀，后续重新查询 OMS 不用再手填
          mainSku: g.code.trim().match(/^(\d{4,6})/)?.[1] || '',
        }))
      );
      // 日期以用户选择为准；EXIF 日期只在日期栏提供“采用”按钮，不静默覆盖。
      // 从识别条码走完整流程：文件夹都是新建的，默认全部上传（「只上传改动过的」留给现成文件夹流程）
      setOnlyChangedUpload(false);
      if (!result.groups.length) onToast(i18n.t('k07190065'));
      // 已配置 OMS 时顺手换成完整编码，并补产品名/运营（含已推进、非待拍摄单据）
      if (omsLoggedIn) {
        const skus = [...new Set(
          result.groups
            .map((g) => g.code.trim().match(/^(\d{4,6})/)?.[1] || '')
            .filter(Boolean)
        )];
        if (skus.length) {
          void runOmsQuery(skus, (i) => {
            const c = (result.groups[i]?.code || '').trim();
            return /^\d{4,6}$/.test(c) ? c : c.match(/^(\d{4,6})/)?.[1] || '';
          });
        }
      }
    } catch (err) {
      const msg = (err as Error).message || '';
      // 用户点了「停止扫描」：后端返回 499，不是错误
      if (/已取消|cancel/i.test(msg) || /499/.test(msg)) onToast('已停止扫描', 'info');
      else onToast(`${i18n.t('k5ec14542')}：${msg}`, 'error');
    } finally {
      setScanning(false);
      setScanProgress(null);
      scanIdRef.current = '';
    }
  };

  /** 停止扫描：通知后端在下一张图前退出 */
  const cancelScan = async () => {
    const id = scanIdRef.current;
    if (!id || cancelling) return;
    setCancelling(true);
    try {
      await api.barcodeScanCancel(id);
    } catch {
      onToast('停止请求没发出去，稍等一下再试', 'error');
    } finally {
      setCancelling(false);
    }
  };

  /** 未扫描时：直接把「父文件夹 → 若干 SKU 子文件夹」上传到 OMS */
  const runManualUpload = async () => {
    if (!manualDir || !manualFolders.length) {
      onToast('请先选择一个包含若干 SKU 子文件夹的父文件夹', 'error');
      return;
    }
    // 先按平台圈选，再按「只传改动过的」过滤：307 个里通常只有几个被裁过
    const pickSet = new Set(pickedFolders('upload').map((f) => f.folder.toLowerCase()));
    const byPick = manualFolders.filter((f) => pickSet.has(manualFolderPath(f.rel).toLowerCase()));
    if (!byPick.length) {
      onToast('没有勾选任何文件夹：先用「全选 / 只选 eBay / 只选 非eBay」选一批再上传', 'error');
      return;
    }
    const onlyChanged = onlyChangedUpload && changedList.length > 0;
    const target = onlyChanged
      ? byPick.filter((f) => changedDirs[manualFolderPath(f.rel).toLowerCase()])
      : byPick;
    const skippedFolders = manualFolders.length - target.length;
    if (!target.length) {
      onToast('勾选的文件夹里没有改动过的：取消「只上传改动过的文件夹」再传，或先去裁切', 'error');
      return;
    }
    // 上传前补齐 OMS 产品名：后端拿它做名称核对，传空名字会被直接拒掉
    let names = manualNames;
    const missingNames = target.filter((f) => !names[f.name]);
    if (missingNames.length) {
      try {
        names = { ...names, ...(await fetchManualNames(missingNames)) };
        setManualNames(names);
      } catch {
        /* 查不到名字就按空名字交给后端：跳过核对，仍然上传 */
      }
    }
    setApplyMode('manual-upload');
    setUploads({});
    setUploadProgress({ done: 0, total: target.length });
    let done = 0;
    let uploadedTotal = 0;
    let failed = 0;
    // 现成文件夹模式没有逐行结果列表（列表只渲染 applied.results），
    // 提示里必须直接说清是哪几个没传上去，否则「详情见列表」指向一个不存在的东西。
    const failedNames: string[] = [];
    try {
      for (const f of target) {
        const folder = manualFolderPath(f.rel);
        setUploads((prev) => ({
          ...prev,
          [folder]: { state: 'uploading', uploaded: 0, skipped: 0, shootCount: 0, message: '正在上传…' },
        }));
        try {
          const res = await api.omsProductUpload({
            sku: f.name,
            dir: folder,
            expectedName: names[f.name] || '',
          });
          const { outcome, failedParts } = describeUpload(res);
          uploadedTotal += res.uploaded;
          // 部分图片没传上去也算这个 SKU 没完成：留着红行，再点一次会只补缺失的
          if (failedParts) {
            failed += 1;
            failedNames.push(f.name);
          }
          if (res.displayName) {
            setManualNames((prev) => (prev[f.name] ? prev : { ...prev, [f.name]: res.displayName }));
          }
          setUploads((prev) => ({ ...prev, [folder]: outcome }));
        } catch (err) {
          failed += 1;
          failedNames.push(f.name);
          const e = err as Error & { code?: string };
          setUploads((prev) => ({
            ...prev,
            [folder]: {
              state: e.code === 'name_mismatch' ? 'mismatch' : 'error',
              uploaded: 0,
              skipped: 0,
              shootCount: 0,
              message: e.message,
            },
          }));
        } finally {
          done += 1;
          setUploadProgress({ done, total: target.length });
        }
      }
      setUploadedOk(failed === 0);
      const tail = skippedFolders ? `；跳过 ${skippedFolders} 个（未勾选或未改动）` : '';
      onToast(
        failed
          ? `已上传 ${uploadedTotal} 张${tail}；${failed} 个 SKU 没全部传上去：${failedNames
              .slice(0, 3)
              .join('、')}${failed > 3 ? ' 等' : ''}。再点一次「上传 OMS」会只补缺失的图`
          : `已上传 ${uploadedTotal} 张到 OMS${tail}`,
        failed ? 'error' : 'info'
      );
    } finally {
      setApplyMode(null);
      // 不收尾的话，下一次编号/入库会把上次的「18/18 · 100%」当成自己的进度
      setUploadProgress(null);
    }
  };

  /**
   * 单个文件夹上传：把结果整理成 UI 状态。
   * 队列和「重试失败项」共用同一条路径，重试才不需要复制一遍 try/catch。
   */
  const uploadOne = async (
    folder: string,
    sku: string,
    expectedName: string
  ): Promise<{ outcome: UploadOutcome; failedParts: number }> => {
    try {
      if (!isFullCode(sku)) {
        return {
          outcome: {
            state: 'error',
            uploaded: 0,
            skipped: 0,
            shootCount: 0,
            message: '缺少完整编码，未上传到 OMS',
            sku,
            expectedName,
          },
          failedParts: 0,
        };
      }
      const res = await api.omsProductUpload({ sku, dir: folder, expectedName });
      const { outcome, failedParts } = describeUpload(res);
      return { outcome: { ...outcome, sku, expectedName }, failedParts };
    } catch (err) {
      const e = err as Error & { code?: string };
      const isMismatch = e.code === 'name_mismatch';
      let omsName = '';
      if (isMismatch) {
        // 409 的 body 里有后台名，但 ApiError 只透传 message/code；
        // 再 lookup 一次拿到 displayName，用户点「改成后台名称重试」时能直接回填
        try {
          omsName = String((await api.omsProductLookup(sku))?.displayName || '');
        } catch {
          /* 查不到就让用户自己填 */
        }
      }
      return {
        outcome: {
          state: isMismatch ? 'mismatch' : 'error',
          uploaded: 0,
          skipped: 0,
          shootCount: 0,
          message: e.message,
          sku,
          expectedName,
          omsName,
        },
        failedParts: 0,
      };
    }
  };

  /**
   * 保存后自动核对 OMS 名称并上传：名称一致才传，不一致写红色状态并停止该 SKU。
   * 不弹二次确认；用户点主按钮「保存 / 入库 / 上传」即视为同意这一步。
   */
  const uploadAppliedGroups = async (result: BarcodeApplyResponse) => {
    // 同编码的多个分组会落到同一个文件夹：只传一次，否则第二次会把第一次的上传结果覆盖成「后台已有」
    const byFolder = new Map<string, BarcodeApplyResponse['results'][number]>();
    for (const r of result.results) {
      if (!r.folder) continue;
      const key = r.folder.toLowerCase();
      const prev = byFolder.get(key);
      const name = String(edits[r.sourceIndex]?.productName || '').trim();
      const prevName = prev ? String(edits[prev.sourceIndex]?.productName || '').trim() : '';
      // 优先保留填了产品名的那一组（上传前要拿它核对后台名称）
      if (!prev || (!prevName && name)) byFolder.set(key, r);
    }
    const all = [...byFolder.values()];
    // 1) 平台圈选：只传勾上的那些（先传 eBay 再传非 eBay 也行）
    const pickSet = new Set(pickedFolders('upload').map((f) => f.folder.toLowerCase()));
    const byPick = all.filter((r) => pickSet.has(r.folder.toLowerCase()));
    if (!byPick.length) {
      throw new Error('没有勾选任何文件夹：先用「全选 / 只选 eBay / 只选 非eBay」选一批再上传');
    }
    // 2) 只传改动过的文件夹：没被裁切的文件夹 OMS 那边本来就有，重传一遍纯浪费时间
    const onlyChanged = onlyChangedUpload && changedList.length > 0;
    const pending = onlyChanged ? byPick.filter((r) => changedDirs[r.folder.toLowerCase()]) : byPick;
    const skippedFolders = all.length - pending.length;
    if (!pending.length) {
      throw new Error('勾选的文件夹里没有改动过的：取消「只上传改动过的文件夹」再传，或先去裁切');
    }
    setUploads({});
    setUploadProgress({ done: 0, total: pending.length });
    let uploadedTotal = 0;
    let mismatch = 0;
    let failed = 0;
    let done = 0;
    for (const r of pending) {
      const idx = r.sourceIndex;
      const edit = edits[idx];
      const group = scan?.groups[idx];
      // 兜底用文件夹名（复制时就按编码命名），别因为内存里的分组丢了就判「缺编码」
      const code = String(edit?.code || group?.code || r.code || '').trim();
      const expectedName = String(edit?.productName || '').trim();
      const base: UploadOutcome = {
        state: 'uploading',
        uploaded: 0,
        skipped: 0,
        shootCount: 0,
        message: '正在上传…',
      };
      setUploads((prev) => ({ ...prev, [r.folder]: base }));
      try {
        // 没填产品名也照传：后端会退回 OMS 后台名称，只在两边都能拿到名字时才核对
        const { outcome, failedParts } = await uploadOne(r.folder, code, expectedName);
        if (outcome.state === 'uploaded' || outcome.state === 'skipped') uploadedTotal += outcome.uploaded;
        if (outcome.state === 'mismatch') mismatch += 1;
        else if (outcome.state === 'error' || failedParts) failed += 1;
        setUploads((prev) => ({ ...prev, [r.folder]: outcome }));
      } finally {
        done += 1;
        setUploadProgress({ done, total: pending.length });
      }
    }
    return { uploadedTotal, mismatch, failed, skippedFolders };
  };

  /** 名称不一致时，用户在行内改的名字（key = 文件夹绝对路径） */
  const [nameFix, setNameFix] = useState<Record<string, string>>({});

  /** 上传失败/名称不一致的文件夹：用于「重试失败项」按钮与计数 */
  const failedUploadFolders = (applied?.results || []).filter((r) => {
    const u = uploads[r.folder];
    return !!u && (u.state === 'mismatch' || u.state === 'error');
  });

  /**
   * 重试单个文件夹。
   * 名称不一致时不必回第 3 步改产品名：直接在行内改成后台认的名字再传一次。
   */
  const retryUpload = async (folder: string, nameOverride?: string) => {
    const r = applied?.results.find((x) => x.folder === folder);
    const idx = r?.sourceIndex ?? -1;
    const prev = uploads[folder];
    const code = String(edits[idx]?.code || scan?.groups[idx]?.code || r?.code || prev?.sku || '').trim();
    const expectedName = String(
      nameOverride ?? nameFix[folder] ?? prev?.expectedName ?? edits[idx]?.productName ?? ''
    ).trim();
    setUploads((p) => ({
      ...p,
      [folder]: {
        state: 'uploading',
        uploaded: 0,
        skipped: 0,
        shootCount: 0,
        message: '正在上传…',
        sku: code,
        expectedName,
      },
    }));
    const { outcome } = await uploadOne(folder, code, expectedName);
    // 立即同步镜像：连着重试时下一次判断要看到这一次的结果
    const merged = { ...uploadsRef.current, [folder]: outcome };
    uploadsRef.current = merged;
    setUploads(merged);
    if (outcome.state === 'uploaded' || outcome.state === 'skipped') {
      // 失败项全部补传成功后才把第 9 步标成完成：以前只更新单夹状态，
      // 重试完全部成功步骤条仍是红的，而「重试失败项」按钮已经消失，等于卡死。
      const stillBad = Object.values(merged).some(
        (u) => u.state === 'mismatch' || u.state === 'error'
      );
      if (!stillBad) setUploadedOk(true);
      onToast('已按新名称重新上传成功', 'info');
      setNameFix((p) => {
        const next = { ...p };
        delete next[folder];
        return next;
      });
    }
  };

  /** 重试所有失败项（串行，和首次上传一样逐夹跑） */
  const retryAllFailed = async () => {
    const list = [...failedUploadFolders];
    if (!list.length) return;
    setUploadProgress({ done: 0, total: list.length });
    let done = 0;
    for (const r of list) {
      await retryUpload(r.folder);
      done += 1;
      setUploadProgress({ done, total: list.length });
    }
  };

  /**
   * 待补项：只是提示，不挡后续步骤（产品名可以到上传前再补）。
   * codeIssues 才是真缺资料——没编码 / 没产品图，创建文件夹这一步做不了。
   * 带上组下标：底栏点一下就跳到那一组，几百组时不用自己翻。
   */
  const flowIssues: { index: number; text: string }[] = [];
  const codeIssues: string[] = [];
  if (scan) {
    scan.groups.forEach((g, i) => {
      const edit = edits[i];
      if (edit?.skip) return;
      const code = (edit?.code ?? g.code ?? '').trim();
      const full = isFullCode(code);
      if (!code) {
        flowIssues.push({ index: i, text: `#${i + 1} 没有编码` });
        codeIssues.push(`#${i + 1} 没有编码`);
      } else if (!full) {
        flowIssues.push({ index: i, text: `#${i + 1} 未选完整编码（当前 ${code}）` });
        codeIssues.push(`#${i + 1} 未选完整编码（当前 ${code}）`);
      }
      if (!String(edit?.productName || '').trim()) {
        flowIssues.push({ index: i, text: `#${i + 1} 产品名为空` });
      }
      if (!g.files.length) {
        flowIssues.push({ index: i, text: `#${i + 1} 没有产品图` });
        codeIssues.push(`#${i + 1} 没有产品图`);
      }
      if (!full && (edit?.omsState === 'empty' || edit?.omsState === 'error')) {
        flowIssues.push({ index: i, text: `#${i + 1} OMS 没查到完整编码 / 查询失败` });
        codeIssues.push(`#${i + 1} OMS 没查到完整编码 / 查询失败`);
      }
      if (!full && edit?.omsState === 'multiple') {
        flowIssues.push({ index: i, text: `#${i + 1} 有多个候选未选择完整编码` });
        codeIssues.push(`#${i + 1} 有多个候选未选择完整编码`);
      }
    });
  }

  /** 编号步骤：所有文件夹一共选了多少张（底栏常驻显示，滚到哪都看得到） */
  const totalNumberPicks = Object.values(numberPicks).reduce((n, list) => n + (list?.length || 0), 0);

  /** 点底栏的待补项后高亮那一组：几百组里直接定位，不用自己翻 */
  const [flashIndex, setFlashIndex] = useState<number | null>(null);
  const jumpToGroup = (index: number) => {
    const el = document.getElementById(`barcode-group-${index}`);
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setFlashIndex(index);
    window.setTimeout(() => setFlashIndex((cur) => (cur === index ? null : cur)), 2000);
  };

  const buildGroups = () =>
    scan
      ? scan.groups.map((g, i) => {
          const code = (edits[i]?.code ?? g.code).trim();
          return {
            code,
            files: g.files,
            skip: !!edits[i]?.skip,
            productName: edits[i]?.productName || '',
            operator: edits[i]?.operator || operatorNames[code] || '',
            mainSku: edits[i]?.mainSku || code.match(/^(\d{4,6})/)?.[1] || '',
            subfolder: subfolderFor(code),
          };
        })
      : [];

  /** 已复制出来的编码文件夹：后续检查 / 编号 / 入库 / 上传都围绕它们；没扫描时用现成文件夹顶上 */
  const outputFolders = applied
    ? // 同编码会合并到同一个文件夹：按 folder 去重，优先保留填了产品名的那一组（入库要写标签）
      [
        ...applied.results
          // 「跳过此组」在建夹之后也要生效：否则这个夹子照样被编号 / 入库 / 上传
          .filter((r) => r.folder && !edits[r.sourceIndex]?.skip)
          .reduce(
            (map, r) => {
              const prev = map.get(r.folder);
              const name = String(edits[r.sourceIndex]?.productName || '').trim();
              const prevName = prev ? String(edits[prev.sourceIndex]?.productName || '').trim() : '';
              if (!prev || (!prevName && name)) {
                map.set(r.folder, {
                  sourceIndex: r.sourceIndex,
                  code: r.code,
                  folder: r.folder,
                  subfolder: r.subfolder || '',
                });
              }
              return map;
            },
            new Map<
              string,
              { sourceIndex: number; code: string; folder: string; subfolder: string }
            >()
          )
          .values(),
      ]
    : manualFolders.map((f, i) => ({
        sourceIndex: i,
        code: f.name,
        folder: manualFolderPath(f.rel),
        // 多级嵌套时把中间层（10月/20261009）带进图库层级，别把历史结构拍平
        subfolder: manualSubfolder(f.rel),
      }));

  /**
   * 参与范围的默认值：1:1 只查 eBay（非 eBay 不必正方形）；编号/入库/上传默认全选。
   * 以前「一个 eBay 都没有」时 1:1 会退回全选，非 eBay 的产品图也被要求 1:1，
   * 用户照着「自动居中裁剪」一按就把本不该动的图裁了；没 eBay 时这一步本来就无事可做。
   */
  const pickDefault = (step: PickStep, code: string) =>
    step !== 'ratio' || platformOf(code) === 'eBay';

  /** 某一步参与处理的文件夹（默认值 + 用户勾选） */
  const pickedFolders = (step: PickStep) =>
    outputFolders.filter((f) => folderPick[step][f.folder] ?? pickDefault(step, f.code));

  /** 某一步参与数量（给「将处理 N 个」这类提示用） */
  const pickCount = (step: PickStep) => pickedFolders(step).length;

  const setPick = (
    step: PickStep,
    next: Record<string, boolean> | ((prev: Record<string, boolean>) => Record<string, boolean>)
  ) => {
    setFolderPick((all) => ({
      ...all,
      [step]: typeof next === 'function' ? next(all[step]) : next,
    }));
  };

  /** 一键圈选：全选 / 只选 eBay / 只选 非eBay / 全不选 */
  const pickPlatform = (step: PickStep, kind: 'all' | 'ebay' | 'other' | 'none') => {
    const next: Record<string, boolean> = {};
    for (const f of outputFolders) {
      const isEbay = platformOf(f.code) === 'eBay';
      next[f.folder] =
        kind === 'all' ? true : kind === 'none' ? false : kind === 'ebay' ? isEbay : !isEbay;
    }
    setPick(step, next);
  };

  /** 一键圈选那一排（1:1 / 编号 / 入库 / 上传 共用）：按钮 + 当前统计 */
  const pickRow = (step: PickStep, label: string) => {
    if (!outputFolders.length) return null;
    const ebayN = outputFolders.filter((f) => platformOf(f.code) === 'eBay').length;
    const otherN = outputFolders.length - ebayN;
    return (
      <div
        style={{
          flexBasis: '100%',
          display: 'flex',
          gap: 6,
          flexWrap: 'wrap',
          alignItems: 'center',
          marginTop: 2,
        }}
      >
        <span className="hint">参与{label}：</span>
        <button className="btn sm" onClick={() => pickPlatform(step, 'all')} disabled={applying}>
          全选（{outputFolders.length}）
        </button>
        <button className="btn sm" onClick={() => pickPlatform(step, 'ebay')} disabled={applying}>
          只选 eBay（{ebayN}）
        </button>
        <button className="btn sm" onClick={() => pickPlatform(step, 'other')} disabled={applying}>
          只选 非eBay（{otherN}）
        </button>
        <button className="btn sm ghost" onClick={() => pickPlatform(step, 'none')} disabled={applying}>
          全不选
        </button>
        <span className="hint">
          当前 {pickCount(step)}/{outputFolders.length}（eBay {ebayN} 个 · 非eBay {otherN} 个）
        </span>
      </div>
    );
  };

  /**
   * 分组号 → 实际输出文件夹。同编码会合并到同一个文件夹，outputFolders 按文件夹去重后
   * 只剩最后一组的 sourceIndex，前面的组就找不到自己的文件夹（编号步骤会退化成普通分组行）。
   */
  const folderBySourceIndex = new Map(
    (applied?.results || []).filter((r) => r.folder).map((r) => [r.sourceIndex, r.folder])
  );

  /** 第 4 步：创建本地文件夹（只复制，不移动原图） */
  const runSave = async () => {
    if (!scan) return;
    // 只卡缺编码 / 没产品图；产品名留到上传前补，不挡建文件夹
    if (codeIssues.length) {
      onToast(`还有 ${codeIssues.length} 个组缺编码或产品图，补齐后才能创建文件夹`, 'error');
      return;
    }
    if (!rootDir.trim()) {
      onToast(i18n.t('k9b498a6d'), 'error');
      return;
    }
    const groups = buildGroups();
    if (!groups.filter((g) => !g.skip && g.code.trim()).length) {
      onToast(i18n.t('k27d4b20c'), 'error');
      return;
    }
    // 重跑「创建文件夹」会先复制原图，再把夹里「不属于本次分组」的文件移到 .stale：
    // 已经裁切 / 白平衡 / 编号过的 1.jpg… 正好会被当成旧文件挪走。动手前先问一句。
    const hasDownstreamWork =
      !!cropReport ||
      !!numbered ||
      !!imported ||
      Object.keys(changedDirs).length > 0 ||
      Object.keys(uploads).length > 0;
    if (hasDownstreamWork) {
      const ok = await confirmDialog('重建文件夹会作废已处理的成果，继续？', {
        detail:
          '这批文件夹已经裁切 / 白平衡 / 编号 / 入库过。重建时后端会先把原图复制回来，再把夹里不属于本次分组的文件移到 .stale 子目录（可找回，但编号和裁切要重做）。',
      });
      if (!ok) return;
    }
    // 日期 / 根目录改过之后重建，会在新位置再复制一整批，旧文件夹留在磁盘上没人管：
    // 后面编号 / 入库 / 上传只认新的一批，用户很容易以为旧夹里的是最终成果。
    const nextDateDir = rootDir.trim()
      ? joinDateDir(rootDir, dateFolder.trim() || date || localToday())
      : '';
    const movesBatch =
      !!applied?.dateDir &&
      !!nextDateDir &&
      applied.dateDir.toLowerCase() !== nextDateDir.toLowerCase();
    if (movesBatch) {
      const ok = await confirmDialog('日期 / 根目录变了，会在新位置再建一批？', {
        detail: `已建的文件夹在 ${applied?.dateDir}，这次会建到 ${nextDateDir}；旧文件夹不会自动删除，后面的编号 / 入库 / 上传只认新的一批。`,
      });
      if (!ok) return;
    }
    // 静默登记可能正在读旧的一批文件：等它收尾再重建，免得它读到会被挪进 .stale 的旧文件
    if (silentImportPromiseRef.current) await silentImportPromiseRef.current;
    setApplyMode('copy');
    const applyId = `apply-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    applyIdRef.current = applyId;
    setApplyProgress({ done: 0, total: 0 });
    try {
      const applyPayload = {
        dir: scan.dir,
        root: rootDir.trim(),
        // 日期没填就按今天：后端要求 YYYY-MM-DD，别让用户因为空日期卡在报错上
        date: date || localToday(),
        dateFolder: dateFolder.trim() || date || localToday(),
        groups,
        importToLibrary: false,
        cleanStale,
        applyId,
      };
      let result: Awaited<ReturnType<typeof api.barcodeApply>>;
      try {
        result = await api.barcodeApply(applyPayload);
      } catch (err) {
        // 大目录复制可能超过 10 分钟：请求超时不等于失败，服务端还在跑，改轮询取回结果
        if ((err as Error).name !== 'TimeoutError') throw err;
        for (;;) {
          const st = await api.barcodeApplyResult(applyId);
          if (st.done) {
            if (st.error) throw new Error(st.error);
            if (!st.result) throw new Error('创建文件夹任务已中断，请重试');
            result = st.result;
            break;
          }
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
      setApplied(result);
      setStepOverride(null);
      // 文件夹重建后，后面的检查结果全部作废
      resetDownstream();
      // 逐个文件的失败（被占用、权限、源文件被移走）必须说出来，否则「已创建」会让人以为都复制好了。
      // 提示条只有一个槽位：这里只能发一条，别让后一条把带明细的前一条顶掉。
      const copyErrors = result.results.flatMap((r) => r.errors);
      const cleanErrors = result.results.flatMap((r) => r.cleanErrors || []);
      const failedFiles = copyErrors.length + cleanErrors.length;
      const copiedMsg = i18n.t('k2827af98', { p0: result.totalCopied, p1: result.dateDir });
      if (failedFiles) {
        const sample = copyErrors
          .concat(cleanErrors)
          .slice(0, 3)
          .map((e) => `${e.file || '——'}：${e.error}`)
          .join('；');
        onToast(
          `${copiedMsg}；但有 ${failedFiles} 个文件没处理成功（${sample}${
            failedFiles > 3 ? ' 等' : ''
          }），先核对再继续`,
          'error'
        );
      } else {
        onToast(`${copiedMsg}；下一步检查图片是否 1:1`);
      }
      // 输出目录大概率就是用户现有的素材库：检测到就刷新列表；是别的库先问要不要切过去。
      void (async () => {
        try {
          const probe = await api.probeLibrary(rootDir.trim());
          if (!probe.found) return;
          if (probe.library && !probe.library.active) {
            if (
              await confirmDialog(
                `检测到「${probe.library.name}」是已有素材库，是否切换到该库并刷新图片列表？`
              )
            ) {
              await api.activateLibrary(probe.library.id);
              onLibraryChanged();
              onToast('已切换并刷新素材库', 'info');
            }
          } else {
            // 静默刷新：提示条已被「已复制 N 张…」占用，别把它顶掉
            onLibraryChanged();
          }
        } catch {
          /* 探测 / 刷新失败不能影响条码主流程 */
        }
      })();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      applyIdRef.current = '';
      setApplyProgress(null);
      setApplyMode(null);
    }
  };

  /** 文件夹变化后补默认勾选：用户手动改过的保留，新出现的按各步默认值补上 */
  useEffect(() => {
    setFolderPick((prev) => {
      const build = (step: PickStep) => {
        const next: Record<string, boolean> = {};
        for (const f of outputFolders) {
          next[f.folder] = prev[step][f.folder] ?? pickDefault(step, f.code);
        }
        return next;
      };
      return { ratio: build('ratio'), number: build('number'), import: build('import'), upload: build('upload') };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applied, manualDir, manualFolders]);

  /**
   * 第 5 步：检查 1:1。默认只查 eBay 组，用户可一键改选「全选 / 非eBay / 全不选」，
   * 也能逐个勾。勾选框必须真的生效，否则就是个点了没反应的摆设。
   */
  const ebayFolders = pickedFolders('ratio');
  const checkRatios = async () => {
    const items = ebayFolders.map((f) => ({ code: f.code, dir: f.folder }));
    if (!items.length) {
      setRatios([]);
      return [];
    }
    const res = await api.barcodeRatio(items);
    setRatios(res.items);
    return res.items;
  };

  // 参与检查的文件夹一变，上一次的结果就不完整了：清掉重查，
  // 否则新勾选的文件夹没查过，步骤条却已经算「1:1 全部通过」。
  const ratioKey = ebayFolders
    .map((f) => f.folder.toLowerCase())
    .sort()
    .join('|');
  useEffect(() => {
    setRatios(null);
  }, [ratioKey]);

  const runRatio = async () => {
    // 用户主动重新检查 1:1：允许复查结果再次打开裁切台
    cropDismissedRef.current = false;
    setApplyMode('ratio');
    try {
      const items = await checkRatios();
      if (!items) return;
      if (!items.length) {
        onToast('还没有可检查的文件夹：先创建产品文件夹，或选一个已整理好的文件夹', 'error');
        return;
      }
      // 只有「有宽高」的才进裁切台；读不到尺寸的单独算，别混进报错数字里吓人
      const fixableCount = (it: BarcodeRatioItemResult) =>
        it.notSquare.filter((f) => !f.unknown && f.width > 0 && f.height > 0).length;
      const bad = items.reduce((n, it) => n + fixableCount(it), 0);
      const unreadable = items.reduce(
        (n, it) => n + it.notSquare.filter((f) => f.unknown || !f.width || !f.height).length,
        0
      );
      const badDirs = items.filter((it) => fixableCount(it) > 0);
      if (bad) {
        const detail = badDirs
          .slice(0, 3)
          .map((it) => `${it.code}（${fixableCount(it)} 张）`)
          .join('、');
        onToast(
          `有 ${bad} 张图不是 1:1：${detail}${badDirs.length > 3 ? ' 等' : ''}${
            unreadable ? `（另有 ${unreadable} 张读不到尺寸，已跳过）` : ''
          }。已打开批量裁切台，可逐张调整；也可点「自动居中裁剪」一键处理（HEIC 会自动转成 jpg）。`,
          'error'
        );
        // 检查出不合格图片就自动打开裁切台；已经开着时不要重复弹
        if (!cropStudioOpen) void openBatchCrop(items);
      } else if (unreadable) {
        // 本页确实处理不了：裁切台都打不开，只能提示别拦路，否则这一步永远过不去
        onToast(
          `检查完成：其余都是 1:1；有 ${unreadable} 张图读不到尺寸（HEIC 或文件损坏），本页裁不了已跳过，建议在资源管理器里确认这几张。`
        );
      } else {
        onToast(
          applied
            ? `检查完成：所选 ${items.length} 个文件夹里都是 1:1；未勾选的文件夹不参与检查，可展开「参与检查的文件夹」勾选。`
            : `检查完成：所选 ${items.length} 个文件夹里都是 1:1。`
        );
      }
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setApplyMode(null);
      // 用户可能是点了步骤条「回到构图」才停在这里的；检查完就交还给自动流程，
      // 否则即使已经全部 1:1，currentKey 仍被 override 钉在构图，看起来像卡死。
      setStepOverride(null);
    }
  };

  /**
   * 第 5 步：打开项目已有的批量裁切台。
   * 这里的图片还在输出文件夹里、没有图库 id，所以给裁切台传 dir + file，
   * 裁切台会走 /api/barcode/crop-rects 原地覆盖，而不是图库任务。
   */
  const openBatchCrop = async (source: BarcodeRatioItemResult[] | null = null) => {
    // 用户已经主动关掉了，别让后台回调把同一个窗口又弹回来
    if (cropDismissedRef.current) return;
    // 自动打开时 ratios 的 setState 还没生效，直接传刚查到的结果，避免拿到旧值
    let list = source || ratios;
    if (!list) {
      // 直接从别的步骤跳过来点「调整构图」：自动先查一遍，别让用户被提示挡回去
      try {
        list = await checkRatios();
      } catch (err) {
        onToast((err as Error).message, 'error');
        return;
      }
    }
    const bad = (list || []).filter((it) =>
      it.notSquare.some((f) => !f.unknown && f.width > 0 && f.height > 0)
    );
    if (!bad.length) {
      const unreadable = (list || []).reduce((n, it) => n + it.notSquare.length, 0);
      onToast(
        list
          ? unreadable
            ? `这 ${unreadable} 张图读不到尺寸，裁切台打不开它们；其余都是 1:1，可以直接继续`
            : '没有需要裁剪的图片，全部已经是 1:1'
          : '还没有可检查的文件夹，请先创建产品文件夹',
        list && unreadable ? undefined : 'error'
      );
      return;
    }
    const items: CropItem[] = [];
    let syntheticId = -1;
    for (const r of bad) {
      for (const f of r.notSquare) {
        // 读不到尺寸的图没有可用比例，扔进裁切台只会显示成 0×0 的坏框；
        // 这类图要在资源管理器里手动处理（HEIC 走「自动居中裁剪」可解码后裁）
        if (f.unknown || !f.width || !f.height) continue;
        items.push({
          id: syntheticId--,
          title: `${r.code}/${f.file}`,
          thumb: barcodeThumbUrl(r.dir, f.file, 300),
          url: barcodeThumbUrl(r.dir, f.file, 800),
          width: f.width,
          height: f.height,
          group: r.code,
          source: { dir: r.dir, file: f.file, code: r.code },
        });
      }
    }
    setCropStudioItems(items);
    setCropStudioOpen(true);
  };

  /** 第 5 步补充：只裁不是 1:1 的图，居中裁成正方形并原地覆盖 */
  const runCrop = async () => {
    // 直接从别的步骤跳过来时还没检查过：先自动查一遍，别用「请先点检查 1:1」挡住用户
    let list = ratios;
    if (!list) {
      try {
        list = await checkRatios();
      } catch (err) {
        onToast((err as Error).message, 'error');
        return;
      }
    }
    // 只送有宽高的：读不到尺寸的图服务端也裁不了，送过去只会多一条失败记录
    const cropFiles = (it: BarcodeRatioItemResult) =>
      it.notSquare.filter((f) => !f.unknown && f.width > 0 && f.height > 0).map((f) => f.file);
    const bad = (list || []).filter((it) => cropFiles(it).length > 0);
    if (!bad.length) {
      onToast(
        list
          ? '没有能自动裁剪的图片：要么已经是 1:1，要么读不到尺寸（只能在资源管理器里处理）'
          : '还没有可检查的文件夹，请先创建产品文件夹',
        list ? undefined : 'error'
      );
      return;
    }
    setApplyMode('crop');
    try {
      // 分批发，别一次性把五千张塞进一个请求：单张要到磁盘上改写，
      // 1400 张就要跑 10 分钟，正好顶到请求超时 —— 用户会看到「请求超时」，
      // 而服务端其实还在后台继续裁，最坏的情况是「报错但其实改动了一半」。
      // 每批按张数凑到 400 张就发一次，纯 CPU 上是 1 分钟上下，稳定在超时线以内。
      const BATCH_FILES = 400;
      const todo = bad.map((it) => ({ code: it.code, dir: it.dir, files: cropFiles(it) }));
      // 单个产品夹也可能超过 400 张：先按张数把每个夹子切片，否则「空批直接放整夹」
      // 会把 500 多张塞进一个请求，顶到超时线却没有任何进度反馈。
      const chunks: typeof todo = [];
      for (const it of todo) {
        for (let i = 0; i < it.files.length; i += BATCH_FILES) {
          chunks.push({ ...it, files: it.files.slice(i, i + BATCH_FILES) });
        }
      }
      const batches: typeof todo[] = [];
      let cur: typeof todo = [];
      let curCount = 0;
      for (const it of chunks) {
        if (cur.length && curCount + it.files.length > BATCH_FILES) {
          batches.push(cur);
          cur = [];
          curCount = 0;
        }
        cur.push(it);
        curCount += it.files.length;
      }
      if (cur.length) batches.push(cur);
      const totalFiles = todo.reduce((n, it) => n + it.files.length, 0);
      setCropProgress({ done: 0, total: totalFiles });
      const all: BarcodeCropItemResult[] = [];
      let doneFiles = 0;
      let batchError = '';
      for (const batch of batches) {
        try {
          const res = await api.barcodeCrop(batch);
          all.push(...res.items);
          doneFiles += res.items.reduce((n, it) => n + it.cropped.length, 0);
          setCropProgress({ done: doneFiles, total: totalFiles });
        } catch (err) {
          // 单批超时/失败不能把前面已经裁好的成果当没发生：保留已完成记录与进度，明确告知中断位置
          batchError = (err as Error).message || '请求失败';
          break;
        }
      }
      if (!all.length && batchError) {
        onToast(`裁剪中断：${batchError}`, 'error');
        return;
      }
      setCropReport(all);
      // 记下改写过哪些文件夹：上传时只传这些，不用把 300 个都重传一遍
      markChanged(
        all
          .filter((it) => it.cropped.length)
          .map((it) => ({ dir: it.dir, code: it.code, files: it.cropped.length }))
      );
      const cropped = all.reduce((n, it) => n + it.cropped.length, 0);
      const failedItems = all.flatMap((it) => it.errors);
      // 裁完再核一次，确认真的都是 1:1（读不到尺寸的不算：本来就裁不了）；复查失败不清掉已完成成果
      let after: BarcodeRatioItemResult[] | null = null;
      try {
        after = await checkRatios();
      } catch {
        after = null;
      }
      const stillBad = (after || []).reduce(
        (n, it) => n + it.notSquare.filter((f) => !f.unknown && f.width > 0 && f.height > 0).length,
        0
      );
      if (batchError) {
        onToast(
          `已裁剪 ${cropped}/${totalFiles} 张后中断：${batchError}。已完成的部分已保存，重新点裁剪只会处理剩下的非 1:1 图片`,
          'error'
        );
      } else {
        onToast(
          failedItems.length || stillBad
            ? `已裁剪 ${cropped} 张；${failedItems.length} 张写入失败${stillBad ? `，复查仍有 ${stillBad} 张非 1:1` : ''}：${failedItems
                .slice(0, 3)
                .map((e) => `${e.file}：${e.error}`)
                .join('；')}`
            : `已裁剪 ${cropped} 张，全部为 1:1`,
          failedItems.length || stillBad ? 'error' : 'info'
        );
      }
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setApplyMode(null);
      setCropProgress(null);
      setStepOverride(null);
    }
  };

  /** 只保留磁盘上仍然存在的选择：编号后文件名变成 1.jpg…，旧名字已经失效 */
  const sanitizePicks = (prev: Record<string, string[]>, files: Record<string, string[]>) => {
    const next: Record<string, string[]> = {};
    for (const [dir, list] of Object.entries(files)) {
      // 不自动预选：eBay 由用户自己点顺序；非 eBay 留空即按拍摄顺序自动编号
      next[dir] = (prev[dir] || []).filter((n) => list.includes(n)).slice(0, 5);
    }
    return next;
  };

  /**
   * 读取每个产品文件夹的图片并初始化前五张。
   * 编号步骤的产品图行直接用这份数据与选择顺序。
   * 返回清单本身，方便调用方在同一次点击里拿到最新值（setState 还没生效）。
   * 单个文件夹读失败（被改名/删除）按空处理：别让一个坏文件夹卡住整步编号。
   */
  const ensureNumberFiles = async (): Promise<{
    files: Record<string, string[]>;
    failed: string[];
  }> => {
    if (!outputFolders.length) return { files: {}, failed: [] };
    setNumberReading(true);
    try {
      // 历史素材的已选文件夹可能上千个产品夹：逐个发请求会把浏览器连接池打满，
      // 改成一次 200 个批量读（服务端并发 8），几十个批次就能跑完。
      const BATCH = 200;
      const dirs = outputFolders.map((f) => f.folder);
      const batches: string[][] = [];
      for (let i = 0; i < dirs.length; i += BATCH) batches.push(dirs.slice(i, i + BATCH));
      const settled = (
        await Promise.all(
          batches.map(async (list) => {
            try {
              const r = await api.barcodeFolderImagesMany(list);
              // 按请求顺序取回：服务端回的是解析后的绝对路径，直接用会被大小写/分隔符坑到
              return list.map((dir, i) => ({
                dir,
                files: r.results[i]?.files || [],
                error: r.results[i]?.error || '',
              }));
            } catch (err) {
              return list.map((dir) => ({ dir, files: [] as string[], error: (err as Error).message }));
            }
          })
        )
      ).flat();
      const files = Object.fromEntries(settled.map((s) => [s.dir, s.files]));
      setNumberFiles(files);
      setNumberPicks((prev) => sanitizePicks(prev, files));
      return { files, failed: settled.filter((s) => s.error).map((s) => s.dir) };
    } finally {
      setNumberReading(false);
    }
  };

  
  const toggleNumberPick = (dir: string, name: string) => {
    const cur = numberPicks[dir] || [];
    if (!cur.includes(name) && cur.length >= 5) {
      onToast('每个产品最多选 5 张作为前五张', 'error');
      return;
    }
    setNumberPicks((prev) => {
      const list = prev[dir] || [];
      return {
        ...prev,
        [dir]: list.includes(name) ? list.filter((n) => n !== name) : [...list, name],
      };
    });
  };

  /** 第 6 步：图片编号，编号直接作为最终文件名 */
  const runNumberFlow = async () => {
    if (!outputFolders.length) {
      onToast('还没有创建文件夹', 'error');
      return;
    }
    // 每次编号前都重读一遍清单：用户可能刚在资源管理器里改名/删图，
    // 拿旧清单去编号会让选中的文件名对不上磁盘，最后按拍摄顺序乱编。
    // 读盘这几秒也要锁住按钮，否则连点两次会对同一批文件并发改名。
    setApplyMode('number-read');
    let read: Awaited<ReturnType<typeof ensureNumberFiles>>;
    try {
      read = await ensureNumberFiles();
    } catch (err) {
      onToast((err as Error).message, 'error');
      return;
    } finally {
      setApplyMode(null);
    }
    const { files, failed: unreadable } = read;
    // 空文件夹编号什么也不会发生：直接跳过，别让它混进「已编号」
    // 按平台圈选只编这批（eBay 要挑前五张、非 eBay 自动编号，分开跑更省事）
    const targets = pickedFolders('number').filter((f) => (files[f.folder] || []).length > 0);
    if (!targets.length) {
      onToast(
        unreadable.length
          ? `有 ${unreadable.length} 个文件夹读不到图片（可能被改名或删除），先在资源管理器里确认一下`
          : '产品文件夹里都没有图片，先在资源管理器里确认文件夹是否被改名或删除',
        'error'
      );
      return;
    }
    // 以刚读到的清单为准过滤选择：清空过清单时，state 里的旧选择已经对不上磁盘
    const picksMap = sanitizePicks(numberPicks, files);
    const folders = targets.map((f) => ({
      code: f.code,
      dir: f.folder,
      files: picksMap[f.folder]?.length ? picksMap[f.folder] : undefined,
    }));
    // eBay 的 1~5 张主图必须由用户自己定顺序，没选够就不编号，避免按拍摄顺序乱编；
    // 非 eBay 不强制：没手选就交给后端按拍摄顺序自动编号
    const unfilled = targets.filter((f) => {
      if (!needManualPicks(f.code)) return false;
      const list = files[f.folder] || [];
      return (picksMap[f.folder] || []).length < Math.min(5, list.length);
    });
    if (unfilled.length) {
      onToast(
        `还有 ${unfilled.length} 个 eBay 文件夹没选够前五张（${unfilled
          .slice(0, 3)
          .map((f) => f.code)
          .join('、')}${unfilled.length > 3 ? ' 等' : ''}），先点缩略图选好再编号；非 eBay 会自动编号。` +
          '如果只想重试失败的文件夹，在「参与编号」里把已经编号好的取消勾选即可。',
        'error'
      );
      return;
    }
    // 图库记录存的是绝对路径：已经入库再改名，旧记录就指向不存在的文件了
    if (imported) {
      const ok = await confirmDialog(
        '这批图片已经入库。重新编号会把文件名改成 1.jpg…，图库里的旧记录会指向不存在的文件，之后需要重新入库。确认继续？'
      );
      if (!ok) return;
    }
    setApplyMode('number');
    try {
      const res = await api.barcodeNumber(folders);
      // 可以分批编号（先 eBay 再非 eBay）：按文件夹合并结果，别把上一批冲掉
      setNumbered((prev) => {
        const map = new Map((prev || []).map((r) => [r.dir.toLowerCase(), r]));
        for (const r of res.results) map.set(r.dir.toLowerCase(), r);
        return [...map.values()];
      });
      // 编号后磁盘上已经是 1.jpg…：用后端返回的清单回填。直接清空会让缩略图全部空掉
      // （现成文件夹模式还会误报「读不到图片」），重新编号也只能拿着失效的旧文件名去选。
      const byDir = new Map(res.results.map((r) => [r.dir.toLowerCase(), r.files]));
      const byBase = new Map(res.results.map((r) => [pathBase(r.dir).toLowerCase(), r.files]));
      // 只更新这一批真正编号过的文件夹：没参与的保持原清单，别显示成「空的」
      const nextFiles: Record<string, string[]> = { ...files };
      const nextPicks: Record<string, string[]> = { ...picksMap };
      for (const f of targets) {
        const list =
          byDir.get(f.folder.toLowerCase()) ?? byBase.get(pathBase(f.folder).toLowerCase());
        if (!list) continue;
        nextFiles[f.folder] = list;
        // 现在的 1.jpg…5.jpg 就是用户刚选的顺序，回填成「已选」：再点「重新编号」不会白跑
        nextPicks[f.folder] = list.slice(0, 5);
      }
      setNumberFiles(nextFiles);
      setNumberPicks(nextPicks);
      setImported(null);
      setImportSkipped(false);
      setUploadSkipped(false);
      setUploadedOk(false);
      setReported(false);
      const total = res.results.reduce((n, r) => n + r.files.length, 0);
      const failed = res.results.reduce((n, r) => n + r.errors.length, 0);
      // 跳过分两种：按平台圈选没选上的、选上了但夹里没图的，别混成一句
      const notPicked = outputFolders.length - pickCount('number');
      const empty = pickedFolders('number').length - targets.length;
      const skippedNote = [
        notPicked ? `按平台圈选跳过 ${notPicked} 个` : '',
        empty ? `跳过 ${empty} 个空文件夹${unreadable.length ? `（其中 ${unreadable.length} 个读不到）` : ''}` : '',
      ]
        .filter(Boolean)
        .map((s) => `；${s}`)
        .join('');
      onToast(
        failed
          ? `编号完成：${total} 张，${failed} 个文件夹出错${skippedNote}`
          : `编号完成：${res.results.length} 个文件夹，共 ${total} 张（1.jpg、2.jpg…）${skippedNote}`,
        failed ? 'error' : 'info'
      );
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setApplyMode(null);
    }
  };

  /**
   * 编号入口：整段串行化。applyMode 是 state，同一帧里连点两次照样都能进，
   * 一旦并发就是两轮 rename 交叉改同一批文件（顺序错乱甚至丢图）。
   */
  const runNumber = async () => {
    if (numberBusyRef.current) return;
    numberBusyRef.current = true;
    try {
      // 静默登记正在后台读这同一批文件：等它收尾再改名，否则改名中途它会读到不存在的旧文件名
      if (silentImportPromiseRef.current) await silentImportPromiseRef.current;
      await runNumberFlow();
    } finally {
      numberBusyRef.current = false;
    }
  };

  /** 入库请求里单个文件夹要带的字段：手动入库与库内静默登记共用同一套口径 */
  const importGroupOf = (f: { sourceIndex: number; code: string; folder: string; subfolder: string }) => {
    const edit = f.sourceIndex >= 0 ? edits[f.sourceIndex] : undefined;
    const code = String(edit?.code || f.code || '').trim();
    return {
      code,
      folder: f.folder,
      subfolder: f.subfolder,
      productName: edit?.productName || manualNames[f.code] || '',
      operator: edit?.operator || operatorNames[f.code] || '',
      mainSku: edit?.mainSku || code.match(/^(\d{4,6})/)?.[1] || '',
    };
  };

  /**
   * 入库请求的公共外壳：建夹之后用户可能又改过日期 / 根目录，必须按「文件夹实际建在哪」来传
   * （applied.dateDir）；现成文件夹没有输出根 / 日期两层层级，把它的父目录当根、它本身当日期夹。
   */
  const importEnvelope = () => {
    const builtDateDir = String(applied?.dateDir || '').trim();
    const importRoot = builtDateDir
      ? pathParent(builtDateDir)
      : manualDir
        ? pathParent(manualDir)
        : rootDir.trim();
    const importDateFolder = builtDateDir
      ? pathBase(builtDateDir)
      : manualDir
        ? pathBase(manualDir)
        : dateFolder.trim() || date;
    return {
      root: importRoot,
      date: date || localToday(),
      dateFolder: importDateFolder || date || localToday(),
      parentFolderId: folderId,
    };
  };

  /** 入库超过 10 分钟会超时：超时后轮询服务端把同一批结果取回，别当成白跑了 */
  const requestImport = async (
    payload: Parameters<typeof api.barcodeImport>[0]
  ): Promise<BarcodeImportResponse> => {
    try {
      return await api.barcodeImport(payload);
    } catch (err) {
      if ((err as Error).name !== 'TimeoutError') throw err;
      for (;;) {
        const st = await api.barcodeImportResult(String(payload.importId || ''));
        if (st.done) {
          if (st.error) throw new Error(st.error);
          if (!st.result) throw new Error('入库任务已中断，请重试');
          return st.result;
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  };

  /** 把一批入库结果并进已有结果：按文件夹保留最新一条，总数按最新结果重算，避免重复累加 */
  const mergeImportResult = (
    prev: BarcodeImportResponse | null,
    next: BarcodeImportResponse
  ): BarcodeImportResponse => {
    const byFolder = new Map<string, BarcodeImportResponse['results'][number]>();
    for (const r of prev?.results || []) byFolder.set(r.folder, r);
    for (const r of next.results || []) byFolder.set(r.folder, r);
    const results = [...byFolder.values()];
    return {
      ...next,
      importPath: next.importPath || prev?.importPath,
      results,
      importedTotal: results.reduce((n, r) => n + (r.imported || 0), 0),
      importSkippedTotal: results.reduce((n, r) => n + (r.importSkipped || 0), 0),
    };
  };

  /** 第 7 步：把已编号的文件夹登记进图库（扫描建的文件夹、现成文件夹都支持） */
  const runImport = async () => {
    // 以前这里直接 return：按钮点了没反应也没提示，用户以为卡住了
    if (!scan && !manualDir) {
      onToast('还没有可入库的内容：先扫描照片并创建文件夹，或选一个已整理好的文件夹', 'error');
      return;
    }
    setImportSkipped(false);
    if (!outputFolders.length) {
      onToast('还没有可入库的文件夹', 'error');
      return;
    }
    // 缺完整编码就停下：入库会把文件夹名当编码写进图库，带着错的编码进去很难改
    // 只算「这一步勾选参与」的文件夹 —— 没勾的夹子不入库，不该拖住整批
    const missImport = missingCodesFor('import');
    if (missImport.length) {
      onToast(missingCodesMsg(missImport, '入库'), 'error');
      return;
    }
    // 不检查「是否已编号」：文件夹可能上一轮就编过号（甚至是在资源管理器里手工改的），
    // 入库只负责把现有文件登记进图库，随时可以直接跑。
    // 只入库平台圈选里勾上的那些：eBay / 非 eBay 可以分开跑。
    const pickImport = pickedFolders('import');
    if (!pickImport.length) {
      onToast('没有勾选任何文件夹：先用「全选 / 只选 eBay / 只选 非eBay」选一批再入库', 'error');
      return;
    }
    const groups = pickImport.map(importGroupOf);
    // 库内静默登记可能正在跑同一批文件夹：等它收尾再手动重跑，避免两边同时写同一批图
    if (silentImportPromiseRef.current) await silentImportPromiseRef.current;
    // 入库几千张要跑几分钟：带上 importId 订阅服务端进度，别让界面一直停在「正在登记…」
    const importId = `import-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    importIdRef.current = importId;
    setBarcodeImportProgress({ done: 0, total: 0 });
    setApplyMode('import');
    try {
      const importPayload = { ...importEnvelope(), importId, groups };
      const result = await requestImport(importPayload);
      setImported(result);
      // 现成文件夹模式没有「构图」这条自动路径，清掉 override 会被拉回构图；停在本步点「下一步」
      if (scan) setStepOverride(null);
      setUploadedOk(false);
      setReported(false);
      onLibraryChanged();
      const failed = result.results.reduce((n, r) => n + r.importErrors.length, 0);
      // 部分失败同样不算完成：缺的图后面没人会补，步骤条绿了就等于在骗人
      setImportFailed(failed);
      onToast(
        failed
          ? `入库完成：新登记 ${result.importedTotal} 张，${failed} 个错误`
          : `入库完成：新登记 ${result.importedTotal} 张${
              result.importSkippedTotal ? `，已存在 ${result.importSkippedTotal} 张（标签已合并）` : ''
            }`,
        failed ? 'error' : 'info'
      );
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      importIdRef.current = '';
      setBarcodeImportProgress(null);
      setApplyMode(null);
    }
  };

  /** 第 8 步：核对 OMS 名称并上传（本轮不测，保留完整实现） */
  const runUpload = async () => {
    // 未登录就逐个 SKU 报同一句错：登录入口只保留右上角，这里只提示
    if (!omsLoggedIn) {
      onToast('还没有登录 OMS：请点右上角头像 →「登录 / 激活授权」，登录后本页自动同步', 'error');
      return;
    }
    // 缺完整编码就不开传：宁可停下，也别传一半留下脏数据（现成文件夹同样检查，只看勾选的）
    const missUpload = missingCodesFor('upload');
    if (missUpload.length) {
      onToast(missingCodesMsg(missUpload, '上传'), 'error');
      return;
    }
    // 没扫描时只面对现成文件夹：直接按 SKU 文件夹名上传，没有产品名可比对
    if (!scan) {
      if (!manualDir || !manualFolders.length) {
        onToast('还没有可上传的文件夹', 'error');
        return;
      }
      await runManualUpload();
      return;
    }
    setUploadSkipped(false);
    // 上传只依赖「有文件夹 + 编码」：不要求先入库，也不因为别的步骤有警告就卡住
    if (!applied) {
      if (manualDir && manualFolders.length) {
        await runManualUpload();
        return;
      }
      onToast('还没有可上传的文件夹', 'error');
      return;
    }
    setApplyMode('upload');
    try {
      const up = await uploadAppliedGroups(applied);
      setUploadedOk(up.mismatch === 0 && up.failed === 0);
      const summary = [`已上传 ${up.uploadedTotal} 张到 OMS`];
      if (up.skippedFolders) summary.push(`跳过 ${up.skippedFolders} 个（未勾选或未改动）`);
      if (up.mismatch) summary.push(`${up.mismatch} 个 SKU 名称不一致`);
      if (up.failed) summary.push(`${up.failed} 个 SKU 没全部传上去，详情见列表`);
      onToast(summary.join('；'), up.mismatch || up.failed ? 'error' : 'info');
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setApplyMode(null);
      setUploadProgress(null);
    }
  };

  /** 单独复制文件夹清单截图，供用户手动粘贴到 Excel L 列；不支持剪贴板图片时退回下载。 */
  const copyFolderShot = async () => {
    const shotDir = manualDir || outputDateDir;
    if (!shotDir) {
      onToast('请先选择输出根目录，或在报表步骤选择已整理好的文件夹', 'error');
      return;
    }
    const url = omsProductFolderShotUrl(shotDir, manualDir ? 1 : shotDepth, {
      cellRows: reportRows.length,
    });
    try {
      const token = await getApiToken();
      const res = await fetch(url, token ? { headers: { Authorization: `Bearer ${token}` } } : undefined);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const CI = (window as unknown as { ClipboardItem?: typeof ClipboardItem }).ClipboardItem;
      if (!navigator.clipboard?.write || typeof CI !== 'function') throw new Error('当前环境不支持复制图片');
      await navigator.clipboard.write([new CI({ 'image/png': blob })]);
      onToast('文件夹截图已复制，可粘贴到 Excel L 列');
    } catch (err) {
      downloadFile(url);
      onToast(`复制截图失败：${(err as Error).message}，已改为下载`, 'error');
    }
  };

  /** 第 9 步：生成工作日报 Excel（时长列留空，由用户手填；文件夹截图由服务端直接嵌入） */
  const runReport = async () => {
    if (!reportRows.length) {
      onToast('没有可导出的 SKU', 'error');
      return;
    }
    setApplyMode('report');
    try {
      let rows = reportRows;
      // 手动选父文件夹时，报表里的品名来自 OMS；缺的现场补一次
      if (!scan && manualDir && manualFolders.length) {
        const missing = manualFolders.filter((f) => !manualNames[f.name]);
        let names = manualNames;
        if (missing.length) {
          const extra = await fetchManualNames(missing);
          names = { ...manualNames, ...extra };
          setManualNames(names);
        }
        rows = manualFolders.map((f) => ({
          sku: f.name,
          name: names[f.name] || '',
          operator: operatorNames[f.name] || '',
          platform: platformOf(f.name),
          category: '产品/视频拍摄',
        }));
      }
      const shotDir = manualDir || outputDateDir;
      const blob = await api.omsProductReport({
        date: shootDate,
        rows,
        shotDir: shotDir || undefined,
        shotDepth: manualDir ? 1 : shotDepth,
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `工作日报-${shootDate}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      setReported(true);
      setStepOverride('report');
      onToast(`已生成工作日报：工作日报-${shootDate}.xlsx`);
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setApplyMode(null);
    }
  };

  /** 首个条码之前的图片：用户确认属于第 1 组时，手动并进去，避免漏拷 */
  const assignUngroupedToFirst = () => {
    if (!scan?.groups.length || !scan.ungrouped.length) return;
    groupsRevRef.current += 1;
    setScan((prev) => {
      if (!prev || !prev.groups.length || !prev.ungrouped.length) return prev;
      const groups = prev.groups.map((g, i) =>
        i === 0 ? { ...g, files: [...prev.ungrouped, ...g.files] } : g
      );
      return { ...prev, groups, ungrouped: [] };
    });
    // 第 1 组的图片变了：已复制的文件夹里没有这些图，入库 / 上传会整批漏掉
    if (invalidateBuiltFolders()) {
      onToast('图片已并进第 1 组：回第 4 步「创建文件夹」重建一次即可，不用重新扫描', 'info');
    }
  };

  const scanReportRows = scan
    ? scan.groups
        .map((g, i) => {
          const edit = edits[i];
          if (edit?.skip) return null;
          const code = (edit?.code || g.code || '').trim();
          if (!code) return null;
          return {
            sku: code,
            name: edit?.productName || '',
            operator: edit?.operator || '',
            platform: platformOf(code),
            category: '产品/视频拍摄',
          };
        })
        .filter((r): r is { sku: string; name: string; operator: string; platform: string; category: string } => !!r)
    : [];
  /** 直接选一个已整理好的文件夹时，用它下面的子文件夹名当 SKU 生成报表 */
  const manualReportRows = manualDir
    ? manualFolders.map((f) => ({
        sku: f.name,
        name: manualNames[f.name] || '',
        operator: operatorNames[f.name] || '',
        platform: platformOf(f.name),
        category: '产品/视频拍摄',
      }))
    : [];
  /** 既没扫描也没手动选文件夹时，用输出目录里已经建好的文件夹兜底：报表这一步随时能出 */
  const folderReportRows = outputFolders.map((f) => ({
    sku: f.code,
    name: manualNames[f.code] || '',
    operator: operatorNames[f.code] || '',
    platform: platformOf(f.code),
    category: '产品/视频拍摄',
  }));
  const reportRows = manualReportRows.length
    ? manualReportRows
    : scanReportRows.length
      ? scanReportRows
      : folderReportRows;
  // 两批并存：第 4 步已经建好一批（编号/入库/上传都走它），报表又选了另一批。
  // 这是有意保留的能力（报表可能报另一批的工时），但必须明确提示，否则两份成果对不上还没人知道。
  const reportMixedSources = !!applied && manualReportRows.length > 0;

  // 报表内容随编码 / 产品名 / 分组 / 来源文件夹变化：上一份日报已经过期，
  // 步骤条不能再挂绿勾（以前改完编码仍然显示「报表已完成」，导出的还是旧内容）。
  useEffect(() => {
    setReported(false);
  }, [edits, applied, manualDir, manualFolders, manualNames]);

  // 清空日期输入时别退回 UTC：本地 0~8 点在 toISOString 里还是前一天
  const shootDate = date || localToday();
  const outputDateDir =
    applied?.dateDir || joinDateDir(rootDir, dateFolder.trim() || shootDate);
  /** 文件夹截图要列到 SKU 层：开了「日期下一级分类」时 SKU 在日期下面第二层 */
  const shotDepth =
    applied && outputFolders.some((f) => f.folder.slice(applied.dateDir.length).split(/[\\/]/).filter(Boolean).length > 1)
      ? 2
      : 1;
  /** 输出目录就在当前库内：图片由库监听自动登记，再入库会多出一条平行文件夹链 */
  const insideActiveLib = !!rootLib?.inside?.active;
  /** 库内入库时实际会落到的层级（11月 / 20261127） */
  const importTargetPath = [...(rootLib?.inside?.relPath || []), dateFolder.trim() || shootDate];
  /**
   * 已经在当前库里，不等于这一批「不用入库」：库监听只会按磁盘路径把图登记进去，
   * 用户在这页填的产品名 / 运营 / 完整编码 / 主 SKU 它一个都不认识。
   * 所以某个文件夹只要拿到了这三样，就立刻静默登记（见下方 pendingSilentImports），
   * 第 8 步不再默认跳过，也不用用户在那里等。
   */

  /**
   * 编号失败的文件夹（只看这一步参与的）。
   * 以前用的是「上一批的失败数」，而编号可以分批跑（先 eBay 再非 eBay）：
   * 后一批全成功就把前一批的失败覆盖成 0，步骤条直接变绿，实际上还有文件夹没编号。
   * 现在按每个文件夹自己的 errors 算：重试成功会被新结果替换掉，
   * 用户主动取消勾选的文件夹也不再拖住这一步。
   */
  const numberErrorsInScope = (numbered || []).filter((r) => {
    if (!r.errors.length) return false;
    const dir = String(r.dir || '').toLowerCase();
    return pickedFolders('number').some((f) => f.folder.toLowerCase() === dir);
  }).length;
  /**
   * 参与编号、夹里也有图、却一次都没编号过的文件夹。
   * 少了这一条，分批编号时新加进来的文件夹会被「上一步已完成」蒙过去。
   * 空文件夹不算：编号本来就跳过它们（提示里也是这么说的）。
   */
  const numberMissingInScope = pickedFolders('number').filter((f) => {
    if (!(numberFiles[f.folder] || []).length) return false;
    const dir = f.folder.toLowerCase();
    return !(numbered || []).some((r) => String(r.dir || '').toLowerCase() === dir);
  }).length;

  /** 各步骤完成状态：当前步骤 = 第一个没完成的 */
  const stepDone: Record<StepKey, boolean> = {
    scan: !!scan && scan.groups.length > 0,
    resolve:
      !!scan &&
      scan.groups.length > 0 &&
      !omsQuerying &&
      scan.groups.every(
        (g, i) => !!edits[i]?.skip || !!edits[i]?.omsState || isFullCode(edits[i]?.code ?? g.code)
      ),
    // 核对只看「能不能建文件夹」：缺编码 / 没产品图才算没做完，产品名不挡
    review: !!scan && scan.groups.length > 0 && codeIssues.length === 0,
    /**
     * 整批都建好才算完成。以前只判「至少有一个文件夹」，于是逐个点「建夹」建了 1 组，
     * 这一步就变绿并把用户送去构图 —— 剩下几十组既不提示也没人处理，后面入库/上传
     * 只围着那一个夹转。勾了「跳过此组」的和没编码的组不算缺。
     */
    copy: scan
      ? !!applied &&
        scan.groups.every(
          (g, i) =>
            !!edits[i]?.skip ||
            !String(edits[i]?.code ?? g.code ?? '').trim() ||
            applied.results.some((r) => r.sourceIndex === i && !!r.folder)
        )
      : outputFolders.length > 0,
    // 有不是 1:1 的图就停在这一步：用户手动裁完再检查一次即可继续。
    // 「读不到尺寸」的图不算拦路：本页没有手段能修它（裁切台都打不开），
    // 以前会把这一步永远钉死、反复把人拉回构图。
    // 没有 eBay 组时这一步无事可做，直接算完成，别让用户卡在「检查 1:1」
    ratio:
      !ebayFolders.length ||
      (!!ratios &&
        ratios.every((it) => it.notSquare.every((f) => f.unknown || !f.width || !f.height))),
    // 白平衡是可选步骤：应用过任意一个夹，或明确点了「跳过」，都算完成
    wb: wbSkipped || Object.keys(wbApplied).length > 0,
    // 有失败、或还有该编号却没编号的文件夹，都不算完成：
    // 编号/入库里任何一张出错，都要停在原步让用户处理
    number: !!numbered && numberErrorsInScope === 0 && numberMissingInScope === 0,
    import: (!!imported && importFailed === 0) || importSkipped,
    upload: uploadedOk || uploadSkipped,
    report: reported,
  };
  // 没扫描、直接用现成文件夹时，前 4 步（识别/查询/核对/创建）本来就不用做，自动步骤从「构图」往后找，
  // 否则一旦清掉 stepOverride 就会被拉回「识别主 SKU」看空白。
  const SKIPPED_WHEN_MANUAL: StepKey[] = ['scan', 'resolve', 'review', 'copy'];
  const autoCurrentKey: StepKey =
    STEP_DEFS.find((s) => !stepDone[s.key] && (scan || !SKIPPED_WHEN_MANUAL.includes(s.key)))?.key ??
    'report';
  // 扫描中（或还没任何数据）一律停在第一步：否则会自动跳到「图片编号」，看起来像流程跑偏了
  const currentKey: StepKey =
    scanning || (!scan && !manualDir) ? 'scan' : (stepOverride ?? autoCurrentKey);
  const notSquareTotal = (ratios || []).reduce((n, it) => n + it.notSquare.length, 0);
  /**
   * 读不到尺寸的图（HEIC 解不开、文件损坏）：裁切台里没有可用比例，本页无法处理。
   * 单独计数、只提示不拦路，别让「构图」永远判不过。
   */
  const unmeasurableTotal = (ratios || []).reduce(
    (n, it) => n + it.notSquare.filter((f) => f.unknown || !f.width || !f.height).length,
    0
  );
  /** 真正还能裁的（有宽高）：只有这些才算「必须处理」 */
  const fixableNotSquare = notSquareTotal - unmeasurableTotal;
  const scanPct =
    scanProgress && scanProgress.total > 0
      ? Math.min(100, Math.round((scanProgress.done / scanProgress.total) * 100))
      : 0;

  /** 每个批量操作的进度文案；上传有真实的 done/total，其余接口一次调用完，只能给滚动条 */
  const RUN_LABELS: Record<string, string> = {
    copy: '正在创建文件夹并复制图片…',
    ratio: '正在检查 1:1…',
    crop: '正在裁剪图片…',
    number: '正在按顺序编号…',
    'number-read': '正在读取文件夹图片…',
    import: '正在登记到图库…',
    upload: '正在核对名称并上传 OMS…',
    'manual-upload': '正在核对名称并上传 OMS…',
    report: '正在生成 Excel / 文件夹截图…',
  };
  const runText = omsQuerying
    ? '正在查询完整编码…'
    : moving
      ? '正在移动图片…'
      : applyMode
        ? RUN_LABELS[applyMode] || '处理中…'
        : '';
  // 只有上传 / 入库有真实进度；别的操作跑起来时别把上一次的 x/y 带出来
  const runProgress =
    applyMode === 'upload' || applyMode === 'manual-upload'
      ? uploadProgress
      : applyMode === 'import'
        ? barcodeImportProgress
        : applyMode === 'crop'
          ? cropProgress
          : applyMode === 'copy'
            ? applyProgress
            : null;
  const runPct =
    runProgress && runProgress.total > 0
      ? Math.min(100, Math.round((runProgress.done / runProgress.total) * 100))
      : null;
  /** 有子目录里的图时提示一下：编号会把它们统一提到编码夹根 */
  const numberHasNested = Object.values(numberFiles).some((list) =>
    list.some((n) => n.includes('/'))
  );

  /** 1:1 步骤要能一眼分开 eBay / 非eBay，并支持一键圈选（307 个逐个点不现实） */
  const byCode = (a: { code: string }, b: { code: string }) =>
    a.code.localeCompare(b.code, 'zh-CN', { numeric: true });
  const ebayFolderList = outputFolders.filter((f) => platformOf(f.code) === 'eBay').sort(byCode);
  const otherFolderList = outputFolders.filter((f) => platformOf(f.code) !== 'eBay').sort(byCode);
  /** 需要处理的文件夹（有能裁的非 1:1 图的那些），处理完的会从这个列表里消失 */
  const ratioBadItems = (ratios || []).filter((it) =>
    it.notSquare.some((f) => !f.unknown && f.width > 0 && f.height > 0)
  );
  /**
   * 真正设过白平衡参数的文件夹数。
   * 直接数 keys 会把「重置本夹」写回默认值的那些也算进去，
   * 于是本页显示「已设置 5 个」、弹层里却是「已设置 0 个夹」，同一个数字两处对不上。
   */
  const wbReadyCount = Object.entries(wbParams).filter(([, p]) => !isAdjustDefault(p)).length;
  /** 本次真正被改写过的文件夹清单 */
  const changedList = Object.values(changedDirs);
  const changedFilesTotal = changedList.reduce((n, c) => n + c.files, 0);
  /** 上传的实际目标数：平台圈选 × 「只传改动过的」两个条件叠加后的结果 */
  const uploadTargetCount =
    changedList.length > 0 && onlyChangedUpload
      ? pickedFolders('upload').filter((f) => changedDirs[f.folder.toLowerCase()]).length
      : pickCount('upload');

  /**
   * 硬缺口：缺完整编码的 SKU、或一个产品文件夹都没有。
   * 这两种不往下走——红条强提醒，并挡住「下一步」和跳转。
   */
  const missingCodeSkus: string[] = scan
    ? scan.groups
        .map((g, i) => {
          const edit = edits[i];
          if (edit?.skip) return '';
          const code = String(edit?.code ?? g.code ?? '').trim();
          return isFullCode(code) ? '' : code || `第 ${i + 1} 组`;
        })
        .filter((s) => !!s)
    : // 现成文件夹：只有「纯主 SKU」这种明显不是完整编码的才算缺。
      // 同一个编码可能出现在不同日期目录里，去重后再报，别一屏刷几百条同名。
      [
        ...new Set(
          manualFolders.filter((f) => !isFullCode(f.name) && !/^\d{4,6}-/.test(f.name)).map((f) => f.name)
        ),
      ];
  const hasFolders = outputFolders.length > 0;
  /**
   * 建完文件夹后又回去改了编码：磁盘上的目录名还是旧的，
   * 而入库/上传用的是编辑后的新编码 —— 两边对不上，图库里的编码和文件夹名会不一致。
   * 只提醒 + 给个回第 4 步的入口，不自动重建（重建涉及 cleanStale，得用户自己确认）。
   */
  const codeDrift = applied
    ? applied.results.filter((r) => {
        const edit = edits[r.sourceIndex];
        if (!edit || edit.skip || !r.code) return false;
        const next = String(edit.code || '').trim();
        return !!next && next !== String(r.code).trim();
      }).length
    : 0;
  // 不同步骤只提醒跟自己有关的缺口：还没建文件夹时别在「创建文件夹」这一步报缺文件夹
  const showMissingCode =
    missingCodeSkus.length > 0 &&
    (currentKey === 'copy' ||
      currentKey === 'ratio' ||
      currentKey === 'wb' ||
      currentKey === 'number' ||
      currentKey === 'import' ||
      currentKey === 'upload' ||
      currentKey === 'report');
  const showMissingFolder =
    !hasFolders &&
    (currentKey === 'ratio' ||
      currentKey === 'wb' ||
      currentKey === 'number' ||
      currentKey === 'import' ||
      currentKey === 'upload' ||
      currentKey === 'report');
  const hasHardBlocker = missingCodeSkus.length > 0 || !hasFolders;

  /**
   * 某一步「实际参与」的范围里缺完整编码的文件夹。
   *
   * 现成文件夹模式以前按全部已选文件夹算：目录里只要混进一个非 SKU 的（封面、杂图、上一批），
   * 入库和上传就被永久锁死 —— 页面里既没有改名入口，把该文件夹「全不选」也解不开。
   * 现在只看这一步勾选的那些，取消勾选就能绕开；扫描模式仍然按分组算。
   */
  const missingCodesFor = (step: PickStep): string[] => {
    if (scan) return missingCodeSkus;
    const picked = new Set(pickedFolders(step).map((f) => f.code));
    return missingCodeSkus.filter((name) => picked.has(name));
  };

  /** 缺编码的报错文案：现成文件夹模式下补一句「怎么绕开」，否则用户只能干瞪眼 */
  const missingCodesMsg = (list: string[], action: string): string =>
    `有 ${list.length} 个 SKU 缺完整编码（${list.slice(0, 3).join('、')}${
      list.length > 3 ? ' 等' : ''
    }），补齐后才能${action}${scan ? '' : '；也可以在下方取消勾选这些文件夹先跳过'}`;

  /**
   * 库内静默登记：输出目录就在当前（被监听的）图库里，只要某个文件夹已经拿到
   * 完整编码 + 产品名 + 运营名，就立刻把这一批登记进图库并写标签，不等第 8 步。
   * 库监听只会按磁盘路径把图登记进去，不写产品名 / 运营 / 编码，所以这步必须由本页来做。
   * 只提交「就绪且没登记过」的文件夹；失败最多自动重试 3 次，之后留给第 8 步手动。
   */
  const pendingSilentImports = (() => {
    if (!insideActiveLib) return [] as { sig: string; group: ReturnType<typeof importGroupOf> }[];
    const seenFolder = new Set<string>();
    const out: { sig: string; group: ReturnType<typeof importGroupOf> }[] = [];
    for (const f of pickedFolders('import')) {
      const group = importGroupOf(f);
      if (!isFullCode(group.code) || !group.productName.trim() || !group.operator.trim()) continue;
      if (seenFolder.has(group.folder)) continue;
      const sig = `${group.folder}\u0000${group.code}\u0000${group.productName}\u0000${group.operator}`;
      if (silentDoneRef.current.has(sig)) continue;
      if ((silentTriesRef.current.get(sig) || 0) >= 3) continue;
      seenFolder.add(group.folder);
      out.push({ sig, group });
    }
    return out;
  })();
  const pendingSilentSig = pendingSilentImports.map((p) => p.sig).join('\n');

  useEffect(() => {
    if (!pendingSilentSig || applying || silentImportPromiseRef.current) return;
    const todo = pendingSilentImports;
    if (!todo.length) return;
    setSilentImporting(true);
    const bump = (list: typeof todo) => {
      for (const t of list) {
        const n = (silentTriesRef.current.get(t.sig) || 0) + 1;
        silentTriesRef.current.set(t.sig, n);
      }
    };
    const p = (async () => {
      const importId = `auto-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      let retryLater = false;
      try {
        const result = await requestImport({
          ...importEnvelope(),
          importId,
          groups: todo.map((t) => t.group),
        });
        const failedFolders = new Set(
          (result.results || []).filter((r) => (r.importErrors || []).length > 0).map((r) => r.folder)
        );
        const failedTodos = todo.filter((t) => failedFolders.has(t.group.folder));
        for (const t of todo) {
          if (failedFolders.has(t.group.folder)) continue;
          silentDoneRef.current.add(t.sig);
        }
        if (failedTodos.length) {
          bump(failedTodos);
          // 失败的那几个（并发冲突 / 临时读不到）过几秒再试，到次数上限就停，交给第 8 步
          retryLater = failedTodos.some((t) => (silentTriesRef.current.get(t.sig) || 0) < 3);
        }
        setImported((prev) => mergeImportResult(prev, result));
        // 部分失败同样不算完成：静默登记里出错的那几个要留在第 8 步让人看见 / 手动重试
        setImportFailed((result.results || []).reduce((n, r) => n + (r.importErrors?.length || 0), 0));
        onLibraryChanged();
      } catch {
        // 静默失败不打扰用户：记一次尝试，稍后自动重试
        bump(todo);
        retryLater = todo.some((t) => (silentTriesRef.current.get(t.sig) || 0) < 3);
      } finally {
        setSilentImporting(false);
        silentImportPromiseRef.current = null;
        if (retryLater) window.setTimeout(() => setSilentRetryTick((n) => n + 1), 3000);
      }
    })();
    silentImportPromiseRef.current = p;
  }, [pendingSilentSig, applying, silentRetryTick]);

  /** 进入某一步前必须齐备的东西；返回空串表示可以进入 */
  const canEnterStep = (key: StepKey): string => {
    if (key === 'scan') {
      return manualDir && !scan
        ? '当前用的是已选文件夹，不需要识别主 SKU；要重新扫描请先清除已选文件夹'
        : '';
    }
    if (key === 'resolve' || key === 'review' || key === 'copy') {
      if (!(scan && scan.groups.length)) return '请先扫描原始照片，识别出产品分组';
      // 缺编码 / 没产品图就直接挡在「创建文件夹」门外
      if (key === 'copy' && codeIssues.length) {
        return `有 ${codeIssues.length} 处缺完整编码或产品图，补齐后才能创建文件夹`;
      }
      return '';
    }
    if (key === 'ratio' || key === 'wb' || key === 'number' || key === 'import') {
      if (!outputFolders.length) return '请先创建产品文件夹（输出目录里至少有一个 SKU 子文件夹）';
      // 入库要把文件夹名当编码写进图库，先补齐编码再进（只看这一步参与的那些）
      if (key === 'import') {
        const miss = missingCodesFor('import');
        if (miss.length) return missingCodesMsg(miss, '入库');
      }
      return '';
    }
    if (key === 'upload') {
      if (!outputFolders.length && !(manualDir && manualFolders.length)) {
        return '请先选择一个包含若干 SKU 子文件夹的父文件夹，或先扫描并创建文件夹';
      }
      const miss = missingCodesFor('upload');
      if (miss.length) return missingCodesMsg(miss, '上传');
      return '';
    }
    if (key === 'report') {
      // 报表要 folders 才能出编号/截图，缺文件夹一样停在这里
      if (!outputFolders.length && !(manualDir && manualFolders.length)) {
        return '还没有产品文件夹，先完成第 4 步「创建文件夹」再生成报表';
      }
      // 报表只认 SKU 清单：扫出来的分组、现成文件夹、已建好的文件夹，任意一种够用就能出
      return reportRows.length ? '' : '还没有可导出的 SKU：先扫描分组，或选一个已整理好的文件夹';
    }
    return '';
  };

  /** 步骤条跳转：材料不齐不切过去；缺编码 / 缺文件夹算硬缺口，用红色强提醒 */
  const goStep = (key: StepKey) => {
    const missing = canEnterStep(key);
    if (missing) {
      onToast(missing, hasHardBlocker ? 'error' : 'info');
      return;
    }
    setStepOverride(key);
  };

  // Alt + ← / → 上一步 / 下一步，Alt + 1..9、0 直接跳到第 N 步：几百个文件夹时少点几次鼠标
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const i = STEP_DEFS.findIndex((s) => s.key === currentKey);
      let target: StepKey | undefined;
      if (e.key === 'ArrowRight') target = STEP_DEFS[i + 1]?.key;
      else if (e.key === 'ArrowLeft') target = STEP_DEFS[i - 1]?.key;
      else if (/^[1-9]$/.test(e.key)) target = STEP_DEFS[Number(e.key) - 1]?.key;
      else if (e.key === '0') target = STEP_DEFS[9]?.key;
      if (!target) return;
      e.preventDefault();
      goStep(target);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [currentKey, goStep]);

  // 进入「图片编号」步骤就把产品文件夹的图片读进来，产品图行直接显示 1..5 的数字角标
  useEffect(() => {
    if (currentKey !== 'number' || !outputFolders.length) return;
    void ensureNumberFiles()
      .then(({ failed }) => {
        if (failed.length) {
          onToast(`有 ${failed.length} 个文件夹读不到图片（可能被改名或删除）`, 'error');
        }
      })
      .catch((err) => onToast((err as Error).message, 'error'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentKey, applied]);

  // 服务端盯着输出目录：用户在资源管理器里改名/删图后重新读盘，避免后续步骤拿着过期路径报错
  useEffect(() => {
    const activeDir = applied?.dateDir || manualDir;
    if (!activeDir) return;
    const off = subscribeEvents('barcode', (d) => {
      const dir = String((d as { dir?: string })?.dir || '');
      // 只关心当前这一步的目录（历史监听可能还在另一天的目录上）
      if (dir && pathBase(dir).toLowerCase() !== pathBase(activeDir).toLowerCase()) return;
      if (!scan && manualDir) {
        // 目录里增删图后：既要新文件夹列表，也要新图片清单，否则编号面板还挂着旧文件名
        void refreshManualFolders();
        void ensureNumberFiles().catch(() => {});
      } else {
        void ensureNumberFiles()
          .then(({ failed }) => {
            if (failed.length) {
              onToast(
                '检测到输出文件夹被外部修改（改名或删除），请回到「创建文件夹」重新生成',
                'error'
              );
            }
          })
          .catch(() => {});
      }
    });
    return off;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applied?.dateDir, manualDir, scan]);

  /**
   * 复制成可直接粘贴进 Excel 的表格（无表头，整体居中）。
   * 列结构与合并规则都在 lib/work-report-table.ts（与后端 xlsx 共用同一套 13 列约定，C 列为运营）。
   */
  const copyReportTable = async () => {
    if (!reportRows.length) {
      onToast('没有可复制的 SKU', 'error');
      return;
    }
    // 行内已查到/手填的运营优先；其余再批量查 OMS，查询失败不挡复制。
    let operators = operatorNames;
    const missingOperators = reportRows
      .filter((r) => !r.operator && !(r.sku in operators))
      .map((r) => r.sku);
    if (missingOperators.length) {
      try {
        const res = await api.omsOperators(missingOperators);
        operators = { ...operators, ...res.operators };
        setOperatorNames(operators);
      } catch {
        /* 未登录/网络异常时仍可复制 SKU、品名等其余列 */
      }
    }
    const rowsWithOperator = reportRows.map((r) => ({
      ...r,
      operator: r.operator || operators[r.sku] || '',
    }));

    // 复制到 Excel 时把文件夹清单图直接放进 L 列 HTML；TSV 纯文本通道无法带图，仍保留表格数据。
    let folderImage:
      | { src: string; width?: number; height?: number; columnWidth?: number }
      | undefined;
    const shotDir = manualDir || outputDateDir;
    if (shotDir) {
      try {
        const token = await getApiToken();
        const res = await fetch(
          omsProductFolderShotUrl(shotDir, manualDir ? 1 : shotDepth),
          token ? { headers: { Authorization: `Bearer ${token}` } } : undefined
        );
        if (res.ok) {
          const blob = await res.blob();
          const src = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(blob);
          });
          let width: number | undefined;
          let height: number | undefined;
          let columnWidth: number | undefined;
          try {
            const bitmap = await createImageBitmap(blob);
            const layout = folderShotLayout(bitmap.width, bitmap.height, reportRows.length);
            width = layout.imageWidth;
            height = layout.imageHeight;
            columnWidth = layout.colWidth;
            bitmap.close();
          } catch {
            /* 尺寸读不到时让 Excel 按原图自适应 */
          }
          if (src) folderImage = { src, width, height, columnWidth };
        }
      } catch {
        /* 截图失败不挡表格复制，L 列保留占位文字 */
      }
    }

    const { aoa, html } = buildWorkReportTable(shootDate, rowsWithOperator, { folderImage });
    const tsv = aoa.map((r) => r.join('\t')).join('\n');
    try {
      const CI = (window as unknown as { ClipboardItem?: typeof ClipboardItem }).ClipboardItem;
      if (navigator.clipboard?.write && typeof CI === 'function') {
        await navigator.clipboard.write([
          new CI({
            'text/plain': new Blob([tsv], { type: 'text/plain' }),
            'text/html': new Blob([html], { type: 'text/html' }),
          }),
        ]);
        onToast(
          folderImage
            ? '表格和文件夹截图已复制，直接粘贴到 Excel（截图在 L 列）'
            : '表格已复制，直接粘贴到 Excel（日期与右侧五列已按模板通栏）'
        );
        return;
      }
    } catch {
      /* 富文本剪贴板不可用，退回纯文本 */
    }
    const ok = await copyText(tsv);
    onToast(
      ok ? '已复制为纯文本；粘贴后手动合并日期/时长/进度列' : '复制失败，请重试',
      ok ? 'info' : 'error'
    );
  };

  const scanLabel = scanning
    ? `${i18n.t('k06155bfc')} ${elapsed}s`
    : scan
      ? i18n.t('k75e1781b')
      : i18n.t('k56525d62');

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">{i18n.t('kc01889de')}</h1>
          <div className="page-sub">{i18n.t('k176cacf3')}</div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn" onClick={resetAllWithConfirm} disabled={scanning} title="清空当前选择和进度，回到未选文件夹状态">
            重置
          </button>
          <button className="btn primary" onClick={runScan} disabled={scanning}>
            {scanning ? <IconRefresh /> : <IconBarcode />} {scanLabel}
          </button>
        </div>
      </div>

      {/* 登录入口只有右上角一处：这里不显示账号、也不提供退出/改账号，
          已登录时整块不出，避免看起来像第二套登录系统 */}
      {!omsLoggedIn && (
        <div className="card" style={{ marginBottom: 14 }}>
          <span className="hint" style={{ color: 'var(--warn, #d08b2c)' }}>
            未登录 OMS：点右上角头像 →「登录 / 激活授权」，登录后本页自动同步；查询完整编码与上传需要先登录。
          </span>
        </div>
      )}

      <div className="card" style={{ marginBottom: 14 }}>
        {/* 来源与输出：日常跑批时这一整块是固定配置，扫描完自动收起，只留一行摘要 */}
        <details open={cfgOpen} onToggle={(e) => setCfgOpen(e.currentTarget.open)}>
          <summary
            style={{
              cursor: 'pointer',
              fontSize: 12.5,
              fontWeight: 600,
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              flexWrap: 'wrap',
            }}
          >
            来源与输出
            <span
              className="hint"
              style={{
                fontWeight: 400,
                flex: 1,
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
              title={`${srcDir || '未选源目录'} → ${rootDir || '未选输出目录'}`}
            >
              {srcDir ? srcDir.split(/[\\/]/).pop() : '未选源目录'} → {rootDir ? rootDir : '未选输出目录'}
              {date ? ` · ${date}` : ''}
            </span>
          </summary>
          <div style={{ marginTop: 10 }}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 }}>
          <span style={{ width: 88, color: 'var(--muted)', fontSize: 12.5 }}>{i18n.t('k87dc3326')}</span>
          <input
            className="input"
            style={{ flex: 1 }}
            value={srcDir}
            onChange={(e) => setSrcDir(e.target.value)}
            placeholder="D:\\拍摄\\2026-10-28"
          />
          <button className="btn sm" onClick={() => chooseDir(setSrcDir)} disabled={!isDesktop}>
            {i18n.t('k153fa67a')}
          </button>
        </div>
        <div className="hint" style={{ marginLeft: 96, marginBottom: 12 }}>
          {i18n.t('ka93760cd')}
        </div>

        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 }}>
          <span style={{ width: 88, color: 'var(--muted)', fontSize: 12.5 }}>{i18n.t('k2936542f')}</span>
          <input
            className="input"
            style={{ flex: 1 }}
            value={rootDir}
            onChange={(e) => setRootDir(e.target.value)}
            placeholder="D:\\产品图"
          />
          <button className="btn sm" onClick={() => chooseDir(setRootDir)} disabled={!isDesktop}>
            {i18n.t('k153fa67a')}
          </button>
        </div>
        <div className="hint" style={{ marginLeft: 96, marginBottom: 12 }}>
          {i18n.t('k8bb3dcf7')}
        </div>

        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <span style={{ width: 88, color: 'var(--muted)', fontSize: 12.5 }}>{i18n.t('k5b72d6b4')}</span>
          <input
            className="input"
            type="date"
            style={{ width: 180 }}
            value={date}
            onChange={(e) => {
              setDate(e.target.value);
              // 日报文件名带日期：改了日期，上一份「已完成」就不作数了
              setReported(false);
            }}
          />
          <span className="hint">{i18n.t('k0600844a')}</span>
          {scan?.date && scan.date !== date && (
            <button
              className="btn sm"
              title="使用照片 EXIF 拍摄日期，并按该日期重新学习日期文件夹名"
              onClick={() => {
                setDate(scan.date);
                if (!dateFolderTouchedRef.current) setDateFolder('');
                setReported(false);
              }}
            >
              采用照片日期 {scan.date}
            </button>
          )}
        </div>

        {/* 日期文件夹名：自动学习同级目录格式，也允许用户直接改 */}
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 8, flexWrap: 'wrap' }}>
          <span style={{ width: 88, color: 'var(--muted)', fontSize: 12.5 }}>日期文件夹</span>
          <input
            className="input"
            style={{ width: 220 }}
            value={dateFolder}
            onChange={(e) => {
              dateFolderTouchedRef.current = true;
              setDateFolder(e.target.value);
            }}
            placeholder={shootDate}
          />
          {dateFolderHint?.learned && (
            <span className="hint">
              已按同级目录学习：{dateFolderHint.label}
              {dateFolderHint.samples.length
                ? `（现有 ${dateFolderHint.samples.slice(0, 4).join('、')}${
                    dateFolderHint.count > 4 ? ' 等' : ''
                  }）`
                : ''}
            </span>
          )}
          {!dateFolderHint?.learned && <span className="hint">可直接改成你习惯的写法，例如 20261123</span>}
        </div>

        {/* 日期文件夹下一级分类：可选，默认不勾选（日期/编码两层） */}
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 8, flexWrap: 'wrap' }}>
          <label
            className="hint"
            style={{ display: 'flex', alignItems: 'center', gap: 6, width: 88, cursor: 'pointer' }}
          >
            <input
              type="checkbox"
              checked={subEnabled}
              onChange={(e) => setSubEnabled(e.target.checked)}
            />
            日期下一级
          </label>
          {subEnabled && (
            <>
              <Select
                style={{ width: 240 }}
                value={subMode}
                onChange={(v) => setSubMode(v as 'platform' | 'custom')}
                options={[
                  { value: 'platform', label: '按平台分（eBay / 非eBay）' },
                  { value: 'custom', label: '固定分类名' },
                ]}
              />
              {subMode === 'platform' && (
                <>
                  <input
                    className="input"
                    style={{ width: 130 }}
                    value={subEbay}
                    onChange={(e) => setSubEbay(e.target.value)}
                    placeholder="eBay"
                  />
                  <input
                    className="input"
                    style={{ width: 130 }}
                    value={subOther}
                    onChange={(e) => setSubOther(e.target.value)}
                    placeholder="非eBay"
                  />
                </>
              )}
              {subMode === 'custom' && (
                <input
                  className="input"
                  style={{ width: 180 }}
                  value={subCustom}
                  onChange={(e) => setSubCustom(e.target.value)}
                  placeholder="例如：白底图"
                />
              )}
            </>
          )}
          <span className="hint">
            将生成：{rootDir.trim() || '输出根目录'}/{dateFolder.trim() || shootDate}
            {subEnabled && subMode === 'platform' ? `/${subEbay || 'eBay'} 或 /${subOther || '非eBay'}` : ''}
            {subEnabled && subMode === 'custom' ? `/${subCustom || '分类'}` : ''}/编码；源目录里的子文件夹会原样保留
          </span>
        </div>
          </div>
        </details>

        {!isDesktop && (
          <div className="hint" style={{ marginTop: 10 }}>
            {i18n.t('k3589bd0e')}
          </div>
        )}
        {scanning && (
          <div style={{ marginTop: 10, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <span className="spin" />
            <b style={{ fontSize: 12.5 }}>
              {scanProgress?.phase === 'ocr' && scanProgress.total
                ? // 这里只是「黄筛候选」张数，等于产品数：面单少于候选，读不出字的会退回产品图
                  `正在核对候选照片 ${scanProgress.done}/${scanProgress.total} 张${
                    scanImagesRef.current ? `（全目录 ${scanImagesRef.current} 张图片）` : ''
                  }`
                : scanProgress?.phase === 'filter'
                  ? `正在粗筛候选照片 ${scanProgress.done}/${scanProgress.total} 张`
                  : i18n.t('k84b58f99')}
            </b>
            <span className="hint">
              已用 {fmtElapsedCn(Math.max(elapsed, Math.round((scanProgress?.elapsedMs || 0) / 1000)))}
            </span>
            <button className="btn ghost sm" onClick={() => void cancelScan()} disabled={cancelling}>
              {cancelling ? '正在停止…' : '停止扫描'}
            </button>
            <div
              style={{
                flexBasis: '100%',
                height: 4,
                borderRadius: 999,
                background: 'var(--line)',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  height: '100%',
                  width: `${scanPct}%`,
                  background: 'var(--accent, #4c8dff)',
                  transition: 'width .3s ease',
                }}
              />
            </div>
            {scanProgress?.phase === 'ocr' && (
              <span className="hint" style={{ flexBasis: '100%' }}>
                候选只是「看着偏黄」的图，黄色产品也会被收进来；逐张读面单文字后，读不出字的会自动退回产品图，
                所以这里的张数不是产品数。
              </span>
            )}
          </div>
        )}
      </div>

      {/* 十步流程条：序号 + 状态一眼看清；「下一步」固定在最右边，不用在按钮堆里找 */}
      {(() => {
        const isSkipped = (key: StepKey) => !scan && !!manualDir && SKIPPED_WHEN_MANUAL.includes(key);
        const isDone = (key: StepKey) => !!stepDone[key] && (!!scan || !!manualDir) && !isSkipped(key);
        const doneCount = STEP_DEFS.filter((s) => isDone(s.key)).length;
        const curIdx = STEP_DEFS.findIndex((s) => s.key === currentKey);
        const nextStep = curIdx >= 0 ? STEP_DEFS[curIdx + 1] : undefined;
        const prevStep = curIdx > 0 ? STEP_DEFS[curIdx - 1] : undefined;
        return (
          <div
            ref={stepBarRef}
            style={{
              display: 'flex',
              gap: 6,
              alignItems: 'center',
              flexWrap: 'wrap',
              // 吸顶：滚到上面就钉住，回到原位后自然恢复滚动
              position: 'sticky',
              top: 0,
              zIndex: 30,
              background: 'var(--bg)',
              paddingTop: 5,
              paddingBottom: 5,
              marginTop: -5,
              marginBottom: 4,
              borderBottom: '1px solid var(--border)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 3, flexWrap: 'wrap', flex: 1, minWidth: 0 }}>
              {STEP_DEFS.map((s, i) => {
                const done = isDone(s.key);
                const active = s.key === currentKey;
                const blocked = canEnterStep(s.key);
                return (
                  <React.Fragment key={s.key}>
                    {i > 0 && <span style={{ color: 'var(--line)', fontSize: 10 }}>›</span>}
                    <button
                      type="button"
                      title={blocked || `跳到「${s.title}」`}
                      onClick={() => goStep(s.key)}
                      aria-current={active ? 'step' : undefined}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 5,
                        padding: narrowSteps ? '2px 3px' : '2px 8px 2px 3px',
                        borderRadius: 7,
                        fontSize: 11.5,
                        cursor: blocked && !active ? 'not-allowed' : 'pointer',
                        border: `1px solid ${
                          active ? 'var(--accent, #4c8dff)' : done ? 'var(--ok, #3c9d5d)' : 'var(--line)'
                        }`,
                        color: active
                          ? 'var(--accent, #4c8dff)'
                          : done
                            ? 'var(--ok, #3c9d5d)'
                            : 'var(--muted)',
                        background: active ? 'rgba(76, 141, 255, 0.12)' : 'transparent',
                        fontWeight: active ? 600 : 400,
                        opacity: blocked && !active ? 0.55 : 1,
                      }}
                    >
                      <span
                        style={{
                          width: 16,
                          height: 16,
                          borderRadius: '50%',
                          display: 'grid',
                          placeItems: 'center',
                          fontSize: 10,
                          fontWeight: 700,
                          background: active
                            ? 'var(--accent, #4c8dff)'
                            : done
                              ? 'rgba(60, 157, 93, 0.16)'
                              : 'transparent',
                          color: active ? '#fff' : done ? 'var(--ok, #3c9d5d)' : 'var(--muted)',
                          border: active || done ? 'none' : '1px solid var(--line)',
                        }}
                      >
                        {done && !active ? '✓' : i + 1}
                      </span>
                      {!narrowSteps && s.title}
                    </button>
                  </React.Fragment>
                );
              })}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span className="hint" title="已完成的步骤数（跳过的步骤也算完成）">
                {doneCount}/{STEP_DEFS.length}
              </span>
              {/* 分组面板只在识别/核对/建夹这几步吸顶，勾选数放到流程条上，别的步骤也看得见 */}
              {selectedFiles.length > 0 && (
                <span
                  className="hint"
                  style={{ fontWeight: 600, color: 'var(--accent, #f97316)' }}
                  title="已在分组缩略图上勾选的产品图张数"
                >
                  已选 {selectedFiles.length} 张
                </span>
              )}
              {prevStep && (
                <button
                  className="btn sm ghost"
                  onClick={() => goStep(prevStep.key)}
                  title={`上一步：${prevStep.title}（Alt + ←）`}
                >
                  ← {prevStep.title}
                </button>
              )}
              {stepOverride && stepOverride !== autoCurrentKey && (
                <button
                  className="btn ghost sm"
                  onClick={() => setStepOverride(null)}
                  title={`自动步骤是「${STEP_DEFS.find((s) => s.key === autoCurrentKey)?.title || ''}」`}
                >
                  回到当前步骤
                </button>
              )}
              {nextStep && (
                <button
                  className="btn sm primary"
                  onClick={() => goStep(nextStep.key)}
                  title={`下一步：${nextStep.title}（材料不齐会提示缺什么）`}
                >
                  下一步 · {nextStep.title} →
                </button>
              )}
            </div>
          </div>
        );
      })()}

      {currentKey === 'number' && (
        <div
          style={{
            marginBottom: 10,
            padding: '8px 10px',
            borderRadius: 8,
            border: '1px solid var(--border)',
            background: 'var(--panel)',
            fontSize: 12.5,
            lineHeight: 1.7,
          }}
        >
          <b>选前五张：</b>直接点下方产品图缩略图即可，按点击顺序对应 1.jpg～5.jpg（最多 5 张，数字角标就是最终编号）；
          eBay 需选满前五张，非 eBay 不选会按拍摄顺序自动编号。
        </div>
      )}

      {/* 没有扫描结果：第 1 步的动作直接摆在这里，别只留一个报表入口 */}
      {!scan && !scanning && !manualDir && (
        <div className="empty">
          <div className="big">
            <IconBarcode size={42} />
          </div>
          <h3>{i18n.t('k0d14616d')}</h3>
          <div className="hint">{i18n.t('k6fb164de')}</div>
          <div
            style={{
              display: 'flex',
              gap: 8,
              justifyContent: 'center',
              alignItems: 'center',
              flexWrap: 'wrap',
              marginTop: 14,
            }}
          >
            <button className="btn primary" onClick={() => void runScan()} disabled={!srcDir.trim()}>
              <IconBarcode /> 开始识别
            </button>
            <button className="btn" onClick={() => void pickManualReportDir(null)} disabled={!isDesktop}>
              <IconFolder /> 已有整理好的文件夹？选目录直接开始
            </button>
          </div>
          <div className="hint" style={{ marginTop: 10 }}>
            {srcDir.trim()
              ? '识别后用条码把照片分好组，第 2~9 步点上面的步骤条进去做；也可以选一个已整理好的文件夹，从编号 / 入库 / 上传 / 报表任意一步开始。'
              : '先在上方「源目录」选好拍摄当天所有照片的文件夹，再点「开始识别」；也可以选一个已整理好的文件夹，从编号 / 入库 / 上传 / 报表任意一步开始。'}
          </div>
        </div>
      )}

      {!scan && manualDir && (
        <div className="card" style={{ marginBottom: 12 }}>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 }}>
            <b style={{ fontSize: 13 }}>已选文件夹</b>
            <span className="hint">
              {manualDir} · {manualFolders.length} 个产品文件夹
            </span>
            <button className="btn sm" onClick={() => void pickManualReportDir()} disabled={applying}>
              重新选择
            </button>
            <button
              className="btn ghost sm"
              onClick={async () => {
                if (!(await confirmResetDownstream())) return;
                setManualDir('');
                setManualFolders([]);
                setManualNames({});
                // 这批文件夹的结果跟着作废，否则步骤条还挂着上一批的绿勾
                resetDownstream();
                // 别停在已经没有数据的步骤上：清掉手选步骤，回到第一个未完成的（构图）
                setStepOverride(null);
              }}
            >
              清除
            </button>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>
            {manualFolders.slice(0, 40).map((f) => (
              <span
                key={f.rel}
                title={f.rel}
                className="hint"
                style={{
                  padding: '2px 8px',
                  border: '1px solid var(--border)',
                  borderRadius: 999,
                  fontFamily: 'ui-monospace, Consolas, monospace',
                }}
              >
                {f.rel} · {f.files} 张
              </span>
            ))}
            {manualFolders.length > 40 && (
              <span className="hint">… 另有 {manualFolders.length - 40} 个文件夹（下面的列表可继续查看）</span>
            )}
          </div>
          {/* 编号步骤：eBay 逐个点 1~5 张，非 eBay 直接按拍摄顺序自动编号 */}
          {currentKey === 'number' && (
            <div style={{ display: 'grid', gap: 10 }}>
              {manualFolders.slice(0, numberRowLimit).map((f) => {
                const dir = manualFolderPath(f.rel);
                const files = numberFiles[dir] || [];
                const picks = numberPicks[dir] || [];
                const required = needManualPicks(f.name);
                const need = Math.min(5, files.length);
                return (
                  <div key={dir} style={{ borderTop: '1px solid var(--border)', paddingTop: 8 }}>
                    <div
                      style={{
                        display: 'flex',
                        gap: 8,
                        alignItems: 'baseline',
                        marginBottom: 6,
                        flexWrap: 'wrap',
                      }}
                    >
                      <b style={{ fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 12.5 }}>
                        {f.name}
                      </b>
                      {f.rel !== f.name && (
                        <span className="hint" title={f.rel}>
                          {manualSubfolder(f.rel)}
                        </span>
                      )}
                      <span className="hint">
                        {files.length} 张 ·{' '}
                        {required
                          ? `已选 ${picks.length}/${need}`
                          : picks.length
                            ? `自动编号（手选 ${picks.length} 张优先）`
                            : '自动按拍摄顺序编号'}
                      </span>
                      {!files.length && numberReading && <span className="hint">正在读取图片…</span>}
                      {!files.length && !numberReading && (
                        <span className="hint" style={{ color: 'var(--danger, #d9534f)' }}>
                          文件夹里没有图片，检查是否被改名或删除
                        </span>
                      )}
                      {files.length > need && (
                        <span className="hint">按点击顺序编号：第 1 次点的是 1.jpg</span>
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {files.map((name) => {
                        const at = picks.indexOf(name);
                        return (
                          <button
                            key={name}
                            type="button"
                            onClick={() => toggleNumberPick(dir, name)}
                            title={name}
                            style={{
                              position: 'relative',
                              width: 78,
                              height: 78,
                              padding: 0,
                              borderRadius: 8,
                              overflow: 'hidden',
                              cursor: 'pointer',
                              background: 'transparent',
                              border: `2px solid ${at >= 0 ? 'var(--accent, #4c8dff)' : 'var(--border)'}`,
                            }}
                          >
                            <img
                              src={barcodeThumbUrl(dir, name, 160)}
                              alt={name}
                              style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                            />
                            {at >= 0 && (
                              <span
                                style={{
                                  position: 'absolute',
                                  top: 2,
                                  right: 2,
                                  minWidth: 18,
                                  height: 18,
                                  borderRadius: 9,
                                  background: 'var(--accent, #4c8dff)',
                                  color: '#fff',
                                  fontSize: 11,
                                  fontWeight: 700,
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                }}
                              >
                                {at + 1}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
              {manualFolders.length > numberRowLimit && (
                <button
                  className="btn sm"
                  onClick={() => setNumberRowLimit((n) => n + 120)}
                  style={{ justifySelf: 'start' }}
                >
                  显示更多（还有 {manualFolders.length - numberRowLimit} 个文件夹）
                </button>
              )}
            </div>
          )}

          {/* 调整图片归属：放错文件夹的图直接挪过去，不用去资源管理器手动剪切 */}
          {currentKey === 'number' && manualFolders.length > 1 && (
            <div style={{ borderTop: '1px solid var(--border)', marginTop: 10, paddingTop: 8 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 }}>
                <b style={{ fontSize: 12.5 }}>调整图片归属</b>
                <span className="hint">先选来源文件夹，点图勾选，再选目标文件夹移过去</span>
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <Select
                  style={{ width: 210 }}
                  value={moveSrc}
                  placeholder="来源文件夹"
                  onChange={(v) => {
                    setMoveSrc(v);
                    setMoveSel([]);
                  }}
                  options={manualFolders.map((f) => ({ value: f.rel, label: f.rel }))}
                />
                <Select
                  style={{ width: 210 }}
                  value={moveDst}
                  placeholder="目标文件夹"
                  onChange={setMoveDst}
                  options={manualFolders
                    .filter((f) => f.rel !== moveSrc)
                    .map((f) => ({ value: f.rel, label: f.rel }))}
                />
                <button
                  className="btn sm primary"
                  disabled={moving || !moveSel.length || !moveDst}
                  onClick={() => void moveImagesTo()}
                >
                  {moving ? '移动中…' : `移动 ${moveSel.length} 张`}
                </button>
                <span className="hint">已选 {moveSel.length} 张</span>
              </div>
              {moveSrc && (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                  {/* 子目录里的图也列出来（title 带相对路径）；移动后落到目标夹根，后续编号统一摊平 */}
                  {(numberFiles[manualFolderPath(moveSrc)] || []).map((name) => {
                    const at = moveSel.includes(name);
                    return (
                      <button
                        key={name}
                        type="button"
                        title={name}
                        onClick={() =>
                          setMoveSel((prev) =>
                            prev.includes(name) ? prev.filter((n) => n !== name) : [...prev, name]
                          )
                        }
                        style={{
                          position: 'relative',
                          width: 64,
                          height: 64,
                          padding: 0,
                          borderRadius: 8,
                          overflow: 'hidden',
                          cursor: 'pointer',
                          background: 'transparent',
                          border: `2px solid ${at ? 'var(--accent, #4c8dff)' : 'var(--border)'}`,
                        }}
                      >
                        <img
                          src={barcodeThumbUrl(manualFolderPath(moveSrc), name, 140)}
                          alt={name}
                          style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                        />
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {Object.keys(uploads).length > 0 && (
            <div style={{ display: 'grid', gap: 4 }}>
              {Object.entries(uploads).map(([dir, u]) => (
                <div key={dir} className="hint" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ fontFamily: 'ui-monospace, Consolas, monospace' }}>{pathBase(dir)}</span>
                  <span
                    style={{
                      color:
                        u.state === 'mismatch' || u.state === 'error'
                          ? 'var(--danger, #d9534f)'
                          : u.state === 'uploaded' || u.state === 'skipped'
                            ? 'var(--ok, #3c9d5d)'
                            : 'var(--muted)',
                      fontWeight: u.state === 'mismatch' ? 600 : 400,
                    }}
                  >
                    {u.message}
                  </span>
                </div>
              ))}
            </div>
          )}
          <div className="hint" style={{ marginTop: 4 }}>
            这几个文件夹已经够用了：底部操作条按当前步骤给操作（构图 / 编号 / 入库 / 上传 / 生成 Excel），不用重新扫描。
          </div>
        </div>
      )}

      {scan && (
        <>
          {/*
            吸顶只在「识别 → 核对 → 建夹」这几步出现：构图之后的步骤用不到分组工具，
            再钉着就是拿上一步的东西占地方（用户反馈「进了下一步，工具条还停在上一步」）。
            面板里的按钮一个不少，只是把说明收进 title、压成两行。
          */}
          {GROUP_TOOL_STEPS.includes(currentKey) && (
            <div
              style={{
                position: 'sticky',
                top: stepBarH,
                zIndex: 25,
                background: 'var(--bg)',
                paddingTop: 4,
                marginTop: -4,
                paddingBottom: 6,
                marginBottom: 6,
                borderBottom: '1px solid var(--border)',
              }}
            >
              <div className="toolbar" style={{ gap: 6, marginBottom: 6 }}>
                <span style={{ color: 'var(--muted)', fontSize: 12 }}>{i18n.t('k59115b55')}</span>
                <span className="hint">
                  {i18n.t('kfda2afc6', {
                    p0: scan.total,
                    p1: scan.groups.length,
                    p2: scan.ungrouped.length,
                  })}
                </span>
                <button className="btn sm" onClick={() => void queryOms()} disabled={omsQuerying || scanning}>
                  {omsQuerying ? i18n.t('ka9119608') : i18n.t('k78d29635')}
                </button>
                {/* 读歪的那几张：勾上单独重读，不必整目录重扫 */}
                {reSkuSel.size > 0 && (
                  <button className="btn sm primary" onClick={() => void retrySku()} disabled={reSkuBusy}>
                    {reSkuBusy ? '正在重读…' : `重试读取 SKU（${reSkuSel.size}）`}
                  </button>
                )}
                <span className="hint" style={{ marginLeft: 'auto', fontSize: 11.5 }}>
                  {i18n.t('k0600844a')}
                </span>
              </div>

              {/* 手动分组：条码过明过暗识别失败、或自动分组切错时，用户自己勾选图片改归属 */}
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                <b
                  style={{ fontSize: 12.5 }}
                  title="点下面的产品缩略图勾选（可多选），再选择目标组移入；条码照片本身不参与移动。某张图其实是没被认出来的条码照（拍暗/被挡），勾上后点「识别为条码并拆分」。"
                >
                  手动调整分组
                </b>
                <span
                  className="hint"
                  style={{
                    fontWeight: 600,
                    color: selectedFiles.length ? 'var(--accent, #f97316)' : undefined,
                  }}
                >
                  已选 {selectedFiles.length} 张
                </span>
                <Select
                  style={{ width: 210 }}
                  value={moveTarget}
                  onChange={setMoveTarget}
                  options={[
                    { value: 'ungrouped', label: '未分组（首个条码之前）' },
                    ...scan.groups.map((g, i) => ({
                      value: String(i),
                      label: `#${i + 1} ${edits[i]?.code || g.code || g.barcodeFile || '未命名'}`,
                    })),
                    { value: 'new', label: '＋ 新建分组' },
                  ]}
                />
                <button
                  className="btn primary sm"
                  disabled={!selectedFiles.length}
                  onClick={() => {
                    const target =
                      moveTarget === 'ungrouped' || moveTarget === 'new' ? moveTarget : Number(moveTarget);
                    moveSelectedFiles(target);
                  }}
                >
                  移入所选组
                </button>
                <button
                  className="btn sm"
                  disabled={!selectedFiles.length}
                  onClick={() => moveSelectedFiles('new')}
                >
                  新建分组并移入
                </button>
                {/* 条码照没被自动认出来（拍暗/被挡）时，直接从别的产品图里挑出来重读并拆组 */}
                <button
                  className="btn sm"
                  disabled={!selectedFiles.length || splitBusy}
                  onClick={() => void recognizeSelectedAsBarcode()}
                  title="选中的图如果其实是条码照片（拍暗或被挡住没被自动识别），点这里读出编码并单独拆成一组：它后面的产品图一起归到新组"
                >
                  {splitBusy ? '识别中…' : '识别为条码并拆分'}
                </button>
                <button
                  className="btn ghost sm"
                  disabled={!selectedFiles.length}
                  onClick={() => setSelectedFiles([])}
                >
                  清空选择
                </button>
                {scan.ungrouped.length > 0 && (
                  <button
                    className="btn ghost sm"
                    onClick={() => setSelectedFiles((prev) => [...new Set([...prev, ...scan.ungrouped])])}
                  >
                    选中全部未分组
                  </button>
                )}
                {applied && (
                  <span className="hint" style={{ color: 'var(--warn, #d08b2c)', fontSize: 11.5 }}>
                    已建夹：改完分组回第 4 步重建
                  </span>
                )}
              </div>
            </div>
          )}

          {scan.groups.map((g, i) => {
            const out = outputFolders.find((f) => f.sourceIndex === i);
            const numberFolder = folderBySourceIndex.get(i) || out?.folder || '';
            return (
              <GroupRow
                key={`${g.barcodeFile}-${i}`}
                index={i}
                group={g}
                dir={scan.dir}
                edit={edits[i] || { code: g.code, skip: false }}
                omsBaseUrl={oms?.baseUrl || ''}
                onRetryOms={(i) => void queryOms(i)}
                omsBusy={omsQuerying}
                onToast={onToast}
                selectedFiles={selectedFiles}
                onToggleFile={toggleSelectFile}
                onChange={(next) => setEdits((prev) => prev.map((e, j) => (j === i ? next : e)))}
                numberMode={currentKey === 'number' && !!numberFolder}
                numberFolder={numberFolder}
                numberFiles={numberFolder ? numberFiles[numberFolder] || [] : []}
                numberPicks={numberFolder ? numberPicks[numberFolder] || [] : []}
                highlight={flashIndex === i}
                onToggleNumber={
                  numberFolder ? (name) => toggleNumberPick(numberFolder, name) : undefined
                }
                picked={!builtGroups[g.barcodeFile] && reSkuSel.has(pickKey(scan.dir, g.barcodeFile))}
                onTogglePick={
                  builtGroups[g.barcodeFile]
                    ? undefined
                    : () => {
                        const k = pickKey(scan.dir, g.barcodeFile);
                        setReSkuSel((prev) => {
                          const next = new Set(prev);
                          if (next.has(k)) next.delete(k);
                          else next.add(k);
                          return next;
                        });
                      }
                }
                builtFolder={builtGroups[g.barcodeFile] || ''}
                onBuildFolder={() => void buildOneFolder(i)}
                buildBusy={buildBusyIdx === i}
              />
            );
          })}

          {scan.ungrouped.length > 0 && (
            <div className="card" style={{ marginBottom: 12, borderColor: 'var(--warn, #d08b2c)' }}>
              <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 6 }}>
                <span style={{ color: 'var(--warn, #d08b2c)', fontWeight: 600, fontSize: 12.5 }}>
                  {i18n.t('k5061484d', { p0: scan.ungrouped.length })}
                </span>
                {scan.groups.length > 0 && (
                  <button className="btn sm" style={{ marginLeft: 'auto' }} onClick={assignUngroupedToFirst}>
                    {i18n.t('k686234c9')}
                  </button>
                )}
              </div>
              <div className="hint" style={{ marginBottom: 8 }}>
                {i18n.t('kbf5fa0a4')}
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {scan.ungrouped.map((f) => {
                  const on = selectedFiles.includes(f);
                  return (
                    <button
                      key={f}
                      type="button"
                      title={on ? '点击取消选择' : '点击选中，再在上方选择目标组'}
                      onClick={() => toggleSelectFile(f)}
                      style={{
                        position: 'relative',
                        width: 64,
                        height: 64,
                        padding: 0,
                        border: on ? '2px solid var(--accent, #4f8cff)' : '1px solid var(--border)',
                        borderRadius: 6,
                        overflow: 'hidden',
                        cursor: 'pointer',
                        background: 'var(--bg2)',
                      }}
                    >
                      <img
                        src={barcodeThumbUrl(scan.dir, f)}
                        alt=""
                        loading="lazy"
                        style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                      />
                      {on && (
                        <span
                          style={{
                            position: 'absolute',
                            top: 3,
                            left: 3,
                            width: 18,
                            height: 18,
                            borderRadius: 9,
                            background: 'var(--accent, #4f8cff)',
                            color: '#fff',
                            fontSize: 11,
                            fontWeight: 700,
                            display: 'grid',
                            placeItems: 'center',
                          }}
                        >
                          ✓
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {scan.skipped.length > 0 && (
            <div className="card" style={{ marginBottom: 12 }}>
              <div className="hint">{i18n.t('k7e9128b4', { p0: scan.skipped.length })}</div>
            </div>
          )}

          {applied && (
            <div className="card" style={{ marginBottom: 12 }}>
              <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 }}>
                <span style={{ fontWeight: 600, fontSize: 13 }}>{i18n.t('kcde0ad30')}</span>
                <span className="hint">
                  {i18n.t('k2827af98', { p0: applied.totalCopied, p1: applied.dateDir })}
                  {applied.importedToLibrary
                    ? ` · ${i18n.t('k3a58cce9', { p0: applied.importedTotal ?? 0 })}`
                    : ''}
                  {(applied.cleanedTotal ?? 0) > 0
                    ? ` · ${i18n.t('k6b18e06e', { p0: applied.cleanedTotal })}`
                    : ''}
                  {uploadProgress ? ` · 正在上传 OMS ${uploadProgress.done}/${uploadProgress.total}` : ''}
                </span>
                <button className="btn sm" onClick={() => openFolder(applied.dateDir)}>
                  {i18n.t('kc49c4607')}
                </button>
              </div>
              <div
                style={{
                  maxHeight: 260,
                  overflow: 'auto',
                  border: '1px solid var(--border)',
                  borderRadius: 8,
                  background: 'var(--panel-strong)',
                }}
              >
                {applied.results.map((r, i) => (
                  <div
                    key={`${r.folder}-${i}`}
                    style={{
                      display: 'flex',
                      gap: 10,
                      flexWrap: 'wrap',
                      alignItems: 'baseline',
                      padding: '7px 10px',
                      borderTop: i ? '1px solid var(--border)' : undefined,
                      fontSize: 12.5,
                      lineHeight: 1.6,
                    }}
                  >
                    <span style={{ fontFamily: 'ui-monospace, Consolas, monospace', fontWeight: 600, minWidth: 210 }}>
                      {r.code || '—'}
                    </span>
                    <span className="hint">{i18n.t('kb4637267', { p0: r.copied, p1: r.skipped })}</span>
                    {applied.importedToLibrary && (
                      <span className="hint">{i18n.t('k3a58cce9', { p0: r.imported ?? 0 })}</span>
                    )}
                    {applied.importedToLibrary && (r.importSkipped ?? 0) > 0 && (
                      <span className="hint">{i18n.t('k21daf9b0', { p0: r.importSkipped ?? 0 })}</span>
                    )}
                    {(r.cleaned ?? 0) > 0 && (
                      <span className="hint">{i18n.t('k6b18e06e', { p0: r.cleaned ?? 0 })}</span>
                    )}
                    {r.errors.length > 0 && (
                      <span style={{ color: 'var(--danger, #d9534f)' }}>
                        {i18n.t('k3cbd8ca0', { p0: r.errors.map((e) => e.error).join('；') })}
                      </span>
                    )}
                    {(r.importErrors?.length ?? 0) > 0 && (
                      <span style={{ color: 'var(--danger, #d9534f)' }}>
                        {i18n.t('k3cbd8ca0', { p0: r.importErrors!.map((e) => e.error).join('；') })}
                      </span>
                    )}
                    {(r.cleanErrors?.length ?? 0) > 0 && (
                      <span style={{ color: 'var(--danger, #d9534f)' }}>
                        {i18n.t('k3cbd8ca0', { p0: r.cleanErrors!.map((e) => e.error).join('；') })}
                      </span>
                    )}
                    {uploads[r.folder] && (
                      <span
                        style={{
                          color:
                            uploads[r.folder].state === 'mismatch' || uploads[r.folder].state === 'error'
                              ? 'var(--danger, #d9534f)'
                              : uploads[r.folder].state === 'uploaded' ||
                                  uploads[r.folder].state === 'skipped'
                                ? 'var(--ok, #3c9d5d)'
                                : 'var(--muted)',
                          fontWeight:
                            uploads[r.folder].state === 'mismatch' ? 600 : 400,
                        }}
                      >
                        {uploads[r.folder].message}
                      </span>
                    )}
                    {/* 名称不一致：就地改名再传，不用回第 3 步翻这个夹子 */}
                    {uploads[r.folder]?.state === 'mismatch' && (
                      <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                        <input
                          className="input"
                          style={{ width: 180, fontSize: 12, padding: '3px 7px' }}
                          value={nameFix[r.folder] ?? uploads[r.folder]?.omsName ?? ''}
                          placeholder="改成后台认的名称"
                          title="默认填后台名称；也可以填你希望后台使用的名字"
                          onChange={(e) => {
                            const v = e.target.value;
                            setNameFix((p) => ({ ...p, [r.folder]: v }));
                          }}
                        />
                        <button
                          className="btn sm"
                          disabled={applying}
                          onClick={() => void retryUpload(r.folder)}
                        >
                          按此名称重试
                        </button>
                      </span>
                    )}
                    {uploads[r.folder]?.state === 'error' && (
                      <button className="btn sm" disabled={applying} onClick={() => void retryUpload(r.folder)}>
                        重试
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}

      {/* 底部操作条：扫描流程和「现成文件夹」流程共用同一个，位置和样式才一致 */}
      {(scan || manualDir) && (
          <div
            className="card"
            style={{
              position: 'sticky',
              bottom: 12,
              zIndex: 20,
              // 吸底卡片必须是实底：半透明的 .card 会让下面的分组内容透上来，字叠字看不清
              background: 'var(--solid-panel)',
              borderColor: 'var(--border-strong)',
              boxShadow: '0 12px 32px rgba(0, 0, 0, 0.35)',
              backdropFilter: 'blur(12px)',
            }}
          >
            {/* 进度条：批量操作一开始就出现在吸底条上，不用再往下翻找「正在上传 3/30」 */}
            {runText && (
              <div style={{ marginBottom: 10 }}>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'baseline',
                    gap: 8,
                    marginBottom: 5,
                    fontSize: 12,
                    fontWeight: 600,
                  }}
                >
                  <span>{runText}</span>
                  {runPct !== null && (
                    <span className="hint">
                      {runProgress?.done}/{runProgress?.total} · {runPct}%
                    </span>
                  )}
                </div>
                <div className={`run-progress${runPct === null ? ' indeterminate' : ''}`}>
                  <i style={runPct === null ? undefined : { width: `${runPct}%` }} />
                </div>
              </div>
            )}
            {(showMissingCode || showMissingFolder) && (
              <div
                style={{
                  marginBottom: 8,
                  padding: '9px 12px',
                  borderRadius: 8,
                  border: '2px solid var(--danger, #d9534f)',
                  background: 'rgba(217, 83, 79, 0.2)',
                  color: 'var(--danger, #d9534f)',
                  fontSize: 13,
                  fontWeight: 700,
                  lineHeight: 1.7,
                }}
              >
                {showMissingCode && (
                  <div>
                    缺完整编码 {missingCodeSkus.length} 个：{missingCodeSkus.slice(0, 4).join('、')}
                    {missingCodeSkus.length > 4 ? ' 等' : ''} —— 补齐后才能继续下一步
                    {/* 现成文件夹模式改不了名：告诉用户还有「取消勾选」这条路，否则只能干瞪眼 */}
                    {!scan && '（不想补的话，在下方把对应的文件夹取消勾选即可跳过）'}
                  </div>
                )}
                {showMissingFolder && <div>还没有产品文件夹：先回第 4 步「创建文件夹」</div>}
              </div>
            )}
            {flowIssues.length > 0 && (
              <div
                style={{
                  marginBottom: 8,
                  padding: '8px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--danger, #d9534f)',
                  background: 'rgba(217, 83, 79, 0.12)',
                  color: 'var(--danger, #d9534f)',
                  fontSize: 12.5,
                  fontWeight: 600,
                  lineHeight: 1.7,
                }}
              >
                <div style={{ marginBottom: 6 }}>
                  有 {flowIssues.length} 个待补项（缺编码 / 没产品图的会挡住创建文件夹），点一下直接跳到那一组：
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {flowIssues.slice(0, 8).map((it, k) => (
                    <button
                      key={`${it.index}-${k}`}
                      type="button"
                      className="btn sm"
                      onClick={() => jumpToGroup(it.index)}
                      title={`跳到第 ${it.index + 1} 组`}
                      style={{ fontWeight: 600 }}
                    >
                      {it.text}
                    </button>
                  ))}
                  {flowIssues.length > 8 && (
                    <span className="hint" style={{ alignSelf: 'center' }}>
                      等 {flowIssues.length} 项
                    </span>
                  )}
                </div>
              </div>
            )}
            {codeDrift > 0 && currentKey !== 'scan' && (
              <div
                style={{
                  marginBottom: 8,
                  padding: '8px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--warn, #d08b2c)',
                  background: 'rgba(208, 139, 44, 0.12)',
                  color: 'var(--warn, #d08b2c)',
                  fontSize: 12.5,
                  fontWeight: 600,
                  lineHeight: 1.7,
                  display: 'flex',
                  gap: 8,
                  alignItems: 'center',
                  flexWrap: 'wrap',
                }}
              >
                <span>
                  有 {codeDrift} 个组的编码在建好文件夹之后改过：磁盘上的目录名还是旧的，入库/上传会用新编码去对旧目录。
                </span>
                <button className="btn sm" onClick={() => goStep('copy')} disabled={applying}>
                  回第 4 步重建文件夹
                </button>
              </div>
            )}
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              {currentKey === 'scan' && !manualDir && (
                <button className="btn primary" onClick={runScan} disabled={scanning || !srcDir.trim()}>
                  <IconBarcode /> {scanning ? '识别中…' : '开始识别'}
                </button>
              )}

              {currentKey === 'resolve' && (
                <button className="btn primary" onClick={() => void queryOms()} disabled={omsQuerying}>
                  {omsQuerying ? '查询中…' : '查询完整编码'}
                </button>
              )}

              {currentKey === 'review' && (
                <>
                  {selectedFiles.length > 0 && (
                    <span className="hint" style={{ fontWeight: 700, color: 'var(--accent, #f97316)' }}>
                      已选 {selectedFiles.length} 张产品图
                    </span>
                  )}
                  <span className="hint" style={{ fontWeight: 600, color: 'var(--text)' }}>
                    在上方列表核对 / 修改编码，处理完自动进入下一步
                  </span>
                </>
              )}

              {currentKey === 'copy' && (
                <>
                  <button
                    className="btn primary"
                    onClick={runSave}
                    disabled={applying || codeIssues.length > 0 || !outputDateDir}
                  >
                    <IconFolder /> {applyMode === 'copy' ? '创建中…' : '创建文件夹'}
                  </button>
                  <label
                    className="hint"
                    style={{ display: 'flex', alignItems: 'center', gap: 6 }}
                    title={`${i18n.t('k21048b99')}。${i18n.t('k58179dae')}`}
                  >
                    <input
                      type="checkbox"
                      checked={cleanStale}
                      onChange={(e) => setCleanStale(e.target.checked)}
                    />
                    {i18n.t('k23b26af3')}
                  </label>
                </>
              )}

              {currentKey === 'ratio' && (
                <>
                  <button className="btn primary" onClick={runRatio} disabled={applying}>
                    {applyMode === 'ratio' ? '检查中…' : notSquareTotal ? '重新检查 1:1' : '检查 1:1'}
                  </button>
                  <button
                    className="btn"
                    onClick={() => {
                      cropDismissedRef.current = false;
                      void openBatchCrop();
                    }}
                    disabled={applying}
                  >
                    打开批量裁切
                  </button>
                  {fixableNotSquare > 0 && (
                    <button className="btn" onClick={runCrop} disabled={applying}>
                      {applyMode === 'crop' ? '裁剪中…' : '自动居中裁剪'}
                    </button>
                  )}
                  <span className="hint">
                    勾选的文件夹按 1:1 检查；「打开批量裁切」可逐张调整裁切框，或一键自动居中裁剪，裁完点「重新检查 1:1」。
                    框可以拖到图片外面（向外扩图，用背景色补齐），穿帮处用画笔/套索补色，都在同一个裁切台里实时看效果。
                  </span>
                  {/* 307 个文件夹逐个点太费劲：一键圈选放在外面常显，别藏在折叠里（折叠时看不见） */}
                  {pickRow('ratio', '检查')}
                  <details style={{ flexBasis: '100%' }}>
                    <summary className="hint" style={{ cursor: 'pointer' }}>
                      参与检查的文件夹（默认只查 eBay，可勾选其它平台跳过/一起查）：
                      {ebayFolders.length}/{outputFolders.length}
                    </summary>
                    {[
                      { key: 'ebay', label: 'eBay', list: ebayFolderList },
                      { key: 'other', label: '非eBay', list: otherFolderList },
                    ].map((sec) =>
                      sec.list.length ? (
                        <div key={sec.key} style={{ marginTop: 8 }}>
                          <div className="hint" style={{ marginBottom: 4 }}>
                            {sec.label} · {sec.list.length} 个
                          </div>
                          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                            {sec.list.map((f) => (
                              <label
                                key={f.folder}
                                className="hint"
                                title={f.folder}
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: 5,
                                  padding: '3px 8px',
                                  border: '1px solid var(--border)',
                                  borderRadius: 999,
                                  cursor: 'pointer',
                                }}
                              >
                                <input
                                  type="checkbox"
                                  // 必须带上默认值：1:1 默认只查 eBay，直接取 !!folderPick 会显示成「全没勾」，
                                  // 第一次点击把 undefined 改成 true，参与范围其实没变 —— 看起来就是点了没反应
                                  checked={folderPick.ratio[f.folder] ?? pickDefault('ratio', f.code)}
                                  onChange={(e) =>
                                    setPick('ratio', (prev) => ({ ...prev, [f.folder]: e.target.checked }))
                                  }
                                />
                                {f.code}
                              </label>
                            ))}
                          </div>
                        </div>
                      ) : null
                    )}
                  </details>

                  {/* 检查完的账目：哪些文件夹要动、哪些本来就合格、这次到底改了哪些 */}
                  {ratios && (
                    <div
                      className="hint"
                      style={{ flexBasis: '100%', display: 'grid', gap: 4, lineHeight: 1.7 }}
                    >
                      <span>
                        已检查 {ratios.length} 个文件夹：
                        {ratioBadItems.length ? (
                          <>
                            <b style={{ color: 'var(--warn, #d08b2c)' }}>
                              需要处理 {ratioBadItems.length} 个 / {fixableNotSquare} 张
                            </b>
                            （{ratioBadItems.slice(0, 8).map((it) => it.code).join('、')}
                            {ratioBadItems.length > 8 ? ' 等' : ''}）
                          </>
                        ) : (
                          <b>全部符合 1:1</b>
                        )}
                        ；<span style={{ color: 'var(--ok, #2f9e44)' }}>
                          已符合、不会被改动 {ratios.length - ratioBadItems.length} 个
                        </span>
                        {unmeasurableTotal > 0 && (
                          <span style={{ color: 'var(--warn, #d08b2c)' }}>
                            另有 {unmeasurableTotal} 张读不到尺寸（本页裁不了，已从统计里排除，建议在资源管理器里确认）
                          </span>
                        )}
                      </span>
                      {changedList.length > 0 && (
                        <span>
                          本次已改写 <b>{changedList.length}</b> 个文件夹（{changedFilesTotal} 张）：
                          {changedList.slice(0, 8).map((c) => c.code).join('、')}
                          {changedList.length > 8 ? ' 等' : ''}
                          。上传步骤可勾「只上传改动过的文件夹」。
                        </span>
                      )}
                    </div>
                  )}
                </>
              )}

              {currentKey === 'wb' && (
                <>
                  <button className="btn primary" onClick={() => setWbOpen(true)} disabled={applying}>
                    打开批量白平衡
                  </button>
                  <button
                    className="btn ghost"
                    disabled={applying}
                    onClick={() => {
                      setWbSkipped(true);
                      onToast('已跳过白平衡，可继续下一步', 'info');
                    }}
                  >
                    跳过白平衡
                  </button>
                  <span className="hint">
                    按文件夹分区、大图精调：点一下灰卡/白纸/水泥地这类中性灰，自动算出这个夹的色温色调；
                    每个文件夹一套参数，只改颜色不改尺寸（1:1 结果不受影响），入库前覆盖保存。
                  </span>
                  {Object.keys(wbApplied).length > 0 && (
                    <span className="hint" style={{ flexBasis: '100%', color: 'var(--ok, #2f9e44)' }}>
                      已按各夹参数处理 {Object.keys(wbApplied).length} 个文件夹 /{' '}
                      {Object.values(wbApplied).reduce((n, a) => n + a.files, 0)} 张
                    </span>
                  )}
                  {wbReadyCount > 0 && (
                    <span className="hint" style={{ flexBasis: '100%' }}>
                      已设置 {wbReadyCount} 个文件夹的白平衡参数（再打开弹层可继续调）。
                    </span>
                  )}
                </>
              )}

              {currentKey === 'number' && (
                <>
                  {/* 选了几张常驻显示：缩略图滚出视口后也能看到进度 */}
                  {totalNumberPicks > 0 && (
                    <span className="hint" style={{ fontWeight: 700, color: 'var(--accent, #f97316)' }}>
                      已选 {totalNumberPicks} 张
                    </span>
                  )}
                  <button className="btn primary" onClick={() => void runNumber()} disabled={applying}>
                    {applyMode === 'number' ? '编号中…' : numbered ? '重新编号' : '开始编号'}
                  </button>
                  <span className="hint">
                    {scan
                      ? '直接在产品图缩略图上按点击顺序选前五张（数字角标 1~5 就是最终编号）；eBay 需选满，非 eBay 不选会按拍摄顺序自动编号。'
                      : 'eBay 文件夹要自己点满 1~5 张；非 eBay 不用点，按拍摄顺序自动编号。'}
                  </span>
                  {/* 只是「这次编哪些」：eBay 要挑前五张，非 eBay 自动编号，两边需求不同，能分开跑 */}
                  {pickRow('number', '编号')}
                  {numberHasNested && (
                    <span className="hint" style={{ color: 'var(--warn, #d08b2c)' }}>
                      有图片在子文件夹里：编号时会把它们统一提到编码文件夹根，再按顺序命名 1.jpg…
                    </span>
                  )}
                </>
              )}

              {currentKey === 'import' && (
                <>
                  {insideActiveLib ? (
                    // 库内输出在拿到「完整编码 + 产品名 + 运营」时就已静默登记，这一步只给提示，
                    // 只有自动登记失败（重试 3 次仍失败）才需要手动点一下
                    <>
                      <span className="hint" style={{ fontWeight: 700 }}>
                        {silentImporting
                          ? '正在自动登记到图库（写入产品名 / 运营 / 编码）…'
                          : imported && importFailed === 0
                            ? `已自动登记 ${imported.importedTotal} 张（新入库）+ ${imported.importSkippedTotal} 张（补标签），无需手动操作`
                            : importFailed > 0
                              ? `自动登记有 ${importFailed} 个错误，点「重新入库」再试一次`
                              : '拿到完整编码、产品名和运营名后会自动登记，无需手动操作'}
                      </span>
                      {!silentImporting && (importFailed > 0 || !imported) && (
                        <button className="btn" onClick={runImport} disabled={applying}>
                          {applyMode === 'import' ? '入库中…' : '立即入库'}
                        </button>
                      )}
                    </>
                  ) : (
                    <>
                      <button className="btn primary" onClick={runImport} disabled={applying}>
                        {applyMode === 'import' ? '入库中…' : imported ? '重新入库' : '入库'}
                      </button>
                      {/* 跳过是可逆的：点错了能退回来，否则只能重扫/重建才能让这一步重新变成待办 */}
                      <button
                        className={importSkipped ? 'btn' : 'btn ghost'}
                        disabled={applying}
                        title={importSkipped ? '取消跳过：这一步会重新变成待办' : '这批不需要入库，直接进下一步'}
                        onClick={() => {
                          const next = !importSkipped;
                          setImportSkipped(next);
                          onToast(next ? '已跳过入库，可继续下一步' : '已取消跳过，入库这一步需要重新做', 'info');
                        }}
                      >
                        {importSkipped ? '取消跳过入库' : '跳过入库'}
                      </button>
                    </>
                  )}
                  {pickRow('import', '入库')}
                  {pickCount('import') < outputFolders.length && (
                    <span className="hint">
                      只入库 {pickCount('import')} 个文件夹，其余 {outputFolders.length - pickCount('import')} 个跳过。
                    </span>
                  )}
                </>
              )}

              {currentKey === 'upload' && (
                <>
                  <button className="btn primary" onClick={runUpload} disabled={applying}>
                    {applyMode === 'upload' || applyMode === 'manual-upload' ? '上传中…' : '上传 OMS'}
                  </button>
                  {failedUploadFolders.length > 0 && (
                    <button className="btn" disabled={applying} onClick={() => void retryAllFailed()}>
                      重试失败项（{failedUploadFolders.length}）
                    </button>
                  )}
                  <button
                    className={uploadSkipped ? 'btn' : 'btn ghost'}
                    disabled={applying}
                    title={uploadSkipped ? '取消跳过：这一步会重新变成待办' : '这批不用传到 OMS，直接进下一步'}
                    onClick={() => {
                      const next = !uploadSkipped;
                      setUploadSkipped(next);
                      onToast(next ? '已跳过上传，可继续下一步' : '已取消跳过，上传这一步需要重新做', 'info');
                    }}
                  >
                    {uploadSkipped ? '取消跳过上传' : '跳过上传'}
                  </button>
                  {/* 只传改动过的：没有改动记录时（例如全程没裁切）不显示，避免误导 */}
                  {changedList.length > 0 && (
                    <label
                      className="hint"
                      title="只把本次被改写过的文件夹传到 OMS；未改动的文件夹跳过，不重复上传"
                      style={{ display: 'flex', alignItems: 'center', gap: 6 }}
                    >
                      <input
                        type="checkbox"
                        checked={onlyChangedUpload}
                        onChange={(e) => setOnlyChangedUpload(e.target.checked)}
                      />
                      只上传改动过的文件夹（{changedList.length} 个 / {changedFilesTotal} 张）
                    </label>
                  )}
                  {pickRow('upload', '上传')}
                  <span className="hint">
                    将上传 {uploadTargetCount} 个文件夹
                    {changedList.length > 0 && onlyChangedUpload
                      ? `（只含改动过的；未改动的 ${Math.max(0, outputFolders.length - changedList.length)} 个保持不动）`
                      : ''}
                    {pickCount('upload') < outputFolders.length
                      ? `；按平台圈选跳过了 ${outputFolders.length - pickCount('upload')} 个`
                      : ''}
                    。
                  </span>
                </>
              )}

              {currentKey === 'report' && (
                <>
                  <button className="btn primary" onClick={runReport} disabled={applying}>
                    {applyMode === 'report' ? '生成中…' : '生成 Excel'}
                  </button>
                  <button className="btn sm" onClick={copyReportTable}>
                    复制表格
                  </button>
                  <button className="btn sm" onClick={() => void copyFolderShot()}>
                    复制文件夹截图
                  </button>
                  <button className="btn ghost sm" onClick={() => void pickManualReportDir()} disabled={applying}>
                    {manualDir ? '重新选择文件夹' : '选择已整理好的文件夹'}
                  </button>
                  <span className="hint">生成 Excel / 复制表格时，截图会按 L 列合并区尺寸直接放入。</span>
                </>
              )}

              {applied && (
                <button className="btn sm" style={{ marginLeft: 'auto' }} onClick={() => openFolder(applied.dateDir)}>
                  {i18n.t('kc49c4607')}
                </button>
              )}
            </div>

            {/* 纯现成文件夹模式正文里已经列过这些文件夹，这里只给「扫描 + 现成文件夹」同时存在时看 */}
            {currentKey === 'report' && manualDir && !!scan && (
              <div className="card" style={{ marginTop: 10, marginBottom: 10 }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 6 }}>
                  <b style={{ fontSize: 12.5 }}>已选文件夹</b>
                  <span className="hint">
                    {manualDir} · {manualFolders.length} 个产品文件夹
                  </span>
                  <button
                    className="btn ghost sm"
                    style={{ marginLeft: 'auto' }}
                    onClick={async () => {
                      // 这里清的只是「报表用的另一批文件夹」：扫描批的构图 / 编号 / 入库 / 上传
                      // 跟它无关，不能跟着一起清（以前调 resetDownstream，整批成果全没了）。
                      const ok = await confirmDialog('清除已选的报表文件夹？', {
                        detail:
                          '只是不再用这批文件夹出报表；扫描批的构图 / 编号 / 入库 / 上传结果不受影响。',
                      });
                      if (!ok) return;
                      setManualDir('');
                      setManualFolders([]);
                      setManualNames({});
                      setReported(false);
                    }}
                  >
                    清除
                  </button>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {manualFolders.slice(0, 40).map((f) => (
                    <span
                      key={f.rel}
                      title={f.rel}
                      className="hint"
                      style={{
                        padding: '2px 8px',
                        border: '1px solid var(--border)',
                        borderRadius: 999,
                        fontFamily: 'ui-monospace, Consolas, monospace',
                      }}
                    >
                      {f.rel} · {f.files} 张
                    </span>
                  ))}
                  {manualFolders.length > 40 && (
                    <span className="hint">… 另有 {manualFolders.length - 40} 个</span>
                  )}
                </div>
              </div>
            )}

            
            {/* 当前步骤的结果反馈：数量、异常都摆在这里，不用去翻上面的卡片 */}
            <div className="hint" style={{ marginTop: 8 }}>
              {currentKey === 'scan' && '选择源目录后开始：标签照片开组，标签本身不进产品文件夹。'}
              {currentKey === 'resolve' && '用 5 位主 SKU 到中台查「待拍摄」的完整编码；查到会自动回填产品名。'}
              {currentKey === 'review' &&
                (codeIssues.length
                  ? `还有 ${codeIssues.length} 个组缺编码或产品图，补齐才能创建文件夹。`
                  : '编码和产品图都齐了（产品名可以到上传前再补）。')}
              {currentKey === 'copy' &&
                `将复制到：${outputDateDir || '请先选择输出根目录'}${
                  insideActiveLib ? '；目录在当前库内，拿到完整编码 / 产品名 / 运营名就自动静默登记（写入这些标签）' : ''
                }`}
              {currentKey === 'ratio' &&
                (ratios
                  ? fixableNotSquare
                    ? `有 ${fixableNotSquare} 张图不是 1:1，必须处理成正方形${
                        unmeasurableTotal ? `；另有 ${unmeasurableTotal} 张读不到尺寸，本页裁不了，已跳过` : ''
                      }。`
                    : unmeasurableTotal
                      ? `其余都是 1:1；有 ${unmeasurableTotal} 张读不到尺寸，本页裁不了，建议在资源管理器里确认后再继续。`
                      : ebayFolders.length
                        ? '勾选的图都是 1:1，可以继续编号。'
                        : '没有勾选任何文件夹，跳过 1:1 检查。'
                  : '创建文件夹后，先检查图片是否 1:1。')}
              {currentKey === 'wb' &&
                (Object.keys(wbApplied).length
                  ? `已按各文件夹自己的参数处理 ${Object.keys(wbApplied).length} 个夹 / ${Object.values(
                      wbApplied
                    ).reduce((n, a) => n + a.files, 0)} 张`
                  : '可选步骤：不同产品夹的光线不一样，逐夹点中性灰校正，比统一套一个色温准得多。')}
              {currentKey === 'number' &&
                (numbered
                  ? `已编号 ${numbered.reduce((n, r) => n + r.files.length, 0)} 张（1.jpg、2.jpg…）`
                  : '产品图行上直接按点击顺序选前五张（数字角标 1~5），再开始编号。')}
              {currentKey === 'import' && (
                <>
                  {imported
                    ? `已入库 ${imported.importedTotal} 张${
                        imported.importPath?.length ? `（${imported.importPath.join(' / ')}）` : ''
                      }`
                    : insideActiveLib
                      ? `图片已经在当前库「${importTargetPath.join(' / ')}」下，拿到完整编码 / 产品名 / 运营名后会自动静默登记并写入这些标签，无需手动点。`
                      : `登记到图库：${activeFolder?.name || activeLibName || '图库根'}`}
                  {/* 图库按绝对路径登记：没编号就入库，之后编号改名会让记录指向不存在的文件 */}
                  {!imported && applied && !numbered && (
                    <span style={{ color: 'var(--warn, #d08b2c)' }}>
                      ；这一批还没编号，现在入库是按原文件名登记，之后编号改名会让图库记录失效——建议先回「图片编号」。
                    </span>
                  )}
                </>
              )}
              {currentKey === 'upload' && '核对 OMS 名称后上传；名称不一致会停下等你确认。'}
              {currentKey === 'report' &&
                (manualDir
                  ? `按已选文件夹（${manualFolders.length} 个）生成 工作日报-${shootDate}.xlsx；文件夹截图来自 ${manualDir}。`
                  : `生成 工作日报-${shootDate}.xlsx，时长列留空。`)}
              {currentKey === 'report' && reportMixedSources && (
                <span style={{ color: 'var(--warn, #d08b2c)' }}>
                  {' '}
                  注意：报表/截图用的是「已选文件夹」这一批，编号/入库/上传用的是第 4 步创建的
                  {outputFolders.length} 个文件夹，两者不是同一批，别把两批结果混在一起核对。
                </span>
              )}
            </div>

            {cropReport && cropReport.some((it) => it.cropped.length) && (
              <div className="hint" style={{ marginTop: 4 }}>
                最近一次裁剪：
                {cropReport
                  .filter((it) => it.cropped.length)
                  .map((it) => `${it.code} ${it.cropped.length} 张`)
                  .join('；')}
              </div>
            )}

            <div className="hint" style={{ marginTop: 4 }}>
              {i18n.t('k168903f9')}：
              {insideActiveLib
                ? `当前库 / ${importTargetPath.join(' / ')}（目录已在库内，码 / 品名 / 运营齐了就自动登记）`
                : `${activeFolder?.name || activeLibName || i18n.t('k1dae2087')} · ${i18n.t('k948019e4')}`}
            </div>

            {/* 列表很长时上面的步骤条会滚出屏幕：这里再放一份「上一步 / 下一步」，
                始终贴在屏幕底部，不用为了翻页再滚回顶上 */}
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10, justifyContent: 'flex-end' }}>
              <span className="hint" style={{ marginRight: 'auto' }}>
                第 {STEP_DEFS.findIndex((s) => s.key === currentKey) + 1}/{STEP_DEFS.length} 步 ·{' '}
                {STEP_DEFS.find((s) => s.key === currentKey)?.title || ''}
              </span>
              {(() => {
                const i = STEP_DEFS.findIndex((s) => s.key === currentKey);
                const prev = STEP_DEFS[i - 1];
                const next = STEP_DEFS[i + 1];
                return (
                  <>
                    {prev && (
                      <button className="btn sm ghost" onClick={() => goStep(prev.key)} title={`上一步：${prev.title}（Alt + ←）`}>
                        ← {prev.title}
                      </button>
                    )}
                    {next && (
                      <button
                        className="btn sm primary"
                        onClick={() => goStep(next.key)}
                        title={`下一步：${next.title}（Alt + →）`}
                      >
                        {next.title} →
                      </button>
                    )}
                  </>
                );
              })()}
            </div>
          </div>
      )}

      {cropStudioOpen && (
        <BatchCropStudio
          items={cropStudioItems}
          defaultRatio="1:1"
          grouped
          onToast={onToast}
          onClose={() => {
            cropDismissedRef.current = true;
            setCropStudioOpen(false);
          }}
          onSaved={(folders) => {
            markChanged(folders);
            const files = folders.reduce((n, f) => n + f.files, 0);
            if (files) {
              onToast(
                `本次改动 ${folders.length} 个文件夹（${files} 张）：${folders
                  .slice(0, 4)
                  .map((f) => f.code)
                  .join('、')}${folders.length > 4 ? ' 等' : ''}。上传时可只传这些文件夹。`,
                'info'
              );
            }
          }}
          onDone={() => {
            // 按文件夹保存时裁切台会保持打开：复查比例并刷新分组列表（已裁完的文件夹会消失）。
            // 判据要和裁切台一致：只剩「读不到尺寸」的图时没人能再裁，必须收掉窗口，
            // 否则它会一直挂在那儿，用户只能自己点关闭。
            void checkRatios().then((items) => {
              const stillFixable = (items || []).some((it) =>
                it.notSquare.some((f) => !f.unknown && f.width > 0 && f.height > 0)
              );
              if (stillFixable) void openBatchCrop(items);
              else setCropStudioOpen(false);
              setStepOverride(null);
            });
          }}
        />
      )}

      {/* 第 6 步：批量白平衡。文件夹分区 + 大图精调，每个夹一套独立参数 */}
      {wbOpen && (
        <BatchWbStudio
          folders={outputFolders.map((f) => ({ code: f.code, dir: f.folder }))}
          params={wbParams}
          setParams={setWbParams}
          applied={wbApplied}
          setApplied={setWbApplied}
          onClose={() => setWbOpen(false)}
          onToast={onToast}
          onAppliedFolder={(folder, files) =>
            markChanged([{ dir: folder.dir, code: folder.code, files }])
          }
        />
      )}
    </div>
  );
}

interface GroupRowProps {
  index: number;
  group: BarcodeGroup;
  dir: string;
  edit: GroupEdit;
  omsBaseUrl: string;
  onRetryOms: (index: number) => void;
  /** 正在查询 OMS：行内「重试」跟着禁用，否则连点会并发跑好几遍全量查询 */
  omsBusy?: boolean;
  onToast: (msg: string, kind?: 'info' | 'error') => void;
  onChange: (next: GroupEdit) => void;
  /** 手动分组：当前勾选的图片（相对源目录） */
  selectedFiles: string[];
  onToggleFile: (file: string) => void;
  /** 图片编号模式：产品图行改成按顺序选前五张（数字角标），不再是手动分组勾选 */
  numberMode?: boolean;
  /** 该组对应的输出文件夹（缩略图与编号面板保持一致，裁切后也能看到新图） */
  numberFolder?: string;
  /** 该组对应的输出文件夹里的图片（与编号面板同一份数据） */
  numberFiles?: string[];
  numberPicks?: string[];
  onToggleNumber?: (name: string) => void;
  /** 这张条码照是否被勾选（用于批量「重试读取 SKU」） */
  picked?: boolean;
  onTogglePick?: () => void;
  /** 编码完整时：建这个组的产品文件夹，并把条码照片移进回收站 */
  onBuildFolder?: () => void;
  buildBusy?: boolean;
  /** 这一组已经单独建过夹：输出文件夹路径（条码照已移出源目录，重读也没意义了） */
  builtFolder?: string;
  /** 从底栏「待补项」跳过来时高亮这一组 */
  highlight?: boolean;
}

/** 一个条码组：条码缩略图 + 可编辑编码 + 候选 + 产品缩略图 */
function GroupRow({
  index,
  group,
  dir,
  edit,
  omsBaseUrl,
  onRetryOms,
  omsBusy = false,
  onToast,
  onChange,
  selectedFiles,
  onToggleFile,
  numberMode = false,
  numberFolder = '',
  numberFiles = [],
  numberPicks = [],
  onToggleNumber,
  picked = false,
  onTogglePick,
  onBuildFolder,
  buildBusy = false,
  builtFolder = '',
  highlight = false,
}: GroupRowProps) {
  // 编号步骤优先展示输出文件夹里的图（可能已裁切），与编号面板完全一致
  const shownFiles = numberMode && numberFiles.length ? numberFiles : group.files;
  const [preview, setPreview] = useState(false);
  /** 正在放大的那张图（条码照或产品图）；空串 = 用本组的条码照 */
  const [previewFile, setPreviewFile] = useState('');
  /** 放大图所在目录：编号步骤的缩略图来自输出文件夹，和源目录不是同一个 */
  const [previewDir, setPreviewDir] = useState('');
  // 每次双击都换一个 v：服务端换新后，浏览器不会继续用旧的 240px 缓存
  const [previewNonce, setPreviewNonce] = useState(0);
  /** 大图缩放：面单上的编码很小，2400px 也常常要放大才看清 */
  const [zoom, setZoom] = useState(1);
  const thumbStyle: React.CSSProperties = {
    width: 120,
    height: 90,
    objectFit: 'cover',
    borderRadius: 8,
    background: 'var(--bg2)',
  };

  // 大图预览：Esc 关闭，避免双击打开后还要找关闭按钮
  useEffect(() => {
    if (!preview) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPreview(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [preview]);

  // 主 SKU 优先取 OCR 保留的 5 位；已有完整编码时从完整编码前缀补
  const mainSku = (edit.mainSku || group.code.trim().match(/^(\d{4,6})/)?.[1] || '').trim();
  const canQueryOms = /^\d{4,6}$/.test(mainSku);

  const openOms = () => {
    // 打开视觉拍摄页时顺手把主 SKU 放进剪贴板：后台 URL 暂不读 mainSkuId 时也能直接粘贴搜索。
    // 不 await：复制是异步的，先同步 window.open，避免浏览器把新窗口当弹窗拦掉。
    if (mainSku) {
      void copyText(mainSku).then((ok) =>
        onToast(ok ? i18n.t('k6f6d997e', { p0: mainSku }) : i18n.t('kba7e6692'), ok ? 'info' : 'error')
      );
    }
    // Electron 的 setWindowOpenHandler 会把 http(s) 外链交给系统浏览器
    window.open(omsPageUrl(omsBaseUrl, mainSku), '_blank', 'noopener,noreferrer');
  };

  const copyCode = async () => {
    const code = edit.code.trim();
    const ok = await copyText(code);
    onToast(ok ? i18n.t('k5f0a2b31', { p0: code }) : i18n.t('k3987c43b'), ok ? 'info' : 'error');
  };

  const fullCode = isFullCode(edit.code);
  const omsRows = edit.omsRows || [];
  const omsState = edit.omsState;
  // 已经有完整编码就不再提示补全；只有「OCR 只给到主 SKU」且 OMS 没给出结果时才提示
  const showPartial = !fullCode && (!omsState || omsState === 'found');
  const showNotFound = !fullCode && omsState === 'empty';
  const showError = !fullCode && omsState === 'error';
  const showChoices = omsRows.length > 1;
  const otherWarnings = group.warnings.filter((w) => w.code !== 'partial');

  const alertStyle: React.CSSProperties = {
    marginTop: 8,
    padding: '8px 10px',
    borderRadius: 8,
    border: '1px solid var(--danger, #d9534f)',
    background: 'rgba(217, 83, 79, 0.12)',
    color: 'var(--danger, #d9534f)',
    fontSize: 12.5,
    fontWeight: 600,
    lineHeight: 1.7,
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
  };

  return (
    <div
      id={`barcode-group-${index}`}
      className="card"
      style={{
        marginBottom: 12,
        opacity: edit.skip ? 0.55 : 1,
        // 吸顶条会盖住顶部，scrollIntoView 定位时留出这段距离
        scrollMarginTop: 150,
        ...(highlight
          ? { outline: '2px solid var(--accent, #f97316)', outlineOffset: 2 }
          : null),
      }}
    >
      <div style={{ display: 'flex', gap: 14, alignItems: 'flex-start' }}>
        <div style={{ flex: '0 0 120px' }}>
          {group.barcodeFile ? (
            builtFolder ? (
              // 条码照已经移出源目录，缩略图必然裂开：直接给个已建夹的牌子
              <div
                title={builtFolder}
                style={{
                  ...thumbStyle,
                  display: 'grid',
                  placeItems: 'center',
                  textAlign: 'center',
                  fontSize: 12,
                  color: 'var(--ok, #3f9d5a)',
                  border: '1px dashed var(--border-strong)',
                }}
              >
                已建夹
                <br />
                条码图已移出
              </div>
            ) : (
              <div style={{ position: 'relative' }}>
                {/* 勾选后才参与「重试读取 SKU」；双击仍然看大图 */}
                <input
                  type="checkbox"
                  checked={picked}
                  onChange={() => onTogglePick?.()}
                  title="勾选后可批量「重试读取 SKU」"
                  style={{ position: 'absolute', top: 4, left: 4, zIndex: 2, cursor: 'pointer' }}
                />
                <img
                  src={barcodeThumbUrl(dir, group.barcodeFile)}
                  alt=""
                  loading="lazy"
                  title={i18n.t('kdf093f7d')}
                  onDoubleClick={() => {
                    setPreviewNonce(Date.now());
                    setZoom(1);
                    setPreviewFile('');
                    setPreviewDir('');
                    setPreview(true);
                  }}
                  style={{ ...thumbStyle, cursor: 'zoom-in' }}
                />
              </div>
            )
          ) : (
            <div
              style={{
                ...thumbStyle,
                display: 'grid',
                placeItems: 'center',
                textAlign: 'center',
                fontSize: 12,
                color: 'var(--muted)',
                border: '1px dashed var(--border-strong)',
              }}
            >
              手动分组
              <br />
              无条码照片
            </div>
          )}
          <div className="hint" style={{ marginTop: 4 }} title={builtFolder || undefined}>
            {group.barcodeFile ? `${i18n.t('k48ccc6a5')} · ${i18n.t('kdf093f7d')}` : '手动新建的分组'}
          </div>
          {builtFolder && (
            <div className="hint" style={{ marginTop: 2, color: 'var(--ok, #3f9d5a)', wordBreak: 'break-all' }}>
              已建夹：{builtFolder.split(/[\\/]/).filter(Boolean).slice(-1)[0] || '—'}
            </div>
          )}
          {group.barcodeFile && !builtFolder && onBuildFolder && fullCode && group.files.length > 0 && (
            <button
              className="btn sm ghost"
              disabled={buildBusy}
              title={`把这一组的 ${group.files.length} 张产品图放进「${edit.code.trim()}」文件夹，并把条码照片移出源目录（data\\barcode-trash 可找回）`}
              onClick={onBuildFolder}
              style={{ marginTop: 4, width: '100%' }}
            >
              {buildBusy ? '建夹中…' : '建夹并删条码图'}
            </button>
          )}
          {group.barcodeText ? (
            <div className="hint" style={{ marginTop: 2, wordBreak: 'break-all', color: 'var(--text)' }}>
              {i18n.t('kac371bde', { p0: group.barcodeText })}
            </div>
          ) : edit.code.trim() ? null : (
            <div className="hint" style={{ marginTop: 2, color: 'var(--warn, #d08b2c)' }}>
              未解码到编码，请手动填写
            </div>
          )}
        </div>

        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <span className="hint">
              #{index + 1} · {i18n.t('kcc6c35a3')}
            </span>
            <input
              className="input"
              style={{ flex: '1 1 260px', fontFamily: 'ui-monospace, Consolas, monospace' }}
              value={edit.code}
              onChange={(e) => onChange({ ...edit, code: e.target.value })}
              placeholder={i18n.t('k0efcf5ce')}
            />
            <button
              className="btn sm"
              onClick={copyCode}
              disabled={!edit.code.trim()}
              title={i18n.t('k79d3abe9')}
            >
              <IconCopy /> {i18n.t('k79d3abe9')}
            </button>
            <button
              className="btn sm"
              onClick={() => onRetryOms(index)}
              disabled={omsBusy || !canQueryOms}
              title={canQueryOms ? `只重新查询 #${index + 1} 的完整编码、产品名和运营` : '缺少 4-6 位主 SKU，无法查询 OMS'}
            >
              <IconRefresh /> {omsBusy ? '查询中' : '重查产品信息'}
            </button>
            <label className="hint" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <input
                type="checkbox"
                checked={edit.skip}
                onChange={(e) => onChange({ ...edit, skip: e.target.checked })}
              />
              {i18n.t('k8796fd50')}
            </label>
          </div>

          {/* 产品名 / 运营同一行：产品名占满剩余空间，运营只留四五个汉字宽度 */}
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 8, flexWrap: 'nowrap' }}>
            <div style={{ flex: '8 1 0', minWidth: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="hint" style={{ width: 44, flex: '0 0 44px' }}>
                {i18n.t('kc6afa029')}
              </span>
              <input
                className="input"
                style={{ flex: '1 1 auto', minWidth: 0 }}
                value={edit.productName || ''}
                onChange={(e) => onChange({ ...edit, productName: e.target.value })}
                placeholder={i18n.t('kc7b5bb11')}
              />
            </div>
            <div
              style={{
                flex: '2 1 0',
                minWidth: 0,
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '3px 8px 3px 10px',
                borderRadius: 8,
                background: 'color-mix(in srgb, var(--accent) 10%, #fff)',
                border: '1px solid color-mix(in srgb, var(--accent) 38%, var(--border))',
              }}
            >
              <span style={{ flex: '0 0 auto', fontWeight: 700, color: 'var(--accent-2, #c2410c)' }}>
                运营
              </span>
              <input
                className="input"
                style={{
                  flex: '1 1 auto',
                  minWidth: 0,
                  width: '100%',
                  borderColor: 'color-mix(in srgb, var(--accent) 35%, var(--border))',
                  background: '#fff',
                  fontWeight: 600,
                  color: '#9a3412',
                }}
                value={edit.operator || ''}
                onChange={(e) => onChange({ ...edit, operator: e.target.value })}
                placeholder="姓名"
                title={edit.operator ? edit.operator : '未查到运营：生成 Excel 时会再按 SKU 兜底查询'}
              />
            </div>
          </div>
          {!String(edit.productName || '').trim() && (
            <div className="hint" style={{ marginTop: 4, marginLeft: 52, color: 'var(--warn, #d08b2c)' }}>
              产品名为空：Excel 品名会缺失，上传也会跳过名称核对（不挡流程，能补就补）
            </div>
          )}

          {group.candidates.length > 0 && (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8, alignItems: 'center' }}>
              <span className="hint">{i18n.t('kf21434be')}</span>
              {group.candidates.map((c) => (
                <button key={c} className="btn sm" onClick={() => onChange({ ...edit, code: c })}>
                  {c}
                </button>
              ))}
            </div>
          )}

          {otherWarnings.length > 0 && (
            <div style={{ marginTop: 8, color: 'var(--warn, #d08b2c)', fontSize: 12.5, lineHeight: 1.7 }}>
              {otherWarnings.map((w, i) => (
                <div key={`${w.code}-${i}`}>· {w.text}</div>
              ))}
            </div>
          )}

          {showPartial && (
            <div style={{ marginTop: 8, color: 'var(--warn, #d08b2c)', fontSize: 12.5, lineHeight: 1.7 }}>
              · {i18n.t('k5469cfcc')}
            </div>
          )}

          {edit.omsNote && omsState === 'found' && (
            <div className="hint" style={{ marginTop: 8, color: 'var(--text)' }}>
              {edit.omsNote}
            </div>
          )}

          {showChoices && (
            <div
              style={{
                display: 'flex',
                gap: 6,
                flexWrap: 'wrap',
                marginTop: 8,
                alignItems: 'center',
                padding: fullCode ? 0 : '8px 10px',
                borderRadius: 8,
                border: fullCode ? 'none' : '1px solid rgba(249, 115, 22, 0.5)',
                background: fullCode ? 'transparent' : 'rgba(249, 115, 22, 0.08)',
              }}
            >
              <span
                className="hint"
                style={{ fontWeight: fullCode ? undefined : 600, color: fullCode ? undefined : 'var(--text)' }}
              >
                {fullCode ? i18n.t('kf21434be') : i18n.t('kfe15109b', { p0: omsRows.length })}
              </span>
              {omsRows.map((r) => (
                <span key={r.salesSku} style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                  <button
                    className="btn sm"
                    title={r.productName || undefined}
                    onClick={() =>
                      onChange({
                        ...edit,
                        code: r.salesSku,
                        productName: r.productName || edit.productName,
                        operator: r.operator || edit.operator,
                        omsState: 'found',
                      })
                    }
                  >
                    {r.salesSku}
                  </button>
                  {r.id && (
                    <button
                      className="btn sm"
                      style={{ padding: '2px 6px' }}
                      title={i18n.t('k952f0e4e')}
                      onClick={() => openOms()}
                    >
                      <IconArrowUpRight />
                    </button>
                  )}
                </span>
              ))}
              <button className="btn sm" onClick={() => openOms()} title={i18n.t('k52a0f368')}>
                <IconArrowUpRight /> {i18n.t('k52a0f368')}
              </button>
            </div>
          )}

          {showNotFound && (
            <div style={alertStyle}>
              <span>{i18n.t('k17b2784d')}</span>
              <button className="btn sm" onClick={() => openOms()}>
                {i18n.t('k52a0f368')}
              </button>
              <button className="btn sm" onClick={() => onRetryOms(index)} disabled={omsBusy}>
                {omsBusy ? '查询中…' : i18n.t('k132c5cdc')}
              </button>
            </div>
          )}

          {showError && (
            <div style={alertStyle}>
              <span>{edit.omsNote || i18n.t('k8280f081', { p0: '—' })}</span>
              <button className="btn sm" onClick={() => onRetryOms(index)} disabled={omsBusy}>
                {omsBusy ? '查询中…' : i18n.t('k132c5cdc')}
              </button>
              <button className="btn sm" onClick={() => openOms()}>
                {i18n.t('k52a0f368')}
              </button>
            </div>
          )}

          {/* 编号步骤：产品图行直接按点击顺序选前五张（数字角标）；其它步骤：勾选后手动改分组 */}
          <div style={{ display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap' }}>
            {shownFiles.map((f) => {
              const order = numberMode ? numberPicks.indexOf(f) : -1;
              const on = numberMode ? order >= 0 : selectedFiles.includes(f);
              const thumbDir = numberMode && numberFolder ? numberFolder : dir;
              const title = numberMode
                ? order >= 0
                  ? `${f}（第 ${order + 1} 张，点击取消；双击放大）`
                  : `${f}（点击选中，按点击顺序编号；最多 5 张；双击放大）`
                : `${f}${on ? '（已选，点击取消）' : '（点击选中，再在上方选择目标组）'}（双击放大）`;
              return (
                <button
                  key={f}
                  type="button"
                  title={title}
                  aria-pressed={on}
                  onClick={() => (numberMode ? onToggleNumber?.(f) : onToggleFile(f))}
                  onDoubleClick={() => {
                    // 双击会先触发两次 onClick（选中再取消，净效果不变），这里只负责放大
                    setPreviewNonce(Date.now());
                    setZoom(1);
                    setPreviewFile(f);
                    setPreviewDir(thumbDir);
                    setPreview(true);
                  }}
                  style={{
                    position: 'relative',
                    width: 56,
                    height: 56,
                    padding: 0,
                    border: on ? '2px solid var(--accent, #4f8cff)' : '1px solid var(--border)',
                    borderRadius: 6,
                    overflow: 'hidden',
                    cursor: 'pointer',
                    background: 'var(--bg2)',
                  }}
                >
                  <img
                    src={barcodeThumbUrl(thumbDir, f)}
                    alt=""
                    loading="lazy"
                    style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                  />
                  {on && (
                    <span
                      style={{
                        position: 'absolute',
                        top: 2,
                        left: 2,
                        minWidth: numberMode ? 18 : 16,
                        height: numberMode ? 18 : 16,
                        borderRadius: 9,
                        padding: numberMode ? '0 3px' : 0,
                        boxSizing: 'border-box',
                        background: 'var(--accent, #4f8cff)',
                        color: '#fff',
                        fontSize: numberMode ? 11 : 10,
                        fontWeight: 700,
                        lineHeight: 1,
                        display: 'grid',
                        placeItems: 'center',
                      }}
                    >
                      {numberMode ? order + 1 : '✓'}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="hint" style={{ marginTop: 6 }}>
            {numberMode
              ? `已选前五张 ${numberPicks.length}/5，数字角标就是最终编号`
              : i18n.t('k8b4a55fe', { p0: group.files.length })}
            {shownFiles.length > 0 ? ` · ${shownFiles[0]} … ${shownFiles[shownFiles.length - 1]}` : ''}
          </div>

          {group.rawText && (
            <details style={{ marginTop: 8 }}>
              <summary className="hint" style={{ cursor: 'pointer' }}>
                {i18n.t('kb6b95e34')}
              </summary>
              <pre
                style={{
                  whiteSpace: 'pre-wrap',
                  fontSize: 11.5,
                  color: 'var(--muted)',
                  margin: '6px 0 0',
                  maxHeight: 140,
                  overflow: 'auto',
                }}
              >
                {group.rawText}
              </pre>
            </details>
          )}
        </div>
      </div>

      {preview && (
        <div
          className="modal-backdrop"
          style={{ zIndex: 200, cursor: 'zoom-out' }}
          onClick={() => setPreview(false)}
        >
          <div
            style={{ maxWidth: '94vw', maxHeight: '94vh', display: 'flex', flexDirection: 'column', gap: 10 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ overflow: 'auto', maxHeight: '86vh', borderRadius: 10 }}>
              <img
                src={`${barcodeThumbUrl(previewDir || dir, previewFile || group.barcodeFile, 2400)}&v=${previewNonce}`}
                alt=""
                onWheel={(e) => {
                  // 面单上的编码很小，看大图基本都要再放大一级
                  setZoom((z) => Math.min(6, Math.max(1, z * (e.deltaY < 0 ? 1.15 : 0.87))));
                }}
                onDoubleClick={() => setZoom(1)}
                style={{
                  maxWidth: '94vw',
                  maxHeight: '86vh',
                  objectFit: 'contain',
                  borderRadius: 10,
                  background: '#000',
                  transform: `scale(${zoom})`,
                  transformOrigin: 'center center',
                  transition: 'transform .12s ease',
                  cursor: zoom > 1 ? 'grab' : 'zoom-in',
                  display: 'block',
                  margin: '0 auto',
                }}
              />
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span className="hint" style={{ color: '#fff', wordBreak: 'break-all' }}>
                {previewFile || group.barcodeFile}
              </span>
              <span className="hint" style={{ color: '#fff', whiteSpace: 'nowrap' }}>
                滚轮缩放 {Math.round(zoom * 100)}% · 双击还原
              </span>
              <button className="btn sm" style={{ marginLeft: 'auto' }} onClick={() => setPreview(false)}>
                {i18n.t('kb15d9127')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
