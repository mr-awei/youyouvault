/**
 * 条码文件夹的批量裁剪（居中 1:1 / 按框裁）也必须「只裁像素、不压画质」。
 *
 * 这条链路以前是 `sharp(...).rotate().extract().toFile()` —— 没写编码参数，
 * 直接落到 sharp 默认的 JPEG 80：一张 8MB 的机器图裁完只剩 700 多 KB，
 * DPI 从 350 变成 96。现场就是这么发现的。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-barcode-crop-q-'));
process.env.TUKU_USER_DATA = tmp;
process.env.TUKU_DATA_DIR = path.join(tmp, 'data');
process.env.TUKU_DEFAULT_STORAGE_DIR = path.join(tmp, 'storage');

const { register } = await import('../server/routes/barcode.js');

const handlers = new Map();
register(
  { post: (route, fn) => handlers.set(route, fn), get: (route, fn) => handlers.set(route, fn) },
  { asyncRoute: (fn) => fn, sseBroadcast: () => {} }
);

test.after(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* Windows：句柄未释放时删不掉 */
  }
});

async function call(route, items) {
  const handler = handlers.get(route);
  assert.ok(handler, `${route} 必须注册`);
  let status = 200;
  let payload = null;
  const res = {
    status(code) {
      status = code;
      return this;
    },
    json(v) {
      payload = v;
      return this;
    },
  };
  await handler({ body: { items } }, res);
  return { status, body: payload };
}

/** 400×300 的噪声图（纯色图压缩率失真太大，看不出体积差） */
async function makePhoto(dir, name, density = 350) {
  fs.mkdirSync(dir, { recursive: true });
  const W = 400;
  const H = 300;
  const buf = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 3;
      const base = 120 + 40 * Math.sin(x / 30) + 25 * Math.cos(y / 20);
      const n = (Math.random() - 0.5) * 30;
      buf[i] = Math.max(0, Math.min(255, base + n));
      buf[i + 1] = Math.max(0, Math.min(255, base * 0.9 + n));
      buf[i + 2] = Math.max(0, Math.min(255, base * 0.8 + n));
    }
  }
  const file = path.join(dir, name);
  await sharp(buf, { raw: { width: W, height: H, channels: 3 } })
    .withMetadata({ density })
    .withExif({ IFD0: { Make: 'SONY', Model: 'ILCE-7M2' } })
    .jpeg({ quality: 90, chromaSubsampling: '4:2:0' })
    .toFile(file);
  return file;
}

test('文件夹批量居中裁成 1:1：贴合 16px 网格后是无损裁剪，DPI/EXIF 保留', async () => {
  const dir = path.join(tmp, 'batch', 'CODE-1');
  const file = await makePhoto(dir, 'a.jpg');
  const orig = path.join(tmp, 'batch-orig.jpg');
  fs.copyFileSync(file, orig);
  const before = fs.statSync(file).size;

  const r = await call('/api/barcode/crop', [{ code: 'CODE-1', dir }]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.items[0].cropped, ['a.jpg'], JSON.stringify(r.body.items[0]));

  const meta = await sharp(file).metadata();
  // 400×300 居中取 300×300，再吸附到 16px 网格 → 288×288（左上角 48,0）
  assert.deepEqual([meta.width, meta.height], [288, 288]);
  assert.equal(meta.density, 350, 'DPI 不能掉成 96');
  assert.ok(meta.exif, 'EXIF 必须保留');

  // 与源图同一块区域逐点比对：吸附之后是真正的 DCT 级无损裁剪
  const expect = await sharp(orig).extract({ left: 48, top: 0, width: 288, height: 288 }).raw().toBuffer();
  const got = await sharp(file).raw().toBuffer();
  let max = 0;
  for (let i = 0; i < expect.length; i++) {
    const d = Math.abs(expect[i] - got[i]);
    if (d > max) max = d;
  }
  assert.ok(max <= 2, `无损裁剪与源图对应区域差太多：${max}`);

  // 像素只剩 69%，体积不该掉到 1/10（老实现 q80 就是这么掉的）
  const ratio = fs.statSync(file).size / before;
  assert.ok(ratio > 0.5 && ratio < 1.1, `裁剪后体积比例异常：${ratio.toFixed(2)}`);
});

test('单张按框裁（crop-rects 纯内裁）：也是无损画质档', async () => {
  const dir = path.join(tmp, 'single', 'CODE-2');
  const file = await makePhoto(dir, 'b.jpg');
  const orig = path.join(tmp, 'single-orig.jpg');
  fs.copyFileSync(file, orig); // 裁之前留一份原图，用来逐点比对
  const before = fs.statSync(file).size;

  // 对齐到 16px（304×288 从左上角取）：走 jpegtran 无损裁剪
  const r = await call('/api/barcode/crop-rects', [
    { code: 'CODE-2', dir, file: 'b.jpg', rect: { x: 0, y: 0, w: 0.76, h: 0.96 } },
  ]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.items[0].cropped, true, JSON.stringify(r.body.items[0]));

  const meta = await sharp(file).metadata();
  assert.deepEqual([meta.width, meta.height], [304, 288]);
  assert.equal(meta.density, 350);
  assert.ok(meta.exif);
  const ratio = fs.statSync(file).size / before;
  assert.ok(ratio > 0.3, `裁剪后体积缩水异常：${(ratio * 100).toFixed(0)}%`);

  // 与源图的同一块区域逐点比对（对齐的无损裁剪，内部必须一致）
  const expect = await sharp(orig).extract({ left: 0, top: 0, width: 304, height: 288 }).raw().toBuffer();
  const got = await sharp(file).raw().toBuffer();
  let max = 0;
  for (let i = 0; i < expect.length; i++) {
    const d = Math.abs(expect[i] - got[i]);
    if (d > max) max = d;
  }
  assert.ok(max <= 2, `裁剪结果与源图对应区域差太多：${max}`);
});