import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 守住「颜色搜图按整幅画面的覆盖量排序，而不是只看最接近的那一块色」：
// 同一支红色的图片里，主色就是红色的必须排在「只有一角红」的前面；
// 中性色查询（白/灰）不能把彩色图蹭进来。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-color-'));
process.env.TUKU_USER_DATA = tmp;
process.env.TUKU_CLIP = 'off';
process.env.TUKU_MODEL_DIR = path.join(tmp, 'models');

const { db } = await import('../server/db.js');
const { scoreByColor, scoreByColors } = await import('../server/search.js');

test.after(() => {
  try {
    db.close();
  } catch {
    /* 已关闭 */
  }
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* Windows 句柄偶发占用，留给系统临时目录 */
  }
});

const now = new Date().toISOString();
const ins = db.prepare(
  'INSERT INTO images(abs_path, created_at, dominant, palette) VALUES (?, ?, ?, ?)'
);
// 1：红色是画面主色（75%）
const MAIN = 1;
ins.run(
  path.join(tmp, 'main.jpg'),
  now,
  '#d32b2b',
  JSON.stringify([
    { h: '#d32b2b', p: 0.75 },
    { h: '#e6e6e6', p: 0.25 },
  ])
);
// 2：同一种红只占一成（点缀）
const ACCENT = 2;
ins.run(
  path.join(tmp, 'accent.jpg'),
  now,
  '#efefef',
  JSON.stringify([
    { h: '#efefef', p: 0.9 },
    { h: '#d32b2b', p: 0.1 },
  ])
);
// 3：完全无关的蓝色
ins.run(
  path.join(tmp, 'blue.jpg'),
  now,
  '#2b56d3',
  JSON.stringify([{ h: '#2b56d3', p: 1 }])
);
// 4：红蓝撞色（组合查询只有它能同时满足两个颜色）
const DUO = 4;
ins.run(
  path.join(tmp, 'duo.jpg'),
  now,
  '#d32b2b',
  JSON.stringify([
    { h: '#d32b2b', p: 0.45 },
    { h: '#2b56d3', p: 0.4 },
    { h: '#e6e6e6', p: 0.15 },
  ])
);

test('同色系：主色就是该颜色的图排在只有点缀的前面', () => {
  const hits = scoreByColor('#d32b2b', 48, 0);
  assert.equal(hits[0].id, MAIN, '红色主色图必须排第一');
  assert.ok(
    hits.map((h) => h.id).includes(ACCENT),
    '点缀红仍作为召回保留'
  );
  const accentHit = hits.find((h) => h.id === ACCENT);
  assert.ok(hits[0].quality > accentHit.quality, '主色图的分数必须高于点缀图');
});

test('相近色查询也能按覆盖量排序', () => {
  const hits = scoreByColor('#cc3333', 64, 0);
  assert.equal(hits[0].id, MAIN);
  assert.ok(hits.some((h) => h.id === ACCENT), '点缀红仍作为召回保留');
});

test('中性色查询不会命中彩色主色图', () => {
  const hits = scoreByColor('#ececec', 40, 0);
  assert.ok(hits.every((h) => h.id !== 3), '蓝色图不该出现在白色结果里');
  assert.ok(hits.some((h) => h.id === ACCENT), '白底为主的图应命中');
});

test('多色组合：只有同时具备两个颜色的图才命中', () => {
  const hits = scoreByColors(['#d32b2b', '#2b56d3'], 40, 0);
  assert.deepEqual(hits.map((h) => h.id), [DUO], '红蓝组合只应命中撞色图');
  // 逗号串与数组等价（HTTP 查询参数就是这么传的）
  assert.deepEqual(scoreByColors('#d32b2b,#2b56d3', 40, 0).map((h) => h.id), [DUO]);
  // 单色查询仍应召回所有含该色的图，不受组合逻辑影响
  const red = scoreByColor('#d32b2b', 40, 0).map((h) => h.id);
  assert.ok(red.includes(MAIN) && red.includes(DUO));
});
