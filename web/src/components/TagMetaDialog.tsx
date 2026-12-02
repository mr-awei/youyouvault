import { useMemo, useState } from 'react';
import { api } from '../api';
import type { TagNode } from '../types';
import { IconClose } from './Icons';
import i18n from '../i18n';

/**
 * 标签元数据编辑（Eagle 式：分组 / 颜色 / 父标签）。
 * - 只写 tag_meta，标签本体（images.tags 逗号串）不动，避免双写不一致
 * - 分组可新建，颜色支持预设色板，父标签用于两级层级
 */
interface Props {
  tag: TagNode;
  tags: TagNode[];
  onClose: () => void;
  onSaved: (r: { tags: TagNode[]; groups: string[] }) => void;
  onToast: (msg: string, kind?: 'info' | 'error') => void;
}

const PRESET_COLORS = [
  '#f97316',
  '#ff8a3d',
  '#ffcf5c',
  '#5cd68a',
  '#4db8ff',
  '#8a7dff',
  '#c45cff',
  '#a0a8b8',
];

export default function TagMetaDialog({ tag, tags, onClose, onSaved, onToast }: Props) {
  const [group, setGroup] = useState(tag.group || '');
  const [color, setColor] = useState(tag.color || '');
  const [parent, setParent] = useState(tag.parent || '');
  const [busy, setBusy] = useState(false);

  /** 可选父标签：排除自己与自己的子孙，避免成环 */
  const parentOptions = useMemo(() => {
    const children = new Map<string, string[]>();
    for (const t of tags) {
      if (!t.parent) continue;
      const arr = children.get(t.parent);
      if (arr) arr.push(t.tag);
      else children.set(t.parent, [t.tag]);
    }
    const banned = new Set<string>([tag.tag]);
    const walk = (name: string) => {
      for (const c of children.get(name) || []) {
        if (banned.has(c)) continue;
        banned.add(c);
        walk(c);
      }
    };
    walk(tag.tag);
    return tags.filter((t) => !banned.has(t.tag)).map((t) => t.tag);
  }, [tags, tag.tag]);

  const save = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await api.tagMeta({ tag: tag.tag, group: group.trim(), color: color.trim(), parent });
      onSaved({ tags: r.tags, groups: r.groups });
      onToast(i18n.t('k64fc29d7'));
    } catch (err) {
      onToast((err as Error).message, 'error');
      setBusy(false);
    }
  };

  /**
   * 保存请求还在跑就关窗，onSaved 没人接，标签树里还是旧的分组/颜色。
   * 数据其实已经存上了，但用户看不到 —— 拦一下并说清楚，别让人以为白改了。
   */
  const requestClose = () => {
    if (busy) {
      onToast('正在保存标签，等这一轮跑完再关（关掉标签树不会刷新）');
      return;
    }
    onClose();
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card" style={{ maxWidth: 460 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <b>
            <span className="tag-dot" style={color ? { background: color } : undefined} /> 标签设置 · {tag.tag}
          </b>
          <button
            className="btn ghost sm"
            onClick={requestClose}
            aria-label={i18n.t('kb15d9127')}
            title={busy ? '正在保存，等这一轮跑完才能关' : i18n.t('kb15d9127')}
          >
            <IconClose />
          </button>
        </div>

        <div className="modal-body" style={{ display: 'block' }}>
          <div className="field">
            <label>{i18n.t('k3ad33dab')}</label>
            <input
              className="input"
              style={{ width: '100%' }}
              value={group}
              list="tuku-tag-groups"
              placeholder={i18n.t('kc902e066')}
              autoFocus
              onChange={(e) => setGroup(e.target.value)}
            />
            <datalist id="tuku-tag-groups">
              {[...new Set(tags.map((t) => t.group).filter(Boolean))].map((g) => (
                <option key={g} value={g} />
              ))}
            </datalist>
          </div>

          <div className="field">
            <label>{i18n.t('k6b36c6f7')}</label>
            <div className="tag-color-row">
              <button
                className={`tag-color-chip${!color ? ' active' : ''}`}
                onClick={() => setColor('')}
                title={i18n.t('k36fdab3a')}
              >
                ∅
              </button>
              {PRESET_COLORS.map((c) => (
                <button
                  key={c}
                  className={`tag-color-chip${color.toLowerCase() === c ? ' active' : ''}`}
                  style={{ background: c }}
                  onClick={() => setColor(c)}
                  title={c}
                />
              ))}
              <input
                className="input"
                style={{ width: 100 }}
                value={color}
                placeholder="#f97316"
                onChange={(e) => setColor(e.target.value)}
              />
            </div>
          </div>

          <div className="field">
            <label>{i18n.t('k4edfa9f2')}</label>
            <select className="input" style={{ width: '100%' }} value={parent} onChange={(e) => setParent(e.target.value)}>
              <option value="">{i18n.t('k0900fb88')}</option>
              {parentOptions.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="modal-foot">
          <span style={{ fontSize: 12, color: 'var(--muted)' }}>{i18n.t('kf3d6bfad')}</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn" onClick={requestClose}>
              {i18n.t('k625fb26b')}
            </button>
            <button
              className="btn"
              style={{ background: 'var(--accent)', borderColor: 'transparent', color: '#fff' }}
              disabled={busy}
              onClick={save}
            >
              {busy ? i18n.t('k9b5d32d1') : i18n.t('kbe5fbbe3')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
