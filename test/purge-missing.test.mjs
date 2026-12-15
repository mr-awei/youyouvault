/**
 * 「清理这些记录」必须一次点击就做完。
 *
 * 老实现是两段式：第一次点只把路径登记进 purge-pending.json，隔 60 秒再点才真删，
 * 用户看到的是「点了清理没反应，图还在、数字还在，还得掐着秒再点一次」。
 *
 * 现在一次点完，但仍然守住两种误删场景：
 *   - 盘不在线（外接盘拔了 / 网盘没挂载）→ 一条都不删；
 *   - 只是挪了文件夹 → 先按文件名+大小自动找回，记录当场复原。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-purge-'));
const storage = path.join(tmp, 'storage');
process.env.TUKU_USER_DATA = tmp;
process.env.TUKU_DATA_DIR = path.join(tmp, 'data');
process.env.TUKU_DEFAULT_STORAGE_DIR = storage;
process.env.TUKU_THUMB_WIDTH = '320';

const { importLocalImages, purgeMissing, findMissing } = await import('../server/importer.js');
const { db } = await import('../server/db.js');

test.after(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* Windows：sqlite 句柄未释放时删不掉 */
  }
});

const dir = path.join(storage, '2026-12-15');
fs.mkdirSync(dir, { recursive: true });
for (const [i, color] of ['#ff0000', '#00ff00', '#0000ff'].entries()) {
  await sharp({ create: { width: 320, height: 240, channels: 3, background: color } })
    .jpeg()
    .toFile(path.join(dir, `shot-${i}.jpg`));
}

test('准备工作：三张图入库', async () => {
  const r = await importLocalImages({ dirs: [storage] });
  assert.equal(r.errors, 0, JSON.stringify(r));
  assert.equal(r.saved, 3);
});

test('点一次就删干净：不再要求用户隔一分钟再点第二次', async () => {
  const rows = db.prepare('SELECT id, abs_path, thumb FROM images ORDER BY id').all();
  const victim = rows[0];
  fs.rmSync(victim.abs_path, { force: true });

  const r = await purgeMissing();
  assert.equal(r.removed, 1, `一次点击必须真的清掉：${JSON.stringify(r)}`);
  assert.equal(r.repaired, 0);
  assert.equal(r.remaining, 0);
  assert.equal(r.pending, 0);
  assert.equal(r.retryAfterMs, 0, '不该再返回「等 N 秒再点」的等待时间');

  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM images').get().c, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM images WHERE id = ?').get(victim.id).c, 0);
  assert.equal(fs.existsSync(victim.thumb), false, '缩略图也要跟着删掉，不能留孤儿文件');

  // 再点一次是幂等的空操作
  const again = await purgeMissing();
  assert.equal(again.removed, 0);
  assert.equal(again.remaining, 0);
});

test('文件只是被挪到子文件夹：自动找回路径，不删记录', async () => {
  const rows = db.prepare('SELECT id, abs_path FROM images ORDER BY id').all();
  const moved = rows[0];
  const sub = path.join(dir, 'moved');
  fs.mkdirSync(sub, { recursive: true });
  const target = path.join(sub, path.basename(moved.abs_path));
  fs.renameSync(moved.abs_path, target);
  assert.equal(findMissing().length, 1, '前置条件：库里能查出这条缺失');

  const r = await purgeMissing();
  assert.equal(r.repaired, 1, `应该按文件名自动找回：${JSON.stringify(r)}`);
  assert.equal(r.removed, 0, '能找回就不许删记录');
  const after = db.prepare('SELECT abs_path FROM images WHERE id = ?').get(moved.id);
  assert.equal(after.abs_path, target);
  assert.ok(fs.existsSync(after.abs_path));
});

test('记录所在磁盘不在线：一条都不删（外接盘拔了 / 网盘没挂载）', async () => {
  const letters = ['Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z'];
  const offlineDrive = letters.find((l) => !fs.existsSync(`${l}:\\`));
  assert.ok(offlineDrive, '这台机器上没有空盘符可用，跳过不了这条保护');

  const rows = db.prepare('SELECT id, abs_path FROM images ORDER BY id').all();
  const ghost = path.join(`${offlineDrive}:\\`, 'ghost', 'lost.jpg');
  db.prepare('UPDATE images SET abs_path = ? WHERE id = ?').run(ghost, rows[0].id);
  assert.equal(findMissing().length, 1);

  const r = await purgeMissing();
  assert.equal(r.removed, 0, `盘不在线时禁止删除：${JSON.stringify(r)}`);
  assert.equal(r.skippedOffline, 1);
  assert.equal(r.remaining, 1);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS c FROM images WHERE id = ?').get(rows[0].id).c,
    1,
    '盘不在线的记录必须保留'
  );
});