import type { ImageDTOShape } from './dto.generated';
import i18n from './i18n';

/**
 * 列表 / 详情返回的素材对象。
 * 字段名由 `scripts/gen-dto-types.mjs` 从 `server/library.js:toDTO` 抽出并守门
 * （`npm run verify` 会双向比对）；这里只负责收窄类型，不再手抄字段名。
 */
export interface ImageItem extends ImageDTOShape {
  id: number;
  title: string;
  source: string;
  keyword: string;
  sourceUrl: string;
  width: number;
  height: number;
  sizeBytes: number;
  mime: string;
  /** 素材类型：image / gif / video / audio / font / pdf / office / model / design / raw（Eagle 式多格式） */
  mediaKind: 'image' | 'gif' | 'video' | 'audio' | 'font' | 'pdf' | 'office' | 'model' | 'design' | 'raw' | 'other';
  /** 音视频时长（秒），0 = 尚未探明 */
  duration: number;
  /** 自定义封面帧（秒） */
  coverTs: number;
  /** 视频首尾裁剪区间（秒）；0 / 未提供表示未设置 */
  trimStart?: number;
  trimEnd?: number;
  /** 内容指纹（MD5），完全重复检测用 */
  md5: string;
  /** 图片堆叠：0 = 未堆叠；否则是组主 id（组主自己的 stackId = 自己的 id） */
  stackId?: number;
  /** 组内张数（含组主；仅列表 DTO 带） */
  stackCount?: number;
  /** 是否本组的组主 */
  stackPrimary?: boolean;
  /** 使用统计：复制 / 导出次数 + 最近一次使用时间 */
  copyCount?: number;
  exportCount?: number;
  lastUsedAt?: string;
  favorite: boolean;
  /** 是否看过（进入大图预览即标记） */
  viewed: boolean;
  viewCount: number;
  viewedAt: string;
  /** 星级 0-5（0 = 未评分） */
  rating: number;
  /** 收件箱：还没整理过的新素材 */
  inbox?: boolean;
  /** 颜色旗标：red/orange/yellow/green/blue/purple/gray；空串 = 未标记 */
  colorLabel?: string;
  /** 自己的备注 */
  note: string;
  /** 主色 #rrggbb；色系为多值：逗号分隔的 0-11（例 "2,5,7"），空串表示接近黑白灰 */
  dominant: string;
  hue: string;
  /** 调色板：MMCQ 提取的至多 8 个代表色及各自像素占比 h=色值 p=占比0..1 */
  palette?: { h: string; p: number }[];
  /** 颜色搜索命中的代表色与 OKLab 感知距离（仅搜索结果带） */
  matchHex?: string;
  dist?: number;
  tags: string[];
  /**
   * 继承来的标签（来自所属文件夹的 tags，只读，不写库）。
   * 与 tags 分开存，用户才分得清「这是我打的」还是「文件夹带过来的」。
   */
  inheritedTags?: string[];
  createdAt: string;
  /** 拍摄时间（EXIF；缺失时导入期按文件 mtime 兜底）。时间线视图按它排序 */
  takenAt?: string;
  /** 非破坏性编辑：已记录但尚未写回原图的操作条数（0/未传 = 无） */
  editOps?: number;
  orientation: 'portrait' | 'landscape' | 'square';
  bucket: 'sd' | 'fhd' | '2k' | '4k';
  thumbUrl: string;
  /** 灯箱预览图（长边 1920）：带版本号，可长缓存 */
  previewUrl?: string;
  url: string;
  downloadUrl: string;
  /** 本地磁盘绝对路径（桌面端可直接打开） */
  path: string;
  /** AI 知识库打分 0-100 */
  score: number;
  scoreReason: string;
  /** 组内画质分 0-100（清晰度×分辨率，CLIP 相似分组返回时带） */
  quality?: number;
  /** 与查询图的 CLIP 余弦相似度（按图找相似时带） */
  cos?: number;
  /** 是否被「画质增强」放大过（依据文件名里的原始分辨率判断） */
  enhanced?: boolean;
  originalWidth?: number;
  originalHeight?: number;
  enhanceScale?: number;
}

export interface AiConfig {
  enabled: boolean;
  provider: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  visionModel: string;
}

export interface AiStatus {
  enabled: boolean;
  provider: string;
  baseUrl: string;
  model: string;
  visionModel: string;
  hasKey: boolean;
  ready: boolean;
}

/** 模型套件里一家供应商（密钥只回掩码） */
export interface AiProviderInfo {
  id: string;
  label: string;
  provider: string;
  baseUrl: string;
  model: string;
  visionModel?: string;
  hasKey: boolean;
  keyMask?: string;
  active?: boolean;
}

export interface AiPreset {
  label: string;
  baseUrl: string;
  models: string[];
  visionModels: string[];
  docs: string;
  keyHint: string;
}

export interface TrashItem {
  id: number;
  imageId: number;
  title: string;
  originPath: string;
  trashPath: string;
  source: string;
  keyword: string;
  width: number;
  height: number;
  sizeBytes: number;
  reason: string;
  deletedAt: string;
}

export interface KbRule {
  id: number;
  type: string;
  value: string;
  label: string;
  weight: number;
  hits: number;
  origin: string;
  enabled: number;
  created_at: string;
  updated_at: string;
  /** true = 这条规则当前打不中任何图（ai_term 规则遇库里没有 AI 描述数据） */
  dormant?: boolean;
}

