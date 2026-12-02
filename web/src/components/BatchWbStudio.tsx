import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { IconClose } from './Icons';
import ColorRoom, { type FilmstripItem } from './ColorRoom';
import type { WbSample } from './AdjustPanel';
import type { AdjustParams } from '../types';
import { ADJUST_DEFAULTS, hasAnyCurve, isAdjustDefault } from '../types';
import { api } from '../api';
import { barcodeThumbUrl } from '../api/barcode';
import { confirmDialog } from './Dialogs';

/** 一个产品文件夹（编码 = 末级文件夹名） */
export interface WbFolder {
  code: string;
  dir: string;
}

interface Props {
  folders: WbFolder[];
  /**
   * 每个文件夹一套参数：key = 小写目录。
   * 值允许 undefined：没调过的夹子在 map 里根本没有这个键，
   * 写成 Record<string, AdjustParams> 会让 TS 以为读出来一定有值，漏掉防护就是运行时崩溃
   * （2026-12-02 那次就是 isAdjustDefault(params[key]) 在开面板时解构了 undefined）。
   */
  params: Record<string, AdjustParams | undefined>;
  setParams: React.Dispatch<React.SetStateAction<Record<string, AdjustParams | undefined>>>;
  /** 已应用过的文件夹（key = 小写目录） */
  applied: Record<string, { files: number }>;
  setApplied: React.Dispatch<React.SetStateAction<Record<string, { files: number }>>>;
  onClose: () => void;
  onToast?: (msg: string, kind?: 'info' | 'error') => void;
  /** 某个文件夹被改写成功后回调：上层据此把它记进「本次改动」，上传时只传这些 */
  onAppliedFolder?: (folder: WbFolder, files: number) => void;
}

const keyOf = (dir: string) => String(dir || '').toLowerCase();

/** 已调项的摘要，例如「色温 +12 · 色调 -3」 */
function summarize(p?: AdjustParams): string {
  if (!p || isAdjustDefault(p)) return '';
  const parts: string[] = [];
  if (p.temperature) parts.push(`色温 ${p.temperature > 0 ? '+' : ''}${Math.round(p.temperature)}`);
  if (p.tint) parts.push(`色调 ${p.tint > 0 ? '+' : ''}${Math.round(p.tint)}`);
  if (p.exposure) parts.push(`曝光 ${p.exposure > 0 ? '+' : ''}${Math.round(p.exposure)}`);
  if (p.saturation) parts.push(`饱和 ${p.saturation > 0 ? '+' : ''}${Math.round(p.saturation)}`);
  if (hasAnyCurve(p.curves)) parts.push('曲线');
  return parts.join(' · ');
}

/**
 * 批量矫正白平衡（条码流程第 6 步，入库之前）。
 *
 * 交互按「文件夹分区、大图精调」来，不做裁切那种网格：
 *   - 左边是文件夹清单（每个夹一行，显示自己的参数/是否已应用），不是把几百张图铺在一起；
 *   - 点「精调」进调色台看大图，点画面里的中性灰（灰卡/白纸/水泥地）自动算出该夹的色温色调；
 *   - 每个文件夹一套独立参数，切换文件夹不会带着上一夹的数值（避免串色）；
 *   - 「沿用上一夹」只在你主动点的时候复制，适合同一批光线相近的夹子。
 * 参考了 digiKam 批处理队列（一个队列一套设置）、RawTherapee（单张精调 + paste）、
 * darktable（灯箱选片 → 暗房精调）的做法。
 */
