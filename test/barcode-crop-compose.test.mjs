/**
 * 构图（裁切 / 扩图 / 补色）是一步做完的：
 *   - 裁切框拖到原图外面 = 扩图，超出的部分用纯色补齐；
 *   - 画笔 / 套索是蒙版，坐标相对原图归一化，扩图后依然贴在主体上；
 *   - 三者随一次请求写回，不是「先裁再补再扩」三个步骤。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-crop-compose-'));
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

async function callCrop(items) {
  const handler = handlers.get('/api/barcode/crop-rects');
  assert.ok(handler, 'crop-rects handler 必须注册');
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

/** 造一张 100×100 的纯灰图 */
async function makeGray(dir, name = '1.jpg') {
  fs.mkdirSync(dir, { recursive: true });
  await sharp({ create: { width: 100, height: 100, channels: 3, background: '#808080' } })
    .jpeg({ quality: 100 })
    .toFile(path.join(dir, name));
  return path.join(dir, name);
}

async function pixel(file, x, y) {
  const { data, info } = await sharp(file).raw().toBuffer({ resolveWithObject: true });
  const i = (y * info.width + x) * info.channels;
  return [data[i], data[i + 1], data[i + 2]];
}

/** JPEG 有损：±8 以内认为同色 */
function near(actual, expected, tol = 8) {
  return actual.every((v, i) => Math.abs(v - expected[i]) <= tol);
}

test('扩图：框拖到图外，超出部分填纯色，尺寸按框放大', async () => {
  const dir = path.join(tmp, 'expand', 'A-CODE');
  const file = await makeGray(dir);

  const r = await callCrop([
    {
      code: 'A-CODE',
      dir,
      file: '1.jpg',
      // 每边扩 10%：输出 120×120，原图落在 (10,10)
      rect: { x: -0.1, y: -0.1, w: 1.2, h: 1.2 },
      fill: '#ff0000',
    },
  ]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const row = r.body.items[0];
  assert.equal(row.cropped, true, JSON.stringify(row));
  assert.equal(row.extended, true);
  assert.deepEqual([row.width, row.height], [120, 120]);

  const meta = await sharp(file).metadata();
  assert.deepEqual([meta.width, meta.height], [120, 120]);
  // 角落是填色，中间还是原来的灰
  assert.ok(near(await pixel(file, 1, 1), [255, 0, 0]), JSON.stringify(await pixel(file, 1, 1)));
  assert.ok(near(await pixel(file, 15, 15), [128, 128, 128]), JSON.stringify(await pixel(file, 15, 15)));
});

test('补色：套索蒙版按原图坐标涂成填充色（同时扩图也不错位）', async () => {
  const dir = path.join(tmp, 'paint', 'B-CODE');
  const file = await makeGray(dir);

  const r = await callCrop([
    {
      code: 'B-CODE',
      dir,
      file: '1.jpg',
      rect: { x: -0.1, y: -0.1, w: 1.2, h: 1.2 },
      fill: '#00ff00',
      masks: [
        {
          kind: 'poly',
          // 原图中间 50%×50% 的区域
          points: [
            [0.25, 0.25],
            [0.75, 0.25],
            [0.75, 0.75],
            [0.25, 0.75],
          ],
        },
      ],
    },
  ]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.items[0].painted, true);

  // 蒙版中心：原图 (0.5,0.5) 在输出画布的 (10+50, 10+50) = (60,60)
  assert.ok(near(await pixel(file, 60, 60), [0, 255, 0]), JSON.stringify(await pixel(file, 60, 60)));
  // 扩出来的边角也是填充色（说明画布底色确实填上了）
  assert.ok(near(await pixel(file, 2, 2), [0, 255, 0]), JSON.stringify(await pixel(file, 2, 2)));
  // 蒙版之外的灰还在
  assert.ok(near(await pixel(file, 20, 20), [128, 128, 128]), JSON.stringify(await pixel(file, 20, 20)));
});
