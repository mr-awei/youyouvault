/**
 * 条码核对页「把产品图当条码照片拆组」的纯逻辑。
 * 分组错位会让整批文件夹落到错的 SKU 上，所以这里按现场顺序把几种情形都钉住。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { splitGroupsAtBarcodes, splitUngroupedAtBarcodes } from '../web/src/lib/barcode-group-split.ts';

/** @param {Partial<any>} over */
function group(files, over = {}) {
  return {
    code: '46013',
    candidates: [],
    rawText: '',
    barcodeText: '',
    barcodeFile: 'BAR.jpg',
    files,
    warnings: [],
    ...over,
  };
}

function hitsOf(map) {
  return new Map(Object.entries(map).map(([file, code]) => [file, { code, candidates: [code] }]));
}

test('拆组：中间那张是条码照片，它后面的图跟着走', () => {
  const groups = [group(['a.jpg', 'b.jpg', 'C.jpg', 'd.jpg'])];
  const edits = [{ code: '46013', skip: false }];
  const r = splitGroupsAtBarcodes(groups, edits, hitsOf({ 'C.jpg': '46004' }), (hit) => ({
    code: hit.code,
    skip: false,
  }));
  assert.equal(r.groups.length, 2);
  assert.deepEqual(r.groups[0].files, ['a.jpg', 'b.jpg']);
  assert.equal(r.groups[0].code, '46013');
  assert.equal(r.groups[1].barcodeFile, 'C.jpg');
  assert.equal(r.groups[1].code, '46004');
  assert.deepEqual(r.groups[1].files, ['d.jpg']);
  assert.deepEqual(r.created, [{ index: 1, file: 'C.jpg', code: '46004' }]);
  assert.equal(r.edits.length, r.groups.length);
  assert.equal(r.edits[0].code, '46013');
});

test('拆组：一张条码都没有时结构原样返回', () => {
  const groups = [group(['a.jpg']), group(['b.jpg'])];
  const edits = [{ code: 'x', skip: false }, { code: 'y', skip: true }];
  const r = splitGroupsAtBarcodes(groups, edits, hitsOf({}), () => ({ code: '', skip: false }));
  assert.equal(r.groups.length, 2);
  assert.deepEqual(r.groups[0].files, ['a.jpg']);
  assert.deepEqual(r.edits, edits);
  assert.deepEqual(r.created, []);
});

test('拆组：一组里有两张条码，中间夹的图归前一个新组', () => {
  const groups = [group(['a.jpg', 'B.jpg', 'c.jpg', 'd.jpg', 'E.jpg', 'f.jpg'])];
  const r = splitGroupsAtBarcodes(groups, [{ code: '1', skip: false }], hitsOf({ 'B.jpg': '2', 'E.jpg': '3' }), () => ({
    code: '',
    skip: false,
  }));
  assert.equal(r.groups.length, 3);
  assert.deepEqual(r.groups[0].files, ['a.jpg']);
  assert.deepEqual(r.groups[1].files, ['c.jpg', 'd.jpg']);
  assert.equal(r.groups[1].barcodeFile, 'B.jpg');
  assert.deepEqual(r.groups[2].files, ['f.jpg']);
  assert.equal(r.groups[2].barcodeFile, 'E.jpg');
  assert.deepEqual(r.created.map((c) => c.index), [1, 2]);
});

test('拆组：条码正好是组里第一张，原组变空组', () => {
  const groups = [group(['A.jpg', 'b.jpg'])];
  const r = splitGroupsAtBarcodes(groups, [{ code: '1', skip: false }], hitsOf({ 'A.jpg': '9' }), () => ({
    code: '',
    skip: false,
  }));
  assert.deepEqual(r.groups[0].files, []);
  assert.equal(r.groups[1].barcodeFile, 'A.jpg');
  assert.deepEqual(r.groups[1].files, ['b.jpg']);
});

test('拆组：只动命中的那一组，其它组保持原顺序', () => {
  const groups = [group(['a.jpg'], { code: '46001' }), group(['B.jpg', 'c.jpg'], { code: '46013' }), group(['d.jpg'], { code: '46014' })];
  const edits = [
    { code: '46001', skip: false },
    { code: '46013', skip: false },
    { code: '46014', skip: false },
  ];
  const r = splitGroupsAtBarcodes(groups, edits, hitsOf({ 'B.jpg': '46004' }), () => ({ code: '', skip: false }));
  assert.equal(r.groups.length, 4);
  assert.deepEqual(
    r.groups.map((g) => g.code),
    ['46001', '46013', '46004', '46014']
  );
  assert.deepEqual(r.edits.map((e) => e.code), ['46001', '46013', '', '46014']);
  assert.equal(r.created[0].index, 2);
});

test('拆组：文件名不在任何组里时不会凭空多出一组', () => {
  const groups = [group(['a.jpg'])];
  const r = splitGroupsAtBarcodes(groups, [{ code: '1', skip: false }], hitsOf({ 'zzz.jpg': '9' }), () => ({
    code: '',
    skip: false,
  }));
  assert.equal(r.groups.length, 1);
  assert.deepEqual(r.created, []);
});

test('拆组：新组带着 decode 出来的候选和 OCR 原文', () => {
  const groups = [group(['a.jpg', 'B.jpg', 'c.jpg'])];
  const hits = new Map([['B.jpg', { code: '46004', candidates: ['46004', 'P02611101382'], rawText: '拍照送货单' }]]);
  const r = splitGroupsAtBarcodes(groups, [{ code: '', skip: false }], hits, (hit) => ({ code: hit.code, skip: false }));
  assert.deepEqual(r.groups[1].candidates, ['46004', 'P02611101382']);
  assert.equal(r.groups[1].rawText, '拍照送货单');
});

test('拆未分组：选中的条码照成组，前面仍留未分组，后面的图归新组', () => {
  const r = splitUngroupedAtBarcodes(
    ['a.jpg', 'b.jpg', 'C.jpg', 'd.jpg', 'e.jpg', 'F.jpg', 'g.jpg'],
    hitsOf({ 'C.jpg': '46004', 'F.jpg': '46005' }),
    (hit) => ({ code: hit.code, skip: false })
  );
  assert.deepEqual(r.ungrouped, ['a.jpg', 'b.jpg']);
  assert.equal(r.groups.length, 2);
  assert.equal(r.groups[0].barcodeFile, 'C.jpg');
  assert.deepEqual(r.groups[0].files, ['d.jpg', 'e.jpg']);
  assert.equal(r.groups[1].barcodeFile, 'F.jpg');
  assert.deepEqual(r.groups[1].files, ['g.jpg']);
  assert.deepEqual(r.created, [
    { index: 0, file: 'C.jpg', code: '46004' },
    { index: 1, file: 'F.jpg', code: '46005' },
  ]);
});

test('拆未分组：没命中时原样返回', () => {
  const r = splitUngroupedAtBarcodes(['a.jpg', 'b.jpg'], hitsOf({ 'zzz.jpg': '46004' }), () => ({
    code: '',
    skip: false,
  }));
  assert.deepEqual(r.ungrouped, ['a.jpg', 'b.jpg']);
  assert.deepEqual(r.groups, []);
  assert.deepEqual(r.created, []);
});
