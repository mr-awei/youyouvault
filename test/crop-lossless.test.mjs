/**
 * 裁剪 = 只改长宽像素，不压画质。
 *
 * 现场报的问题：DSC08524.JPG 6000×4000 / 8.21MB 裁成 4000×4000 只剩 733KB，
 * DPI 从 350 掉成 96、相机信息整段丢失 —— 裁一刀等于重新压了一次图。
 * 根因是每条裁剪链路各写一套 sharp 管线（条码裁切甚至没写编码档，落到默认 JPEG 80）。
 *
 * 这里守住三件事：
 *   1. JPEG + 16px 对齐 → jpegtran DCT 级裁剪：像素逐点相同（真正无损）；
 *   2. 任意框 → q100 + 4:4:4：与源图裁出来的像素几乎一致（平均误差 < 2/255）；
 *   3. 无论走哪条路，DPI 与 EXIF 都必须跟原图一致，文件大小随像素等比变化。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-crop-lossless-'));
process.env.TUKU_USER_DATA = tmp;
process.env.TUKU_DATA_DIR = path.join(tmp, 'data');
process.env.TUKU_DEFAULT_STORAGE_DIR = path.join(tmp, 'storage');

const { cropImageData, cropFileInPlace } = await import('../server/lib/lossless-crop.js');

test.after(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* Windows：句柄未释放时删不掉，留给系统临时目录 */
  }
});

/** 造一张接近实拍噪声的 JPEG（纯色图压缩率太离谱，测不出文件大小差异） */
async function makePhoto(file, W = 640, H = 480) {
  const buf = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 3;
      const base = 120 + 40 * Math.sin(x / 40) + 25 * Math.cos(y / 30);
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
  return file;
}

const pixels = async (input) => sharp(input).raw().toBuffer({ resolveWithObject: true });

test('JPEG 16px 对齐的裁剪：DCT 级无损（像素逐点相同）', async () => {
  const src = await makePhoto(path.join(tmp, 'aligned.jpg'));
  const rect = { left: 64, top: 32, width: 320, height: 256 };
  const out = await cropImageData(src, rect);
  assert.equal(out.lossless, true, '对齐的 JPEG 必须走 jpegtran 无损裁剪');
  assert.deepEqual([out.width, out.height], [320, 256]);

  const expect = await pixels(await sharp(src).extract(rect).png().toBuffer());
  const got = await pixels(out.data);
  // 只有紧贴图像边界的那一圈像素会因为色度上采样没有邻居而差 1~2 个色阶（libjpeg 的已知行为），
  // 内部必须逐点相同 —— 这就是「裁剪不重新压缩」的证据。
  let diffPixels = 0;
  let maxDiff = 0;
  let innerDiff = 0;
  for (let y = 0; y < 256; y++) {
    for (let x = 0; x < 320; x++) {
      const i = (y * 320 + x) * 3;
      for (let c = 0; c < 3; c++) {
        const d = Math.abs(expect.data[i + c] - got.data[i + c]);
        if (d) {
          diffPixels++;
          if (d > maxDiff) maxDiff = d;
          if (x > 1 && y > 1 && x < 318 && y < 254) innerDiff++;
        }
      }
    }
  }
  assert.equal(innerDiff, 0, `内部像素必须完全一致，实际有 ${innerDiff} 个通道不同`);
  assert.ok(maxDiff <= 2, `边界色阶差过大：${maxDiff}`);
  assert.ok(diffPixels < 64, `差异像素过多：${diffPixels}`);
});

test('对齐裁剪保留 DPI 与 EXIF，文件大小随像素等比变化', async () => {
  const src = await makePhoto(path.join(tmp, 'aligned-meta.jpg'));
  const srcSize = fs.statSync(src).size;
  const out = await cropImageData(src, { left: 0, top: 0, width: 320, height: 480 });
  const meta = await sharp(out.data).metadata();
  assert.equal(meta.density, 350, 'DPI 不能掉成 96');
  assert.ok(meta.exif, 'EXIF 必须还在（机型/拍摄时间）');
  // 像素占一半，体积也应该在同一个量级（老实现 q80 会掉到 1/10）
  const ratio = out.data.length / srcSize;
  assert.ok(ratio > 0.35 && ratio < 1.2, `体积比例异常：${ratio.toFixed(2)}`);
});

test('任意像素框：q100 + 4:4:4，肉眼看不出差别且保留 DPI/EXIF', async () => {
  const src = await makePhoto(path.join(tmp, 'odd.jpg'));
  const rect = { left: 63, top: 31, width: 321, height: 255 };
  const out = await cropImageData(src, rect);
  assert.equal(out.lossless, false, '未对齐的框走高质量重编码');
  assert.deepEqual([out.width, out.height], [321, 255]);

  const meta = await sharp(out.data).metadata();
  assert.equal(meta.density, 350);
  assert.ok(meta.exif, 'EXIF 必须还在');
  assert.equal(Number(meta.orientation || 1), 1, '摆正后方向标记必须是 1，避免二次旋转');

  const expect = await pixels(await sharp(src).extract(rect).png().toBuffer());
  const got = await pixels(out.data);
  let sum = 0;
  let max = 0;
  for (let i = 0; i < expect.data.length; i++) {
    const d = Math.abs(expect.data[i] - got.data[i]);
    sum += d;
    if (d > max) max = d;
  }
  const mean = sum / expect.data.length;
  assert.ok(mean < 2, `平均像素误差过大：${mean.toFixed(2)}`);
  assert.ok(max < 24, `最大像素误差过大：${max}`);
});

test('没有实际裁切时原样返回（不做无意义重编码）', async () => {
  const src = await makePhoto(path.join(tmp, 'same.jpg'), 320, 320);
  const before = fs.statSync(src).size;
  const out = await cropImageData(src, { left: 0, top: 0, width: 320, height: 320 });
  assert.equal(out.data.length, before);
  assert.equal(out.lossless, true);
});

test('cropFileInPlace 原地写回：替换后像素与返回数据一致，临时文件不残留', async () => {
  const src = await makePhoto(path.join(tmp, 'inplace.jpg'));
  const r = await cropFileInPlace(src, { left: 32, top: 32, width: 256, height: 256 }, { tag: 1 });
  assert.deepEqual([r.width, r.height], [256, 256]);
  const meta = await sharp(src).metadata();
  assert.deepEqual([meta.width, meta.height], [256, 256]);
  assert.equal(meta.density, 350);
  const leftovers = fs.readdirSync(tmp).filter((f) => f.startsWith('.crop-'));
  assert.equal(leftovers.length, 0, `临时文件没清干净：${leftovers.join(',')}`);
});

test('PNG 裁剪保持逐像素一致（无损格式不许有损）', async () => {
  const src = path.join(tmp, 'p.png');
  await sharp({ create: { width: 200, height: 120, channels: 3, background: '#3366cc' } }).png().toFile(src);
  const out = await cropImageData(src, { left: 11, top: 7, width: 100, height: 60 });
  const expect = await pixels(await sharp(src).extract({ left: 11, top: 7, width: 100, height: 60 }).png().toBuffer());
  const got = await pixels(out.data);
  assert.equal(Buffer.compare(Buffer.from(expect.data), Buffer.from(got.data)), 0);
});