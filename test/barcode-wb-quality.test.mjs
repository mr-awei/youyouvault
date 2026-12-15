/**
 * 条码流程的「白平衡/调色」也要保住画质与元数据。
 *
 * 这条链路以前是 raw → sharp(raw).jpeg(q95, mozjpeg)：
 * 现场数据 13.5MB 的 3600×3600 白底图，白平衡一点就变成 3.79MB，
 * DPI 350 → 72、相机 EXIF 整段消失、色度被抽成 4:2:0 ——
 * 调色本来就是在调颜色，色度一抽样等于把调色的精度又丢回去了。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-barcode-wb-q-'));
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

/** 噪声图：纯色图看不出编码差异；带 DPI 与相机 EXIF，方便断言「没被抹掉」 */
async function makePhoto(dir, name) {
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
    .withMetadata({ density: 350 })
    .withExif({ IFD0: { Make: 'SONY', Model: 'ILCE-7M2' } })
    .jpeg({ quality: 90, chromaSubsampling: '4:2:0' })
    .toFile(file);
  return file;
}

test('白平衡改写后仍是最高质量档：DPI/EXIF 保留、无色度抽样、体积不塌', async () => {
  const dir = path.join(tmp, 'wb', 'CODE-1');
  const file = await makePhoto(dir, 'a.jpg');
  const before = fs.statSync(file).size;

  const r = await call('/api/barcode/adjust', [
    { code: 'CODE-1', dir, files: ['a.jpg'], params: { temperature: -10, tint: 6 } },
  ]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.items[0].files, 1, JSON.stringify(r.body.items[0]));
  assert.deepEqual(r.body.items[0].failures, []);

  const meta = await sharp(file).metadata();
  assert.deepEqual([meta.width, meta.height], [400, 300], '白平衡不该改尺寸');
  assert.equal(meta.density, 350, 'DPI 不能掉成 96/72');
  assert.ok(meta.exif, '相机 EXIF 必须保留');
  assert.equal(meta.chromaSubsampling, '4:4:4', '调色成品不能再做色度抽样');

  // 以前的 q95+mozjpeg 会把它压到原来的一半以下；现在换编码一次几乎不缩水
  const ratio = fs.statSync(file).size / before;
  assert.ok(ratio > 0.8, `白平衡后体积塌得太多：${(ratio * 100).toFixed(0)}%`);

  // 只该有「调色带来的色偏」+「一次高质量编码的量化误差」，不该出现色度糊块
  const src = await sharp(fs.readFileSync(file)).metadata();
  assert.equal(src.format, 'jpeg');
});

test('白平衡只影响像素：温度/色调确实生效了', async () => {
  const dir = path.join(tmp, 'wb2', 'CODE-2');
  const file = await makePhoto(dir, 'b.jpg');
  const origRaw = await sharp(file).raw().toBuffer();

  const r = await call('/api/barcode/adjust', [
    { code: 'CODE-2', dir, files: ['b.jpg'], params: { temperature: 60, tint: 0 } },
  ]);
  assert.equal(r.status, 200, JSON.stringify(r.body));

  const outRaw = await sharp(file).raw().toBuffer();
  const channels = 3;
  const sum = [0, 0, 0];
  for (let i = 0; i < origRaw.length; i++) sum[i % channels] += outRaw[i] - origRaw[i];
  const n = origRaw.length / channels;
  const avg = sum.map((s) => s / n);
  // temperature 为正 = 往暖走：红升、蓝降
  assert.ok(avg[0] > 2, `红色通道没变暖：${avg[0].toFixed(2)}`);
  assert.ok(avg[2] < -2, `蓝色通道没变冷：${avg[2].toFixed(2)}`);
});