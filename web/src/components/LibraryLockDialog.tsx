import { useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api';
import type { Library, SwitchLibraryResult } from '../types';
import { IconClose } from './Icons';
import i18n from '../i18n';

/**
 * 资源库密码对话框（切换器行菜单与「切到加密库」共用）。
 *
 * 四态：
 * - unlock：点了一个加锁的库，输密码切过去（切库走 App 的完整流程，所以用 onSwitch）
 * - set：还没密码，设一个（≥4 位，两次确认）
 * - change：改密码（要原密码）
 * - remove：移除密码（要原密码）
 *
 * 与文件夹锁一致：密码只在服务端校验，前端拿不到哈希；忘记密码只能从磁盘上删库解锁。
 */
export default function LibraryLockDialog({
  library,
  mode,
  onClose,
  onChanged,
  onSwitch,
}: {
  library: Library;
  mode: 'unlock' | 'set' | 'change' | 'remove';
  onClose: () => void;
  /** 设置 / 修改 / 移除密码后回调，用来刷新库列表的锁状态 */
  onChanged: () => void;
  /** 解锁并切过去：失败结果由对话框自己显示（ok=成功，App 那边已经把库状态同步好了） */
  onSwitch?: (id: number, password: string) => Promise<SwitchLibraryResult>;
}) {
  const [pwd, setPwd] = useState('');
  const [pwd2, setPwd2] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (mode === 'remove') {
      // 移除只问原密码：没有「新密码」这回事，多一个空框只会让人以为要填两遍
      if (!pwd2) {
        setErr(i18n.t('k9c19a424'));
        return;
      }
    } else {
      if (!pwd) {
        setErr(i18n.t('ke39ffe99'));
        return;
      }
      if (mode === 'set' && pwd !== pwd2) {
        setErr(i18n.t('k6046d642'));
        return;
      }
    }
    setBusy(true);
    setErr('');
    try {
      if (mode === 'unlock') {
        const r = await onSwitch?.(library.id, pwd);
        if (r && !r.ok) {
          setErr(r.message || i18n.t('k984ac362'));
          setBusy(false);
          return;
        }
        // 切库流程里 App 已经同步过库列表（locked 变 false），这里再刷一次纯属兜底：
        // 列表要是还显示「锁着」，整页解锁屏会立刻盖上来让用户输第二遍
        onChanged();
        onClose();
        return;
      }
      if (mode === 'set') {
        await api.setLibraryPassword(library.id, pwd);
      } else if (mode === 'change') {
        await api.setLibraryPassword(library.id, pwd, pwd2); // 这种模式下第二个框装的是原密码
      } else {
        await api.clearLibraryPassword(library.id, pwd2);
      }
      onChanged();
      onClose();
    } catch (e) {
      setErr((e as Error).message || i18n.t('k5fa802be'));
    } finally {
      setBusy(false);
    }
  };

  const title =
    mode === 'unlock'
      ? i18n.t('kf7469344', { p0: library.name })
      : mode === 'set'
        ? i18n.t('k59932d0d', { p0: library.name })
        : mode === 'change'
          ? i18n.t('k40aab159', { p0: library.name })
          : i18n.t('k5badf86c', { p0: library.name });

  // 必须挂到 body：这个对话框由侧栏里的资源库切换器渲染，而 .sidebar 有
  // backdrop-filter（会把自己变成 fixed 后代的包含块）且 overflow-x:hidden，
  // 不 portal 出去时 fixed 遮罩只能铺满侧栏，输入框被侧栏右缘裁掉半截。
  return createPortal(
    <div className="modal-backdrop">
      <div className="modal-card" style={{ width: 400 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <b>{title}</b>
          <button className="icon-btn" onClick={onClose} title={i18n.t('kb15d9127')}>
            <IconClose />
          </button>
        </div>
        <div className="modal-body lock-body">
          {mode === 'unlock' ? (
            <div className="field">
              <label>{i18n.t('ka8105204')}</label>
              <input
                className="input"
                type="password"
                autoFocus
                value={pwd}
                onChange={(e) => {
                  setPwd(e.target.value);
                  if (err) setErr('');
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void submit();
                }}
                placeholder={i18n.t('k309324d3')}
              />
            </div>
          ) : (
            <>
              {mode !== 'remove' && (
                <div className="field">
                  <label>{mode === 'change' ? i18n.t('kbf7da0bf') : i18n.t('ka8105204')}</label>
                  <input
                    className="input"
                    type="password"
                    autoFocus
                    value={pwd}
                    onChange={(e) => setPwd(e.target.value)}
                    placeholder={i18n.t('k552fd502')}
                  />
                </div>
              )}
              <div className="field">
                <label>{mode === 'set' ? i18n.t('k33372d21') : i18n.t('k01e94436')}</label>
                <input
                  className="input"
                  type="password"
                  autoFocus={mode === 'remove'}
                  value={pwd2}
                  onChange={(e) => setPwd2(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void submit();
                  }}
                  placeholder={mode === 'set' ? i18n.t('k3fbdde13') : i18n.t('ka806ce95')}
                />
              </div>
            </>
          )}

          {err && <div className="lock-err" style={{ marginTop: 8 }}>{err}</div>}

          <div className="settings-desc" style={{ margin: '10px 0 0' }}>
            {mode === 'unlock'
              ? i18n.t('k5cf7a6ad')
              : i18n.t('k29d7e07d')}
          </div>
        </div>
        <div className="modal-foot">
          <button className="btn sm" onClick={onClose}>
            {i18n.t('k625fb26b')}
          </button>
          <button className="btn sm primary" disabled={busy} onClick={() => void submit()}>
            {busy ? i18n.t('kcf978c02') : mode === 'unlock' ? i18n.t('k3b2ca7c3') : mode === 'set' ? i18n.t('kf6383b98') : mode === 'change' ? i18n.t('kbe5fbbe3') : i18n.t('ke2cfe794')}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
