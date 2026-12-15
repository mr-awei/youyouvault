export const REPORT_ROW_HEIGHT_PX: number;
export const FOLDER_SHOT_PADDING_PX: number;
export const FOLDER_SHOT_MAX_WIDTH_PX: number;

export interface FolderShotLayout {
  endRow: number;
  mergeHeight: number;
  colWidth: number;
  excelWidthChars: number;
  imageWidth: number;
  imageHeight: number;
  x: number;
  y: number;
}

export function folderShotLayout(
  sourceWidth: number,
  sourceHeight: number,
  dataRowCount: number
): FolderShotLayout;
