/**
 * 图库里的「单张裁剪 / 批量裁剪」同样只裁像素，不压画质（统一走 lib/lossless-crop.js）。
 *
 * 现场问题：6000×4000 / 8.21MB 的原图裁成 4000×4000 只剩 733KB，DPI 350 → 96。
 * 这条测试守住：裁完 DPI/EXIF 还在、体积随像素等比变化、记录里的宽高同步更新。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-library-crop-'));
const storage = path.join(tmp, 'storage');
process.env.TUKU_USER_DATA = tmp;
process.env.TUKU_DATA_DIR = path.join(tmp, 'data');
process.env.TUKU_DEFAULT_STORAGE_DIR = storage;
process.env.TUKU_THUMB_WIDTH = '320';

const { importLocalImages } = await import('../server/importer.js');
const { db } = await import('../server/db.js');
const { cropImage } = await import('../server/lib/edit.js');
const { getImage } = await import('../server/library.js');

test.after(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* Windows：sqlite 句柄未释放时删不掉 */
  }
});

/** 400×300 噪声图（接近实拍，纯色图看不出体积差） */
async function makePhoto(file) {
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
  await sharp(buf, { raw: { width: W, height: H, channels: 3 } })
    .withMetadata({ density: 350 })
    .withExif({ IFD0: { Make: 'SONY', Model: 'ILCE-7M2' } })
    .jpeg({ quality: 90, chromaSubsampling: '4:2:0' })
    .toFile(file);
}

const dir = path.join(storage, '2026-12-15');
fs.mkdirSync(dir, { recursive: true });
await makePhoto(path.join(dir, 'a.jpg'));
await makePhoto(path.join(dir, 'b.jpg'));

test('两张图入库', async () => {
  const r = await importLocalImages({ dirs: [storage] });
  assert.equal(r.errors, 0, JSON.stringify(r));
  assert.equal(r.saved, 2);
});

test('单张按框裁：DPI/EXIF 保留，体积随像素等比变化，记录宽高同步', async () => {
  const row = db.prepare("SELECT * FROM images WHERE title LIKE 'a%' OR abs_path LIKE '%a.jpg' ORDER BY id").get();
  assert.ok(row, '找不到测试图');
  const before = fs.statSync(row.abs_path).size;

  // 304×288 从左上角取：16px 对齐 → jpegtran 无损裁剪
  const res = await cropImage(row.id, {
    ratio: 'free',
    rect: { x: 0, y: 0, w: 0.76, h: 0.96 },
    saveMode: 'overwrite',
  });
  assert.equal(res.copied, false);

  const meta = await sharp(row.abs_path).metadata();
  assert.deepEqual([meta.width, meta.height], [304, 288]);
  assert.equal(meta.density, 350, 'DPI 不能掉成 96');
  assert.ok(meta.exif, 'EXIF 必须保留');

  const after = getImage(row.id);
  assert.deepEqual([after.width, after.height], [304, 288], '库记录必须同步新尺寸');
  assert.equal(after.size_bytes, fs.statSync(row.abs_path).size);

  const ratio = fs.statSync(row.abs_path).size / before;
  assert.ok(ratio > 0.3, `裁剪后体积缩水异常：${(ratio * 100).toFixed(0)}%`);
});

test('按预设比例裁（批量裁切台同一条链路）：也不掉 DPI、不塌体积', async () => {
  const row = db.prepare("SELECT * FROM images WHERE abs_path LIKE '%b.jpg' ORDER BY id").get();
  assert.ok(row, '找不到测试图');
  const before = fs.statSync(row.abs_path).size;

  const res = await cropImage(row.id, { ratio: '1:1', saveMode: 'overwrite' });
  assert.equal(res.copied, false);

  const meta = await sharp(row.abs_path).metadata();
  assert.equal(meta.width, meta.height, '1:1 裁切结果必须是正方形');
  assert.equal(meta.density, 350);
  assert.ok(meta.exif);

  const ratio = fs.statSync(row.abs_path).size / before;
  assert.ok(ratio > 0.3, `裁剪后体积缩水异常：${(ratio * 100).toFixed(0)}%`);
});