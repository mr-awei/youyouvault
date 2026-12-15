import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { LEGACY_DIRS } from './config.js';
import { db, getSettings, getLibraryGeneration, getActiveLibrary, withTransaction } from './db.js';
import { ingest, resyncImageMeta, removePhash } from './library.js';
import * as clip from './clip.js';
import * as dino from './lib/dino.js';
import { invalidateQuality } from './quality.js';
import { ingestMedia, isMediaPath, MEDIA_EXTS } from './lib/media.js';
import { SCAN_IMAGE_EXTS } from './lib/media-kind.js';
import { bulkImportLocal } from './bulk-import.js';
import { shouldSkipDir, isSkippedPath } from './lib/skip-dirs.js';
import { md5File } from './lib/hash.js';
import { mapLimit } from './lib/utils.js';
import { liveBus } from './live-bus.js';
import { linkImageByPath } from './folders.js';

// 扫描/监听白名单：图片 + Eagle 式多格式素材（视频/音频/字体/PDF/Office/3D）
// 排除表（thumbs / .tuku / .library …）统一在 lib/skip-dirs.js，别再本地复制一份
// 图片白名单和素材白名单都来自 lib/media-kind.js：HEIC 这类「sharp 解不了但确实是照片」
// 的格式由 lib/heif.js 兜底，扫描阶段就得放进来，否则 iPhone 里的照片永远不入库
const EXTS = new Set([...SCAN_IMAGE_EXTS, ...MEDIA_EXTS].map((e) => `.${e}`));
const DEFAULT_MAX_DEPTH = 4;

/** 遍历深度上限：与 bulk-import 共用设置项 importMaxDepth（默认 4 层） */
function resolveMaxDepth() {
  const v = Number(getSettings().importMaxDepth);
  return Number.isFinite(v) && v > 0 ? Math.min(16, Math.floor(v)) : DEFAULT_MAX_DEPTH;
}

/** 递归扫描素材文件夹下的所有图片 */
export function scanLocalImages(dirs = LEGACY_DIRS, depth = 0, maxDepth = null) {
  const files = [];
  const limit = maxDepth ?? resolveMaxDepth();
  if (depth > limit) return files;
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (shouldSkipDir(entry.name)) continue;
        files.push(...scanLocalImages([full], depth + 1, limit));
        continue;
      }
      if (EXTS.has(path.extname(entry.name).toLowerCase())) files.push(full);
    }
  }
  return files;
}

/**
 * 导入素材文件夹内的图片（不复制原文件，只登记并生成缩略图）
 */
let scanRunning = false;
let scanCancel = false;

/**
 * 中止进行中的本地扫描（切换资源库时调用）。
 * 扫描是跨 await 的长任务：切库后 db / 缩略图目录都会指向新库，继续跑下去
 * 就会把旧库的图写进新库。这里只置标记，真正的拦截至库写入前由 ingest 的
 * 库代数校验完成。
 */
export function cancelLocalImport() {
  if (scanRunning) scanCancel = true;
}

/* --------------------------- 导入任务的持久化记录 --------------------------- */
/**
 * 把「这次导入干到哪了」写到库目录下的 import-job.json。
 *
 * 为什么要落盘：大库导入动辄十几分钟，用户中途关软件 / 断电后，重启只能看到
 * 「库还是半截」，既不知道导了多少、也说不清哪些失败了。有了这份记录，
 * 重启后能明确告诉用户「上次导入被中断：已保存 N 张、失败 M 张」，并给出继续入口。
 * 真正「接着导」靠的是增量扫描（已登记且指纹未变的文件直接跳过），所以重跑即续传，
 * 不需要维护逐文件的断点文件。
 */
function importJobPath() {
  const root = getActiveLibrary()?.path;
  return root ? path.join(root, 'import-job.json') : '';
}

export function readImportJob() {
  const p = importJobPath();
  if (!p) return null;
  try {
    const job = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!job || typeof job !== 'object') return null;
    // 记录里是 running 但进程已经重启过：一律按「被中断」对待，别骗用户说还在跑
    if (job.status === 'running') return { ...job, status: 'interrupted' };
    return job;
  } catch {
    return null;
  }
}

