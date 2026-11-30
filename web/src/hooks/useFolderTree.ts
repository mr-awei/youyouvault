import { useCallback, useEffect, useState } from 'react';
import { api, quiet } from '../api';
import { subscribeEvents } from '../events';
import type { FolderNode, ImageItem } from '../types';
import { confirmDialog, promptDialog } from '../components/Dialogs';
import i18n from '../i18n';

type Toast = (msg: string, kind?: 'info' | 'error') => void;

/**
 * 虚拟文件夹树：进入 / 新建 / 改名 / 打标签 / 排序 / 删除，以及隐私夹的解锁弹窗状态。
 * 文件夹只是归类关系，任何操作都不会动素材文件本身。
 */
export function useFolderTree({
  showToast,
  items,
  load,
  refreshStats,
  initialFolderId,
  showGallery,
}: {
  showToast: Toast;
  items: ImageItem[];
  load: (page: number, reset: boolean) => Promise<void>;
  refreshStats: () => void;
  /** 首屏可从 URL 直接落到某个文件夹（分享链接 / 刷新还原） */
  initialFolderId: number | null;
  /** 进入文件夹要切回图库视图（视图由 App 管，hook 不碰路由） */
  showGallery: () => void;
}) {
  const [folders, setFolders] = useState<FolderNode[]>([]);
  const [folderId, setFolderId] = useState<number | null>(initialFolderId);
  // 隐私空间的密码弹窗目标（null = 关闭）
  const [lockFolderId, setLockFolderId] = useState<number | null>(null);

  const reload = useCallback(() => {
    api
      .folders()
      .then((r) => setFolders(r.folders))
      .catch(quiet);
  }, []);

  /**
   * 后台自动建夹的推送：导入素材、条码入库都会在磁盘层级下新建一串文件夹，
   * 以前前端完全收不到通知，树要等彻底退出软件重开才正确（用户反馈过多次）。
   * 两个来源：
   *   - folders：服务端 folders.js 建夹/删夹后合并推送（已按 0.8s 合并）；
   *   - library：导入进度与「监听自动入库」也会改夹里的张数，但没有新建夹时
   *     不会触发 folders。只认导入相关的那几条，普通写操作的 { path } 不重拉树。
   * 这里再防抖 300ms：导入期间每秒最多重拉一次。
   */
  useEffect(() => {
    let timer = 0;
    const scheduleReload = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => reload(), 300);
    };
    const offFolders = subscribeEvents('folders', scheduleReload);
    const offLibrary = subscribeEvents('library', (d) => {
      if (d?.source === 'ingest' || d?.running === true || d?.imported != null) scheduleReload();
    });
    return () => {
      offFolders();
      offLibrary();
      window.clearTimeout(timer);
    };
  }, [reload]);

  // 进入某个文件夹（含后代聚合视图）
  const enterFolder = useCallback(
    (id: number) => {
      const f = folders.find((x) => x.id === id);
      // 已加锁且本次会话没解锁：先要密码，别让用户白等一次 403
      if (f?.locked && !f.unlocked) {
        setLockFolderId(id);
        return;
      }
      showGallery();
      setFolderId(id);
    },
    [folders, showGallery]
  );

  const lockFolder = lockFolderId != null ? folders.find((f) => f.id === lockFolderId) || null : null;

  // 新建虚拟文件夹（根级 parentId=null 或某夹下）
  const createFolderAt = useCallback(
    async (parentId: number | null) => {
      const name = await promptDialog(parentId == null ? i18n.t('kf3a485df') : i18n.t('kbefd04b3'), '', i18n.t('ka98473f2'));
      if (name === null) return;
      if (!name.trim()) return showToast(i18n.t('k27c413df'));
      try {
        const r = await api.createFolder(name.trim(), parentId);
        setFolders(r.folders);
      } catch (err) {
        showToast((err as Error).message);
      }
    },
    [showToast]
  );

  // 重命名文件夹
  const renameFolderAt = useCallback(
    async (id: number) => {
      const folder = folders.find((f) => f.id === id);
      const name = await promptDialog(i18n.t('kebc40c02'), folder?.name || '', i18n.t('ke4decf94'));
      if (name === null || !name.trim()) return;
      try {
        const r = await api.renameFolder(id, name.trim());
        setFolders(r.folders);
      } catch (err) {
        showToast((err as Error).message);
      }
    },
    [folders, showToast]
  );

  /**
   * 文件夹标签：夹上打标签，夹内素材在搜索/筛选时自动继承（Eagle 的老习惯）。
   * 只写 folders.tags，图片记录不动 —— 撤销只要把标签清掉，不用逐张回滚。
   */
  const editFolderTags = useCallback(
    async (id: number) => {
      const folder = folders.find((f) => f.id === id);
      const cur = String(folder?.tags || '');
      const next = await promptDialog(i18n.t('k3604445c'), cur, i18n.t('kebccf23b'));
      if (next === null) return;
      const tags = next
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
      try {
        const r = await api.setFolderTags(id, tags);
        setFolders(r.folders);
        showToast(tags.length ? i18n.t('k8779e639', { p0: folder?.name || i18n.t('k1f4c1042'), p1: tags.length }) : i18n.t('kc6733453'));
        refreshStats();
      } catch (err) {
        showToast((err as Error).message);
      }
    },
    [folders, showToast, refreshStats]
  );

  /**
   * 手动排序：把拖动的几张插到目标卡片后面，把整份新顺序发给后端。
   * 只在文件夹视图里有意义（同一张图在不同夹可以有不同的位置）。
   */
  const reorderInFolder = useCallback(
    async (dragIds: number[], targetId: number) => {
      if (!folderId) {
        showToast(i18n.t('k2947f066'));
        return;
      }
      const ids = items.map((i) => i.id);
      const moving = ids.filter((id) => dragIds.includes(id));
      if (!moving.length) return;
      const rest = ids.filter((id) => !dragIds.includes(id));
      const at = rest.indexOf(targetId);
      if (at < 0) return;
      const next = [...rest.slice(0, at + 1), ...moving, ...rest.slice(at + 1)];
      try {
        await api.reorderFolder(folderId, next);
        // 拖放只在 sort=manual 且已打开文件夹时才启用，这里不必再改筛选，按当前排序重取即可
        load(1, true);
      } catch (err) {
        showToast((err as Error).message);
      }
    },
    [folderId, items, load, showToast]
  );

  // 删除文件夹（仅解除关联，不删图片）
  const deleteFolderAt = useCallback(
    async (id: number) => {
      const folder = folders.find((f) => f.id === id);
      const ok = await confirmDialog(i18n.t('k45275f6b', { p0: folder?.name || '' }));
      if (!ok) return;
      try {
        const r = await api.deleteFolder(id);
        setFolders(r.folders);
        if (folderId === id) setFolderId(null); // 删的是当前视图，退回全库
      } catch (err) {
        showToast((err as Error).message);
      }
    },
    [folders, folderId, showToast]
  );

  /** 文件夹同父级拖动排序：把 dragId 插到 targetId 前/后，整份新顺序发给后端 */
  const reorderFoldersAt = useCallback(
    async (dragId: number, targetId: number, position: 'before' | 'after') => {
      const target = folders.find((f) => f.id === targetId);
      if (!target) return;
      const parent = target.parent_id ?? null;
      const siblings = folders
        .filter((f) => (f.parent_id ?? null) === parent)
        .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0) || a.name.localeCompare(b.name, 'zh-Hans-CN'));
      const dragged = siblings.find((f) => f.id === dragId);
      if (!dragged) return;
      const without = siblings.filter((f) => f.id !== dragId);
      const at = without.findIndex((f) => f.id === targetId);
      if (at < 0) return;
      const next = [...without];
      next.splice(position === 'before' ? at : at + 1, 0, dragged);
      try {
        const r = await api.reorderFolders(parent, next.map((f) => f.id));
        setFolders(r.folders);
      } catch (err) {
        showToast((err as Error).message);
      }
    },
    [folders, showToast]
  );

  /** 拖图到文件夹卡片上：归档并刷新夹上的数量/封面 */
  const dropImagesOnFolderAt = useCallback(
    async (targetFolderId: number, ids: number[]) => {
      try {
        const r = await api.addToFolder(targetFolderId, ids);
        showToast(i18n.t('kf5153cc2', { p0: ids.length, p1: r.added }));
        reload();
      } catch (err) {
        showToast((err as Error).message);
      }
    },
    [reload, showToast]
  );

  /** 侧栏文件夹树接收拖入的素材（拖拽归类，Eagle 式交互） */
  const dropImagesIntoFolder = useCallback(
    async (targetId: number, ids: number[]) => {
      if (!ids.length) return;
      try {
        const res = await api.addToFolder(targetId, ids);
        setFolders(res.folders);
        showToast(res.added ? i18n.t('k84314bf6', { p0: res.added }) : i18n.t('ke5024bf6'));
      } catch (err) {
        showToast((err as Error).message);
      }
    },
    [showToast]
  );

  return {
    folders,
    setFolders,
    reload,
    folderId,
    setFolderId,
    enterFolder,
    lockFolderId,
    setLockFolderId,
    lockFolder,
    createFolderAt,
    renameFolderAt,
    editFolderTags,
    reorderInFolder,
    deleteFolderAt,
    reorderFoldersAt,
    dropImagesOnFolderAt,
    dropImagesIntoFolder,
  };
}