export interface FeedbackItem {
  id: number;
  imageId: number;
  createdAt: string;
  reasons: string[];
  note: string;
  aiAnalysis: string;
  snapshot: {
    width?: number;
    height?: number;
    source?: string;
    keyword?: string;
    path?: string;
    aspect?: number;
    longEdge?: number;
    phash?: string;
  };
}

export interface KbStats {
  feedbackCount: number;
  ruleCount: number;
  enabledRuleCount: number;
  lowScoreCount: number;
  avgScore: number;
  byReason: { key: string; label: string; count: number }[];
}

export interface SystemInfo {
  platform: string;
  desktop: boolean;
  storageDir: string;
  hasBuild: boolean;
}

/* -------------------- 大模型功能的硬件门槛（/api/hardware） -------------------- */

export interface HardwareCheck {
  id: string;
  label: string;
  /** 最低要求（人话，如「≥ 4.0 GB（建议 8.0 GB）」） */
  need: string;
  /** 本机实际（人话） */
  have: string;
  ok: boolean;
  /** 不满足时是否直接不能跑（否则只是警告，允许用户试一把） */
  hard: boolean;
  note: string;
}

export interface HardwareFeature {
  id: string;
  label: string;
  engine: string;
  models: string;
  min: { ramMB?: number; cores?: number; vramMB?: number; platform?: string; arch?: string };
  recommend: { ramMB?: number; cores?: number; vramMB?: number };
  /** 门槛从哪来的（官方说明 / 我们的估算口径），界面要照实展示 */
  basis: string[];
  checks: HardwareCheck[];
  level: 'ok' | 'warn' | 'blocked';
  ok: boolean;
  /** 性能不足时是否还给「仍然继续」 */
  canProceedAnyway: boolean;
  reason: string;
}

export interface HardwareInfo {
  cpu: { model: string; cores: number; speedMHz: number; arch: string; platform: string; release: string };
  ram: { totalMB: number; freeMB: number };
  gpu: {
    devices: { name: string; vramMB: number | null; driver: string; kind: 'real' | 'basic' | 'virtual' }[];
    /** capable 为 null = 读不到/没自检，不等于不能跑 */
    vulkan: { capable: boolean | null; reason: string };
    selfTest: { usable: boolean | null; gpu: string | null; error: string } | null;
  };
  /** ONNX 推理实际挂在哪个后端上；backend 为 null = 还没跑过模型 */
  ort?: {
    platform: string;
    arch: string;
    backend: 'directml' | 'cuda' | 'cpu' | null;
    gpuUsable: boolean;
    candidate: boolean;
    disabledForSession: boolean;
    /** 最近一次「为什么用 CPU / 显卡」的决策（还没跑过模型时为 null） */
    plan?: { device: 'cpu' | 'auto'; code: string; reason: string; form: string; label: string; at: string } | null;
    note: string;
  };
  probedAt: string;
}

export interface HardwareReport {
  ok: boolean;
  hardware: HardwareInfo;
  features: HardwareFeature[];
}

export interface Stats {
  /** 当前资源库身份：多库各存各的 DB，图片记录本身不带库字段，只能由服务端告知 */
  library?: { id: string; name: string; path: string } | null;
  total: number;
  favorite: number;
  totalSize: number;
  bySource: { source: string; count: number }[];
  byBucket: { bucket: string; count: number }[];
  byOrientation: { orientation: string; count: number }[];
  trend: { date: string; count: number }[];
  topTags: { tag: string; count: number }[];
  recent: ImageItem[];
  largest: ImageItem[];
}

export interface Filters {
  q: string;
  source: string[];
  favorite: 'all' | 'yes' | 'no';
  orientation: 'all' | 'portrait' | 'landscape' | 'square';
  bucket: string[];
  tag: string;
  sort: string;
  /** 已看 / 未看过（进入大图预览即算已看） */
  seen: 'all' | 'unseen' | 'seen';
  /** 星级下限（0 = 不限） */
  minRating: number;
  /** 色系筛选：逗号分隔的 hue（0-11）或 gray（粗筛；启用精确颜色时会被清空） */
  hue: string;
  /** 精确颜色筛选 #rrggbb（Eagle 式色盘）；空串 = 未启用 */
  colorHex: string;
  /** 颜色宽容度 0-160（后端 tol，越大越宽松；UI 显示的准确度 = 160 - 该值） */
  colorTol: number;
  /** 素材类型：all / image / video / gif / audio / font / pdf / office / model */
  kind?: string;
  /** 待整理入口：inbox 收件箱 / noFolder 未分类 / noTags 无标签 / noRating 未评分 */
  pending?: '' | 'inbox' | 'noFolder' | 'noTags' | 'noRating';
  /** 颜色旗标筛选：逗号分隔 red/orange/... */
  colorLabel?: string;
}

/** 标签树节点：Eagle 式「分组 + 颜色 + 父子层级」 */
export interface TagNode {
  tag: string;
  count: number;
  group: string;
  color: string;
  parent: string;
  sortOrder: number;
}

