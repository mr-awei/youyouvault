// @ts-check
/**
 * 本地模型的推理设备选择：能让显卡干的，就别让 CPU 干。
 *
 * Windows 走 DirectML（onnxruntime-node 自带 dml 二进制，NVIDIA / AMD / Intel 核显都能用），
 * Linux x64 走 CUDA，其余平台保持 CPU。两条路都留了回退：
 * 显卡驱动太老、显存不够、或者某个算子 DML 没实现时，ORT 会在建会话阶段抛出来——
 * 这时退回纯 CPU 再建一次，而不是把一串 DML 报错甩给用户。
 *
 * 为什么不是「先探测有没有显卡再决定」：判断有无显卡本身要建一个会话（或者装一个
 * 额外的原生探测库），代价比直接试一次高。试一次的失败成本就几十毫秒，且失败后
 * 进程内记住结论，后面的模型不再重复撞墙。
 *
 * 但有一个 catch 抓不到的情况：DML 执行器在某些驱动组合上不是「抛异常」而是
 * 直接让进程原生崩溃（0xC0000005）。那时当前进程已经死了，靠内存里的结论没用，
 * 只能靠 device-state.json 把结论带到下一次启动（写盘的是看得见子进程退出码的
 * Electron 主进程，见 electron/server-host.js）。这里负责读：
 *  - 记录说「别用显卡」→ 直接 CPU，启动不再撞墙；
 *  - 记录是本程序旧版本写的 → 视为过期，再试一次（升级可能已经修了）。
 */
import process from 'node:process';
import {
  appVersion,
  clearDeviceState,
  clearGpuProbe,
  defaultUserRoot,
  gpuForcedOff,
  gpuProbeCrashed,
  isNativeCrashCode,
  readDeviceState,
  statePath,
  writeDeviceState,
  writeGpuProbe,
} from './device-state.js';
import { FORM, loadGpuDevices, planDevice } from './device-policy.js';

// 调用方（clip / dino / sr-deep / onnx-superres）只需要知道形态，不必再各自 import 决策模块
export { FORM };

let gpuDisabled = false; // 本进程内已经确认显卡后端用不了
let backend = null; // 'directml' | 'cuda' | 'cpu'，成功建过一次会话后才知道
/** 非空表示「这台机器上显卡后端被判定不可用」，值是给人看的原因 */
let blockedReason = '';
let stateResolved = false;
/**
 * 最近一次「这个模型为什么用 CPU / 显卡」的决策。
 * 用户问「说好的显卡加速呢」时，界面要能直接答上来，而不是只有一句「优先显卡」。
 * @type {{ device: 'cpu' | 'auto', code: string, reason: string, form: string, label: string, at: string } | null}
 */
let lastPlan = null;
const userRoot = defaultUserRoot();

/**
 * 解析一次持久化结论（懒执行：只有真的要选设备时才碰磁盘）。
 * 版本不一致就清掉旧结论重试一次 —— 升级后自动恢复显卡加速。
 */
