import { IconClose } from './Icons';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import { useJobProgress } from '../hooks/useJobProgress';
import type { AdjustParams, EditJobStatus, EditSaveOptions } from '../types';
import {
  ADJUST_DEFAULTS,
  hasAnyCurve,
  isAdjustDefault,
  isColorGradeDefault,
  isColorMixerDefault,
  isHueSatDefault,
} from '../types';
import { api } from '../api';
import { IconSun } from './Icons';
import ColorRoom, { type FilmstripItem } from './ColorRoom';
import SaveModeBlock, { SAVE_MODE_DEFAULT, type SaveModeState } from './SaveModeBlock';
import type { WbSample } from './AdjustPanel';
import { confirmDialog } from './Dialogs';
import { useDiscardGuard } from '../hooks/useDiscardGuard';
import i18n from '../i18n';

const ADJUST_LABELS: Array<
  [Exclude<keyof AdjustParams, 'curves' | 'hueSat' | 'colorMixer' | 'colorGrade'>, string]
> = [
  ['temperature', i18n.t('kc4985160')],
  ['tint', i18n.t('k7b996e61')],
  ['exposure', i18n.t('k131f6f6b')],
  ['contrast', i18n.t('kadc0d88f')],
  ['highlights', i18n.t('k57b026b7')],
  ['shadows', i18n.t('k803205e3')],
  ['whites', i18n.t('k2fc96b27')],
  ['blacks', i18n.t('k9d2d1f62')],
  ['saturation', i18n.t('kbd05021d')],
  ['vibrance', i18n.t('k2fcb9a85')],
  ['hue', i18n.t('k8b232299')],
  ['clarity', i18n.t('k48f1cd8c')],
  ['sharpen', i18n.t('kab3312d7')],
];

/** 已调项目的摘要，例如「色温 +18 · 高光 -40 · 曲线」 */
function summarize(p: AdjustParams): string {
  const parts = ADJUST_LABELS.filter(([k]) => Math.abs(p[k] as number) >= 0.5).map(
    ([k, label]) => `${label} ${p[k] > 0 ? '+' : ''}${Math.round(p[k] as number)}`
  );
  if (!isHueSatDefault(p.hueSat)) parts.push(p.hueSat.colorize ? i18n.t('kbbed11a8') : i18n.t('k0a2ef31f'));
  if (!isColorMixerDefault(p.colorMixer)) parts.push(i18n.t('kc6ac64d9'));
  if (!isColorGradeDefault(p.colorGrade)) parts.push(i18n.t('k5e41d36a'));
  if (hasAnyCurve(p.curves)) parts.push(i18n.t('k586dc275'));
  return parts.length ? parts.join(' · ') : i18n.t('k25416973');
}

/** 文件所在目录 / 末级目录名：按文件夹分组时用 */
function dirOf(p: string) {
  const s = String(p || '').replace(/[\\/]+$/, '');
  const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
  return i > 0 ? s.slice(0, i) : '';
}
function baseOf(p: string) {
  const s = String(p || '').replace(/[\\/]+$/, '');
  const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
  return i >= 0 ? s.slice(i + 1) : s;
}

interface Props {
  ids: number[];
  /** 预览用的第一张（调色台与直方图都读它） */
  preview?: { src: string; title: string; meta?: string };
  /** 缩略图条：当前页里被选中的图片，点缩略图只换预览对象，参数仍对整批一致 */
  films?: FilmstripItem[];
  /**
   * id → 磁盘绝对路径。给了它才能按文件夹分组：
   * 一次选中多个产品夹时，每个夹单独一套预设，互不串色。
   */
  folderOf?: Record<number, string>;
  onClose: () => void;
  onToast?: (msg: string, kind?: 'info' | 'error') => void;
  /** 任务结束回调（刷新列表，让卡片拿到新尺寸/新缩略图） */
  onDone?: () => void;
}

/**
 * 批量调色（Camera Raw）。
 * - 只选了一个文件夹：一套参数应用到整批（和以前一样）。
 * - 选了多个文件夹：先按文件夹分组，每个文件夹存自己那套「预设」，
 *   一次任务里各用各的参数（服务端 params.adjusts 逐图取），避免同一套色温套到不同光线的夹子。
 * 处理是服务端异步任务（每张要重编码 + 重算指纹/深度特征），这里轮询 /api/edit/job 显示进度。
 */