/** 标注元素（坐标一律是相对原图的比例 0~1） */
export interface AnnotationItem {
  id: string;
  kind: 'rect' | 'arrow' | 'text' | 'mosaic' | 'brush' | 'highlight' | 'pen';
  color: string;
  size: number;
  text?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  to?: { x: number; y: number };
  points?: [number, number][];
}

export interface ImageComment {
  id: number;
  body: string;
  author: string;
  createdAt: string;
}

/** 完全重复（MD5 一致）分组 */
export interface DupeGroup {
  md5: string;
  size: number;
  count: number;
  items: Array<{
    id: number;
    title: string;
    url: string;
    thumbUrl: string;
    width: number;
    height: number;
    sizeBytes: number;
    source: string;
    createdAt: string;
    absPath: string;
    mediaKind: string;
  }>;
}

/** 资源库（多资源库） */
export interface Library {
  id: number;
  name: string;
  path: string;
  root_path: string;
  thumb_dir: string;
  created_at: string;
  last_opened: string;
  is_active: number;
  /** 是否可删除（默认库不可删） */
  deletable?: boolean;
  /** 是否设了密码（哈希留在服务端，这里只知道有没有） */
  hasPassword?: boolean;
  /** 设了密码且本次会话还没解锁 */
  locked?: boolean;
}

/**
 * 切库结果。失败时不能只给一句文案：
 * `needsPassword` 为真说明服务端拒绝了「没带密码的切库」（code=library_locked），
 * 调用方应该弹密码框；其它失败才是该直接 toast 的错误。
 */
export type SwitchLibraryResult =
  | { ok: true }
  | { ok: false; message: string; needsPassword: boolean };

/** 文件夹树节点（后端扁平返回，前端按 parent_id 组装） */
export interface FolderNode {
  id: number;
  name: string;
  parent_id: number | null;
  path: string;
  anchor_path: string;
  /** 直接挂在该夹的图片数 */
  count: number;
  /** 含全部子孙夹的聚合图片数（Eagle 式树上的数字） */
  total: number;
  /** 封面：手动指定优先，未指定时后端自动取夹内最新一张 */
  cover?: { imageId: number; manual: boolean; thumbUrl: string; kind: string } | null;
  /** 文件夹标签（逗号分隔）：夹内素材在搜索时自动继承这些标签 */
  tags?: string;
  /** 文件夹图标 / emoji（空 = 自动用封面或默认图标） */
  icon?: string;
  /** 文件夹主题色 #rrggbb（空 = 跟随主题） */
  color?: string;
  /** 同一父级内的手动排序值（拖动排序写入） */
  sort_order?: number;
  /** 隐私空间：是否设置了密码锁 */
  locked?: boolean;
  /** 本次会话是否已解锁（重启后回到锁定态） */
  unlocked?: boolean;
}

/** 保存的筛选器：一整套筛选条件（含文件夹），侧栏一键回到同一视图 */
export interface SavedFilter {
  id: number;
  name: string;
  query: Partial<Filters> & { folderId?: number | null };
  icon: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

/** 素材笔记：ts > 0 = 钉在音视频的某个时间点（秒） */
export interface ImageNote {
  id: number;
  body: string;
  ts: number;
  createdAt: string;
}

export interface SimilarGroup {
  key: string;
  /** 系统推荐保留的那张（组内画质最佳） */
  recommendId: number;
  count: number;
  items: ImageItem[];
  /** CLIP 分组的双档标记：exact=完全重复（可放心清理） / series=系列照（默认不删） */
  tier?: 'exact' | 'series';
  /** 组内最高余弦（CLIP 分组返回） */
  maxCos?: number;
}

export interface SimilarGroups {
  threshold: number;
  count: number;
  groups: SimilarGroup[];
}

export interface Playlist {
  id: number;
  name: string;
  description: string;
  count: number;
  created_at: string;
  updated_at: string;
}

export interface NetworkConfig {
  mode: string;
  host: string;
  port: number;
  username: string;
  password: string;
  bypass?: string;
  applied?: boolean;
  modes?: { key: string; label: string }[];
}

/** 局域网投送状态（/api/lan/status） */
export interface LanStatus {
  ok: boolean;
  enabled: boolean;
  /** 独立投送端口；0 = 未开启 */
  port: number;
  /** 本机所有可用局域网 IPv4，二维码可指定其中一个 */
  ips: string[];
  /** 手机可访问的 URL（含投送令牌） */
  urls: string[];
  qrText: string;
  token: string;
  note: string;
}

/** 桌面端连通性自检：逐个本机局域网 IP 试探自己的投送端口 */
export interface LanSelfCheck {
  ok: boolean;
  port: number;
  results: { ip: string; ok: boolean; status?: number; error?: string }[];
}

/** 只读分享链接：只能浏览 / 搜索，不能上传；令牌只存服务端内存，重启失效 */
export interface LanShare {
  token: string;
  /** ISO 时间 */
  expiresAt: string;
  /** ISO 时间 */
  createdAt: string;
  urls: string[];
  /** 仅创建响应带：有效分钟数 */
  minutes?: number;
  /** 可见范围：整库 / 指定素材 / 单个文件夹 */
  scope?: 'library' | 'selection' | 'folder';
  ids?: number[];
  folderId?: number;
  title?: string;
  /** 是否设了访问密码（密码本体永不下发） */
  hasPassword?: boolean;
  /** 是否允许手机端保存原图；默认 true */
  allowDownload?: boolean;
}

/** 创建只读分享链接的参数 */
export interface LanShareInput {
  minutes?: number;
  scope?: 'library' | 'selection' | 'folder';
  ids?: number[];
  folderId?: number;
  title?: string;
  /** 访问密码：4~64 位；留空表示不设密码 */
  password?: string;
  /** 是否允许下载原图，默认 true */
  allowDownload?: boolean;
}

/** 已安装的插件（/api/plugins 下发；宿主不回传 entry / 绝对路径细节） */
export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  permissions: string[];
  actions: string[];
  builtin: boolean;
  /** 停用后不再参与批量动作，执行会被明确拒绝（不需要卸载） */
  enabled?: boolean;
}

