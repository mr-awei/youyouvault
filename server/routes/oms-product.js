// @ts-check
/**
 * 产品图上传（OMS「产品图库 → 摄影师拍摄图」）。
 *
 * 所有上传接口只在用户明确点击「上传文件夹」时调用，不做任何自动上传。
 * 这个模块只负责：核对后台名称、把本地 SKU 文件夹里的图片传到 OSS、写回产品图库记录。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { omsClient } from '../lib/oms.js';
import {
  buildWorkReport,
  embedFolderShot,
  folderShotLayout,
} from '../lib/work-report.js';
import { collectImages } from '../lib/barcode-split.js';

const IMAGE_EXT = /\.(jpe?g|png|webp|bmp|tiff?|heic|heif)$/i;

/** 本地日期 YYYY-MM-DD：toISOString 是 UTC，东八区 0~8 点会变成前一天 */
function localToday() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 用户输入类错误：按 400 返回，别当成服务端 500 刷错误日志 */
function userError(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function assertDir(input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw userError('请选择文件夹');
  if (!path.isAbsolute(raw)) throw userError(`文件夹必须是绝对路径（收到：${raw}）`);
  const abs = path.resolve(raw);
  let st;
  try {
    st = fs.statSync(abs);
  } catch {
    throw userError(`文件夹不存在：${abs}`);
  }
  if (!st.isDirectory()) throw userError(`不是文件夹：${abs}`);
  return abs;
}

function normalizeName(value) {
  return String(value || '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

/** 目录名像完整编码（46200-Y01Y0001-QD08）就当成 SKU 文件夹，否则当分类容器 */
const CODE_DIR_RE = /^\d{4,6}(?:-|$)/;

async function folderRow(abs) {
  const files = await collectImages(abs);
  const st = await fsp.stat(abs).catch(() => null);
  const name = path.basename(abs);
  return {
    name,
    sku: name,
    dir: abs,
    imageCount: files.filter((f) => IMAGE_EXT.test(f.rel)).length,
    mtime: st ? st.mtime.toISOString() : '',
  };
}

/**
 * 列出 SKU 文件夹。默认只列根目录下一级；
 * 开了「日期下一级分类」（日期/eBay/编码）时 SKU 在第二层，传 depth=2 穿透分类目录。
 * 分类目录名不会是完整编码，所以按目录名判断要不要继续下钻。
 * 根目录本身就是 SKU 文件夹（没有子目录）时，返回单行。
 */
export async function listSkuFolders(root, depth = 1) {
  const readDirs = async (dir) => {
    try {
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      return entries.filter(
        (e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules'
      );
    } catch {
      return [];
    }
  };

  const rows = [];
  const walk = async (dir, level) => {
    for (const d of await readDirs(dir)) {
      const abs = path.join(dir, d.name);
      const descend = level + 1 < depth && !CODE_DIR_RE.test(d.name);
      if (descend && (await readDirs(abs)).length) {
        await walk(abs, level + 1);
        continue;
      }
      rows.push(await folderRow(abs));
    }
  };
  await walk(root, 0);
  if (!rows.length && !(await readDirs(root)).length) return [await folderRow(root)];
  rows.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
  return rows;
}

/** 渲染 SKU 文件夹清单 PNG；接口预览和 Excel 内嵌共用这一份实现。 */
export async function renderFolderShot(root, depth = 1) {
  const rows = await listSkuFolders(root, depth);
  const lineH = 34;
  const top = 54;
  const width = 900;
  const height = top + Math.max(1, rows.length) * lineH + 28;
  const esc = (s) =>
    String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  const fmt = (iso) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  const lines = (rows.length ? rows : [{ sku: '（没有子文件夹）', mtime: '' }])
    .map(
      (r, i) =>
        `<text x="64" y="${top + i * lineH}" font-family="Consolas, 'Microsoft YaHei', sans-serif" font-size="15" fill="#1f2937">${esc(r.sku)}</text>` +
        `<text x="520" y="${top + i * lineH}" font-family="Consolas, 'Microsoft YaHei', sans-serif" font-size="14" fill="#4b5563">${esc(fmt(r.mtime))}</text>` +
        `<text x="760" y="${top + i * lineH}" font-family="Consolas, 'Microsoft YaHei', sans-serif" font-size="14" fill="#4b5563">文件夹</text>`
    )
    .join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <rect width="100%" height="100%" fill="#ffffff"/>
    <text x="64" y="28" font-family="'Microsoft YaHei', sans-serif" font-size="16" font-weight="600" fill="#111827">文件夹</text>
    <text x="520" y="28" font-family="'Microsoft YaHei', sans-serif" font-size="15" font-weight="600" fill="#111827">修改日期</text>
    <text x="760" y="28" font-family="'Microsoft YaHei', sans-serif" font-size="15" font-weight="600" fill="#111827">类型</text>
    <line x1="52" y1="38" x2="${width - 32}" y2="38" stroke="#e5e7eb" stroke-width="1"/>
    ${lines}
  </svg>`;
  const buffer = await sharp(Buffer.from(svg)).png().toBuffer();
  return { buffer, width, height, rows };
}

export function register(app, ctx) {
  const { asyncRoute } = ctx;

  /* 扫描根目录，列出 SKU 子文件夹与图片数（只读） */
  app.post(
    '/api/oms/product/scan',
    asyncRoute(async (req, res) => {
      const root = assertDir(req.body?.dir);
      const rows = await listSkuFolders(root);
      res.json({ ok: true, root, rows });
    })
  );

  /* 按完整 SKU 查后台产品图库记录（只读，不写任何东西） */
  app.post(
    '/api/oms/product/lookup',
    asyncRoute(async (req, res) => {
      const sku = String(req.body?.sku || '').trim();
      if (!sku) return res.status(400).json({ error: '请填写完整 SKU' });
      const detail = await omsClient.getProductGallery(sku);
      if (!detail) {
        // 新 SKU 第一次上传前还没有图库记录：只要 OMS 里能查到产品名，就按 0 张返回，
        // 让前端可以继续走上传（上传时再创建记录）。
        const name = await omsClient.resolveProductName(sku, null).catch(() => '');
        if (!name) return res.status(404).json({ error: 'OMS 产品图库没有这个 SKU 的记录' });
        return res.json({
          ok: true,
          sku,
          displayName: name,
          platform: '',
          type: '1',
          shootCount: 0,
          totalCount: 0,
        });
      }
      const ids = String(detail.ossIds || '')
        .split(',')
        .filter(Boolean);
      res.json({
        ok: true,
        sku: detail.sku || sku,
        displayName: detail.displayName || '',
        platform: detail.platform || '',
        type: detail.type || '',
        shootCount: Array.isArray(detail.shootFiles) ? detail.shootFiles.length : 0,
        totalCount: ids.length,
      });
    })
  );

  /**
   * 上传一个 SKU 文件夹到「摄影师拍摄图」。
   * 前置条件：后台 displayName 必须与用户填写的记录名称一致；不一致返回 409，不上传。
   * 这是写接口，只允许由前端「上传文件夹」按钮点击触发。
   */
  app.post(
    '/api/oms/product/upload',
    asyncRoute(async (req, res) => {
      const sku = String(req.body?.sku || '').trim();
      const dir = assertDir(req.body?.dir);
      // 记录名称可以为空：直接选本地已有文件夹上传时没有「产品名」这一步，
      // 只有用户明确填了名称才做核对，否则按后台名称上传，别把人挡在报错里。
      const expectedName = String(req.body?.expectedName || '').trim();
      if (!sku) return res.status(400).json({ error: '请填写完整 SKU' });

      const detail = await omsClient.getProductGallery(sku);
      // 新 SKU 还没有「产品图库」记录时，用视觉拍摄 / 设计单里的产品名核对。
      // 两边都拿不到名字才放行，首次上传会由 saveProductGalleryFiles 创建记录。
      const omsName =
        String(detail?.displayName || '').trim() ||
        (await omsClient.resolveProductName(sku, detail).catch(() => ''));
      if (expectedName && omsName && normalizeName(omsName) !== normalizeName(expectedName)) {
        return res.status(409).json({
          error: `后台名称「${omsName || '—'}」与记录名称「${expectedName}」不一致，已停止上传，请先核对`,
          code: 'name_mismatch',
          sku,
          displayName: omsName,
          expectedName,
        });
      }

      const files = (await collectImages(dir)).filter((f) => IMAGE_EXT.test(f.rel));
      if (!files.length) return res.status(400).json({ error: '这个文件夹里没有可上传的图片' });

      // 后台已有同名原图就跳过，避免重复点「上传文件夹」时把同一批图再传一遍
      const existingNames = new Set(
        (Array.isArray(detail?.shootFiles) ? detail.shootFiles : [])
          .map((f) => String(f?.originalName || '').toLowerCase())
          .filter(Boolean)
      );
      const pending = files.filter(
        (f) => !existingNames.has(`${sku}/${path.basename(f.rel)}`.toLowerCase())
      );
      const skipped = files.length - pending.length;
      if (!pending.length) {
        return res.json({
          ok: true,
          sku,
          displayName: detail?.displayName || omsName || expectedName,
          uploaded: 0,
          skipped,
          failed: [],
          total: files.length,
          shootCount: Array.isArray(detail?.shootFiles) ? detail.shootFiles.length : 0,
        });
      }

      const uploaded = [];
      const failed = [];
      for (const f of pending) {
        try {
          uploaded.push(await omsClient.uploadOssFile(f.abs, path.basename(f.rel), sku));
        } catch (err) {
          failed.push({
            file: f.rel,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (!uploaded.length) {
        return res.status(502).json({ error: '所有图片都上传失败', failed });
      }
      let saved;
      try {
        saved = await omsClient.saveProductGalleryFiles(sku, uploaded, expectedName);
      } catch (err) {
        return res.status(502).json({
          error: `图片已传到 OSS，但写回产品图库失败：${err instanceof Error ? err.message : String(err)}`,
          uploaded: uploaded.length,
          failed,
        });
      }
      res.json({
        ok: true,
        sku,
        displayName: saved?.displayName || detail?.displayName || expectedName,
        uploaded: uploaded.length,
        skipped,
        failed,
        total: files.length,
        shootCount: Array.isArray(saved?.shootFiles) ? saved.shootFiles.length : 0,
      });
    })
  );

  /* 生成可复制的工作日报 xlsx。时长留空给用户填。 */
  app.post(
    '/api/oms/product/report',
    asyncRoute(async (req, res) => {
      const date = String(req.body?.date || localToday()).trim();
      const input = Array.isArray(req.body?.rows) ? req.body.rows : [];
      const rows = input
        .map((r) => ({
          sku: String(r?.sku || '').trim(),
          name: String(r?.name || '').trim(),
          platform: String(r?.platform || '').trim(),
          category: String(r?.category || '产品/视频拍摄').trim(),
          operator: String(r?.operator || '').trim(),
        }))
        .filter((r) => r.sku);
      if (!rows.length) return res.status(400).json({ error: '没有可导出的 SKU' });

      // 前端复制表可能尚未批量解析发起人；导出 Excel 时服务端兜底一次。
      // OMS 不可用/未登录不能挡住工时表，运营列保留为空。
      const missing = rows.filter((r) => !r.operator).map((r) => r.sku);
      if (missing.length) {
        try {
          const operators = await omsClient.resolveOperators(missing);
          for (const row of rows) {
            if (!row.operator) row.operator = operators[row.sku] || '';
          }
        } catch {
          /* 运营列是补充信息，查询失败仍生成报表 */
        }
      }

      // 报表生成时直接把 SKU 文件夹清单嵌入 L 列，不让用户再手动复制截图、切 Excel 粘贴。
      const shotDir = String(req.body?.shotDir || '').trim();
      let shot = null;
      if (shotDir) {
        try {
          const shotDepth = Math.min(2, Math.max(1, Number(req.body?.shotDepth) || 1));
          shot = await renderFolderShot(assertDir(shotDir), shotDepth);
        } catch {
          // 截图只是报表辅助信息：目录暂时不可读时仍返回 Excel，L 列保留占位。
          shot = null;
        }
      }

      const layout = shot ? folderShotLayout(shot.width, shot.height, rows.length) : null;
      let buf = buildWorkReport({ date, rows, folderWidthChars: layout?.excelWidthChars });

      if (shot && layout) {
        try {
          buf = await embedFolderShot(buf, shot.buffer, layout);
        } catch {
          // 图片注入失败不挡 Excel 下载，L 列保留“文件夹截图”占位。
        }
      }

      res.setHeader(
        'Content-Disposition',
        `attachment; filename="work-report-${date}.xlsx"; filename*=UTF-8''${encodeURIComponent(`工作日报-${date}.xlsx`)}`
      );
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.send(buf);
    })
  );

  /* 文件夹截图：给「工作成果」列用，列出 SKU 文件夹与修改时间 */
  app.get(
    '/api/oms/product/folder-shot',
    asyncRoute(async (req, res) => {
      const root = assertDir(String(req.query.dir || ''));
      // depth=2 用于「日期/分类/编码」这种层级：截图仍要列到 SKU 层
      const depth = Math.min(2, Math.max(1, Number(req.query.depth) || 1));
      const shot = await renderFolderShot(root, depth);
      let buffer = shot.buffer;
      const cellRows = Number(req.query.cellRows);
      if (Number.isFinite(cellRows) && cellRows >= 0) {
        const layout = folderShotLayout(shot.width, shot.height, cellRows);
        buffer = await sharp(buffer)
          .resize(layout.imageWidth, layout.imageHeight, { fit: 'fill' })
          .png()
          .toBuffer();
      }
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store');
      res.send(buffer);
    })
  );
}
