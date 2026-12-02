import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * 应用根目录（server/ 的上一级）。
 * 打包后是 app.asar，热更正跑在 %APPDATA%/TuKu/hotfix/current 下，
 * 那时这里的 __dirname 会指向可写目录 —— 但 plugins/、dist/web、build/icon.ico
 * 都还在 asar 里，所以主进程会注入 TUKU_APP_ROOT 把根目录钉回真实位置。
 */
export const APP_ROOT = process.env.TUKU_APP_ROOT || path.resolve(__dirname, '..');

/**
 * 打包后的应用代码位于只读的 app.asar 内，数据库 / 缩略图 / 下载的 AI 运行库
 * 都必须写到可写目录，否则会直接启动失败。
 * - 开发运行：沿用代码同级的 app/data、app/storage（不影响现有图库）
 * - 打包运行：使用系统用户数据目录（%APPDATA%/图库）
 *
 * 目录由 Electron 主进程在加载本模块之前用环境变量注入。
 * 注意：这里不能用顶层 await import('electron') —— 主进程要等入口模块求值完成
 * 才会启动事件循环，那样会死锁（进程活着但无窗口、无端口、无子进程）。
 */
export const IS_PACKAGED = process.env.TUKU_PACKAGED === '1';
/**
 * 可写根目录：打包后是 %APPDATA%/图库，开发时是项目根。
 * 导出它是为了让维护面板能统计「主进程写的日志」这类不在 data/ 下的目录
 * （electron/logger.js 固定落在 <USER_DATA>/logs）。
 */
export const USER_ROOT = process.env.TUKU_USER_DATA || APP_ROOT;

export const DATA_DIR = path.join(USER_ROOT, 'data');
export const STORAGE_DIR = path.join(USER_ROOT, 'storage');
export const IMAGE_DIR = path.join(STORAGE_DIR, 'images');
export const THUMB_DIR = path.join(STORAGE_DIR, 'thumbs');
export const TRASH_DIR = path.join(STORAGE_DIR, 'trash');
/**
 * 下面三个目录原先各自在模块里拼路径，维护面板要统计/清理它们就得跟着改两处。
 * 统一收敛到这里，谁用谁 import，避免「面板少统计一个目录」这类静默偏差。
 */
/** 编辑撤销 / 版本备份的原文件副本（server/lib/undo.js） */
export const EDIT_BACKUP_DIR = path.join(DATA_DIR, 'edit-backups');
/** 运行时组件安装器下载缓存（server/lib/runtime-check.js），装完即可删 */
export const INSTALLER_CACHE_DIR = path.join(DATA_DIR, '.installer-cache');
/** 主进程运行日志（electron/logger.js 固定写在 <USER_DATA>/logs） */
export const LOG_DIR = path.join(USER_ROOT, 'logs');
/** 内置前端产物（随安装包，只读） */
export const WEB_DIST = path.join(APP_ROOT, 'dist', 'web');
/**
 * 热更的 web 增量目录（可写，可能不存在）。
 * 挂在内置 dist/web 之前：命中的用热更版本，没带的文件自动回落到内置产物 ——
 * 所以一个只改了 3 个文件的包不需要把整份前端一起重发。
 */
export const WEB_OVERLAY = process.env.TUKU_WEB_OVERLAY || '';

/** 首次运行时图片的默认保存位置（由主进程注入；用户可在设置页改成任意文件夹，不再写死） */
export const DEFAULT_STORAGE_DIR = process.env.TUKU_DEFAULT_STORAGE_DIR || IMAGE_DIR;