export interface PluginRunResult {
  ok: boolean;
  plugin: string;
  action: string;
  logs: string[];
  patch: Record<string, unknown>;
  applied: string[];
  result: unknown;
  /** 插件想写库但没声明 image:write 时为 true */
  denied?: boolean;
}

/** 需要专业版的一项能力（与 server/lib/license-core.js 的 PRO_FEATURES 对应） */
export interface LicenseFeature {
  key: string;
  label: string;
}

/** 设置 → 授权的状态（/api/license 下发） */
export interface LicenseStatus {
  product: string;
  /** free = 未激活；pro = 已激活 */
  edition: string;
  licensed: boolean;
  /** 本机是否真的有验签通过的授权文件（区别于 devPro 临时授权） */
  licensedByKey?: boolean;
  /** 客户端验签器健康检查是否通过；false 时按免费版运行 */
  verifierHealthy?: boolean;
  /** 本机旧版机器码（v1，仅用于校验已售旧授权） */
  machineCode: string;
  /** 本机新版设备码（v2，TK2-...）：购买 / 签发时发给作者 */
  deviceCode?: string;
  deviceCodeVersion?: number;
  /** 授权绑定的手机号；远程停用按这个手机号匹配 */
  phone?: string;
  /** 兼容旧字段：与 phone 相同 */
  account?: string;
  /** 手机号/设备已被远程停用 */
  revoked?: boolean;
  /** 连不上停用清单 / 验签失败：按免费版运行，但不禁用软件 */
  checkFailed?: boolean;
  /** 只有明确被远程停用才为真：数据接口整体锁定 */
  blocked?: boolean;
  revokeRequired?: boolean;
  revokeUrl?: string;
  /** 开发环境（源码运行 / 未打包）默认拥有专业版能力 */
  devPro?: boolean;
  /** 新设备 7 天试用中（能力与专业版一致） */
  trial?: boolean;
  /** 试用剩余天数 */
  trialDaysLeft?: number;
  /** 试用结束时间（ISO） */
  trialEndsAt?: string;
  /** 7 天试用已结束且未激活 */
  trialExpired?: boolean;
  revokedAt?: string;
  revokeCheckedAt?: string;
  revokeError?: string;
  issuedAt?: string;
  /** 到期日期（YYYY-MM-DD）；null = 永久 */
  expires?: string | null;
  daysLeft?: number | null;
  /** 签发备注（通常是购买邮箱） */
  note?: string;
  /** 未授权 / 校验失败原因 */
  reason?: string;
  /** OMS 会话：授权手机号对应的账号是否已登录（未登录 / 过期时 Pro 关闭） */
  omsLoggedIn?: boolean;
  omsUsername?: string;
  omsExpiresAt?: number;
  omsError?: string;
  /** OMS 账号与授权手机号是否一致 */
  omsBound?: boolean;
  /** 购买页地址（构建时注入，可为空） */
  buyUrl?: string;
  features: LicenseFeature[];
}

export interface Settings {
  minResolution: number;
  minFileSize: number;
  phashThreshold: number;
  /** 导入时目录遍历深度上限（层），默认 4 */
  importMaxDepth: number;
  /** 导入命名模板；空 = 内置默认文件名 */
  importNameTemplate?: string;
  /** 本地扫描导入是否复制一份并按模板命名（默认 false，原文件不动） */
  importNameTemplateForLocal?: boolean;
  /** 调色台历史记录保留步数（默认 100，1~500） */
  historySteps: number;
  /** 关窗行为（桌面端）：true = 收到托盘继续后台跑，false = 关窗即退出 */
  closeToTray?: boolean;
  /** 局域网 / 手机扫码投送（跨库共享，默认关闭） */
  lanAccess?: boolean;
  maxFileSize: number;
  concurrency: number;
  /** 服务端已保存 AI API Key（同上不回传明文） */
  hasAiApiKey?: boolean;
  /** 保存指令：显式清除 AI API Key */
  aiApiKeyClear?: boolean;
  storageDir: string;
  /** 文件夹监控：递归监听素材文件夹，新文件自动入库（默认开） */
  watchEnabled?: boolean;
  /** 收件箱：上传 / 粘贴 / 手机投送的新素材先标记为待整理（默认开） */
  inboxOnCapture?: boolean;
  /** 是否已完成首次引导（首次启动选择图片文件夹） */
  onboarded?: boolean;
  /** 是否已看过教程（跳过也算），设置页可重新播放 */
  tourDone?: boolean;
  deletePolicy: 'trash' | 'permanent' | 'unlink';
  /** 非破坏性编辑：裁切/旋转/调色只记操作链，原图字节不动（默认关） */
  nonDestructiveEdit?: boolean;
  scoreThreshold: number;
  /** 全局快捷键（打开窗口 / 截图） */
  globalShortcuts: boolean;
  ai: AiConfig;
  enhance: EnhanceConfig;
  theme: 'dark' | 'light';
  /** 开机自动启动（桌面端） */
  autoLaunch?: boolean;
  /** 启动时自动检查更新（桌面安装版）；关掉后只能手动检查 */
  autoUpdateCheck?: boolean;
  /** 检查更新用的 GitHub 仓库（owner/repo，空则用内置默认） */
  updateRepo?: string;
  /**
   * 热更生效时机：next = 下次启动 / now = 下载完立刻生效 / manual = 只手动下载。
   * 热更只替换 web 与 server 的 JS，不动安装包本身。
   */
  hotfixApply?: 'next' | 'now' | 'manual';
}