export default function BulkEditDialog({
  ids,
  preview,
  films,
  folderOf,
  onClose,
  onToast,
  onDone,
}: Props) {
  // 每个文件夹一套参数：key = 文件夹绝对路径，空串 = 拿不到路径时退化成单组
  const [byFolder, setByFolder] = useState<Record<string, AdjustParams | undefined>>({});
  /** 正在编辑预设的文件夹 */
  const [activeKey, setActiveKey] = useState('');
  const [sample, setSample] = useState<WbSample | null>(null);
  const [roomOpen, setRoomOpen] = useState(!!preview);
  // 调色台的缩略图条：切换只换预览对象，参数仍对当前文件夹一致
  const [filmId, setFilmId] = useState<number | null>(null);
  const [job, setJob] = useState<EditJobStatus | null>(null);
  const [starting, setStarting] = useState(false);
  // 保存方式：默认另存副本（原图不动）；目录留空则副本落在各自原图旁边
  const [save, setSave] = useState<SaveModeState>(SAVE_MODE_DEFAULT);
  const saveMode = save.saveMode;
  const startedRef = useRef(false);
  const errCount = useRef(0);
  const [pollErr, setPollErr] = useState('');

  const running = !!job?.running;

  /** 按磁盘文件夹分组（保持选中顺序） */
  const groups = useMemo(() => {
    const map = new Map<string, number[]>();
    for (const id of ids) {
      const path = folderOf?.[id] || '';
      const key = path ? dirOf(path) : '';
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(id);
    }
    return [...map.entries()].map(([key, list]) => ({
      key,
      label: key ? baseOf(key) : '未分文件夹',
      ids: list,
    }));
  }, [ids, folderOf]);

  const multi = groups.length > 1;
  const cur = groups.find((g) => g.key === activeKey) || groups[0];
  const curKey = cur?.key ?? '';
  const adjust = byFolder[curKey] || ADJUST_DEFAULTS;
  const setAdjust = (next: AdjustParams) => setByFolder((prev) => ({ ...prev, [curKey]: next }));

  /** 会真正被处理的文件夹数（多文件夹模式下默认参数的夹子直接跳过，不白写一遍） */
  const readyGroups = groups.filter((g) => {
    const p = byFolder[g.key];
    return !!p && !isAdjustDefault(p);
  });
  const workCount = multi ? readyGroups.reduce((n, g) => n + g.ids.length, 0) : ids.length;
  /**
   * 关窗前确认：调好的预设只存在内存里，点一下 ✕ / 遮罩就全没了。
   * 没有任何一个文件夹调过参数（readyGroups 为空）才直接关 —— 那种情况关掉确实没损失。
   */
  const guardClose = useDiscardGuard(readyGroups.length > 0, onClose, {
    detail: `还有 ${readyGroups.length} 个文件夹的预设没有应用（共 ${workCount} 张），关掉后需要重新调一遍。`,
  });
  /**
   * running 时直接关：任务已经在服务端逐张跑，关窗口不会中断（进度留在任务列表）。
   *
   * 以前这里是 disabled: running，加上 ✕ / 遮罩 / 底部关闭三个按钮全 disabled ——
   * 用户点哪儿都没反应，还以为程序卡死了。预设此时已经交给任务了，也不该再问「没应用」。
   */
  const requestClose = () => {
    if (running) {
      onToast?.('任务在后台继续跑，关掉这个窗口不影响结果；完成后可在任务列表查看', 'info');
      onClose();
      return;
    }
    guardClose();
  };

  const allFilms = useMemo(() => (films || []).filter((f) => f.src), [films]);
  const filmList = useMemo(() => {
    if (!multi || !cur) return allFilms;
    const own = allFilms.filter((f) => cur.ids.includes(f.id));
    return own.length ? own : allFilms;
  }, [allFilms, multi, cur]);
  const activeFilm = filmList.find((f) => f.id === filmId) || filmList[0];
  const pv = activeFilm
    ? { src: activeFilm.src, title: activeFilm.title, meta: activeFilm.meta }
    : preview;

  // 进度走 SSE job 快照；只有在连续 10s 收不到推送时才低频兜底拉接口
  const applyStatus = useCallback(
    (s: EditJobStatus) => {
      errCount.current = 0;
      setPollErr('');
      setJob(s);
      if (!s.running && startedRef.current) {
        startedRef.current = false;
        onDone?.();
        const okCount = s.done;
        const failCount = s.failed;
        onToast?.(
          s.cancelled
            ? i18n.t('k8c04fc3a', { p0: okCount, p1: failCount })
            : i18n.t('k41e0b4f2', { p0: s.op === 'crop' ? i18n.t('k096cbe88') : i18n.t('k9e368d03'), p1: okCount, p2: failCount ? i18n.t('kfb601e6f', { p0: failCount }) : '' })
        );
      }
    },
    [onDone, onToast]
  );

  const pollOnce = useCallback(async () => {
    try {
      applyStatus(await api.editJob());
    } catch (err) {
      // 连续失败说明服务可能断了，不能一直装成「正在处理」
      errCount.current += 1;
      if (errCount.current >= 3) setPollErr((err as Error).message || i18n.t('ke033d67c'));
    }
  }, [applyStatus]);

  useJobProgress((d) => {
    if (d?.edit) applyStatus(d.edit as EditJobStatus);
  }, pollOnce, running);

  /** onlyKey：只处理某个文件夹（调色台里的「保存」就只存当前这个夹） */
  const start = async (onlyKey?: string) => {
    if (starting || running) return;
    // 逐张收集参数：多文件夹时每个文件夹用自己的预设，单文件夹时整批一套
    const plan: { id: number; params: AdjustParams }[] = [];
    if (multi) {
      for (const g of groups) {
        if (onlyKey != null && g.key !== onlyKey) continue;
        const p = byFolder[g.key];
        if (!p || isAdjustDefault(p)) continue;
        for (const id of g.ids) plan.push({ id, params: p });
      }
      if (!plan.length) {
        onToast?.('还没有给任何文件夹调色：先点「编辑预设」给要处理的文件夹设一套参数');
        return;
      }
    } else {
      if (isAdjustDefault(adjust)) {
        onToast?.(i18n.t('kd2e2f62d'));
        return;
      }
      for (const id of ids) plan.push({ id, params: adjust });
    }
    const idList = plan.map((p) => p.id);
    // 覆盖原图是一次性写回 N 个文件，误点就是批量不可逆：先确认
    if (saveMode === 'overwrite') {
      const ok = await confirmDialog(i18n.t('kded21324', { p0: idList.length }));
      if (!ok) return;
    }
    const saveOpts: EditSaveOptions =
      saveMode === 'copy'
        ? { saveMode: 'copy', targetDir: save.targetDir.trim(), addToLibrary: save.addToLibrary }
        : { saveMode: 'overwrite' };
    setStarting(true);
    try {
      const r = await api.batchEdit(
        idList,
        'adjust',
        multi
          ? { adjusts: Object.fromEntries(plan.map((p) => [p.id, p.params])), ...saveOpts }
          : { ...adjust, ...saveOpts }
      );
      setJob(r.job);
      startedRef.current = true;
    } catch (err) {
      onToast?.((err as Error).message || i18n.t('k04979f21'));
    } finally {
      setStarting(false);
    }
  };

  const cancel = async () => {
    try {
      setJob(await api.cancelEditJob());
    } catch {
      /* 忽略 */
    }
  };

  const pct = job && job.total ? Math.round(((job.done + job.failed) / job.total) * 100) : 0;

  // 保存方式：与批量裁切台共用同一段
  const saveModeBlock = (
    <SaveModeBlock
      value={save}
      onChange={(p) => setSave((s) => ({ ...s, ...p }))}
      disabled={running}
      count={workCount}
      overwriteHint={i18n.t('k0d1331a3', { p0: workCount })}
    />
  );

  /** 单文件夹（或拿不到路径）时的老界面：一套参数应用到全部 */
  const singleBody = (
    <div className="bulk-edit-body">
      <p className="bulk-edit-desc">{i18n.t('kfcdf6b50')}</p>
      <div className="bulk-color-entry">
        <div className="bulk-color-summary">
          <b>{summarize(adjust)}</b>
          {!isAdjustDefault(adjust) && (
            <button className="btn xs ghost" disabled={running} onClick={() => setAdjust(ADJUST_DEFAULTS)}>
              {i18n.t('k4b9c3271')}
            </button>
          )}
        </div>
        <button
          className="btn sm primary"
          disabled={running || !pv}
          onClick={() => setRoomOpen(true)}
          title={pv ? i18n.t('kabab8e16') : i18n.t('ke77867ba')}
        >
          <IconSun /> {isAdjustDefault(adjust) ? i18n.t('k4b9c85b0') : i18n.t('k381ee076')}
        </button>
      </div>
      {!pv && <p className="bulk-edit-desc">{i18n.t('ke5e060b5')}</p>}
    </div>
  );

  /** 多文件夹：每行一个文件夹，各自一套预设；可「套用当前」省去重复调整 */
  const groupBody = (
    <div className="bulk-edit-body">
      <p className="bulk-edit-desc">
        已选 {groups.length} 个文件夹、{ids.length} 张：每个文件夹单独一套预设，一次跑完互不串色；
        没设参数的文件夹会跳过（不重写文件）。
      </p>
      <div style={{ display: 'grid', gap: 6, maxHeight: 260, overflowY: 'auto' }}>
        {groups.map((g) => {
          const p = byFolder[g.key];
          const on = !!p && !isAdjustDefault(p);
          const summaryText = p && on ? summarize(p) : '';
          const isCur = g.key === curKey;
          return (
            <div
              key={g.key || 'none'}
              style={{
                display: 'flex',
                gap: 8,
                alignItems: 'center',
                padding: '4px 8px',
                border: `1px solid ${isCur ? 'var(--accent, #4f8cff)' : 'var(--border)'}`,
                borderRadius: 8,
              }}
            >
              <b
                title={g.key}
                style={{
                  fontFamily: 'ui-monospace, Consolas, monospace',
                  fontSize: 12,
                  flex: '0 0 auto',
                  maxWidth: 180,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {g.label}
              </b>
              <span className="hint" style={{ flex: '0 0 auto' }}>
                {g.ids.length} 张
              </span>
              <span
                className="hint"
                style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                title={summaryText}
              >
                {summaryText || '未设置参数（跳过）'}
              </span>
              <button
                className="btn xs"
                disabled={running}
                onClick={() => {
                  setActiveKey(g.key);
                  setFilmId(null);
                  setSample(null);
                  setRoomOpen(true);
                }}
              >
                {on ? '改预设' : '编辑预设'}
              </button>
              {!isCur && (
                <button
                  className="btn xs ghost"
                  disabled={running || isAdjustDefault(adjust)}
                  title="把当前正在编辑的那套参数套到这个文件夹"
                  onClick={() => setByFolder((prev) => ({ ...prev, [g.key]: { ...adjust } }))}
                >
                  套用当前
                </button>
              )}
              {on && (
                <button
                  className="btn xs ghost"
                  disabled={running}
                  onClick={() =>
                    setByFolder((prev) => {
                      const next = { ...prev };
                      delete next[g.key];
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
      </div>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 8, flexWrap: 'wrap' }}>
        <button
          className="btn xs"
          disabled={running || isAdjustDefault(adjust)}
          onClick={() => {
            const p = { ...adjust };
            setByFolder(Object.fromEntries(groups.map((g) => [g.key, { ...p }])));
            onToast?.('已把当前这套预设套到所有文件夹', 'info');
          }}
        >
          当前预设套用到全部文件夹
        </button>
        <button className="btn xs ghost" disabled={running} onClick={() => setByFolder({})}>
          全部清除
        </button>
        <span className="hint">
          将处理 {readyGroups.length} 个文件夹 / {workCount} 张，其余跳过
        </span>
      </div>
    </div>
  );

  return (
    <div className="modal-backdrop">
      <div className="modal-card bulk-edit-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <b>
            批量调色 · 已选 {ids.length} 张
            {multi ? ` · ${groups.length} 个文件夹（各自一套预设）` : ''}
          </b>
          <button
            className="btn sm ghost"
            onClick={requestClose}
            aria-label={i18n.t('kb15d9127')}
            title={running ? '任务在后台继续跑，关掉这个窗口不影响结果' : i18n.t('kb15d9127')}
          >
            <IconClose size={14} />
          </button>
        </div>

        {multi ? groupBody : singleBody}

        {/* 保存方式：默认覆盖原图；另存副本时全部输出到同一目录，原图保留 */}
        <div className="bulk-edit-body">{saveModeBlock}</div>

        {job && (job.total > 0) && (
          <div className="job-banner" style={{ margin: '4px 0' }}>
            <span className={job.running ? 'spin' : ''} />
            <span>
              {job.running
                ? i18n.t('k58f94c3d', { p0: job.label, p1: job.currentTitle || '' })
                : job.cancelled
                  ? i18n.t('k58518d0a')
                  : i18n.t('k13313756')}
            </span>
            <span className="job-meta">
              {job.done + job.failed} / {job.total}（{pct}%）{job.failed ? i18n.t('k1b84532a', { p0: job.failed }) : ''}
            </span>
          </div>
        )}

        {pollErr && running && (
          <p className="bulk-edit-desc" style={{ color: 'var(--err, #e5484d)' }}>
            任务进度读取失败：{pollErr}（仍在重试，可关闭窗口后到图库确认结果）
          </p>
        )}

        <div className="modal-foot">
          <button
            className="btn sm ghost"
            onClick={requestClose}
            title={running ? '任务在后台继续跑，关掉这个窗口不影响结果' : i18n.t('kb15d9127')}
          >
            {i18n.t('kb15d9127')}
          </button>
          {running ? (
            <button className="btn sm danger" onClick={cancel}>
              {i18n.t('k095e938e')}
            </button>
          ) : (
            <button
              className="btn sm primary"
              disabled={starting || !ids.length || (multi ? workCount === 0 : false)}
              onClick={() => void start()}
            >
              {starting
                ? i18n.t('kf6196bb1')
                : saveMode === 'copy'
                  ? i18n.t('k36bd39f5', { p0: workCount })
                  : i18n.t('kaa39c864', { p0: workCount })}
            </button>
          )}
        </div>
      </div>

      {/* 调色台：单文件夹时参数应用到全部；多文件夹时只作用于当前文件夹的预设 */}
      {roomOpen && pv && (
        <ColorRoom
          src={pv.src}
          title={pv.title}
          meta={pv.meta}
          badge={
            multi && cur
              ? `${cur.label} · ${cur.ids.length} 张`
              : i18n.t('k1f4021f4', { p0: ids.length })
          }
          note={
            multi && cur
              ? `当前正在编辑「${cur.label}」这个文件夹的预设，只应用到它的 ${cur.ids.length} 张。`
              : i18n.t('kc34b4d34', { p0: ids.length, p1: pv.title })
          }
          value={adjust}
          onChange={setAdjust}
          sample={sample}
          onSampleChange={setSample}
          filmstrip={filmList}
          activeFilmId={activeFilm?.id}
          onSelectFilm={(id) => {
            setFilmId(id);
            setSample(null);
          }}
          busy={starting || running}
          onClose={() => setRoomOpen(false)}
          saveBar={
            <>
              <div className="cr-save-mode">{saveModeBlock}</div>
              <div className="lb-edit-actions">
                <button
                  className="btn sm ghost"
                  disabled={starting || running}
                  onClick={() => {
                    setAdjust(ADJUST_DEFAULTS);
                    setSample(null);
                  }}
                >
                  {i18n.t('k4b9c3271')}
                </button>
                <button
                  className="btn sm primary"
                  disabled={starting || running || (saveMode === 'overwrite' && isAdjustDefault(adjust))}
                  onClick={() => {
                    setRoomOpen(false);
                    // 多文件夹时只存当前这个文件夹，别在调色台里误把整批都写一遍
                    void start(multi && cur ? cur.key : undefined);
                  }}
                >
                  {starting
                    ? i18n.t('kf6196bb1')
                    : saveMode === 'copy'
                      ? i18n.t('kcc1dafb6', { p0: multi && cur ? cur.ids.length : workCount })
                      : i18n.t('kd9067042', { p0: multi && cur ? cur.ids.length : workCount })}
                </button>
              </div>
            </>
          }
        />
      )}
    </div>
  );
}
