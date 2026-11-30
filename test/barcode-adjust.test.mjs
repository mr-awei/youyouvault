/**
 * 条码流程的「批量白平衡」：一个请求里每个文件夹带自己的参数，原地覆盖，
 * 各夹互不影响（不串色）。这次的白平衡是在入库之前做的，走的是磁盘文件，
 * 所以不能复用图库调色（需要 imageId），只能验证 /api/barcode/adjust 本身。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-barcode-adjust-'));
process.env.TUKU_USER_DATA = tmp;
process.env.TUKU_DATA_DIR = path.join(tmp, 'data');
process.env.TUKU_DEFAULT_STORAGE_DIR = path.join(tmp, 'storage');

const { register } = await import('../server/routes/barcode.js');

const handlers = new Map();
register(
  {
    post: (route, fn) => handlers.set(route, fn),
    get: (route, fn) => handlers.set(route, fn),
  },
  { asyncRoute: (fn) => fn, sseBroadcast: () => {} }
);

test.after(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* Windows：句柄未释放时删不掉，留给系统临时目录 */
  }
});

async function callAdjust(items) {
  const handler = handlers.get('/api/barcode/adjust');
  assert.ok(handler, 'adjust handler 必须注册');
  let status = 200;
  let body = null;
  const res = {
    status(code) {
      status = code;
      return this;
    },
    json(value) {
      body = value;
      return this;
    },
  };
  await handler({ body: { items } }, res);
  return { status, body };
}

async function means(file) {
  const { channels } = await sharp(file).stats();
  return { r: channels[0].mean, g: channels[1].mean, b: channels[2].mean };
}

const folderA = path.join(tmp, '产品图', '2026-11-30', 'A-CODE');
const folderB = path.join(tmp, '产品图', '2026-11-30', 'B-CODE');
for (const dir of [folderA, folderB]) {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ['1.jpg', '2.jpg']) {
    await sharp({ create: { width: 80, height: 80, channels: 3, background: '#808080' } })
      .jpeg({ quality: 95 })
      .toFile(path.join(dir, name));
  }
}

test('每个文件夹用自己的参数：暖/冷两夹互不影响', async () => {
  const beforeA = await means(path.join(folderA, '1.jpg'));
  const beforeB = await means(path.join(folderB, '1.jpg'));

  const r = await callAdjust([
    { code: 'A-CODE', dir: folderA, params: { temperature: 60, tint: 0 } },
    { code: 'B-CODE', dir: folderB, params: { temperature: -60, tint: 0 } },
  ]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.total, 4);
  assert.deepEqual(
    r.body.items.map((it) => [it.code, it.files, it.failures.length]),
    [
      ['A-CODE', 2, 0],
      ['B-CODE', 2, 0],
    ]
  );

  const afterA = await means(path.join(folderA, '1.jpg'));
  const afterB = await means(path.join(folderB, '1.jpg'));
  // 色温 +60：红升蓝降；色温 -60：红降蓝升
  assert.ok(afterA.r > beforeA.r + 5, `A 应该更暖：${beforeA.r} → ${afterA.r}`);
  assert.ok(afterA.b < beforeA.b - 5, `A 应该更暖：${beforeA.b} → ${afterA.b}`);
  assert.ok(afterB.r < beforeB.r - 5, `B 应该更冷：${beforeB.r} → ${afterB.r}`);
  assert.ok(afterB.b > beforeB.b + 5, `B 应该更冷：${beforeB.b} → ${afterB.b}`);
});

test('没参数的文件夹只报错、不动文件', async () => {
  const before = await means(path.join(folderA, '2.jpg'));
  const r = await callAdjust([{ code: 'A-CODE', dir: folderA, params: {} }]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.items[0].files, 0);
  assert.match(r.body.items[0].failures[0].error, /调色参数/);
  const after = await means(path.join(folderA, '2.jpg'));
  assert.deepEqual(after, before);
});