export default function BatchWbStudio({
  folders,
  params,
  setParams,
  applied,
  setApplied,
  onClose,
  onToast,
  onAppliedFolder,
}: Props) {
  /** 每个文件夹的图片清单：进夹才读一次，读到的缓存起来 */
  const [files, setFiles] = useState<Record<string, string[]>>({});
  const [loading, setLoading] = useState(true);
  const [editDir, setEditDir] = useState('');
  const [filmIdx, setFilmIdx] = useState(0);
  const [sample, setSample] = useState<WbSample | null>(null);
  const [busy, setBusy] = useState(false);
  const [run, setRun] = useState<{ done: number; total: number; current: string } | null>(null);
  /** 缩略图缓存版本：改写像素后 +1，让 240px 那档的浏览器缓存失效 */
  const [thumbVer, setThumbVer] = useState(0);
  /** 夹子多的时候没人愿意逐行翻：搜索 + 状态筛选 */
  const [q, setQ] = useState('');
  const [scope, setScope] = useState<'all' | 'todo' | 'ready' | 'applied'>('all');

  /** 文件夹清单的稳定键：父组件每次渲染都会传新数组，不能拿数组当依赖 */
  const dirsKey = folders.map((f) => f.dir).join('\n');

  /** 载入所有文件夹的张数：批量接口，避免几百个请求把页面拖死 */
  useEffect(() => {
    let alive = true;
    (async () => {
      const dirs = dirsKey ? dirsKey.split('\n') : [];
      const out: Record<string, string[]> = {};
      const BATCH = 200;
      for (let i = 0; i < dirs.length; i += BATCH) {
        const list = dirs.slice(i, i + BATCH);
        try {
          const r = await api.barcodeFolderImagesMany(list);
          r.results.forEach((row, idx) => {
            out[keyOf(list[idx])] = row.files || [];
          });
        } catch {
          list.forEach((d) => {
            out[keyOf(d)] = [];
          });
        }
      }
      if (!alive) return;
      setFiles(out);
      setLoading(false);
    })();
    return () => {
      alive = false;
    };
    // 只在打开弹层时读一次（弹层关闭即卸载）：夹里的图这会还没编号，不会被别的步骤改
  }, [dirsKey]);

  const filesOf = useCallback((dir: string) => files[keyOf(dir)] || [], [files]);
  const readyCount = folders.filter((f) => !isAdjustDefault(params[keyOf(f.dir)])).length;
  const doneCount = folders.filter((f) => applied[keyOf(f.dir)]).length;

  /** 三百多个夹子逐行翻太费劲：按编码/路径搜，再按状态筛 */
  const shownFolders = useMemo(() => {
    const kw = q.trim().toLowerCase();
    return folders.filter((f) => {
      if (kw && !f.code.toLowerCase().includes(kw) && !f.dir.toLowerCase().includes(kw)) return false;
      const p = params[keyOf(f.dir)];
      const has = !!p && !isAdjustDefault(p);
      if (scope === 'ready') return has;
      if (scope === 'applied') return !!applied[keyOf(f.dir)];
      if (scope === 'todo') return !has;
      return true;
    });
  }, [folders, q, scope, params, applied]);

  /** 提前算出「上一夹」的参数，用于一键沿用 */
  const prevParams = useMemo(() => {
    const map: Record<string, AdjustParams | undefined> = {};
    let last: AdjustParams | undefined;
    for (const f of folders) {
      const p = params[keyOf(f.dir)];
      map[keyOf(f.dir)] = last;
      if (p && !isAdjustDefault(p)) last = p;
    }
    return map;
  }, [folders, params]);

  const editFolder = folders.find((f) => keyOf(f.dir) === keyOf(editDir)) || null;
  const editKey = editDir ? keyOf(editDir) : '';
  const editFiles = editFolder ? filesOf(editFolder.dir) : [];
  const curFile = editFiles[Math.min(filmIdx, Math.max(0, editFiles.length - 1))] || '';

  /** 应用一个文件夹：一条请求只带这一个夹的参数，互不串色 */
  const applyOne = async (folder: WbFolder, quiet = false) => {
    const key = keyOf(folder.dir);
    const p = params[key];
    const list = filesOf(folder.dir);
    if (!p || isAdjustDefault(p)) {
      if (!quiet) onToast?.('这个文件夹还没有调色参数：先进「精调」点一下中性灰', 'error');
      return 0;
    }
    if (!list.length) {
      if (!quiet) onToast?.('这个文件夹里没有图片', 'error');
      return 0;
    }
    // 已经在现有像素上写过一次：再应用是「叠加」，颜色会继续偏，必须提醒
    if (!quiet && applied[key]) {
      const again = await confirmDialog(
        `「${folder.code}」已经应用过一次。\n\n` +
          '白平衡是直接改写像素的：再点一次会在现在的基础上再叠一次，颜色会继续偏移。\n' +
          '如果只是想重来，建议从源目录重新创建这天的文件夹。\n\n仍然继续？'
      );
      if (!again) return 0;
    }
    setBusy(true);
    try {
      const r = await api.barcodeAdjust([
        { code: folder.code, dir: folder.dir, files: list, params: p as unknown as Record<string, unknown> },
      ]);
      const row = r.items[0];
      const failures = row?.failures || [];
      const okFiles = row?.files || 0;
      if (okFiles) {
        setApplied((prev) => ({ ...prev, [key]: { files: okFiles } }));
        onAppliedFolder?.(folder, okFiles);
        // 像素被改写了：缩略图换版本，别让列表继续显示处理前的颜色
        setThumbVer((v) => v + 1);
      }
      // HEIC 会落成同名 jpg：把清单换成新名字，缩略图/预览才不会 404
      const renamed = row?.renamed || [];
      if (renamed.length) {
        setFiles((prev) => {
          const next = [...(prev[key] || [])];
          for (const rn of renamed) {
            const i = next.indexOf(rn.from);
            if (i >= 0) next[i] = rn.to;
          }
          return { ...prev, [key]: next };
        });
      }
      if (failures.length) {
        onToast?.(
          `「${folder.code}」${okFiles} 张已处理；${failures.length} 张失败：${failures
            .slice(0, 3)
            .map((f) => `${f.file}：${f.error}`)
            .join('；')}`,
          'error'
        );
      } else if (!quiet) {
        onToast?.(`已把「${folder.code}」的 ${okFiles} 张按本夹参数覆盖保存`, 'info');
      }
      return okFiles;
    } catch (err) {
      onToast?.((err as Error).message || '白平衡应用失败', 'error');
      return 0;
    } finally {
      setBusy(false);
    }
  };

  /** 应用到全部已设置的文件夹（逐个来，进度可见，也避免一次解码几千张） */
  const applyAll = async () => {
    const todo = folders.filter((f) => {
      const p = params[keyOf(f.dir)];
      return !!p && !isAdjustDefault(p) && filesOf(f.dir).length > 0;
    });
    if (!todo.length) {
      onToast?.('还没有任何文件夹设置过参数', 'error');
      return;
    }
    const ok = await confirmDialog(
      `将按各文件夹自己的参数覆盖保存 ${todo.length} 个文件夹的图片。\n\n` +
        '· 每个文件夹只用自己的参数，不会串色；\n' +
        '· 直接覆盖原文件（源目录的原图还在，需要重来可以重新创建文件夹）。\n\n继续？'
    );
    if (!ok) return;
    setRun({ done: 0, total: todo.length, current: todo[0].code });
    let failed = 0;
    let saved = 0;
    for (let i = 0; i < todo.length; i++) {
      setRun({ done: i, total: todo.length, current: todo[i].code });
      const n = await applyOne(todo[i], true);
      if (!n) failed += 1;
      saved += n;
    }
    setRun(null);
    onToast?.(
      failed
        ? `已保存 ${saved} 张；${failed} 个文件夹失败或为空，详情看列表`
        : `已保存 ${saved} 张（${todo.length} 个文件夹，各用各的参数）`,
      failed ? 'error' : 'info'
    );
  };

  /**
   * busy 时不能关：applyAll 是逐夹 await，中途关窗 onAppliedFolder 就断了 ——
   * 上层「本次改动」清单记不全，接着上传会漏掉这些文件夹。
   *
   * 以前遮罩、✕、底部关闭三个入口全 disabled，用户点哪儿都没反应，也看不出是在跑还是卡死。
   */
  const requestClose = () => {
    if (busy) {
      onToast?.('正在写回白平衡，等这一轮跑完再关（中途关掉，这些文件夹上传时会漏）', 'info');
      return;
    }
    onClose();
  };

  const closeRoom = () => {
    setEditDir('');
    setSample(null);
  };

  /** 精调下一个还没应用过的文件夹，避免每次都回列表里找 */
  const gotoNext = () => {
    const i = folders.findIndex((f) => keyOf(f.dir) === editKey);
    for (let k = 1; k <= folders.length; k++) {
      const f = folders[(i + k) % folders.length];
      if (!f) break;
      // 已经应用过的跳过；没应用过的（无论有没有参数）都值得去调
      if (applied[keyOf(f.dir)]) continue;
      setEditDir(f.dir);
      setFilmIdx(0);
      setSample(null);
      return;
    }
    closeRoom();
  };

  // 数组每次渲染都新建的话，调色台里按它做的「预取下一张」会每帧重跑
  const filmstrip: FilmstripItem[] = useMemo(
    () =>
      editFiles.map((f, i) => ({
        id: i,
        src: barcodeThumbUrl(editFolder?.dir || '', f, 1600, thumbVer),
        thumb: barcodeThumbUrl(editFolder?.dir || '', f, 240, thumbVer),
        title: f,
      })),
    [editFiles, editFolder, thumbVer]
  );

  return (
    <div className="modal-backdrop">
      {/* 遮罩不响应点击：这个面板一开就是几十个夹子逐个过，
          手一抖点到外面就关掉太亏（参数还在上层状态里，但滚到哪、正在调哪夹全丢了） */}
      <div
        className="modal-card"
        onClick={(e) => e.stopPropagation()}
        style={{ width: 'min(1280px, 97vw)', maxHeight: '90vh', display: 'flex', flexDirection: 'column' }}
      >
        <div className="modal-head">
          <b>
            批量矫正白平衡 · {folders.length} 个文件夹
            {loading ? '（正在读张数…）' : ` · 已设置 ${readyCount} 个`}
          </b>
          <button
            className="btn sm ghost"
            onClick={requestClose}
            aria-label="关闭"
            title={busy ? '正在写回白平衡，等这一轮跑完才能关' : '关闭'}
          >
            <IconClose size={14} />
          </button>
        </div>

        <div style={{ padding: '10px 16px', overflowY: 'auto', flex: 1 }}>
          <p className="hint" style={{ marginTop: 0, lineHeight: 1.7 }}>
            每个文件夹单独一套参数：点「精调」看大图，再点画面里的中性灰（灰卡、白纸、水泥地都可以），
            色温色调会按这个夹的光线自动算好。切换文件夹不会带着上一夹的数值，避免串色。
            只改颜色不改尺寸，前面的 1:1 检查结果不受影响。
          </p>

          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', margin: '10px 0 8px' }}>
            <input
              className="input"
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="搜编码或路径，例如 45342 / 20261024"
              style={{ flex: '1 1 220px', minWidth: 170 }}
            />
            {([
              ['all', `全部 ${folders.length}`],
              ['todo', `未设置 ${folders.length - readyCount}`],
              ['ready', `已设置 ${readyCount}`],
              ['applied', `已应用 ${doneCount}`],
            ] as const).map(([k, label]) => (
              <button
                key={k}
                className={`btn xs${scope === k ? '' : ' ghost'}`}
                onClick={() => setScope(k)}
                aria-pressed={scope === k}
              >
                {label}
              </button>
            ))}
          </div>

          <div style={{ display: 'grid', gap: 4 }}>
            {shownFolders.map((f) => {
              const key = keyOf(f.dir);
              const p = params[key];
              const has = !!p && !isAdjustDefault(p);
              const done = applied[key];
              const list = filesOf(f.dir);
              const prev = prevParams[key];
              return (
                <div
                  key={key}
                  style={{
                    display: 'flex',
                    gap: 8,
                    alignItems: 'center',
                    padding: '7px 8px',
                    border: '1px solid var(--border)',
                    borderRadius: 8,
                  }}
                >
                  {/*
                    前 5 张缩略图：一个夹的光线一致不一致、有没有偏色，
                    只看一张容易被单张曝光/反光带偏，横铺 5 张基本一眼能判定。
                    行高按 96px 图走（约等于原来的两行文字高度），换来能看清的预览。
                  */}
                  <span
                    style={{ display: 'flex', gap: 4, flex: '0 0 auto' }}
                    title={
                      list.length
                        ? `${f.code}：前 ${Math.min(5, list.length)} 张，共 ${list.length} 张`
                        : '这个夹里还没有图片'
                    }
                  >
                    {list.slice(0, 5).map((name) => (
                      <img
                        key={name}
                        src={barcodeThumbUrl(f.dir, name, 240, thumbVer)}
                        alt=""
                        title={name}
                        loading="lazy"
                        decoding="async"
                        width={96}
                        height={96}
                        style={{
                          width: 96,
                          height: 96,
                          objectFit: 'cover',
                          borderRadius: 6,
                          background: 'var(--panel2, #f1f3f5)',
                          display: 'block',
                        }}
                        onError={(e) => {
                          e.currentTarget.style.visibility = 'hidden';
                        }}
                      />
                    ))}
                    {!list.length && (
                      <span
                        className="hint"
                        style={{
                          width: 96,
                          height: 96,
                          borderRadius: 6,
                          background: 'var(--panel2, #f1f3f5)',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          fontSize: 11,
                        }}
                      >
                        {loading ? '…' : '无图'}
                      </span>
                    )}
                  </span>
                  <b
                    style={{
                      fontFamily: 'ui-monospace, Consolas, monospace',
                      fontSize: 12,
                      flex: '0 0 auto',
                      minWidth: 196,
                    }}
                    title={f.dir}
                  >
                    {f.code}
                  </b>
                  <span className="hint" style={{ flex: '0 0 auto', width: 56 }}>
                    {loading ? '…' : `${list.length} 张`}
                  </span>
                  <span
                    className="hint"
                    style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                    title={has ? summarize(p) : '未设置'}
                  >
                    {has ? summarize(p) : '未设置（不改动）'}
                  </span>
                  {done && (
                    <span className="hint" style={{ color: 'var(--ok, #2f9e44)', flex: '0 0 auto' }}>
                      ✓ 已应用 {done.files} 张
                    </span>
                  )}
                  <button
                    className="btn xs"
                    disabled={busy || !list.length}
                    title={list.length ? '大图精调这个文件夹' : '这个文件夹里没有图片'}
                    onClick={() => {
                      setEditDir(f.dir);
                      setFilmIdx(0);
                      setSample(null);
                    }}
                  >
                    {has ? '继续调' : '精调'}
                  </button>
                  {prev && (
                    <button
                      className="btn xs ghost"
                      disabled={busy}
                      title="把上一个已设置文件夹的参数复制过来（同批光线相近时省事）"
                      onClick={() =>
                        // 深拷贝：曲线/色相饱和度这些是嵌套对象，
                        // 浅拷贝会让两个夹共用同一份，改一个另一个跟着变
                        setParams((old) => ({ ...old, [key]: structuredClone(prev) }))
                      }
                    >
                      沿用上一夹
                    </button>
                  )}
                  {has && (
                    <button
                      className="btn xs ghost"
                      disabled={busy}
                      onClick={() =>
                        setParams((old) => {
                          const next = { ...old };
                          delete next[key];
                          return next;
                        })
                      }
                    >
                      清除
                    </button>
                  )}
                </div>
              );
            })}
            {!shownFolders.length && (
              <p className="hint" style={{ padding: '18px 4px' }}>
                {q || scope !== 'all' ? '没有符合条件的文件夹，改一下搜索词或切回「全部」。' : '这个流程里还没有产品文件夹。'}
              </p>
            )}
          </div>
        </div>

        <div className="modal-foot" style={{ gap: 8, flexWrap: 'wrap' }}>
          <span className="hint">
            已设置 {readyCount} 个夹，已应用 {doneCount} 个
            {run ? `；正在处理 ${run.done + 1}/${run.total}（${run.current}）` : ''}
          </span>
          <div style={{ flex: 1 }} />
          <button
            className="btn sm ghost"
            onClick={requestClose}
            title={busy ? '正在写回白平衡，等这一轮跑完才能关' : '关闭'}
          >
            关闭
          </button>
          <button className="btn sm primary" onClick={() => void applyAll()} disabled={busy || !readyCount}>
            {busy && !run ? '处理中…' : `应用到全部已设置（${readyCount} 个）`}
          </button>
        </div>
      </div>

      {/* 大图精调：复用调色台（吸管 → 自动算色温色调），参数只落在当前文件夹 */}
      {editFolder && curFile && (
        <ColorRoom
          src={barcodeThumbUrl(editFolder.dir, curFile, 1600, thumbVer)}
          srcLow={barcodeThumbUrl(editFolder.dir, curFile, 240, thumbVer)}
          title={editFolder.code}
          meta={curFile}
          badge={`${editFiles.length} 张`}
          note={`当前在调「${editFolder.code}」这个文件夹。点画面里的中性灰取样，只影响这个夹的 ${editFiles.length} 张。`}
          value={params[editKey] || ADJUST_DEFAULTS}
          onChange={(p) => setParams((old) => ({ ...old, [editKey]: p }))}
          sample={sample}
          onSampleChange={setSample}
          filmstrip={filmstrip}
          activeFilmId={filmIdx}
          onSelectFilm={(id) => {
            setFilmIdx(id);
            setSample(null);
          }}
          busy={busy}
          onClose={closeRoom}
          saveBar={
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <span className="hint">
                本夹参数：{summarize(params[editKey]) || '未设置'} · 直接覆盖原文件
              </span>
              <div style={{ flex: 1 }} />
              <button
                className="btn sm ghost"
                disabled={busy}
                onClick={() => setParams((old) => ({ ...old, [editKey]: ADJUST_DEFAULTS }))}
              >
                重置本夹
              </button>
              <button className="btn sm ghost" disabled={busy} onClick={gotoNext}>
                下一夹
              </button>
              <button
                className="btn sm primary"
                disabled={busy || isAdjustDefault(params[editKey])}
                onClick={async () => {
                  const n = await applyOne(editFolder);
                  if (n) gotoNext();
                }}
              >
                {busy ? '处理中…' : `应用到「${editFolder.code}」`}
              </button>
            </div>
          }
        />
      )}
    </div>
  );
}