for (const dir of [DATA_DIR, IMAGE_DIR, THUMB_DIR, TRASH_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

export const DB_FILE = path.join(DATA_DIR, 'gallery.db');
// 全局库：存 settings + 库注册表（跨库共享的应用级数据），与「每个库一个 gallery.db」分离
export const GLOBAL_DB_FILE = path.join(DATA_DIR, 'global.db');

export const PORT = Number(process.env.PORT || 3001);

/**
 * AI 模型缓存目录（CLIP / Swin2SR 等 transformers.js 模型）。
 * 打包版代码在只读的 app.asar 内，缓存若指向 asar 里（老版本是 __dirname/../models）
 * 首次下载必然失败 —— 必须落到用户数据目录（打包后 %APPDATA%/图库/data/models）。
 * 可用环境变量 TUKU_MODEL_DIR 覆盖。
 */
export const MODEL_CACHE_DIR = process.env.TUKU_MODEL_DIR || path.join(DATA_DIR, 'models');

// 开发模式一次性迁移：老版本把模型缓存在项目根 models/，避免升级后重新下载 ~150MB。
// 打包版 asar 内的 models 无法被 ONNX Runtime 读取也无需迁移，跳过。
if (!IS_PACKAGED) {
  const legacy = path.join(APP_ROOT, 'models');
  try {
    if (fs.existsSync(legacy) && !fs.existsSync(MODEL_CACHE_DIR)) {
      fs.renameSync(legacy, MODEL_CACHE_DIR);
    }
  } catch {
    /* 迁移失败不影响启动，最多重新下载模型 */
  }
}

/** 工作区内已有的图片目录（初次启动时导入到图库；打包后不适用，留空） */
export const LEGACY_DIRS = IS_PACKAGED
  ? []
  : [IMAGE_DIR];

/**
 * 本地 API 鉴权令牌。
 * 之前 /api 完全无鉴权：本机任意网页都能向 127.0.0.1:3001 发请求（CSRF / 跨站探测），
 * 拿到图库内容甚至改写设置。现在默认启用 Bearer 令牌：
 * - 优先读环境变量 API_TOKEN；否则读/建用户数据目录 .api-token（首次自动随机生成）。
 * - 桌面端渲染进程经 preload 的 getApiToken 取得；纯 web 模式用控制台打印的
 *   地址（?token=xxx）访问即可。
 * - 用 wx 独占创建：node server 与 Electron 主进程同时首启时，后者会读到前者
 *   写入的文件而不是各自覆盖成不同的 token。
 */
export const API_TOKEN = (() => {
  if (process.env.API_TOKEN) return process.env.API_TOKEN;
  const tokenFile = path.join(USER_ROOT, '.api-token');
  try {
    const existing = fs.readFileSync(tokenFile, 'utf8').trim();
    if (existing) return existing;
  } catch {
    /* 不存在，下面创建 */
  }
  const token = crypto.randomBytes(24).toString('base64url');
  try {
    fs.writeFileSync(tokenFile, token, { flag: 'wx', mode: 0o600 });
    return token;
  } catch {
    try {
      return fs.readFileSync(tokenFile, 'utf8').trim();
    } catch {
      // 落盘失败（只读目录 / 权限 / 被占用）：退回本次运行的内存令牌。
      // 绝不能返回空串 —— 空令牌会让 auth.js 直接放行整个 API，等于鉴权不存在。
      console.warn('[config] 无法写入 .api-token，本次运行使用内存令牌（重启后失效）');
      return token;
    }
  }
})();

/**
 * /api/v1 的附加令牌表（scope 分级，可选）。
 * 环境变量 TUKU_API_SCOPE_TOKENS 优先，其次用户数据目录 api-tokens.json。
 * 格式见 server/lib/api-scopes.js 的 parseTokenMap；解析失败一律当作「没有附加令牌」，
 * 绝不退化成「无 scope 但全部可用」。主令牌 API_TOKEN 恒拥有全部权限。
 */
export const API_SCOPE_TOKENS = (() => {
  let raw = process.env.TUKU_API_SCOPE_TOKENS || '';
  if (!raw) {
    try {
      raw = fs.readFileSync(path.join(USER_ROOT, 'api-tokens.json'), 'utf8');
    } catch {
      return {};
    }
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    console.warn('[config] api-tokens.json / TUKU_API_SCOPE_TOKENS 不是合法 JSON，已忽略附加令牌');
    return {};
  }
})();
