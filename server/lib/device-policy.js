// @ts-check
/**
 * 「这个模型在这台机器上该用 CPU 还是显卡」的决策层。
 *
 * 为什么要有这一层：同一个开关装到不同机器上，最优解并不一样 ——
 *   · 量化模型（q8）在 DirectML 上会把 QDQ 节点大面积退回 CPU，来回拷贝比纯 CPU 还贵，
 *     实测 RTX 3070 上 CLIP 视觉塔 CPU 8.1ms/张、DML 15.1ms/张（默认图优化甚至直接崩）；
 *   · 浮点模型（fp32）整张图能落在显卡上，同一台机器 Swin2SR 从 119.7ms 降到 51.9ms；
 *   · 只有基础显示适配器 / 虚拟显卡（远程桌面、串流虚拟屏、没装核显驱动的机器）时，
 *     把 DML 交上去不是慢，是 0xC0000005 打死进程。
 *
 * 所以「自动选最优」不是「有卡就用卡」，而是按 模型形态 × 机器能力 查表，
 * 并且把结论和理由留给界面显示 —— 用户问「说好的显卡加速呢」时要能答上来。
 *
 * 纯函数 planDevice 只吃显式入参，单测直接喂数据；取显卡清单是异步的，单独一个函数，
 * 用动态 import 拿 hardware.js（它对 onnx-device 有静态依赖，静态 import 会成环）。
 */

/** 模型形态：决定显卡有没有意义，比「机器有没有卡」更早生效 */
export const FORM = {
  /** q8 / int8 量化图：DML 支持残缺，实测比 CPU 慢，还有原生崩溃风险 */
  quantized: 'quantized',
  /** fp32 / fp16：整图能上显卡，收益最明显 */
  float: 'float',
};

/**
 * 纯函数决策。
 * @param {object} input
 * @param {string} input.form 模型形态（FORM 之一）
 * @param {Array<{ name: string, kind: string }> | null} input.gpus 显卡清单；null/空 = 读不到（不是「没有」）
 * @param {boolean} input.gpuAvailable 平台层面有没有 GPU 执行器（含崩溃史、环境变量判定）
 * @param {string} [input.blockedReason] 已被判定不可用的原因（上次崩过等）
 * @param {boolean} [input.forcedOff] 用户显式要求 CPU
 * @returns {{ device: 'cpu' | 'auto', code: string, reason: string }}
 */
export function planDevice({ form, gpus, gpuAvailable, blockedReason = '', forcedOff = false }) {
  if (forcedOff) {
    return { device: 'cpu', code: 'forced-off', reason: '已按设置强制使用 CPU（TUKU_FORCE_CPU）' };
  }
  if (!gpuAvailable) {
    return { device: 'cpu', code: 'no-ep', reason: blockedReason || '该平台没有可用的显卡执行器' };
  }
  if (form === FORM.quantized) {
    return {
      device: 'cpu',
      code: 'quantized',
      reason: '量化模型在显卡上会大面积退回 CPU 执行，实测比纯 CPU 更慢，还容易触发原生崩溃',
    };
  }
  if (Array.isArray(gpus) && gpus.length) {
    const real = gpus.filter((g) => g && g.kind === 'real');
    if (!real.length) {
      return {
        device: 'cpu',
        code: 'no-real-gpu',
        reason: '只检测到基础显示适配器或虚拟显卡（远程/串流虚拟屏），显卡推理不可用',
      };
    }
    return { device: 'auto', code: 'gpu', reason: `优先使用 ${real[0].name}` };
  }
  return {
    device: 'auto',
    code: 'unknown-gpu',
    reason: '读不到显卡清单，先按显卡试一次，失败自动回退 CPU',
  };
}

/**
 * 取本机显卡清单（带 hardware.js 的 30s 缓存）。
 * 读不到回空数组 —— 调用方按「不知道」处理，不能当成「没有显卡」。
 * @returns {Promise<Array<{ name: string, kind: string, vramMB?: number | null }>>}
 */
export async function loadGpuDevices() {
  try {
    const { probeHardware } = await import('./hardware.js');
    const hw = await probeHardware();
    return Array.isArray(hw?.gpu?.devices) ? hw.gpu.devices : [];
  } catch {
    return [];
  }
}