function writeImportJob(job) {
  const p = importJobPath();
  if (!p) return;
  try {
    fs.writeFileSync(p, JSON.stringify(job, null, 2), 'utf8');
  } catch (err) {
    console.warn('[import] 写入导入进度失败', err?.message || err);
  }
}

/**
 * 扫描素材目录并入库。走 bulk-import 的流水线：
 * 解码/编码/pHash/主色在 worker 池里并行，主线程只做批量 SQLite 写入。
 */
export async function importLocalImages(options = {}) {
  const settings = getSettings();
  const {
    dirs = [settings.storageDir || LEGACY_DIRS[0]],
    keyword = '',
    dedupe = true,
    onProgress = null,
  } = options;
  scanRunning = true;
  scanCancel = false;
  const startedAt = new Date().toISOString();
  let lastWrite = 0;
  writeImportJob({ status: 'running', startedAt, dirs, saved: 0, total: 0, errors: 0, duplicate: 0 });
  try {
    return await bulkImportLocal({
      dirs,
      keyword,
      dedupe,
      onProgress: (progress, file, result) => {
        // 节流落盘：每张图写一次会让磁盘 IO 变成新的瓶颈
        const now = Date.now();
        if (now - lastWrite > 1500) {
          lastWrite = now;
          writeImportJob({
            status: 'running',
            startedAt,
            dirs,
            progress,
            saved: result?.saved ?? 0,
            total: result?.total ?? 0,
            errors: result?.errors ?? 0,
            duplicate: result?.duplicate ?? 0,
          });
        }
        onProgress?.(progress, file, result);
      },
      isCancelled: () => scanCancel,
    }).then((r) => {
      writeImportJob({
        status: scanCancel ? 'cancelled' : 'done',
        startedAt,
        finishedAt: new Date().toISOString(),
        dirs,
        saved: r?.saved ?? 0,
        total: r?.total ?? 0,
        errors: r?.errors ?? 0,
        duplicate: r?.duplicate ?? 0,
        syncConflicts: r?.syncConflicts ?? 0,
        dupSamples: (r?.dupSamples || []).slice(0, 20),
      });
      return r;
    }).catch((err) => {
      writeImportJob({
        status: 'failed',
        startedAt,
        finishedAt: new Date().toISOString(),
        dirs,
        error: String(err?.message || err).slice(0, 300),
      });
      throw err;
    });
  } finally {
    scanRunning = false;
    scanCancel = false;
  }
}

/* ------------------------- 素材文件夹实时监听 ------------------------- */
/* 用户手动往素材文件夹拷图（如同名 jpg/png 副本）时自动登记入库，
 * 避免「磁盘上有、库里没有」导致整理工具配不成对。 */

let watcher = null;
let watchedDir = '';
// file -> 收集该事件时的库代数。防抖回调是延迟执行的，期间可能已切库：
// 旧库的积压事件绝不能写进新库（曾导致 A 库的文件被整批 ingest 进 B 库）
const watchPending = new Map();
let watchTimer = null;
// 挂 watcher 的冷却定时器（见 watchStorageDir 里的 Windows 说明）
let watchOpenTimer = null;

function closeWatcher() {
  if (watcher) {
    watcher.close();
    watcher = null;
  }
  watchedDir = '';
  if (watchTimer) {
    clearTimeout(watchTimer);
    watchTimer = null;
  }
  if (watchOpenTimer) {
    clearTimeout(watchOpenTimer);
    watchOpenTimer = null;
  }
}

