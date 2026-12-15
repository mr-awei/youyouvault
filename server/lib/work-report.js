// @ts-check
/**
 * 工作日报 xlsx 生成。
 *
 * 版式以人工核对过的模板为准：
 * - 不输出表头：第一行就是数据，所有单元格水平 + 垂直居中
 * - 日期、今日完成工作、右侧五列（拍摄时长 / 包装安装拆卸 / 总工作时长 / 进度 / 工作成果）
 *   全部纵向合并到最后一行（含「图片上传」行）
 * - 运营列（C）按 SKU 设计单发起人写入，查不到时留空；末尾主管列（M）留空，均不参与合并
 * - 图片上传写在 SKU 列，类别为「其它」
 * - 末尾保留一行空行；所有数据行行高 15
 *
 * 列顺序（共 13 列，与人工模板逐列对齐）：
 *   A 日期 | B 今日完成工作 | C 运营 | D SKU | E 品名 | F 平台 | G 类别 |
 *   H 拍摄时长 | I 包装/安装/拆卸 | J 总工作时长 | K 进度 | L 文件夹截图 | M 主管/组长/带教（空）
 *
 * 注意：这里用 xlsx-js-style 而不是 xlsx，因为社区版 xlsx 写文件会丢掉样式；
 * 模板里的居中与合并都依赖样式信息。
 */
import XLSX from 'xlsx-js-style';
import JSZip from 'jszip';
import { folderShotLayout, REPORT_ROW_HEIGHT_PX } from '../../shared/work-report-layout.mjs';

const COLS = 13;
/** 全表统一居中（与用户确认的版式一致）：水平 + 垂直都居中 */
const CENTER = { alignment: { horizontal: 'center', vertical: 'center' } };
const THIN_BORDER_SIDE = { style: 'thin', color: { rgb: 'FF000000' } };
const TABLE_CELL_STYLE = {
  ...CENTER,
  border: {
    top: THIN_BORDER_SIDE,
    right: THIN_BORDER_SIDE,
    bottom: THIN_BORDER_SIDE,
    left: THIN_BORDER_SIDE,
  },
};

export { folderShotLayout, REPORT_ROW_HEIGHT_PX };

/**
 * @param {{ date: string, rows: { sku: string, name?: string, platform?: string, category?: string, operator?: string }[], folderWidthChars?: number }} input
 * @returns {Buffer}
 */
export function buildWorkReport(input) {
  const date = String(input.date || '');
  const rows = input.rows || [];
  const count = rows.length;
  const folderWidthChars =
    Number(input.folderWidthChars) > 0 ? Number(input.folderWidthChars) : null;
  /** @type {any[][]} */
  const aoa = [];

  rows.forEach((r, i) => {
    aoa.push([
      i === 0 ? date : '',
      i === 0 ? `产品拍摄*${count}` : '',
      String(r.operator || ''), // C 运营：OMS 设计单发起人，查不到为空
      String(r.sku || ''),
      String(r.name || ''),
      String(r.platform || ''),
      String(r.category || '产品/视频拍摄'),
      i === 0 ? '待填' : '',
      i === 0 ? '待填' : '',
      i === 0 ? '待填' : '',
      i === 0 ? '100%' : '',
      i === 0 ? '文件夹截图' : '',
      '', // M 主管/组长/带教：留空给上级填
    ]);
  });

  // 「图片上传」行：文字写在 SKU 列，类别「其它」；其余留空
  aoa.push(['', '', '', '图片上传', '', '', '其它', '', '', '', '', '', '']);
  // 模板末尾还有一行空行
  aoa.push(new Array(COLS).fill(''));

  const ws = XLSX.utils.aoa_to_sheet(aoa);

  const uploadRow = count; // 0 基，「图片上传」行

  /** @type {{ s: { r: number, c: number }, e: { r: number, c: number } }[] } */
  const merges = [
    { s: { r: 0, c: 0 }, e: { r: uploadRow, c: 0 } }, // A 日期（通到图片上传）
    { s: { r: 0, c: 1 }, e: { r: uploadRow, c: 1 } }, // B 今日完成工作（通栏）
    { s: { r: 0, c: 7 }, e: { r: uploadRow, c: 7 } }, // H 拍摄时长（通栏）
    { s: { r: 0, c: 8 }, e: { r: uploadRow, c: 8 } }, // I 包装/安装/拆卸（通栏）
    { s: { r: 0, c: 9 }, e: { r: uploadRow, c: 9 } }, // J 总工作时长（通栏）
    { s: { r: 0, c: 10 }, e: { r: uploadRow, c: 10 } }, // K 进度百分比（通栏）
    { s: { r: 0, c: 11 }, e: { r: uploadRow, c: 11 } }, // L 文件夹截图（通栏）
  ];
  ws['!merges'] = merges;

  const styleCell = (/** @type {number} */ r, /** @type {number} */ c) => {
    const addr = XLSX.utils.encode_cell({ r, c });
    const cell = /** @type {{ s?: unknown } | undefined} */ (ws[addr]);
    if (cell) cell.s = TABLE_CELL_STYLE;
    else ws[addr] = { t: 's', v: '', s: TABLE_CELL_STYLE };
  };
  // 边框只画到「图片上传」行；末尾保留的空行不套表格框线。
  for (let r = 0; r <= uploadRow; r++) {
    for (let c = 0; c < COLS; c++) styleCell(r, c);
  }

  ws['!cols'] = [
    { wch: 12 }, // A 日期
    { wch: 15 }, // B 今日完成工作
    { wch: 10 }, // C 运营
    { wch: 30 }, // D SKU
    { wch: 24 }, // E 品名
    { wch: 10 }, // F 平台
    { wch: 16 }, // G 类别
    { wch: 12 }, // H 拍摄时长
    { wch: 18 }, // I 包装/安装/拆卸
    { wch: 18 }, // J 总工作时长
    { wch: 10 }, // K 进度
    // 有截图时按截图比例、留白和合并区高度给宽；width 直接写 OOXML 字符宽度，避免表格库按 6px 误换算。
    folderWidthChars ? { width: Math.round(folderWidthChars * 100) / 100 } : { wch: 20 }, // L 文件夹截图
    { wch: 16 }, // M 主管/组长/带教（空）
  ];
  ws['!rows'] = Array.from({ length: aoa.length }, () => ({ hpt: 15 }));

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '工作日报');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

