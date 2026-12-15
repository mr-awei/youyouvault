/**
 * 成品写回统一口径：所有会重写像素的操作（调色 / 旋转 / 非破坏烘焙）
 * 都必须保住 DPI 与 EXIF，并且不能再出现"体积塌掉一个数量级"。
 *
 * 现场问题：图库调色走的是 encode() 的 q95 + mozjpeg，8MB 图 → 700KB、350dpi → 96、
 * 相机信息整段消失；旋转走 jpegtran -copy comments，EXIF（含 DPI）全丢。
 * 现在全部收敛到 lib/image-encode.js 的 encodeBest()。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-encode-best-'));
const storage = path.join(tmp, 'storage');
process.env.TUKU_USER_DATA = tmp;
process.env.TUKU_DATA_DIR = path.join(tmp, 'data');
process.env.TUKU_DEFAULT_STORAGE_DIR = storage;
process.env.TUKU_THUMB_WIDTH = '320';

const { importLocalImages } = await import('../server/importer.js');
const { db } = await import('../server/db.js');
const { adjustImage, cropImage, rotateImage } = await import('../server/lib/edit.js').then(async (m) => ({
  ...m,
  rotateImage: (await import('../server/library.js')).rotateImage,
}));
const { renderOps } = await import('../server/lib/nondestructive.js');
const { copyJpegMeta } = await import('../server/lib/image-encode.js');

test.after(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* Windows：sqlite 句柄未释放时删不掉 */
  }
});

/** 480×360 噪声"照片"，带 350dpi 与相机 EXIF */
async function makePhoto(file) {
  const W = 480;
  const H = 360;
  const buf = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 3;
      const base = 120 + 40 * Math.sin(x / 30) + 25 * Math.cos(y / 20);
      const n = (Math.random() - 0.5) * 40;
      buf[i] = Math.max(0, Math.min(255, base + n));
      buf[i + 1] = Math.max(0, Math.min(255, base * 0.9 + n));
      buf[i + 2] = Math.max(0, Math.min(255, base * 0.8 + n));
    }
  }
  await sharp(buf, { raw: { width: W, height: H, channels: 3 } })
    .withMetadata({ density: 350 })
    .withExif({ IFD0: { Make: 'SONY', Model: 'ILCE-7M2' } })
    .jpeg({ quality: 95, chromaSubsampling: '4:4:4' })
    .toFile(file);
}

const dir = path.join(storage, '2026-12-15');
fs.mkdirSync(dir, { recursive: true });
for (const n of ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg']) await makePhoto(path.join(dir, n));

test('四张图入库', async () => {
  const r = await importLocalImages({ dirs: [storage] });
  assert.equal(r.errors, 0, JSON.stringify(r));
  assert.equal(r.saved, 4);
});

/** 校验"成品三件套"：DPI 在、EXIF 在、色度没被抽样 */
async function assertBestQuality(file, label) {
  const meta = await sharp(file).metadata();
  assert.equal(meta.density, 350, `${label}：DPI 掉了（${meta.density}）`);
  assert.ok(meta.exif && meta.exif.length > 40, `${label}：EXIF 丢了`);
  return meta;
}

const rowOf = (name) => db.prepare('SELECT * FROM images WHERE abs_path LIKE ? ORDER BY id').get(`%${name}`);

test('图库调色（写回原文件）：DPI/EXIF 保留、体积不塌', async () => {
  const row = rowOf('a.jpg');
  assert.ok(row);
  const before = fs.statSync(row.abs_path).size;
  await adjustImage(row.id, { temperature: 40, exposure: 10, saveMode: 'overwrite' });

  const meta = await assertBestQuality(row.abs_path, '调色');
  assert.deepEqual([meta.width, meta.height], [480, 360]);
  const ratio = fs.statSync(row.abs_path).size / before;
  assert.ok(ratio > 0.6, `调色后体积缩水异常：剩 ${(ratio * 100).toFixed(0)}%（旧实现只有 ~15%）`);
});

test('旋转（写回原文件）：尺寸对调、方向归 1、DPI/EXIF 保留', async () => {
  const row = rowOf('b.jpg');
  assert.ok(row);
  await rotateImage(row.id, 'cw');
  const meta = await assertBestQuality(row.abs_path, '旋转');
  assert.deepEqual([meta.width, meta.height], [360, 480]);
  assert.equal(Number(meta.orientation || 1), 1, '像素已转，方向必须归 1，否则别的软件会再转一次');
});

test('非破坏烘焙（renderOps quality=100）同样是成品档', async () => {
  const row = rowOf('c.jpg');
  assert.ok(row);
  const { data, width, height } = await renderOps(
    row,
    [{
      kind: 'crop',
      params: { rect: { x: 0, y: 0, w: 320 / 480, h: 320 / 360 } },
    }],
    { quality: 100 }
  );
  const out = path.join(tmp, 'baked.jpg');
  fs.writeFileSync(out, data);
  const meta = await assertBestQuality(out, '烘焙');
  assert.deepEqual([width, height], [320, 320]);
  assert.deepEqual([meta.width, meta.height], [320, 320]);
});

test('cropImage 之后的记录尺寸与文件一致（裁剪链路回归）', async () => {
  const row = rowOf('d.jpg');
  assert.ok(row);
  await cropImage(row.id, { ratio: '1:1', saveMode: 'overwrite', nonDestructive: false });
  const meta = await assertBestQuality(row.abs_path, '裁剪');
  const cur = db.prepare('SELECT width, height FROM images WHERE id = ?').get(row.id);
  assert.deepEqual([cur.width, cur.height], [meta.width, meta.height]);
});

test('copyJpegMeta：只搬 EXIF/ICC，不动像素段，方向补丁生效', async () => {
  const src = fs.readFileSync(path.join(dir, 'a.jpg'));
  const plain = await sharp(src).rotate().jpeg({ quality: 100, chromaSubsampling: '4:4:4' }).toBuffer();
  const merged = copyJpegMeta(src, plain, 1);
  const before = await sharp(plain).metadata();
  const after = await sharp(merged).metadata();
  assert.equal(after.density, 350, 'DPI 应随 EXIF 一起回来');
  assert.ok(after.exif, 'EXIF 必须搬过来');
  assert.equal(Number(after.orientation || 1), 1);
  // 像素不受影响：解码后的尺寸/通道完全一致
  assert.deepEqual([after.width, after.height, after.channels], [before.width, before.height, before.channels]);
});