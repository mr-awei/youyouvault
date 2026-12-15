import { useCallback, useEffect, useRef } from 'react';
import { confirmDialog } from '../components/Dialogs';

/**
 * 「有没保存的改动时，先问一句再关」的统一守卫。
 *
 * 为什么抽出来：裁切台、批量调色、白平衡、单张编辑、图像工具箱各自都攥着一份只存在内存里的改动，
 * Esc 或点一下 ✕ 就没了。散着写五份迟早漏一处，这里把口径统一：
 * - dirty 由调用方给（一般是「原始快照 vs 当前状态」或「已设置但没应用的项数 > 0」）
 *
 * 没有 disabled 选项：以前有，调用方拿它挡「任务跑着」，结果按钮 disabled + Esc 直接 return，
 * 用户点哪儿都没反应还以为卡死了。真要拦就自己在外面包一层并给出提示（toast / 动态 title），
 * 静默拦截不许再从这里开口子。
 *
 * 也不看「有没有对话框开着」：确认框自己的遮罩会挡住底下的点击，不需要在这里再判一次；
 * 而那个模块级标记一旦漏复位，关闭按钮就会被永久拦住（点 ✕ 毫无反应）。
 */
export function useDiscardGuard(
  /** 布尔值，或者一个取值函数（用 ref 记「改没改过」时，布尔会在事件里读到旧值） */
  dirty: boolean | (() => boolean),
  onClose: () => void,
  opts: { title?: string; detail?: string } = {}
): () => void {
  const { title, detail } = opts;
  /** 同一时刻只问一次：连点关闭时不要叠加/覆盖对话框 */
  const pendingRef = useRef(false);
  return useCallback(() => {
    if (pendingRef.current) return;
    /*
     * 这里故意不判 isAppDialogOpen()：那是个模块级布尔，一旦漏复位就会永久为 true，
     * 关闭按钮从此静默失效（用户看到的就是「点了没反应」）。
     * 真弹着确认框时，它的全屏遮罩本来就把底下的点击挡住了，轮不到这里重复触发。
     */
    if (!(typeof dirty === 'function' ? dirty() : dirty)) {
      onClose();
      return;
    }
    pendingRef.current = true;
    /*
     * 不设超时。
     *
     * 以前用 Promise.race 加 8 秒兜底，框不关也会先把 pendingRef 复位：
     * 用户在框里犹豫超过 8 秒再点「确定」，race 早就以「取消」结算过了，
     * onClose 永远不会执行 —— 框关了但窗口没退；再点关闭又重新弹一次。
     * 现在 DialogHost 卸载时会把未决请求按取消结掉，push 不可用也会立刻 resolve(false)，
     * Promise 不会再悬着，不需要这个会吞掉用户确认的超时。
     */
    void confirmDialog(title || '当前操作还没有保存，确定要退出吗？', {
      detail,
      // 必须显式点「退出 / 取消」：误点遮罩或按 Esc 就把框关掉，用户以为「关不掉」
      dismissible: false,
    }).then((ok) => {
      pendingRef.current = false;
      if (ok) onClose();
    });
  }, [dirty, onClose, title, detail]);
}

/**
 * 页面级兜底：有未保存改动时，关窗口 / 刷新页面先拦一下。
 *
 * 和设置页 useSettingsForm 里那段保持一致（Electron 下同样靠 beforeunload 拦）。
 * 条码拆分这种整页都在攒状态的流程没有「关闭按钮」，只能靠它兜底。
 */
export function useBeforeUnloadGuard(dirty: boolean | (() => boolean)): void {
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      const shouldBlock = typeof dirty === 'function' ? dirty() : dirty;
      if (!shouldBlock) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);
}