const EMU_PER_PIXEL = 9525;

/**
 * 把 PNG 浮动图片锚定到工作表 L 列合并区内部。
 * xlsx-js-style 不支持插图，这里直接向 xlsx zip 注入 drawing/media 部件；
 * 截图 PNG 本身不重新编码，只按计算好的显示尺寸设置 EMU。
 *
 * @param {Buffer} xlsxBuffer buildWorkReport 的产物
 * @param {Buffer} pngBuffer 原始 PNG 字节
 * @param {{x:number,y:number,imageWidth:number,imageHeight:number}} layout
 *   图片相对 L1 左上角的像素偏移和显示尺寸（已预留边框留白）
 * @returns {Promise<Buffer>}
 */
export async function embedFolderShot(xlsxBuffer, pngBuffer, layout) {
  if (!Buffer.isBuffer(xlsxBuffer) || !xlsxBuffer.length) throw new Error('xlsx 内容为空');
  if (!Buffer.isBuffer(pngBuffer) || !pngBuffer.length) return xlsxBuffer;

  const xPx = Math.max(0, Math.round(Number(layout?.x) || 0));
  const yPx = Math.max(0, Math.round(Number(layout?.y) || 0));
  const widthPx = Math.max(1, Math.round(Number(layout?.imageWidth) || 1));
  const heightPx = Math.max(1, Math.round(Number(layout?.imageHeight) || 1));
  const colOff = xPx * EMU_PER_PIXEL;
  const rowOff = yPx * EMU_PER_PIXEL;
  const cx = widthPx * EMU_PER_PIXEL;
  const cy = heightPx * EMU_PER_PIXEL;

  const zip = await JSZip.loadAsync(xlsxBuffer);
  const sheetPath = 'xl/worksheets/sheet1.xml';
  const sheetFile = zip.file(sheetPath);
  if (!sheetFile) throw new Error('xlsx 缺少 worksheet');

  let sheetXml = await sheetFile.async('string');
  const drawingRid = 'rIdFolderShotDrawing';
  if (!sheetXml.includes('<drawing ')) {
    sheetXml = sheetXml.replace(
      '</worksheet>',
      `<drawing r:id="${drawingRid}"/></worksheet>`
    );
    zip.file(sheetPath, sheetXml);
  }

  const sheetRelsPath = 'xl/worksheets/_rels/sheet1.xml.rels';
  const sheetRelsFile = zip.file(sheetRelsPath);
  let sheetRels = sheetRelsFile
    ? await sheetRelsFile.async('string')
    : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;
  if (!sheetRels.includes(`Id="${drawingRid}"`)) {
    sheetRels = sheetRels.replace(
      '</Relationships>',
      `<Relationship Id="${drawingRid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawingFolderShot.xml"/></Relationships>`
    );
    zip.file(sheetRelsPath, sheetRels);
  }

  const imageRid = 'rIdFolderShotImage';
  const drawingXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <xdr:oneCellAnchor>
    <xdr:from>
      <xdr:col>11</xdr:col>
      <xdr:colOff>${colOff}</xdr:colOff>
      <xdr:row>0</xdr:row>
      <xdr:rowOff>${rowOff}</xdr:rowOff>
    </xdr:from>
    <xdr:ext cx="${cx}" cy="${cy}"/>
    <xdr:pic>
      <xdr:nvPicPr>
        <xdr:cNvPr id="1024" name="文件夹截图"/>
        <xdr:cNvPicPr/>
      </xdr:nvPicPr>
      <xdr:blipFill>
        <a:blip r:embed="${imageRid}"/>
        <a:stretch><a:fillRect/></a:stretch>
      </xdr:blipFill>
      <xdr:spPr>
        <a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>
        <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
      </xdr:spPr>
    </xdr:pic>
    <xdr:clientData/>
  </xdr:oneCellAnchor>
</xdr:wsDr>`;
  zip.file('xl/drawings/drawingFolderShot.xml', drawingXml);

  zip.file(
    'xl/drawings/_rels/drawingFolderShot.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="${imageRid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/folder-shot.png"/>
</Relationships>`
  );
  zip.file('xl/media/folder-shot.png', pngBuffer);

  const contentTypesPath = '[Content_Types].xml';
  let contentTypes = await zip.file(contentTypesPath).async('string');
  const drawingOverride =
    '<Override PartName="/xl/drawings/drawingFolderShot.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>';
  if (!contentTypes.includes('/xl/drawings/drawingFolderShot.xml')) {
    contentTypes = contentTypes.replace('</Types>', `${drawingOverride}</Types>`);
    zip.file(contentTypesPath, contentTypes);
  }

  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