function resolvePersistedState() {
  if (stateResolved) return;
  stateResolved = true;
  if (gpuForcedOff()) {
    blockedReason = '环境变量 TUKU_FORCE_CPU=1';
    return;
  }
  const st = readDeviceState(userRoot);
  if (gpuProbeCrashed(st)) {
    // 上次死在「正试显卡」这一步。原生崩溃 catch 不到，只能靠这张纸条。
    // 注意别在这里调用 markBroken：它会把 version 写成当前版本，等于每次升级
    // 都把「崩溃过」这件事忘掉，而这次崩溃跟版本无关。
    // 纸条里有 label 就带上：同机不同模型踩的雷不一样，只说「崩过」等于没说。
    const stage = st && typeof st.label === 'string' && st.label ? `，卡在「${st.label}」` : '';
    blockedReason = `上次尝试显卡后端时进程未正常结束（原生崩溃或被强杀）${stage}`;
    gpuDisabled = true;
    writeDeviceState(userRoot, {
      gpuDisabled: true,
      probing: false,
      reason: blockedReason,
      at: new Date().toISOString(),
      version: appVersion(),
    });
    console.warn(`[gpu] ${blockedReason}，本次改用 CPU（恢复：删除 ${statePath(userRoot)}）`);
    return;
  }
  if (!st?.gpuDisabled) {
    if (st?.gpuDisabled === false) clearDeviceState(userRoot); // 正常记录，不需要留着
    return;
  }
  const version = appVersion();
  // 原生崩溃（0xC0000005 等）不是「本程序版本旧」，升级并不能修好驱动/ORT 的墙。
  // 旧逻辑每次升级都清记录重试，结果每次升级都再崩一次；原生崩溃必须等用户
  // 手动删 device-state.json（或显式「重新尝试显卡」）才重试。
  const nativeCrash =
    isNativeCrashCode(/** @type {any} */ (st).code) ||
    /原生崩溃|未正常结束/.test(String(st.reason || ''));
  if (st.version && version && st.version !== version) {
    if (nativeCrash) {
      console.info(
        `[gpu] 上次是原生崩溃（${st.version} → ${version}），升级后不自动重试；本次继续用 CPU。恢复请删除 ${statePath(userRoot)}`
      );
    } else {
      console.info(`[gpu] 版本已从 ${st.version} 变到 ${version}，重新尝试显卡后端`);
      clearDeviceState(userRoot);
      return;
    }
  }
  blockedReason = String(st.reason || '上次启用显卡时进程崩溃');
  gpuDisabled = true;
}

/** 把「显卡不可用」写进磁盘，下次启动直接走 CPU（JS 层异常也能走到这里） */
function markBroken(reason, extra = {}) {
  gpuDisabled = true;
  blockedReason = reason;
  writeDeviceState(userRoot, {
    gpuDisabled: true,
    probing: false,
    reason,
    at: new Date().toISOString(),
    version: appVersion(),
    ...extra,
  });
  console.warn(`[gpu] 显卡后端已禁用：${reason}（下次启动走 CPU；恢复：删除 ${statePath(userRoot)}）`);
}

/** 这个平台理论上有没有 GPU 的 EP 可用 */
export function gpuCandidate() {
  resolvePersistedState();
  if (gpuDisabled || blockedReason) return false;
  if (process.platform === 'win32') return true;
  if (process.platform === 'linux' && process.arch === 'x64') return true;
  return false;
}

/**
 * 这个模型该走哪条路（异步：只有读显卡清单这一步要等，结果按模型形态复用）。
 * @param {string} form FORM 之一
 * @param {string} label 日志/界面用的模型名
 */
async function decideFor(form, label) {
  const plan = planDevice({
    form,
    gpus: await loadGpuDevices(),
    gpuAvailable: gpuCandidate(),
    blockedReason,
    forcedOff: gpuForcedOff(),
  });
  lastPlan = { ...plan, form, label: label || '模型', at: new Date().toISOString() };
  if (plan.device === 'cpu') console.info(`[gpu] ${label || '模型'} 走 CPU：${plan.reason}`);
  return plan;
}

/** 给 transformers.js 的 device：'auto' 会按 dml/cuda → cpu 的顺序挑 */
export function preferredDevice() {
  return gpuCandidate() ? 'auto' : 'cpu';
}

/** 给裸 onnxruntime-node 的 executionProviders（顺序即优先级） */
export function ortProviders() {
  if (process.platform === 'win32') return ['dml', 'cpu'];
  if (process.platform === 'linux' && process.arch === 'x64') return ['cuda', 'cpu'];
  return ['cpu'];
}

function fallbackLabel() {
  return process.platform === 'win32' ? 'DirectML' : 'CUDA';
}

/** 记录成功使用的后端；只用于界面显示「现在跑在哪」 */
export function noteBackend(used) {
  backend = used;
}