export interface EnhanceConfig {
  standard: string;
  customWidth: number;
  customHeight: number;
  model: string;
  remoteServices: EnhanceRemoteService[];
}

export interface EnhanceRemoteService {
  id: string;
  name: string;
  uploadUrl: string;
  method?: string;
  fileField?: string;
  params?: { key: string; value: string }[];
  /** 请求体方式：multipart 表单（默认）或二进制直传（如 Hugging Face） */
  bodyMode?: 'multipart' | 'binary';
  /** 自定义请求头，如 DeepAI 的 api-key、Replicate 的 Authorization: Token xxx */
  headers?: { key: string; value: string }[];
  resultType?: 'direct' | 'json';
  resultUrlPath?: string;
  apiKey?: string;
}

export interface EnhanceStandard {
  key: string;
  label: string;
  /** 自定义档为 0：实际宽高取设置里的 customWidth/customHeight */
  width?: number;
  height?: number;
}

export interface EnhanceModel {
  id: string;
  label: string;
  desc: string;
  /** resample = 插值放大（不合成细节）；onnx-sr = 内置 AI 超分；auto = 先识别图片类型再选算法；ai = 外部运行库超分 */
  engine?: 'resample' | 'onnx-sr' | 'auto' | 'ai';
  engineLabel?: string;
}

export interface EnhanceCandidates {
  standard: string;
  count: number;
  items: ImageItem[];
}

export interface EnhanceAiModel {
  id: string;
  name: string;
  label: string;
  desc: string;
  available?: boolean;
}

export interface AiUpscaleStatus {
  installed: boolean;
  downloading: boolean;
  progress: number;
  message: string;
  /** 安装/下载失败原因（与 error 分开：error 是自检/显卡错误） */
  installError?: string;
  gpu: string | null;
  usable: boolean | null;
  error: string;
  models: EnhanceAiModel[];
  /** 社区模型（ESRGAN 架构，需单独安装） */
  community?: { id: string; name: string; label: string; desc: string; scale: number; installed: boolean }[];
  /** Real-CUGAN：带降噪档位，用于两级增强的前置降噪 */
  cugan?: { installed: boolean; usable: boolean | null; error: string; models: string[] };
}

/** 下载中心：一条模型（后端 model-registry 聚合后的形状） */
export interface ModelItem {
  id: string;
  group: 'upscale' | 'semantic';
  name: string;
  desc: string;
  /** 已安装时为磁盘实际体积，未装时为 0 */
  size: number;
  /** 官方文件体积（预计） */
  sizeHint: number;
  source: string;
  license: string;
  required: boolean;
  pinned: boolean;
  note?: string;
  installed: boolean;
  removable: boolean;
  verified: boolean;
  updateAvailable: boolean;
  path: string;
  state: 'idle' | 'downloading' | 'installing' | 'installed' | 'error';
  /** -1 = 总量未知，不画百分比 */
  progress: number;
  message: string;
  error: string;
}

export interface ModelGroupStat {
  id: string;
  label: string;
  hint: string;
  total: number;
  installed: number;
  bytes: number;
  updates: number;
}

export interface ModelsPayload {
  ok: boolean;
  items: ModelItem[];
  groups: ModelGroupStat[];
  summary: {
    total: number;
    installed: number;
    bytes: number;
    removableBytes: number;
    updates: number;
    active: number;
    activeId: string;
    groups: ModelGroupStat[];
  };
}

/** 运行环境检测：一项可安装的系统级组件（如 VC++ Runtime） */
export interface RuntimeComponent {
  id: string;
  label: string;
  desc: string;
  critical: boolean;
  installed: boolean;
  installerUrl: string;
  installerName: string;
  sizeHint: number;
  localPath?: string;
}

/** 运行环境检测：一项原生模块探针（onnxruntime / sharp） */
export interface RuntimeProbe {
  id: string;
  label: string;
  desc: string;
  ok: boolean;
  version?: string;
  error?: string;
}

export interface EnhanceJobStatus {
  running: boolean;
  cancelled: boolean;
  total: number;
  done: number;
  skipped: number;
  failed: number;
  model: string;
  standard: string;
  currentId: number | null;
  currentTitle: string;
  currentProgress: number;
  /** true = 当前这张图拿不到中间进度（如 Swin2SR 推理阶段），别显示百分比 */
  currentIndeterminate?: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  lastError: string;
  failures: { id: number; ok: boolean; error?: string }[];
}

