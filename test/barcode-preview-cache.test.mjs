/**
 * 条码预览磁盘缓存：
 * 精调时要看的那张 1600px 之所以慢，是因为缩略图条的几十个 240px 请求
 * 都在让 sharp 从原图重新解码。缓存命中就只读文件，所以 key 必须
 * 「同一张图稳定、改写后必然不同」—— 这条测试守的就是这两点。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-preview-'));
process.env.TUKU_USER_DATA = tmpRoot;

const { previewCacheFile, readPreview, writePreview, clearPreviewCache, previewCacheDir } =
  await import('../server/preview-cache.js');

const abs = path.join(tmpRoot, 'DSC01200.JPG');
const statA = { mtimeMs: 1_700_000_000_000, size: 4_047_655 };
const statB = { mtimeMs: 1_700_000_123_456, size: 2_474_728 };

test('同一张图同样的目标尺寸 → 同一个缓存文件', () => {
  assert.equal(previewCacheFile(abs, statA, 1600, 86), previewCacheFile(abs, statA, 1600, 86));
});

test('原图被改写（mtime / 大小变了）→ 换 key，不会拿到旧图', () => {
  assert.notEqual(previewCacheFile(abs, statA, 1600, 86), previewCacheFile(abs, statB, 1600, 86));
});

test('尺寸或质量不同 → 换 key（240 缩略图和大图不能混）', () => {
  assert.notEqual(previewCacheFile(abs, statA, 1600, 86), previewCacheFile(abs, statA, 240, 72));
});

test('写入后能读回同样的字节', async () => {
  const file = previewCacheFile(abs, statA, 240, 72);
  const buf = Buffer.from('fake-jpeg-bytes');
  await writePreview(file, buf);
  const hit = await readPreview(file);
  assert.ok(hit);
  assert.equal(hit.toString(), 'fake-jpeg-bytes');
});

test('没有缓存时返回 null（接口据此回退到 sharp 生成）', async () => {
  const file = previewCacheFile(path.join(tmpRoot, 'never.jpg'), statA, 240, 72);
  assert.equal(await readPreview(file), null);
});

test('清空缓存后目录为空', async () => {
  await clearPreviewCache();
  assert.equal(fs.existsSync(previewCacheDir()), false);
});

test.after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
