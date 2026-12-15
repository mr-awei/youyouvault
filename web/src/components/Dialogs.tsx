import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { formatSize } from '../api';
import type { HardwareFeature, HardwareInfo } from '../types';
import i18n from '../i18n';

const MB = 1048576;
/** 硬件门槛里的内存数字（服务端给的是 MB）走全站唯一的体积格式化 */
const fmtMB = (mb: number) => formatSize(Number(mb) * MB);

/**
 * 应用内对话框（prompt / confirm），替代原生 window.prompt / window.confirm / window.alert：
 * - 风格与 Toast、DeleteReasonDialog 等统一（同一套 modal 样式与主题变量）；
 * - 原生弹窗在 Electron 下是另起的无样式系统窗口，与应用视觉割裂且会打断渲染进程。
 *
 * 用法：在 App 根部挂一次 <DialogHost/>，任意组件直接 await promptDialog(...) / confirmDialog(...)。
 */

interface DialogReq {
  kind: 'prompt' | 'confirm' | 'hardware';
  title: string;
  value: string;
  placeholder: string;
  /** 密码输入：遮字符，避免肩窥 */
  password?: boolean;
  /** 补充说明（如「密码忘了就只能从磁盘上解锁」） */
  hint?: string;
  /** 明细清单（如「具体删哪几个文件」），按换行原样渲染 */
  detail?: string;
  /** 硬件门槛提示：不达标的功能 + 本机硬件 */
  feature?: HardwareFeature;
  hardware?: HardwareInfo;
  /**
   * false = 只能显式点按钮，点遮罩/按 Esc 都不关。
   * 「丢弃改动确认」必须用它：误点一下外面就把框关了，用户还以为「点了关闭没反应」。
   */
  dismissible?: boolean;
  // 三种对话框的返回类型不同（string|null / boolean），由调用方各自的 Promise 决定
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  resolve: (v: any) => void;
}

/**
 * 注册状态必须挂在 globalThis 上。
 *
 * Vite HMR 会把同一个模块同时加载成 /Dialogs.tsx 和 /Dialogs.tsx?t=<时间戳> 两份实例。
 * 以前 pushDialog / appDialogOpen 是模块级变量，两份实例各持一份：
 * DialogHost 注册在 A，调用方却从 B 拿到 null，confirmDialog 直接 resolve(false)，
 * 用户看到的就是「点关闭没反应，要点很多次才偶然弹出一个框」。
 */
interface DialogGlobal {
  __tukuDialogs?: { push: ((r: DialogReq) => void) | null; open: boolean };
}
const dg = globalThis as typeof globalThis & DialogGlobal;
function dialogState() {
  if (!dg.__tukuDialogs) dg.__tukuDialogs = { push: null, open: false };
  return dg.__tukuDialogs;
}

/** 有应用级对话框（prompt / confirm / 硬件门槛）开着 */
export function isAppDialogOpen(): boolean {
  return dialogState().open;
}

/** 输入对话框：确认返回输入值（trim 后，可为空串），取消/Esc 返回 null */
export function promptDialog(
  title: string,
  value = '',
  placeholder = '',
  opts: { password?: boolean; hint?: string; dismissible?: boolean } = {}
): Promise<string | null> {
  return new Promise((resolve) => {
    if (dialogState().push) dialogState().push?.({ kind: 'prompt', title, value, placeholder, ...opts, resolve });
    else resolve(null);
  });
}

/** 确认对话框：确认返回 true，取消/Esc 返回 false；detail 用于列出「具体是哪几个」 */
export function confirmDialog(
  title: string,
  opts: { detail?: string; dismissible?: boolean } = {}
): Promise<boolean> {
  return new Promise((resolve) => {
    /*
     * 这里**不能**用 dialogState().open 做短路。
     * open 是全局状态，一旦因为「push 指向已卸载的 DialogHost」而被错置成 true
     * （setReq 落在死组件上是 no-op，框根本没渲染），这个短路会让之后每一次确认
     * 都直接 resolve(false) —— 弹窗彻底打不开，且没有任何报错。
     * 叠框由对话框自己的全屏遮罩挡点击 + 调用方 useDiscardGuard 的 pendingRef 兜底。
     */
    if (dialogState().push) dialogState().push?.({ kind: 'confirm', title, value: '', placeholder: '', ...opts, resolve });
    else resolve(false);
  });
}