/** 曲线控制点：[x, y]，取值 0..255（x 升序，首末点固定 0,0 / 255,255） */
export type CurvePoint = [number, number];

/** 曲线通道：rgb = 主通道（合成后作用于三原色），r/g/b = 单原色通道（PS 曲线面板同构） */
export type CurveChannel = 'rgb' | 'r' | 'g' | 'b';

/** 四通道曲线；空数组 = 恒等（不调整） */
export interface CurveSet {
  rgb: CurvePoint[];
  r: CurvePoint[];
  g: CurvePoint[];
  b: CurvePoint[];
}

export const CURVES_DEFAULTS: CurveSet = { rgb: [], r: [], g: [], b: [] };

/** 通道显示顺序与名称（与 PS 曲线的「RGB / 红 / 绿 / 蓝」一致） */
export const CURVE_CHANNELS: { key: CurveChannel; label: string; color: string }[] = [
  { key: 'rgb', label: 'RGB', color: '#e6e8f2' },
  { key: 'r', label: i18n.t('kd088e652'), color: '#ff6b6b' },
  { key: 'g', label: i18n.t('k806c4388'), color: '#4ade80' },
  { key: 'b', label: i18n.t('k2fc8da52'), color: '#60a5fa' },
];

/**
 * PS / Camera Raw 色彩混合器的通道：全图 + 八个色带。
 * 和 PS 一致：红、橙、黄、绿、浅绿（青）、蓝、紫、洋红。
 */
export type HueBandKey =
  | 'master'
  | 'red'
  | 'orange'
  | 'yellow'
  | 'green'
  | 'aqua'
  | 'blue'
  | 'purple'
  | 'magenta';

/** 单个通道的三项：色相角偏移（度，-180..180）、饱和度（-100..100）、明度（-100..100） */
export interface HueBand {
  h: number;
  s: number;
  l: number;
}

/** PS「色相/饱和度」全量参数（7 通道 + 着色） */
export interface HueSatParams {
  bands: Record<HueBandKey, HueBand>;
  /** 着色：把整幅图归到单一色相（PS 里勾选后通道锁死为全图） */
  colorize: boolean;
  /** 着色目标色相 0..360 */
  colorizeHue: number;
  /** 着色饱和度 0..100 */
  colorizeSat: number;
  /** 着色明度 -100..100 */
  colorizeLight: number;
}

export const HUE_BANDS: { key: HueBandKey; label: string; color: string }[] = [
  { key: 'master', label: i18n.t('kef02e280'), color: '#e6e8f2' },
  { key: 'red', label: i18n.t('k52636511'), color: '#ff4d4d' },
  { key: 'orange', label: i18n.t('kd9bbeb44'), color: '#ff9f1a' },
  { key: 'yellow', label: i18n.t('kddb86dd3'), color: '#ffd93d' },
  { key: 'green', label: i18n.t('kb2c712c7'), color: '#4ade80' },
  { key: 'aqua', label: i18n.t('k54a92697'), color: '#38d6e0' },
  { key: 'blue', label: i18n.t('k9c9aabab'), color: '#5b9dff' },
  { key: 'purple', label: i18n.t('ke1e14bd3'), color: '#a78bfa' },
  { key: 'magenta', label: i18n.t('k3f6e447f'), color: '#e879f9' },
];

const zeroBand = (): HueBand => ({ h: 0, s: 0, l: 0 });

export const HUE_SAT_DEFAULTS: HueSatParams = {
  bands: {
    master: zeroBand(),
    red: zeroBand(),
    orange: zeroBand(),
    yellow: zeroBand(),
    green: zeroBand(),
    aqua: zeroBand(),
    blue: zeroBand(),
    purple: zeroBand(),
    magenta: zeroBand(),
  },
  colorize: false,
  colorizeHue: 210,
  colorizeSat: 25,
  colorizeLight: 0,
};

/** 色相/饱和度是否全默认（批量/保存按钮判断） */
export function isHueSatDefault(hs: HueSatParams | undefined): boolean {
  if (!hs) return true;
  if (hs.colorize) return false;
  return Object.values(hs.bands).every((b) => !b || (!b.h && !b.s && !b.l));
}

/* ============ Camera Raw「混色器」：8 个色带 × 色相/饱和度/明亮度 ============ */

/** 混色器色带（Camera Raw 的 8 个颜色范围，按色相环顺序） */
export type MixBandKey = 'red' | 'orange' | 'yellow' | 'green' | 'aqua' | 'blue' | 'purple' | 'magenta';

/** 单个色带的三项，均为 -100..100 */
export interface MixBand {
  h: number;
  s: number;
  l: number;
}

export interface ColorMixerParams {
  bands: Record<MixBandKey, MixBand>;
}

/** center = 该色带在色相环上的中心角（度），权重按到中心的角距离衰减 */
export const MIX_BANDS: { key: MixBandKey; label: string; color: string; center: number }[] = [
  { key: 'red', label: i18n.t('k52636511'), color: '#ff4d4d', center: 0 },
  { key: 'orange', label: i18n.t('kd9bbeb44'), color: '#ff9a3c', center: 30 },
  { key: 'yellow', label: i18n.t('kddb86dd3'), color: '#ffd93d', center: 60 },
  { key: 'green', label: i18n.t('kb2c712c7'), color: '#4ade80', center: 120 },
  { key: 'aqua', label: i18n.t('k54a92697'), color: '#38d6e0', center: 180 },
  { key: 'blue', label: i18n.t('k9c9aabab'), color: '#5b9dff', center: 240 },
  { key: 'purple', label: i18n.t('ke1e14bd3'), color: '#a78bfa', center: 280 },
  { key: 'magenta', label: i18n.t('k3f6e447f'), color: '#e879f9', center: 320 },
];

