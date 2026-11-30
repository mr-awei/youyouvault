/**
 * 批量调色「逐文件夹预设」：一次任务里，每张图用自己文件夹那套参数。
 *
 * 之前只能整批一套参数：不同产品夹的光线/白平衡本来就不一样，一套色温套到所有夹子上，
 * 有的发灰有的发蓝（串色）。现在前端按文件夹分组后传 params.adjusts，服务端逐图取用。
 * 这里用两个同灰度的文件夹，一个加曝光一个减曝光，验「各用各的」而不是「最后一套覆盖全部」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-adjust-folder-'));
const storage = path.join(tmp, 'storage');
process.env.TUKU_USER_DATA = tmp;
process.env.TUKU_DATA_DIR = path.join(tmp, 'data');
process.env.TUKU_DEFAULT_STORAGE_DIR = storage;
process.env.TUKU_THUMB_WIDTH = '160';

const { importLocalImages } = await import('../server/importer.js');
const { db } = await import('../server/db.js');
const { startEditJob, editJobStatus } = await import('../server/edit-job.js');
const { ADJUST_DEFAULTS } = await import('../server/lib/edit.js');

test.after(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* Windows：sqlite 句柄未释放时删不掉，留给系统临时目录 */
  }
});

/** 通道均值：曝光变了，灰度均值跟着变 */
async function grayMean(file) {
  const stats = await sharp(file).greyscale().stats();
  return stats.channels[0].mean;
}

const folderA = path.join(storage, 'folderA');
const folderB = path.join(storage, 'folderB');
fs.mkdirSync(folderA, { recursive: true });
fs.mkdirSync(folderB, { recursive: true });
for (const dir of [folderA, folderB]) {
  await sharp({ create: { width: 120, height: 120, channels: 3, background: '#808080' } })
    .jpeg({ quality: 95 })
    .toFile(path.join(dir, 'shot.jpg'));
}

async function waitIdle(timeoutMs = 30000) {
  const start = Date.now();
  for (;;) {
    const s = editJobStatus();
    if (!s.running) return s;
    if (Date.now() - start > timeoutMs) throw new Error('批量编辑任务超时未结束');
    await new Promise((r) => setTimeout(r, 40));
  }
}

test('逐文件夹预设：两个文件夹各用各的参数，互不覆盖', async () => {
  const r = await importLocalImages({ dirs: [storage] });
  assert.equal(r.errors, 0, `扫描不应报错：${JSON.stringify(r)}`);

  const rows = db.prepare('SELECT id, abs_path FROM images ORDER BY id').all();
  assert.equal(rows.length, 2);
  const rowA = rows.find((x) => x.abs_path.startsWith(folderA));
  const rowB = rows.find((x) => x.abs_path.startsWith(folderB));
  assert.ok(rowA && rowB, '两个文件夹的图都要登记进来');

  const beforeA = await grayMean(rowA.abs_path);
  const beforeB = await grayMean(rowB.abs_path);

  startEditJob([rowA.id, rowB.id], 'adjust', {
    adjusts: {
      [rowA.id]: { ...ADJUST_DEFAULTS, exposure: 90 },
      [rowB.id]: { ...ADJUST_DEFAULTS, exposure: -90 },
    },
    saveMode: 'overwrite',
  });

  const done = await waitIdle();
  assert.equal(done.failed, 0, `不应有失败：${JSON.stringify(done.failures || [])}`);
  assert.equal(done.done, 2);

  const afterA = await grayMean(rowA.abs_path);
  const afterB = await grayMean(rowB.abs_path);
  assert.ok(afterA > beforeA + 5, `folderA 加了曝光，应该变亮：${beforeA} → ${afterA}`);
  assert.ok(afterB < beforeB - 5, `folderB 减了曝光，应该变暗：${beforeB} → ${afterB}`);
  // 关键：两套参数都生效了。整批一套参数时两者会朝同一方向走
  assert.ok(afterA > afterB + 10, `两个文件夹必须各用各的参数：A=${afterA} B=${afterB}`);
});
