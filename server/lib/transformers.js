// @ts-check
/**
 * `@huggingface/transformers` 的统一懒加载入口。
 *
 * 为什么不各自 import：这个包的 require 会立刻触发 onnxruntime-node 原生二进制加载
 * （onnxruntime.dll → DirectML.dll 链式依赖）。用户机器缺 VC++ Runtime 或杀软拦截 DLL 时，
 * 若在模块顶层 import，服务进程会在启动阶段直接崩溃。这里保持「用到才加载」，
 * 且缓存目录 / 镜像地址只配一次 —— CLIP、DINOv2、超分等多个模型共用同一份环境。
 */
import { MODEL_CACHE_DIR } from '../config.js';

let transformersPromise = null;

export async function getTransformers() {
  if (!transformersPromise) {
    transformersPromise = (async () => {
      const mod = await import('@huggingface/transformers');
      // 模型缓存放可写目录：打包版代码在只读 asar 内，指向 asar 会导致首次下载必挂
      mod.env.cacheDir = MODEL_CACHE_DIR;
      mod.env.allowLocalModels = false;
      // 国内直连 huggingface.co 基本不通，默认走 hf-mirror 镜像；需要切换时设环境变量 CLIP_HUB_HOST
      mod.env.remoteHost = process.env.CLIP_HUB_HOST || 'https://hf-mirror.com';
      return mod;
    })();
  }
  return transformersPromise;
}