/** 防抖后处理新增文件（拷贝一批只触发一次入库） */
function scheduleWatchIngest(delayMs = 2000) {
  if (watchTimer) clearTimeout(watchTimer);
  watchTimer = setTimeout(async () => {
    watchTimer = null;
    if (scanRunning) {
      // 批量扫描进行中：扫描本身会覆盖这些文件；但扫描开始后才拷入的
      // 可能被漏掉，重新排队再等一轮
      scheduleWatchIngest(5000);
      return;
    }
    const nowGen = getLibraryGeneration();
    // 只处理当前库期间收集的文件；上一个库的积压事件整体作废
    // 注意：Map 的 filter 回调拿到的是 [key, value]，第二参数不是 value 而是下标。
    // 旧写法 `.filter((f, gen) => gen === nowGen && fs.existsSync(f))` 里 f 是
    // [absPath, generation] 数组，existsSync 恒为 false → files 恒空 → 自动入库整条链路作废。
    const files = [...watchPending]
      .filter(([f, gen]) => gen === nowGen && fs.existsSync(f))
      .map(([f]) => f);
    for (const f of files) watchPending.delete(f);
    // 已不存在 / 属于上一代库的事件也一并丢弃：它们永远不会再被处理，
    // 留在 Map 里只会让 watchPending 无界增长
    for (const [f, gen] of watchPending) {
      if (gen !== nowGen || !fs.existsSync(f)) watchPending.delete(f);
    }
    if (!files.length) return;
    const settings = getSettings();
    const root = path.resolve(settings.storageDir || '');
    if (!root) return;
    const knownRows = new Map(
      db.prepare('SELECT id, abs_path FROM images').all().map((r) => [r.abs_path, r.id])
    );
    const generation = nowGen;
    const libName = getActiveLibrary()?.name || '';
    let saved = 0;
    await mapLimit(files, 3, async (f) => {
      if (generation !== getLibraryGeneration()) return;
      // 最后防线：只登记当前素材根目录下的文件（切库时序等任何漏网路径都拦在这里）
      const rel = path.relative(root, f);
      if (rel.startsWith('..') || path.isAbsolute(rel)) return;
      // 已登记的文件被手动替换 / 修改：重新同步元数据（宽高、pHash、特征、缩略图）
      const knownId = knownRows.get(f);
      if (knownId) {
        // 非图片素材没有 sharp 可解元数据，跳过重同步
        if (!isMediaPath(f) && (await resyncImageMeta(knownId))) {
          saved++;
          console.log('[watch] 文件已更新，元数据已同步:', f);
        }
        return;
      }
      try {
        const res = isMediaPath(f)
          ? await ingestMedia({
              absPath: f,
              source: 'local',
              keyword: libName,
            })
          : await ingest(
              {
                absPath: f,
                source: 'local',
                keyword: libName,
                skipPhashDupe: true,
                libGeneration: generation,
              },
              settings
            );
        if (res.ok) {
          // 非图片素材（RAW / 视频 / 音频…）由 ingestMedia 入库，它本身不建文件夹关联；
          // 不补的话监听/扫描进来的原片同样只在「图库」可见，文件夹视图里看不到。
          if (res.id) linkImageByPath(res.id, res.path || f, settings.storageDir);
          saved++;
          console.log('[watch] 新文件已入库:', f);
        }
      } catch (err) {
        console.error('[watch] 入库失败', f, err?.message || err);
      }
    });
    if (saved) {
      console.log(`[watch] 本次自动登记 ${saved} 张`);
      liveBus.emit('library-changed', { added: saved });
    }
  }, delayMs);
}

/** 开始/更新素材文件夹监听（storageDir 变更后重复调用即可换目标） */
export function watchStorageDir() {
  const settings = getSettings();
  const dir = settings.storageDir || '';
  // 关掉监控就把监听摘了（不然回调里还得每次判断，而且句柄一直占着目录）
  if (!dir || settings.watchEnabled === false) {
    closeWatcher();
    return;
  }
  // 已经挂上、或正在冷却期等着挂，都算到位（重复调用不该反复排队）
  if (watchedDir === dir && (watcher || watchOpenTimer)) return;
  closeWatcher();
  // 重挂 = 换库/换目录：作废上一个目录积累的变化事件，
  // 否则旧目录的积压会被防抖回调 ingest 进当前库（跨库串图的根源）
  watchPending.clear();
  watchedDir = dir;
  // Windows 上 fs.watch 关掉之后**同一 tick 立刻重开**同一（或同为素材根的）目录，
  // 旧句柄还没释放，新 watcher 会「挂上了但一条事件都收不到」。现象正是切库回来
  // 往素材夹丢图，头几张永远不入库，用户以为自动更新坏了、只能重启软件。
  // 留 200ms 让句柄释放再挂；期间若又切库，下面会因 watchedDir 变了直接放弃。
  watchOpenTimer = setTimeout(() => {
    watchOpenTimer = null;
    if (watchedDir !== dir) return; // 冷却期间又切库了，交给后一次调用去挂
    openWatcher(dir);
  }, 200);
  if (typeof watchOpenTimer.unref === 'function') watchOpenTimer.unref();
}

