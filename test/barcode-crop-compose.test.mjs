/**
 * 构图（裁切 / 扩图 / 补色）是一步做完的：
 *   - 裁切框拖到原图外面 = 扩图，超出的部分用边缘像素延展（不铺纯色，避免接缝色差）；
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
  // 扩出来的部分是边缘像素的延展（灰），不是另铺一块纯色
  assert.ok(near(await pixel(file, 1, 1), [128, 128, 128], 12), JSON.stringify(await pixel(file, 1, 1)));
  assert.ok(near(await pixel(file, 15, 15), [128, 128, 128]), JSON.stringify(await pixel(file, 15, 15)));
});

test('扩图取的是各自那条边的颜色，不是整张图平均出来的一个色', async () => {
  const dir = path.join(tmp, 'expand-edge', 'D-CODE');
  fs.mkdirSync(dir, { recursive: true });
  // 左半白、右半黑：整张图取平均会得到灰，延展则左白右黑
  const raw = Buffer.alloc(100 * 100 * 3);
  for (let y = 0; y < 100; y++) {
    for (let x = 0; x < 100; x++) {
      const i = (y * 100 + x) * 3;
      const v = x < 50 ? 255 : 0;
      raw[i] = v;
      raw[i + 1] = v;
      raw[i + 2] = v;
    }
  }
  const file = path.join(dir, '1.jpg');
  await sharp(raw, { raw: { width: 100, height: 100, channels: 3 } })
    .jpeg({ quality: 100 })
    .toFile(file);

  const r = await callCrop([
    {
      code: 'D-CODE',
      dir,
      file: '1.jpg',
      // 左右各扩 10%
      rect: { x: -0.1, y: 0, w: 1.2, h: 1 },
      fill: '#ff0000',
    },
  ]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.items[0].width, r.body.items[0].height], [120, 100]);

  // 左扩 = 白，右扩 = 黑；跟 fill 的红色无关
  assert.ok(near(await pixel(file, 2, 50), [255, 255, 255], 12), JSON.stringify(await pixel(file, 2, 50)));
  assert.ok(near(await pixel(file, 117, 50), [0, 0, 0], 12), JSON.stringify(await pixel(file, 117, 50)));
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
  // 扩出来的边角是边缘延展（灰），不是蒙版色 —— 蒙版只贴在原图上
  assert.ok(near(await pixel(file, 2, 2), [128, 128, 128], 12), JSON.stringify(await pixel(file, 2, 2)));
  // 蒙版之外的灰还在
  assert.ok(near(await pixel(file, 20, 20), [128, 128, 128]), JSON.stringify(await pixel(file, 20, 20)));
});

test('补色可以画到扩图区上（蒙版坐标允许超出原图）', async () => {
  const dir = path.join(tmp, 'paint-expanded', 'F-CODE');
  const file = await makeGray(dir);

  const r = await callCrop([
    {
      code: 'F-CODE',
      dir,
      file: '1.jpg',
      rect: { x: -0.1, y: -0.1, w: 1.2, h: 1.2 },
      fill: '#00ff00',
      masks: [
        {
          kind: 'poly',
          // x 是负的：落在左侧扩出来的那条带上（画布 x = -0.08*100 + 10 ≈ 2）
          points: [[-0.08, 0.2], [-0.02, 0.2], [-0.02, 0.8], [-0.08, 0.8]],
          color: '#ff0000',
        },
      ],
    },
  ]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.items[0].painted, true);

  // 扩图区被涂红
  assert.ok(near(await pixel(file, 3, 60), [255, 0, 0]), JSON.stringify(await pixel(file, 3, 60)));
  // 原图区域没被动
  assert.ok(near(await pixel(file, 40, 60), [128, 128, 128]), JSON.stringify(await pixel(file, 40, 60)));
});

test('主体贴边的边退回纯色，不会被拉成条纹', async () => {
  const dir = path.join(tmp, 'expand-subject', 'E-CODE');
  fs.mkdirSync(dir, { recursive: true });
  // 白底，右侧 y<40 是一条黑色「产品」，正好压在图片右边线上
  const raw = Buffer.alloc(100 * 100 * 3);
  for (let y = 0; y < 100; y++) {
    for (let x = 0; x < 100; x++) {
      const i = (y * 100 + x) * 3;
      const v = x > 60 && y < 40 ? 0 : 255;
      raw[i] = v;
      raw[i + 1] = v;
      raw[i + 2] = v;
    }
  }
  const file = path.join(dir, '1.jpg');
  await sharp(raw, { raw: { width: 100, height: 100, channels: 3 } })
    .jpeg({ quality: 100 })
    .toFile(file);

  const r = await callCrop([
    { code: 'E-CODE', dir, file: '1.jpg', rect: { x: 0, y: 0, w: 1.1, h: 1 }, fill: '#ffffff' },
  ]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.items[0].width, r.body.items[0].height], [110, 100]);

  // y<40 这段边线被产品压着：扩出来的是背景白，不是产品黑
  assert.ok(near(await pixel(file, 105, 20), [255, 255, 255], 12), JSON.stringify(await pixel(file, 105, 20)));
  // 干净的边段照常延展（也是白）
  assert.ok(near(await pixel(file, 105, 70), [255, 255, 255], 12), JSON.stringify(await pixel(file, 105, 70)));
  // 原图里那块黑没被动过
  assert.ok(near(await pixel(file, 90, 20), [0, 0, 0], 12), JSON.stringify(await pixel(file, 90, 20)));
});

test('每笔自带颜色：自动填色取到的背景色优先于全局 fill', async () => {
  const dir = path.join(tmp, 'paint-color', 'C-CODE');
  const file = await makeGray(dir);

  const r = await callCrop([
    {
      code: 'C-CODE',
      dir,
      file: '1.jpg',
      rect: { x: 0, y: 0, w: 1, h: 1 },
      fill: '#ff0000',
      masks: [
        { kind: 'poly', points: [[0.1, 0.1], [0.4, 0.1], [0.4, 0.4], [0.1, 0.4]], color: '#00ff00' },
        { kind: 'poly', points: [[0.6, 0.6], [0.9, 0.6], [0.9, 0.9], [0.6, 0.9]], color: '#0000ff' },
      ],
    },
  ]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.items[0].painted, true);
  // 同一张图上两笔各用各的背景色，谁也不跟全局 fill 走
  assert.ok(near(await pixel(file, 25, 25), [0, 255, 0]), JSON.stringify(await pixel(file, 25, 25)));
  assert.ok(near(await pixel(file, 75, 75), [0, 0, 255]), JSON.stringify(await pixel(file, 75, 75)));
  // 蒙版外仍是原图
  assert.ok(near(await pixel(file, 50, 50), [128, 128, 128]), JSON.stringify(await pixel(file, 50, 50)));
});