const zeroMix = (): MixBand => ({ h: 0, s: 0, l: 0 });

export function makeColorMixer(): ColorMixerParams {
  return {
    bands: {
      red: zeroMix(),
      orange: zeroMix(),
      yellow: zeroMix(),
      green: zeroMix(),
      aqua: zeroMix(),
      blue: zeroMix(),
      purple: zeroMix(),
      magenta: zeroMix(),
    },
  };
}

export const COLOR_MIXER_DEFAULTS: ColorMixerParams = makeColorMixer();

/** 混色器是否全默认 */
export function isColorMixerDefault(m: ColorMixerParams | undefined): boolean {
  if (!m) return true;
  return MIX_BANDS.every(({ key }) => {
    const b = m.bands?.[key];
    return !b || (!b.h && !b.s && !b.l);
  });
}

/** 混色器页签（PS 里是「色相 / 饱和度 / 明亮度」三个页签） */
export type MixTab = 'hue' | 'sat' | 'lum';

export const MIX_TABS: { key: MixTab; label: string }[] = [
  { key: 'hue', label: i18n.t('k8b232299') },
  { key: 'sat', label: i18n.t('kbd05021d') },
  { key: 'lum', label: i18n.t('kfe5c47b2') },
];

/* ============ Camera Raw「颜色分级」：阴影/中间调/高光/全局 ============ */

export type GradeZoneKey = 'shadows' | 'midtones' | 'highlights' | 'global';

/** 单个区域：色相 0..360、饱和度 0..100、明度 -100..100 */
export interface GradeZone {
  hue: number;
  sat: number;
  lum: number;
}

export interface ColorGradeParams {
  zones: Record<GradeZoneKey, GradeZone>;
  /** 混合 0..100：三个亮度区域之间的过渡柔度 */
  blending: number;
  /** 平衡 -100..100：把区域分界往暗（负）/往亮（正）推 */
  balance: number;
}

export const GRADE_ZONES: { key: GradeZoneKey; label: string; color: string }[] = [
  { key: 'shadows', label: i18n.t('k803205e3'), color: '#7aa2ff' },
  { key: 'midtones', label: i18n.t('k74e40cd9'), color: '#9aa4bd' },
  { key: 'highlights', label: i18n.t('k57b026b7'), color: '#ffd98a' },
  { key: 'global', label: i18n.t('k2be75b10'), color: '#e6e8f2' },
];

const zeroZone = (): GradeZone => ({ hue: 0, sat: 0, lum: 0 });

export function makeColorGrade(): ColorGradeParams {
  return {
    zones: { shadows: zeroZone(), midtones: zeroZone(), highlights: zeroZone(), global: zeroZone() },
    blending: 50,
    balance: 0,
  };
}

export const COLOR_GRADE_DEFAULTS: ColorGradeParams = makeColorGrade();

/** 颜色分级是否全默认（色相单独不为 0 不算：饱和度 0 时染色不生效） */
export function isColorGradeDefault(g: ColorGradeParams | undefined): boolean {
  if (!g) return true;
  return GRADE_ZONES.every(({ key }) => {
    const z = g.zones?.[key];
    return !z || (!z.sat && !z.lum);
  });
}

/** Camera Raw 调色参数（全部 0 = 原图；范围 -100..100，sharpen/clarity 0..100） */
export interface AdjustParams {
  /** 色温：负冷正暖（吸管取样后会自动换算到这里） */
  temperature: number;
  /** 色调：负绿正品红 */
  tint: number;
  exposure: number;
  contrast: number;
  /** 高光：正提亮高光、负压暗 */
  highlights: number;
  /** 阴影：正提亮暗部、负压暗 */
  shadows: number;
  /** 白色：正提高白点（更通透） */
  whites: number;
  /** 黑色：正抬高黑点（更灰） */
  blacks: number;
  saturation: number;
  /** 自然饱和度：只提低饱和处，避免肤色/高饱和区过艳 */
  vibrance: number;
  /** 色相旋转：-100..100 → ±45° */
  hue: number;
  /** PS 色相/饱和度：7 个通道 + 着色 */
  hueSat: HueSatParams;
  /** Camera Raw 混色器：8 色带 × 色相/饱和度/明亮度 */
  colorMixer: ColorMixerParams;
  /** Camera Raw 颜色分级：阴影/中间调/高光/全局 + 混合/平衡 */
  colorGrade: ColorGradeParams;
  /** 清晰度：中间调局部对比 */
  clarity: number;
  sharpen: number;
  /** 曲线：主通道 + 三原色通道 */
  curves: CurveSet;
}