/** 真正建立 fs.watch（watchStorageDir 的冷却定时器会调用） */
function openWatcher(dir) {
  try {
    watcher = fs.watch(dir, { recursive: true }, (_event, filename) => {
      if (!filename) return;
      // 开关随时可能被改：回调里再确认一次，避免关掉之后仍有排队事件入库
      if (getSettings().watchEnabled === false) return;
      const full = path.join(dir, filename);
      if (!EXTS.has(path.extname(full).toLowerCase())) return;
      // 跳过回收站 / 缩略图 / 库数据目录（.tuku）/ 资产目录（.library）等内部目录。
      // 这一条尤其关键：库数据默认就在素材文件夹里，监听不过滤的话
      // 每写一张缩略图就触发一轮回扫
      //
      // 只拿「素材目录内部」的相对路径去判断：排除表里同时装着 storage / data / app /
      // dist 这类通用目录名，直接喂绝对路径的话，素材根目录本身叫 storage（如 D:\storage）
      // 或路径里带 app（如 …\AppData\… 之外的 app 目录）时，整棵树都被当内部目录拦掉，
      // 监听静默失效。扫描（bulk-import）走的是相对目录判断，不受影响 —— 于是只有
      // 「丢文件自动入库」坏掉，更难被发现。
      if (isSkippedPath(path.relative(dir, full))) return;
      // 记「事件发生这一刻」的库代数，不是建 watcher 那一刻的：
      // 早先抓在闭包里，库代数一变（同库重新 activate / 换库但目录相同 → 上面的
      // `watchedDir === dir` 提前 return 不重建），防抖阶段就会把事件全当过期丢掉，
      // 监听静默失效、只能重启软件。取当下代数是自愈的：重建后照常工作。
      watchPending.set(full, getLibraryGeneration());
      scheduleWatchIngest();
    });
    watcher.on('error', (err) => {
      // 目录被删/网络盘掉线/句柄出错时 fs.watch 会停止投递事件，之后「自动导入」
      // 静默失效（不重启永远不生效）。摘掉重挂一次，代价只是重新扫描目录树。
      console.error('[watch] 监听出错，1 秒后重挂:', err?.message || err);
      closeWatcher();
      const t = setTimeout(() => watchStorageDir(), 1000);
      if (typeof t.unref === 'function') t.unref();
    });
    console.log('[watch] 正在监听素材文件夹:', dir);
  } catch (err) {
    // 挂不上就退避重试，别让「自动导入」从此静默失效（同上：用户只能重启）
    console.error('[watch] 监听失败，3 秒后重试:', err?.message || err);
    const t = setTimeout(() => {
      if (watchedDir === dir) watchStorageDir();
    }, 3000);
    if (typeof t.unref === 'function') t.unref();
  }
}

/** 找出图库中已经不在磁盘上的记录（带缩略图路径与 md5，清理/重定位时要用） */
export function findMissing() {
  const rows = db.prepare('SELECT id, abs_path, size_bytes, md5, thumb FROM images').all();
  return rows.filter((r) => !fs.existsSync(r.abs_path));
}

/**
 * 异步版缺失检查：并发 access 逐行探测，不阻塞事件循环。
 * 同步版在全表上逐行 existsSync，万级库会把事件循环卡住数秒
 * （Windows + 杀软 hook 放大更明显），期间所有 API 排队 —— 表现为打开软件后卡很久。
 */
