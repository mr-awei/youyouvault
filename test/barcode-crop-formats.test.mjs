/**
 * 裁剪不只服务 JPEG：条码文件夹里偶尔会有 PNG/WebP（截图、设计稿导出）。
 *
 * 两个现场问题：
 *   1. 16px 网格吸附是给 JPEG 的 DCT 块准备的。PNG/WebP 没有这层网格，
 *      吸附只会白丢几像素（900×600 裁出来是 592 而不是 600）。
 *   2. WebP 解码器会把源文件映射住：只要路径被 sharp 读过一次，
 *      这个进程就既不能改名也不能删除它 —— 原地裁剪永远 EPERM。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-barcode-fmt-'));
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

/** 900×600 的渐变噪声图，指定格式落盘 */
async function makeImage(dir, name, format) {
  fs.mkdirSync(dir, { recursive: true });
  const W = 900;
  const H = 600;
  const buf = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 3;
      const base = 110 + 50 * Math.sin(x / 40) + 30 * Math.cos(y / 25);
      const n = (Math.random() - 0.5) * 20;
      buf[i] = Math.max(0, Math.min(255, base + n));
      buf[i + 1] = Math.max(0, Math.min(255, base * 0.85 + n));
      buf[i + 2] = Math.max(0, Math.min(255, base * 0.7 + n));
    }
  }
  const file = path.join(dir, name);
  const img = sharp(buf, { raw: { width: W, height: H, channels: 3 } }).withMetadata({ density: 350 });
  if (format === 'png') await img.png().toFile(file);
  else await img.webp({ quality: 92 }).toFile(file);
  return file;
}

test('PNG 居中裁成 1:1：精确 600×600（不吸附到 16px），且无损', async () => {
  const dir = path.join(tmp, 'png', 'CODE-P');
  const file = await makeImage(dir, 'a.png', 'png');
  const orig = await sharp(file).raw().toBuffer({ resolveWithObject: true });

  const r = await call('/api/barcode/crop', [{ code: 'CODE-P', dir }]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.items[0].cropped, ['a.png'], JSON.stringify(r.body.items[0]));
  assert.deepEqual(r.body.items[0].errors, []);

  const meta = await sharp(file).metadata();
  assert.deepEqual([meta.width, meta.height], [600, 600], 'PNG 不该被 16px 网格缩成 592');
  assert.equal(meta.density, 350);

  // 900×600 居中取 600×600 → 左边 150px 起；无损格式必须逐点一致
  const got = await sharp(file).raw().toBuffer();
  let max = 0;
  const chn = orig.info.channels;
  for (let y = 0; y < 600; y++) {
    for (let x = 0; x < 600; x++) {
      const from = ((y * 900) + (x + 150)) * chn;
      const to = (y * 600 + x) * chn;
      for (let c = 0; c < 3; c++) {
        const d = Math.abs(orig.data[from + c] - got[to + c]);
        if (d > max) max = d;
      }
    }
  }
  assert.equal(max, 0, `PNG 裁切必须无损，实际最大误差 ${max}`);
});

test('WebP 原地裁剪能写回去（解码器映射住源文件时不该 EPERM）', async () => {
  const dir = path.join(tmp, 'webp', 'CODE-W');
  const file = await makeImage(dir, 'b.webp', 'webp');

  const r = await call('/api/barcode/crop', [{ code: 'CODE-W', dir }]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.items[0].errors, [], 'WebP 裁剪不该报错');
  assert.deepEqual(r.body.items[0].cropped, ['b.webp']);

  const meta = await sharp(file).metadata();
  assert.deepEqual([meta.width, meta.height], [600, 600]);
  assert.equal(meta.format, 'webp');
});