export const ADJUST_DEFAULTS: AdjustParams = {
  temperature: 0,
  tint: 0,
  exposure: 0,
  contrast: 0,
  highlights: 0,
  shadows: 0,
  whites: 0,
  blacks: 0,
  saturation: 0,
  vibrance: 0,
  hue: 0,
  hueSat: HUE_SAT_DEFAULTS,
  colorMixer: COLOR_MIXER_DEFAULTS,
  colorGrade: COLOR_GRADE_DEFAULTS,
  clarity: 0,
  sharpen: 0,
  curves: { rgb: [], r: [], g: [], b: [] },
};

/** 恒等曲线（用于判断"是否调整过"） */
export function isCurveIdentity(curve: CurvePoint[] | undefined): boolean {
  if (!curve || curve.length < 2) return true;
  return curve.every(([x, y]) => Math.abs(x - y) <= 1);
}

/** 任意通道是否画过曲线 */
export function hasAnyCurve(curves: CurveSet | undefined): boolean {
  if (!curves) return false;
  return (Object.keys(CURVES_DEFAULTS) as CurveChannel[]).some((k) => !isCurveIdentity(curves[k]));
}

/** 参数是否全为默认值（批量/保存按钮的禁用判断） */
export function isAdjustDefault(p: AdjustParams | null | undefined): boolean {
  /*
   * 调用方经常直接读 map[key]（例如批量白平衡里「这个文件夹还没调过」），
   * 此时拿到的是 undefined。缺省 = 全默认，直接返回 true；
   * 在这里解构 undefined 会让整个批量白平衡一打开就崩。
   */
  if (!p) return true;
  const { curves, hueSat, colorMixer, colorGrade, ...rest } = p;
  return (
    Object.values(rest).every((v) => Math.abs(v) < 0.5) &&
    !hasAnyCurve(curves) &&
    isHueSatDefault(hueSat) &&
    isColorMixerDefault(colorMixer) &&
    isColorGradeDefault(colorGrade)
  );
}

/** 编辑结果的保存方式：overwrite = 覆盖原图；copy = 另存副本（targetDir 留空则落在原图旁边），UI 默认 copy */
export interface EditSaveOptions {
  saveMode?: 'overwrite' | 'copy';
  targetDir?: string;
  addToLibrary?: boolean;
}

/** 非破坏编辑链的一步（服务端 /api/images/:id/edits） */
export interface EditOp {
  id: number;
  kind: 'crop' | 'rotate' | 'adjust';
  params: {
    rect?: { x: number; y: number; w: number; h: number };
    dir?: 'cw' | 'ccw';
    ratio?: string;
    outWidth?: number;
    outHeight?: number;
    [key: string]: unknown;
  };
  createdAt: string;
}

/** 非破坏编辑链概况：ops 只在打开面板时取，列表只带 editOps 条数 */
export interface EditOpsInfo {
  ok: boolean;
  /** 设置里当前是否开着非破坏模式 */
  enabled: boolean;
  ops: EditOp[];
  summary: string;
  /** 套用操作链后的成品尺寸 */
  width: number;
  height: number;
  editOps: number;
  ver: number;
}

/** 单张编辑返回：item 在「另存且未入库」时为 null（原图未变） */
export interface EditResult {
  ok: boolean;
  item: ImageItem | null;
  savedPath: string;
  copied: boolean;
  /** 只记进了非破坏操作链（原文件没动） */
  nonDestructive?: boolean;
  note?: string;
}

/** 批量编辑任务状态（服务端 /api/edit/job） */
export interface EditJobStatus {
  running: boolean;
  cancelled: boolean;
  total: number;
  done: number;
  failed: number;
  op: string;
  label: string;
  currentId: number | null;
  currentTitle: string;
  startedAt: string | null;
  finishedAt: string | null;
  lastError: string;
  failures: { id: number; ok: boolean; error?: string }[];
}

/**
 * 图库展示方式（持久化在 localStorage:tuku:view-mode）：
 * - masonry / grid / list：图片展开，按筛选结果平铺
 * - folder：按文件夹收纳，同一层级的文件夹各自成组，可就地展开组内图片
 */
export type ViewMode = 'masonry' | 'grid' | 'list' | 'folder';

/** 顶层视图（侧栏入口 + 顶栏工具箱 + URL 的 v 参数共用同一套枚举） */
export type View =
  | 'dashboard'
  | 'gallery'
  | 'barcode'
  | 'timeline'
  | 'canvas'
  | 'favorites'
  | 'tidy'
  | 'playlists'
  | 'knowledge'
  | 'search'
  | 'smart'
  | 'enhance'
  | 'tutorial'
  | 'settings';

/** 时间线：一天及其张数（/api/timeline/days，月内按天分组） */
export interface TimelineDay {
  /** 'YYYY-MM-DD' */
  day: string;
  count: number;
}

/** 时间线：一个月及其张数（/api/timeline/summary） */
export interface TimelineMonth {
  /** 'YYYY-MM' */
  month: string;
  count: number;
}

/** 时间线顶部统计 + 月份索引 */
export interface TimelineSummary {
  total: number;
  /** 已按拍摄时间归档的张数 */
  placed: number;
  /** 没有拍摄时间的张数（表结构降级/异常时才会 > 0） */
  unplaced: number;
  months: TimelineMonth[];
  /** 拍摄时间仍等于入库时间、建议重建的张数 */
  pending: number;
  lastBackfill?: { id: number; status: string; progress: number; message: string; done: number; total: number } | null;
}