export async function findMissingAsync(concurrency = 64) {
  const rows = db.prepare('SELECT id, abs_path FROM images').all();
  const missing = [];
  let cursor = 0;
  async function worker() {
    while (cursor < rows.length) {
      const row = rows[cursor++];
      try {
        await fsp.access(row.abs_path);
      } catch {
        missing.push(row);
      }
    }
  }
  const n = Math.min(concurrency, rows.length);
  await Promise.all(Array.from({ length: n }, worker));
  return { count: missing.length, ids: missing.map((m) => m.id) };
}

/* /api/library/missing 是前端首屏必拉接口：结果缓存（并发请求共享同一 promise），
 * 导入完成 / 清理 / 重定位后主动失效，60s 兜底过期。 */
let missingCache = null;
let missingAt = 0;
export function invalidateMissingCache() {
  missingCache = null;
  missingAt = 0;
}
export function getMissingCached(maxAgeMs = 60_000) {
  if (!missingCache || Date.now() - missingAt > maxAgeMs) {
    missingAt = Date.now();
    missingCache = findMissingAsync().catch(() => ({ count: 0, ids: [] }));
  }
  return missingCache;
}

/**
 * 清理「磁盘上已不存在」的记录 —— 点一次就做完，不让用户等一分钟再点第二次。
 *
 * 以前是两段式：第一次点只把路径登记进 purge-pending.json，隔 60 秒再点才真删。
 * 用户看到的现象是「点了清理没反应，图还在、数字还在，还得掐着秒再点一次」。
 *
 * 现在把「安全」换成真正有效的校验，一步做完：
 *   1. 盘位校验：记录所在盘的根目录都打不开（外接盘拔了 / 网盘没挂载）→ 一条都不删，
 *      只回报「N 张所在磁盘未连接」。这才是当初加 60 秒宽限要防的场景，而且判定更准；
 *   2. 自动修复：盘在、路径不在的，先按文件名 + 大小（+ MD5）在素材目录里找回来，
 *      用户只是挪了文件夹时，记录当场复原，根本不需要删；
 *   3. 剩下确实不在的，删记录并同步摘 pHash/CLIP 索引、删缩略图。
 *
 * 不能只 DELETE 行：缩略图会变成孤儿文件，更严重的是内存里的 pHash 索引还留着
 * 已删除的 id —— 后续查重会拿这些幽灵 id 与新图比较，把刚导入的同一张图判成
 * 「重复」并连文件一起删掉。所以删除行之后必须同步摘索引、删缩略图。
 */

/** 记录所在盘的根是否还在（外接盘拔掉 / 网盘未挂载时根目录直接不存在） */
function rootReachable(absPath) {
  const root = path.parse(String(absPath || '')).root;
  if (!root) return false;
  try {
    return fs.existsSync(root);
  } catch {
    return false;
  }
}

/**
 * 按文件名 + 大小（+MD5）把丢失的行重新指回磁盘上的文件。
 * @param {Array<{id:number,abs_path:string,size_bytes:number,md5?:string}>} missing
 */
