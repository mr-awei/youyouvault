// 条码流程进行中的全局导航锁。
// 只存同步布尔：App 根组件的统一导航入口在切视图前读取，条码页在有流程状态时置位。
// 重置走整页 reload，模块状态自然清空；不要在条码组件卸载时自动解锁，避免意外卸载后锁被放掉。

let locked = false;

/** @param {boolean} next */
export function setBarcodeFlowLocked(next) {
  locked = next === true;
}

export function isBarcodeFlowLocked() {
  return locked;
}
