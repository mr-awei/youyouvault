// 工作日报 L 列截图的统一尺寸规则：Excel 生成、接口出图、复制表格 HTML 共用。

/** Excel 数据行高 15pt，按 96 DPI 换算为 20px。 */
export const REPORT_ROW_HEIGHT_PX = 20;

/** 截图与 L 列边框之间的留白，避免贴边或被网格线压住。 */
export const FOLDER_SHOT_PADDING_PX = 8;

/** 列宽额外余量：粘贴到已有模板时抵消单元格边框 / 内部留白，保证截图落在边框内。 */
export const FOLDER_SHOT_WIDTH_EXTRA_PX = 8;

/** 截图最大显示宽度；行数很少时不要把 L 列撑得过宽。 */
export const FOLDER_SHOT_MAX_WIDTH_PX = 520;

/**
 * Excel 列宽字符单位 → 像素（Calibri 11，MDW=7）：
 *   px = trunc(((256 * chars + trunc(128 / 7)) / 256) * 7) + 5
 * 旧实现按 7.33px/字符 估算，实际每列少算十几像素，截图右侧会越过 L 列边框。
 */
const EXCEL_MDW_PX = 7;
const EXCEL_GRID_PX = 5;

/** 目标像素宽 → 保证实际渲染宽度不小于它的 Excel 字符宽度（向上取到 0.01）。 */
export function excelColWidthChars(pixelWidth) {
  const px = Math.max(1, Number(pixelWidth) || 1);
  const raw =
    (((px - EXCEL_GRID_PX) * 256) / EXCEL_MDW_PX - Math.trunc(128 / EXCEL_MDW_PX)) / 256;
  return Math.ceil(raw * 100) / 100;
}

/** Excel 字符宽度 → 实际渲染像素宽（用于单测校验不越界）。 */
export function excelColWidthPx(chars) {
  const w = Math.max(0, Number(chars) || 0);
  return Math.trunc(((256 * w + Math.trunc(128 / EXCEL_MDW_PX)) / 256) * EXCEL_MDW_PX) + EXCEL_GRID_PX;
}

/**
 * 按 L 合并区和截图原始比例计算居中显示尺寸。
 * 宽、高同时约束；列宽按 Excel 真实像素换算并预留余量，保证截图四边都在边框内。
 *
 * @param {number} sourceWidth 截图原始像素宽
 * @param {number} sourceHeight 截图原始像素高
 * @param {number} dataRowCount SKU 数据行数（合并区还包含 1 行“图片上传”）
 */
export function folderShotLayout(sourceWidth, sourceHeight, dataRowCount) {
  const rows = Math.max(0, Number(dataRowCount) || 0);
  const mergeHeight = (rows + 1) * REPORT_ROW_HEIGHT_PX;
  const padding = FOLDER_SHOT_PADDING_PX;
  const extraWidth = FOLDER_SHOT_WIDTH_EXTRA_PX;
  const maxImageWidth = FOLDER_SHOT_MAX_WIDTH_PX - padding * 2 - extraWidth;
  const maxImageHeight = Math.max(1, mergeHeight - padding * 2);
  const srcW = Math.max(1, Number(sourceWidth) || 900);
  const srcH = Math.max(1, Number(sourceHeight) || 1);

  const scale = Math.min(maxImageWidth / srcW, maxImageHeight / srcH);
  const imageWidth = Math.max(1, Math.round(srcW * scale));
  const imageHeight = Math.max(1, Math.round(srcH * scale));
  const colWidth = imageWidth + padding * 2 + extraWidth;
  const x = Math.round((colWidth - imageWidth) / 2);
  const y = Math.round((mergeHeight - imageHeight) / 2);
  const excelWidthChars = excelColWidthChars(colWidth);

  return {
    endRow: rows + 1,
    mergeHeight,
    colWidth,
    excelWidthChars,
    imageWidth,
    imageHeight,
    x,
    y,
  };
}