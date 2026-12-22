/**
 * 条码核对页的「把某张产品图当条码照片，拆成新组」。
 *
 * 现场偶尔有送货单拍得很暗（欠曝）或者被挡住半张，自动判黄没认出来，
 * 这张条码照就留在了上一个产品的图里，后面那批产品也跟着并进了同一组。
 * 用户在核对页把那张图勾上重读、读出编码之后，就由这里改写分组结构：
 *   - 该图成为新组的条码照片，不再算产品图；
 *   - 同一组里排在它后面的产品图，一起归到新组（跟「先拍条码、再拍产品」的顺序一致）；
 *   - 它前面的图仍属于原产品。
 *
 * 抽成纯函数是为了能单测：分组改错会让整批文件夹都落到错的 SKU 上，
 * 比识别失败更难发现。前端只负责把异步读出的编码塞进 hits。
 */

/** 与 BarcodeGroup 结构一致；不 import 是为了让单测能直接加载这个文件 */
export interface SplitGroup {
  code: string;
  candidates: string[];
  rawText: string;
  barcodeText: string;
  barcodeFile: string;
  files: string[];
  warnings: { code: string; text: string }[];
}

/** 一张图重读出来的编码信息 */
export interface BarcodeHit {
  code: string;
  candidates?: string[];
  rawText?: string;
  barcodeText?: string;
}

export interface SplitResult<T> {
  groups: SplitGroup[];
  /** 与 groups 一一对应；原组沿用旧条目，新组由 makeEdit 生成 */
  edits: T[];
  /** 新拆出来的组（index 对应 edits 下标），按拆分顺序排列 */
  created: { index: number; file: string; code: string }[];
}

/**
 * @param groups 当前分组
 * @param edits 与 groups 一一对应的编辑状态（编码 / 产品名等，由调用方定义结构）
 * @param hits 文件名 → 重读结果；只有带 code 的才会被拆分
 * @param makeEdit 新组的初始编辑状态
 */
export interface SplitUngroupedResult<T> {
  /** 第一张命中的条码照之前仍留在未分组的图 */
  ungrouped: string[];
  groups: SplitGroup[];
  edits: T[];
  created: { index: number; file: string; code: string }[];
}

/**
 * 未分组图片（首个条码之前）里挑出的条码照单独成组：
 * 第一张命中条码之前的图保持未分组；条码照成为新组；它后面的图跟到该组。
 */
export function splitUngroupedAtBarcodes<T>(
  ungrouped: string[],
  hits: Map<string, BarcodeHit>,
  makeEdit: (hit: BarcodeHit) => T
): SplitUngroupedResult<T> {
  const firstAt = ungrouped.findIndex((file) => hits.has(file));
  if (firstAt < 0) return { ungrouped, groups: [], edits: [], created: [] };
  const groups: SplitGroup[] = [];
  const edits: T[] = [];
  const created: { index: number; file: string; code: string }[] = [];
  let current: SplitGroup | null = null;
  for (const file of ungrouped.slice(firstAt)) {
    const hit = hits.get(file);
    if (hit) {
      current = {
        code: hit.code || '',
        candidates: hit.candidates ? [...hit.candidates] : [],
        rawText: hit.rawText || '',
        barcodeText: hit.barcodeText || '',
        barcodeFile: file,
        files: [],
        warnings: [],
      };
      groups.push(current);
      edits.push(makeEdit(hit));
      created.push({ index: groups.length - 1, file, code: hit.code || '' });
    } else if (current) {
      current.files.push(file);
    }
  }
  return { ungrouped: ungrouped.slice(0, firstAt), groups, edits, created };
}

export function splitGroupsAtBarcodes<T>(
  groups: SplitGroup[],
  edits: T[],
  hits: Map<string, BarcodeHit>,
  makeEdit: (hit: BarcodeHit) => T
): SplitResult<T> {
  const outGroups: SplitGroup[] = [];
  const outEdits: T[] = [];
  const created: { index: number; file: string; code: string }[] = [];

  groups.forEach((group, gi) => {
    const picks = group.files
      .map((file, at) => ({ file, at }))
      .filter((x) => hits.has(x.file));
    if (!picks.length) {
      outGroups.push(group);
      outEdits.push(edits[gi]);
      return;
    }
    let start = 0;
    picks.forEach((pick, k) => {
      if (k === 0) {
        // 第一张条码之前的图仍属于原产品
        outGroups.push({ ...group, files: group.files.slice(0, pick.at) });
        outEdits.push(edits[gi]);
      } else {
        // 两张条码之间夹着的图归前一个新组
        outGroups[outGroups.length - 1].files = group.files.slice(start, pick.at);
      }
      const hit = hits.get(pick.file) as BarcodeHit;
      outGroups.push({
        code: hit.code || '',
        candidates: hit.candidates ? [...hit.candidates] : [],
        rawText: hit.rawText || '',
        barcodeText: hit.barcodeText || '',
        barcodeFile: pick.file,
        files: [],
        warnings: [],
      });
      outEdits.push(makeEdit(hit));
      created.push({ index: outEdits.length - 1, file: pick.file, code: hit.code || '' });
      start = pick.at + 1;
    });
    outGroups[outGroups.length - 1].files = group.files.slice(start);
  });

  return { groups: outGroups, edits: outEdits, created };
}
