import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { LicenseProvider } from './app/LicenseGate';
import { applyTheme, getStoredTheme } from './theme';
import { watchUiScale } from './lib/screen-scale';
import { installBackdropGuard } from './lib/backdrop-guard';
import './styles.css';
import i18n from './i18n';

// 渲染前先定好主题，避免启动瞬间闪成暗色
applyTheme(getStoredTheme());
// 弹窗尺寸系数：按屏幕分辨率算一次，之后跟随窗口 resize
watchUiScale();
// 在弹窗里拖选文字、松手落到遮罩上不该把弹窗关掉（详见 lib/backdrop-guard）
installBackdropGuard();

/**
 * 全局兜底：事件回调、定时器、未被 catch 的 await 抛错时，React 的错误边界
 * 是接不到的 —— 以前这些错只会出现在 DevTools 控制台，用户侧表现为「点了没反应」。
 * 这里统一转成 `tuku:error` 事件，由 App 用 toast 呈现，并保留原始堆栈方便排查。
 */
function reportError(message: string, detail?: unknown) {
  console.error('[uncaught]', detail ?? message);
  window.dispatchEvent(new CustomEvent('tuku:error', { detail: message }));
}

window.addEventListener('unhandledrejection', (e) => {
  const reason = e.reason as { message?: string } | string | undefined;
  const msg = typeof reason === 'string' ? reason : reason?.message || i18n.t('k974e7484');
  reportError(msg, e.reason);
});

window.addEventListener('error', (e) => {
  // 资源加载失败（img/script）也会触发 error，但它们的 error 为空、target 是元素；
  // 那种情况由对应的组件自己兜底，这里只处理真正的运行时异常
  if (!e.error) return;
  reportError((e.error as Error)?.message || i18n.t('k360cb5f9'), e.error);
});

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <LicenseProvider>
      <App />
    </LicenseProvider>
  </React.StrictMode>
);
