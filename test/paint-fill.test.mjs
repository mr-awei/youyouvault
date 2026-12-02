/**
 * 自动填色的取色口径：取的是**这一笔周围**的背景色，不是整张图一个颜色。
 *
 * 这条测试守的就是这个差异：一张左白右黑的图，在左半边圈选区要得到白、
 * 在右半边圈要得到黑；整张图估一个色的做法在这里必然有一边是错的。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { sampleBackgroundColor } from '../web/src/lib/paint-fill.ts';

const S = 128;

/** 按 fn(x,y) → [r,g,b] 造一张 size×size 的 RGBA 图 */
function makeImage(fn) {
  const data = new Uint8ClampedArray(S * S * 4);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const [r, g, b] = fn(x, y);
      const i = (y * S + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = 255;
    }
  }
  return data;
}

const hex = (v) => `#${v.toString(16).padStart(2, '0').repeat(3)}`;

/** 左半白、右半黑 */
const halfImage = makeImage((x) => (x < S / 2 ? [255, 255, 255] : [0, 0, 0]));

const sq = (x0, y0, x1, y1) => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
];

test('套索：右半边的选区取到黑的背景色', () => {
  const color = sampleBackgroundColor(halfImage, S, { kind: 'poly', points: sq(0.62, 0.2, 0.8, 0.8) });
  assert.equal(color, hex(0));
});

test('套索：左半边的选区取到白的背景色', () => {
  const color = sampleBackgroundColor(halfImage, S, { kind: 'poly', points: sq(0.2, 0.2, 0.38, 0.8) });
  assert.equal(color, hex(255));
});

test('画笔：按笔迹周围的环带取色，不是按整张图', () => {
  const left = sampleBackgroundColor(halfImage, S, {
    kind: 'brush',
    points: [[0.3, 0.5]],
    width: 0.06,
  });
  const right = sampleBackgroundColor(halfImage, S, {
    kind: 'brush',
    points: [[0.7, 0.5]],
    width: 0.06,
  });
  assert.equal(left, hex(255));
  assert.equal(right, hex(0));
});

test('选区外只有渐变、没有主导色时退回中位数', () => {
  const ramp = makeImage((x) => {
    const v = Math.min(255, x * 2);
    return [v, v, v];
  });
  const color = sampleBackgroundColor(ramp, S, { kind: 'poly', points: sq(0.4, 0.4, 0.6, 0.6) });
  assert.ok(color, '渐变环带也该给出一个颜色');
  // 中位数落在渐变中间段，不会是两端
  const r = parseInt(color.slice(1, 3), 16);
  assert.ok(r > 60 && r < 200, `期望中间色，实际 ${color}`);
});

test('涂抹落在扩图区（原图外）：取最近的边缘像素，扩出来的正是这圈颜色', () => {
  const poly = sampleBackgroundColor(halfImage, S, {
    kind: 'poly',
    points: sq(1.05, 0.2, 1.2, 0.8),
  });
  assert.equal(poly, hex(0), '右侧扩图区应取到右边缘的黑');

  const brush = sampleBackgroundColor(halfImage, S, {
    kind: 'brush',
    points: [[1.15, 0.5]],
    width: 0.05,
  });
  assert.equal(brush, hex(0));
});