/**
 * 硬件门槛提示：把「最低要求」和「你这台」摆在同一张表里，并附上门槛的依据。
 *
 * 返回 true 只可能是 `canProceedAnyway`（配置偏低但能试）时用户点了「仍然继续」；
 * 硬性不可用（没有 Vulkan 显卡 / 系统不对）只给「知道了」，避免用户白等一次注定失败的任务。
 */
export function hardwareGate(feature: HardwareFeature, hardware: HardwareInfo): Promise<boolean> {
  return new Promise((resolve) => {
    if (dialogState().push) {
      dialogState().push?.({ kind: 'hardware', title: feature.label, value: '', placeholder: '', feature, hardware, resolve });
    } else {
      resolve(false);
    }
  });
}

export default function DialogHost() {
  const [req, setReq] = useState<DialogReq | null>(null);
  const [val, setVal] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  /**
   * 当前请求始终以 ref 为准：
   * - 事件回调里读它，避免同一帧里连开两个框时读到旧 state；
   * - 卸载时可以拿它把未决 Promise 结掉，不能让调用方永远 await（守卫会一直卡住）。
   */
  const reqRef = useRef<DialogReq | null>(null);
  reqRef.current = req;

  /**
   * 「有没有对话框开着」由 req 派生，任何关闭路径都不会漏复位。
   * 状态本身挂在 globalThis 上，HMR 产生多份模块实例时也不会分裂。
   */
  useEffect(() => {
    dialogState().open = !!req;
  }, [req]);

  useEffect(() => {
    dialogState().push = (r) => {
      /*
       * 已经有框开着时又被 push 了一个：先把旧请求按「取消」结掉。
       * 否则旧 Promise 永远不会 resolve，调用方的 await 会一直挂着（例如守卫的
       * pendingRef 再也复位不了，之后点关闭全部静默失效）。
       */
      const prev = reqRef.current;
      if (prev && prev !== r) prev.resolve(prev.kind === 'prompt' ? null : false);
      reqRef.current = r;
      setReq(r);
      setVal(r.value);
    };
    return () => {
      dialogState().push = null;
      dialogState().open = false;
      /*
       * 卸载时把还在等的请求结掉（按取消处理，绝不替用户做「退出」决定）。
       * 典型场景：宿主被 HMR / 错误边界换掉，请求已经 push 进来但框不会再渲染；
       * 不结掉的话守卫会一直以为「已经弹过、等用户点」，关闭按钮从此毫无反应。
       */
      const cur = reqRef.current;
      reqRef.current = null;
      if (cur) cur.resolve(cur.kind === 'prompt' ? null : false);
    };
  }, []);

  /**
   * Esc 归对话框处理，窗口级捕获：
   * 一是焦点不一定在遮罩上（输入框、按钮都可能），二是全屏工作台也挂了 Esc，
   * 不在这里先吃掉的话，底下那层会把 Esc 当「关掉我」。
   */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const cur = reqRef.current;
      if (!cur || e.key !== 'Escape') return;
      e.stopPropagation();
      /**
       * 还要 stopImmediatePropagation：全屏工作台（裁切台/灯箱）也在 window 的捕获阶段挂 Esc，
       * stopPropagation 只管「别再往下传」，管不住同一个 window 上的兄弟监听器 —— 少了这一句，
       * 一次 Esc 会既关掉对话框、又把底下那层一起关掉。
       * 这里注册得更早（App 根节点先挂载），所以能稳定抢在它们前面。
       */
      e.stopImmediatePropagation();
      e.preventDefault();
      // 丢弃确认这类框：Esc 不能把它悄悄关掉（误按一次就等于「没确认就退出了」），
      // 但事件仍要吃掉，不能让底下全屏工作台把它当成「关掉我」。
      if (cur.dismissible === false) return;
      reqRef.current = null;
      dialogState().open = false;
      cur.resolve(cur.kind === 'prompt' ? null : false);
      setReq(null);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  useEffect(() => {
    if (req?.kind === 'prompt') {
      // 等输入框渲染完再全选，方便直接覆盖输入
      requestAnimationFrame(() => inputRef.current?.select());
    }
  }, [req]);

  if (!req) return null;

  const close = (v: string | boolean | null) => {
    // 同一次点击可能同时走到按钮和遮罩（例如按钮上按 Enter 后浏览器又补发 click）：
    // 以第一次为准，别重复 resolve。
    const cur = reqRef.current;
    if (!cur) return;
    reqRef.current = null;
    dialogState().open = false;
    cur.resolve(v);
    setReq(null);
  };

  const isPrompt = req.kind === 'prompt';
  const isHardware = req.kind === 'hardware';
  // 点遮罩 / Esc 的语义：输入框 = 取消（null），确认类 = 否（false）
  const dismiss = isPrompt ? null : false;
  const feature = req.feature;
  const hw = req.hardware;
  // 配置偏低但能试时，主按钮才是「仍然继续」；硬性不可用时只给「知道了」
  const primaryLabel = isHardware ? (feature?.canProceedAnyway ? i18n.t('k170a741a') : i18n.t('kce26955a')) : i18n.t('k38cf16f2');
  const primaryValue = isHardware ? Boolean(feature?.canProceedAnyway) : isPrompt ? val.trim() : true;

  const gpuNames = (hw?.gpu?.devices || []).map((d) => (d.vramMB ? `${d.name}（${fmtMB(d.vramMB)}）` : d.name));

  /*
   * 必须挂到 body 上，并且层级要压过所有 AppDialogs 里的浮层。
   *
   * .app 是 position:relative + z-index:1（自成层叠上下文）；批量裁切台 / 调色台 /
   * 图像工具箱这些全屏工作台是 createPortal 到 body 的（z-index 130+）。
   * 只把这里写成 1500 且留在 .app 里没用 —— 它被 .app 那层上下文封住，整框会藏在
   * 工作台背后：用户点关闭看不到框，继续点又被守卫的 pendingRef 挡住，表现为
   * 「要点很多次，弹窗才偶然出来」。
   *
   * AppDialogs 现在已移到 .app 外面，堆叠查看器（z-index 9000）等也成了同级元素，
   * 所以这里取 9500：高于普通浮层，仍低于强制更新（9999）/ 服务重启（9998）——
   * 那两种本来就该接管整个界面，不该被确认框压住。
   */
  const DIALOG_Z = 9500;
  return createPortal(
    <div
      className="modal-backdrop"
      style={{ zIndex: DIALOG_Z }}
      onClick={() => {
        // 丢弃改动确认（dismissible:false）只能走显式按钮，点遮罩不算数
        if (req.dismissible === false) return;
        close(dismiss);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && req.dismissible !== false) {
          e.stopPropagation();
          close(dismiss);
          return;
        }
        // 硬件门槛不用回车做「仍然继续」：那是用户不想要的默认动作
        if (e.key !== 'Enter') return;
        /*
         * 焦点在按钮上时交给浏览器默认行为：按 Enter 就是按当前按钮。
         * 否则先被这里当成「确定」结掉，按钮自己的 click 再落到已卸载的节点上 ——
         * 用户明明选的是「取消」，结果却退出了。
         */
        if ((e.target as HTMLElement | null)?.tagName === 'BUTTON') return;
        e.preventDefault();
        if (isHardware) close(dismiss);
        else close(isPrompt ? val.trim() : true);
      }}
    >
      <div
        // 硬件门槛内容较长：卡片要成列式（body 滚动、footer 固定在底部），
        // 否则按钮会被 max-height 裁到看不见
        className={isHardware ? 'modal-card modal-card-hw' : 'modal-card'}
        style={{ maxWidth: isHardware ? 560 : 380 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-body" style={{ display: 'block' }}>
          <div style={{ fontWeight: 600, lineHeight: 1.6 }}>
            {isHardware ? i18n.t('kd9252cb7', { p0: req.title }) : req.title}
          </div>
          {isPrompt && (
            <input
              ref={inputRef}
              className="input"
              type={req.password ? 'password' : 'text'}
              autoComplete={req.password ? 'new-password' : 'off'}
              style={{ width: '100%', marginTop: 12 }}
              value={val}
              placeholder={req.placeholder}
              autoFocus
              onChange={(e) => setVal(e.target.value)}
            />
          )}
          {isHardware && feature && (
            <div className="hw-gate">
              <div className="hint">引擎：{feature.engine}</div>
              <table className="hw-table">
                <thead>
                  <tr>
                    <th>{i18n.t('k31ecc0e6')}</th>
                    <th>{i18n.t('kd9eb9322')}</th>
                    <th>{i18n.t('k78eef992')}</th>
                  </tr>
                </thead>
                <tbody>
                  {feature.checks.map((c) => (
                    <tr key={c.id} className={c.ok ? 'ok' : c.hard ? 'bad' : 'warn'}>
                      <td>{c.label}</td>
                      <td>{c.need}</td>
                      <td>
                        {c.have}
                        {!c.ok && c.note ? <span className="hw-note">{c.note}</span> : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {hw && (
                <div className="hint" style={{ marginTop: 8 }}>
                  本机：{hw.cpu.model}（{hw.cpu.cores} 核）· 内存 {fmtMB(hw.ram.totalMB)}
                  ，可用 {fmtMB(hw.ram.freeMB)} ·{' '}
                  {gpuNames.length ? i18n.t('k9982475c', { p0: gpuNames.join(' / ') }) : i18n.t('k1a533d97')}
                  {hw.ort ? i18n.t('kaeafaa9a', { p0: hw.ort.backend ? (hw.ort.backend === 'directml' ? i18n.t('k6c5a3cbe') : hw.ort.backend === 'cuda' ? i18n.t('k82f6b9be') : 'CPU') : hw.ort.note }) : ''}
                </div>
              )}
              {feature.basis.length > 0 && (
                <div className="hw-basis">
                  <strong>{i18n.t('ka711d49e')}</strong>
                  {feature.basis.map((b) => (
                    <div key={b}>· {b}</div>
                  ))}
                </div>
              )}
              <div className="hint" style={{ marginTop: 8 }}>
                {feature.canProceedAnyway
                  ? i18n.t('kd246e967')
                  : i18n.t('k6a912e3d')}
              </div>
            </div>
          )}
          {req.hint && <div className="hint" style={{ marginTop: 8 }}>{req.hint}</div>}
          {req.detail && (
            <div
              className="hint"
              style={{
                marginTop: 8,
                whiteSpace: 'pre-line',
                wordBreak: 'break-all',
                maxHeight: 200,
                overflow: 'auto',
                padding: '6px 8px',
                background: 'var(--panel-strong)',
                borderRadius: 6,
              }}
            >
              {req.detail}
            </div>
          )}
        </div>
        <div className="modal-foot">
          <div />
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn" onClick={() => close(dismiss)}>
              {isHardware && !feature?.canProceedAnyway ? i18n.t('kb15d9127') : i18n.t('k625fb26b')}
            </button>
            <button
              className="btn"
              style={{ background: 'var(--accent)', borderColor: 'transparent', color: '#fff' }}
              onClick={() => close(primaryValue)}
            >
              {primaryLabel}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
