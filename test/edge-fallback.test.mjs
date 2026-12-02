/**
 * 扩图兜底：主体贴边时不能延展，否则会被拉成一条条色带。
 *
 * 判定口径：先算这条边线的中位色（= 这条边的背景色），再看有多少像素离它太远。
 * 白底 + 黑色产品的距离是 400+，背景自己的渐变 / 暗角通常只有一二十，所以分得开。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { edgeFallback, EDGE_OUTLIER_RATIO } from '../web/src/lib/edge-fallback.ts';

const S = 128;

/** 按 fn(x,y) → [r,g,b] 造图，alpha 默认 255；fn 返回 null 表示透明 */
function makeImage(fn) {
  const data = new Uint8ClampedArray(S * S * 4);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const v = fn(x, y);
      const i = (y * S + x) * 4;
      if (!v) {
        data[i + 3] = 0;
        continue;
      }
      data[i] = v[0];
      data[i + 1] = v[1];
      data[i + 2] = v[2];
      data[i + 3] = 255;
    }
  }
  return data;
}

test('干净的背景边：不退回纯色', () => {
  const img = makeImage(() => [128, 128, 128]);
  const s = edgeFallback(img, S, 'l');
  assert.equal(s.solid, false);
  assert.equal(s.color, '#808080');
  assert.equal(s.ratio, 0);
});

test('主体压住 40% 的边：整条边退回这条边的背景色（白）', () => {
  // 左边线上 y < 0.4*S 是黑色产品，其余是白背景
  const img = makeImage((x, y) => (x === 0 && y < S * 0.4 ? [0, 0, 0] : [255, 255, 255]));
  const s = edgeFallback(img, S, 'l');
  assert.equal(s.solid, true);
  assert.equal(s.color, '#ffffff', '退回的应该是背景白，不是产品黑');
  assert.ok(s.ratio > EDGE_OUTLIER_RATIO);
});

test('背景自带渐变 / 暗角：仍按延展处理', () => {
  // 左边线亮度从 200 缓慢变到 240，跨度小于容差
  const img = makeImage((x, y) => {
    const v = Math.round(200 + (y / (S - 1)) * 40);
    return [v, v, v];
  });
  const s = edgeFallback(img, S, 'l');
  assert.equal(s.solid, false, '暗角属于背景自身变化，不该判定成主体');
});

test('全透明：直接按纯色处理，颜色兜底白色', () => {
  const img = makeImage(() => null);
  const s = edgeFallback(img, S, 't');
  assert.equal(s.solid, true);
  assert.equal(s.color, '#ffffff');
});

test('四条边各判各的：只有被压住的那条退回纯色', () => {
  // 右边线 30% 是黑色主体，其余三边干净
  const img = makeImage((x, y) => (x === S - 1 && y < S * 0.3 ? [0, 0, 0] : [250, 250, 250]));
  assert.equal(edgeFallback(img, S, 'r').solid, true);
  assert.equal(edgeFallback(img, S, 'l').solid, false);
  assert.equal(edgeFallback(img, S, 't').solid, false);
  assert.equal(edgeFallback(img, S, 'b').solid, false);
});