async function relocateRows(missing) {
  const byName = new Map(); // 文件名(小写) -> [{ absPath, size }]
  let unreadable = 0;
  for (const file of scanLocalImages([getSettings().storageDir || LEGACY_DIRS[0]])) {
    // 异步 stat：大目录里几千个文件用 statSync 会把事件循环按住
    let size;
    try {
      size = (await fsp.stat(file)).size;
    } catch {
      // 拿不到大小就无法确认是同一张：不能退化成「只按文件名认」（同名不同图会张冠李戴），
      // 直接排除并计数，让用户知道有多少文件这次没能参与重关联。
      unreadable++;
      continue;
    }
    const key = path.basename(file).toLowerCase();
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push({ absPath: file, size });
  }
  // 已被其他记录占用的路径不能指过去，否则会出现两条记录指向同一文件
  const usedPaths = new Set(
    db.prepare('SELECT abs_path FROM images').all().map((r) => r.abs_path)
  );

  const upd = db.prepare('UPDATE images SET abs_path = ? WHERE id = ?');
  let relocated = 0;
  for (const row of missing) {
    const candidates = (byName.get(path.basename(row.abs_path).toLowerCase()) || []).filter(
      (c) => !usedPaths.has(c.absPath)
    );
    if (!candidates.length) continue;
    const match =
      candidates.find((c) => c.size && c.size === row.size_bytes) ||
      (candidates.length === 1 ? candidates[0] : null);
    if (!match) continue;
    // 内容校验：同名同大小的文件仍可能是两张完全不同的图（IMG_0001.jpg 这类批量命名）。
    // 以前唯一候选就直接改路径，库里会出现「张冠李戴」——宁可留着待人工确认。
    if (row.md5) {
      const actual = await md5File(match.absPath).catch(() => '');
      if (actual && actual !== row.md5) continue;
    }
    upd.run(match.absPath, row.id);
    usedPaths.add(match.absPath);
    relocated++;
  }
  return { relocated, unreadable };
}

/**
 * @returns {Promise<{removed:number, repaired:number, skippedOffline:number, remaining:number, unreadable:number, pending:number, retryAfterMs:number}>}
 */
export async function purgeMissing() {
  const empty = {
    removed: 0,
    repaired: 0,
    skippedOffline: 0,
    remaining: 0,
    unreadable: 0,
    pending: 0,
    retryAfterMs: 0,
  };
  const missing = findMissing();
  if (!missing.length) {
    invalidateMissingCache();
    return empty;
  }

  // 1) 按盘分组：盘不在线的记录一律不动（掉线 ≠ 删除了）
  const reachable = new Map();
  const online = [];
  const offline = [];
  for (const row of missing) {
    const root = path.parse(row.abs_path).root;
    if (!reachable.has(root)) reachable.set(root, rootReachable(row.abs_path));
    (reachable.get(root) ? online : offline).push(row);
  }

  // 2) 盘在、路径不在：先自动找回（挪了文件夹 / 改了保存目录的情况）
  let repaired = 0;
  let unreadable = 0;
  if (online.length) {
    const r = await relocateRows(online);
    repaired = r.relocated;
    unreadable = r.unreadable;
  }

  // 3) 找回之后仍然不存在 → 真删（这一次点击里就做完）。
  //    注意必须重新按磁盘查一遍：上面 return 的是重定位之前的行（abs_path 还是旧路径），
  //    直接拿旧对象判断会把刚找回来的记录又删掉。
  const stillMissing = new Map(findMissing().map((row) => [row.id, row]));
  const gone = online.map((row) => stillMissing.get(row.id)).filter(Boolean);
  if (gone.length) {
    const del = db.prepare('DELETE FROM images WHERE id = ?');
    withTransaction(() => {
      for (const row of gone) del.run(row.id);
    });
    for (const row of gone) {
      if (row.thumb) {
        try {
          fs.rmSync(row.thumb, { force: true });
        } catch {
          /* 缩略图删不掉不影响记录已清理 */
        }
      }
      removePhash(row.id);
      clip.deleteEmbedding(row.id);
      dino.deleteEmbedding(row.id);
      invalidateQuality(row.id);
    }
  }
  invalidateMissingCache();
  return {
    removed: gone.length,
    repaired,
    skippedOffline: offline.length,
    remaining: offline.length,
    unreadable,
    pending: 0,
    retryAfterMs: 0,
  };
}

/**
 * 尝试找回丢失的图片：用户可能只是移动/更换了保存文件夹。
 * 按文件名在当前保存目录中搜索，文件大小一致或唯一匹配时修复路径。
 */
export async function relocateMissing() {
  const missing = findMissing();
  // 早退也要带 unreadable，保持返回值形状稳定（否则前端读不到这个字段会以为「没有读不了的文件」）
  if (!missing.length) return { relocated: 0, remaining: 0, unreadable: 0 };
  const { relocated, unreadable } = await relocateRows(missing);
  invalidateMissingCache();
  return { relocated, remaining: findMissing().length, unreadable };
}