/** 供硬件说明 / 设置页展示 */
export function gpuStatus() {
  const candidate = gpuCandidate();
  return {
    platform: process.platform,
    arch: process.arch,
    /** 当前进程实际用上的后端（还没跑过推理时是 null） */
    backend,
    /** 这台机器试过、且结论是「显卡能用」 */
    gpuUsable: backend === 'directml' || backend === 'cuda',
    /** 理论上可以尝试（不代表一定成功） */
    candidate,
    /** 试过并失败了，本进程内已退回 CPU */
    disabledForSession: gpuDisabled,
    /** 非空：这台机器的显卡后端已被判定不可用（含上次启动原生崩溃的记录） */
    blockedReason,
    /** 结论落在哪个文件，方便用户手动恢复 */
    stateFile: blockedReason ? statePath(userRoot) : '',
    /** 最近一次设备决策（哪个模型、为什么用 CPU/显卡） */
    plan: lastPlan,
    note: lastPlan
      ? lastPlan.reason
      : candidate
        ? `${fallbackLabel()} 优先，失败自动回退 CPU`
        : blockedReason
          ? `已禁用显卡后端：${blockedReason}`
          : '该平台没有可用的 GPU 执行器，走 CPU',
  };
}

/**
 * 裸 onnxruntime-node：先按 GPU 建会话，失败退回 CPU。
 * @param {{ InferenceSession: { create: (f: string, o?: any) => Promise<any> } }} ort
 * @param {string} file 模型文件
 * @param {string} [label] 日志用标签
 * @param {{ form?: string }} [opts] form = 模型形态（量化/浮点），默认浮点
 */
export async function createOrtSession(ort, file, label = '', opts = {}) {
  const plan = await decideFor(opts.form || FORM.float, label);
  if (plan.device === 'auto' && gpuCandidate()) {
    console.info(`[gpu] 正在用${fallbackLabel()}建会话${label ? `（${label}）` : ''}；若这行之后进程直接消失，就是显卡后端原生崩溃`);
    writeGpuProbe(userRoot, { label: label || '未知模型' });
    try {
      const session = await ort.InferenceSession.create(file, { executionProviders: ortProviders() });
      noteBackend(process.platform === 'win32' ? 'directml' : 'cuda');
      clearGpuProbe(userRoot);
      return session;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.info('[gpu] 显卡后端建会话失败，本进程改用 CPU', label, '·', msg);
      markBroken(`${fallbackLabel()} 建会话失败：${msg}`.slice(0, 300), { label });
    }
  }
  noteBackend('cpu');
  return ort.InferenceSession.create(file, { executionProviders: ['cpu'] });
}

/**
 * transformers.js 的 pipeline / 模型加载：先 auto（有卡就用卡），失败退回 cpu。
 * @template T
 * @param {(device: string) => Promise<T>} create
 * @param {string} [label]
 * @param {{ form?: string }} [opts] form = 模型形态（量化/浮点），默认浮点
 * @returns {Promise<T>}
 */
export async function withDevicePreference(create, label = '', opts = {}) {
  const plan = await decideFor(opts.form || FORM.float, label);
  if (plan.device === 'auto' && gpuCandidate()) {
    console.info(`[gpu] 正在用${fallbackLabel()}加载模型${label ? `（${label}）` : ''}；若这行之后进程直接消失，就是显卡后端原生崩溃`);
    writeGpuProbe(userRoot, { label: label || '未知模型' });
    try {
      const out = await create(preferredDevice());
      noteBackend(process.platform === 'win32' ? 'directml' : 'cuda');
      clearGpuProbe(userRoot);
      return out;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.info('[gpu] 显卡后端不可用，本进程改用 CPU', label, '·', msg);
      markBroken(`${fallbackLabel()} 加载失败：${msg}`.slice(0, 300), { label });
    }
  }
  noteBackend('cpu');
  return create('cpu');
}

/** 用户主动「重新尝试显卡」：清结论并让本进程重新允许尝试一次 */
export function resetGpuState() {
  clearDeviceState(userRoot);
  stateResolved = true;
  gpuDisabled = false;
  blockedReason = '';
  backend = null;
  return { ok: true, note: '已清掉显卡禁用记录，重启本地服务后生效' };
}
