/**
 * 扩图预览的几何：扩出去的区域是「边缘像素拉伸」，不是一块纯色。
 *
 * 这里守两件事：
 *   1. 每条带/每个角只盖住原图之外的区域，不能糊到图片本体上；
 *   2. 缩放原点必须落在原图最外那一列/行上 —— 原点错了，拉伸出来的就是图片别处的内容，
 *      预览会和最终成品对不上。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { edgePatches, solidBands } from '../web/src/lib/edge-extend.ts';

const frame = { left: 0, top: 0, width: 100, height: 100 };

const byKey = (list) => Object.fromEntries(list.map((p) => [p.key, p]));

test('四边都扩：4 条边 + 4 个角，共 8 块', () => {
  const out = { left: -10, top: -10, width: 120, height: 120 };
  const p = byKey(edgePatches(frame, out));
  assert.deepEqual(Object.keys(p).sort(), ['b', 'l', 'lb', 'lt', 'r', 'rb', 'rt', 't']);

  // 左边带：只覆盖原图外的 10px
  assert.deepEqual(p.l.box, { left: -10, top: 0, width: 10, height: 100 });
  // 原点在最右一列（x = 99），把 1px 拉成 10px
  assert.equal(p.l.transformOrigin, '99px 0px');
  assert.equal(p.l.transform, 'scaleX(10)');
  // 下边带：横跨原图宽度
  assert.deepEqual(p.b.box, { left: 0, top: 100, width: 100, height: 10 });
  assert.equal(p.b.transformOrigin, '0px 0px');
  // 左上角：10×10 的块由 (0,0) 那个像素拉出来
  assert.deepEqual(p.lt.box, { left: -10, top: -10, width: 10, height: 10 });
  assert.equal(p.lt.transformOrigin, '0px 0px');
  // 右下角用 (99,99)
  assert.equal(p.rb.transformOrigin, '99px 99px');
});

test('只有一边超出时只画那一条，不画多余的角', () => {
  const p = edgePatches(frame, { left: 0, top: 0, width: 110, height: 100 });
  assert.equal(p.length, 1);
  assert.equal(p[0].key, 'r');
  assert.deepEqual(p[0].box, { left: 100, top: 0, width: 10, height: 100 });
});

test('框完全在图片内：不产生任何块（不额外挂 DOM）', () => {
  assert.equal(edgePatches(frame, { left: 10, top: 10, width: 50, height: 50 }).length, 0);
});

test('主体贴边的边退回纯色：纯色块铺满整条带（含两端的角）', () => {
  const out = { left: -10, top: -10, width: 120, height: 120 };
  const list = solidBands(frame, out, { r: true, b: true });
  const p = byKey(list);
  assert.deepEqual(Object.keys(p).sort(), ['sb', 'sr']);
  // 右条：整高，把右上/右下两个角一起盖掉
  assert.deepEqual(p.sr.box, { left: 100, top: -10, width: 10, height: 120 });
  // 下条：整宽
  assert.deepEqual(p.sb.box, { left: -10, top: 100, width: 120, height: 10 });
});

test('内缩的框不会把图片贴到扩图区（宽高可能小于 frame）', () => {
  // 框比图片小、但左上角跑出去了：只有左上两条边该出现
  const p = byKey(edgePatches(frame, { left: -5, top: -5, width: 50, height: 50 }));
  assert.deepEqual(Object.keys(p).sort(), ['l', 'lt', 't']);
  assert.deepEqual(p.l.box, { left: -5, top: 0, width: 5, height: 100 });
});
