// 工作日报 L 列截图的统一尺寸规则：Excel 生成、接口出图、复制表格 HTML 共用。

/** Excel 数据行高 15pt，按 96 DPI 换算为 20px。 */
export const REPORT_ROW_HEIGHT_PX = 20;

/** 截图与 L 列边框之间的留白，避免贴边或被网格线压住。 */
export const FOLDER_SHOT_PADDING_PX = 8;

/** 截图最大显示宽度；行数很少时不要把 L 列撑得过宽。 */
export const FOLDER_SHOT_MAX_WIDTH_PX = 520;

/**
 * OOXML 列宽字符单位到 Excel 实际像素的经验换算。
 * Calibri 11 下 Excel/WPS 渲染约为 7.33px/字符；不能用表格库内部的 6px 估算，
 * 否则动态 L 列会明显偏宽，截图右侧出现大块空白。
 */
const EXCEL_COL_WIDTH_PX_PER_CHAR = 7.33;

/**
 * 按 L 合并区和截图原始比例计算居中显示尺寸。
 *
 * @param {number} sourceWidth 截图原始像素宽
 * @param {number} sourceHeight 截图原始像素高
 * @param {number} dataRowCount SKU 数据行数（合并区还包含 1 行“图片上传”）
 */
export function folderShotLayout(sourceWidth, sourceHeight, dataRowCount) {
  const rows = Math.max(0, Number(dataRowCount) || 0);
  const mergeHeight = (rows + 1) * REPORT_ROW_HEIGHT_PX;
  const padding = FOLDER_SHOT_PADDING_PX;
  const maxImageWidth = FOLDER_SHOT_MAX_WIDTH_PX - padding * 2;
  const maxImageHeight = Math.max(1, mergeHeight - padding * 2);
  const srcW = Math.max(1, Number(sourceWidth) || 900);
  const srcH = Math.max(1, Number(sourceHeight) || 1);

  const scale = Math.min(maxImageWidth / srcW, maxImageHeight / srcH);
  const imageWidth = Math.max(1, Math.round(srcW * scale));
  const imageHeight = Math.max(1, Math.round(srcH * scale));
  const colWidth = imageWidth + padding * 2;
  const x = Math.round((colWidth - imageWidth) / 2);
  const y = Math.round((mergeHeight - imageHeight) / 2);
  const excelWidthChars = colWidth / EXCEL_COL_WIDTH_PX_PER_CHAR;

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
