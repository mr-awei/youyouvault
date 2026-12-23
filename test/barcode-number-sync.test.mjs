/**
 * 条码编号（改名）后要同步图库记录的 abs_path：
 * 库内输出在编号前就可能被静默登记 / 监听入库，改名不同步的话记录立刻变「文件缺失」，
 * 产品名 / 运营标签也跟着丢。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-barcode-number-'));
process.env.TUKU_USER_DATA = tmp;
process.env.TUKU_DATA_DIR = path.join(tmp, 'data');
process.env.TUKU_DEFAULT_STORAGE_DIR = path.join(tmp, 'storage');

const { register } = await import('../server/routes/barcode.js');
const { db } = await import('../server/db.js');

const handlers = new Map();
register(
  {
    post: (route, fn) => handlers.set(route, fn),
    get: (route, fn) => handlers.set(route, fn),
  },
  { asyncRoute: (fn) => fn }
);

test.after(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* Windows：sqlite 句柄未释放时删不掉，留给系统临时目录 */
  }
});

test('编号改名后：旧路径记录跟随新文件名，已存在的目标记录合并标签不留重复', async () => {
  const dir = path.join(tmp, '2026-12-23', '46358-Y01Y0001-QA02');
  fs.mkdirSync(dir, { recursive: true });
  const a = path.join(dir, 'DSC0001.JPG');
  const b = path.join(dir, 'DSC0002.JPG');
  fs.writeFileSync(a, 'x');
  fs.writeFileSync(b, 'x');

  const ins = db.prepare('INSERT INTO images (abs_path, tags, created_at, source) VALUES (?, ?, ?, ?)');
  const now = new Date().toISOString();
  const idA = Number(ins.run(a, '测试产品,岳园月,46358-Y01Y0001-QA02', now, 'barcode').lastInsertRowid);
  const idB = Number(ins.run(b, '测试产品,岳园月', now, 'barcode').lastInsertRowid);
  // 上一次编号留下的 1.jpg 记录（同目录）：编号后应当合并标签，不能留两条指向同一张图
  const insTarget = db.prepare('SELECT id FROM images WHERE abs_path = ?').get(path.join(dir, '1.jpg'));
  assert.equal(insTarget, undefined, '前提：目标路径预先没有记录');

  const handler = handlers.get('/api/barcode/number');
  assert.ok(handler, 'number handler 必须注册');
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
  await handler(
    { body: { folders: [{ code: '46358-Y01Y0001-QA02', dir, files: ['DSC0001.JPG', 'DSC0002.JPG'] }] } },
    res
  );

  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.results[0].errors, []);
  assert.deepEqual(body.results[0].files.sort(), ['1.jpg', '2.jpg']);

  const rows = db.prepare('SELECT id, abs_path, tags FROM images ORDER BY id').all();
  assert.equal(rows.length, 2, '不应产生指向不存在旧文件名的残留记录');
  const row1 = rows.find((r) => r.id === idA);
  const row2 = rows.find((r) => r.id === idB);
  assert.equal(row1.abs_path, path.join(dir, '1.jpg'), '1.jpg 记录应跟随改名');
  assert.equal(row2.abs_path, path.join(dir, '2.jpg'), '2.jpg 记录应跟随改名');
  for (const row of [row1, row2]) {
    const tags = row.tags.split(',');
    assert.ok(tags.includes('测试产品') && tags.includes('岳园月'), `标签丢失：${row.tags}`);
  }
});

test('编号改名后：目标文件名已有旧记录时合并标签并删掉旧路径记录', async () => {
  const dir = path.join(tmp, '2026-12-23', '46359-Y01Y0001-QA03');
  fs.mkdirSync(dir, { recursive: true });
  const from = path.join(dir, 'DSC0009.JPG');
  const target = path.join(dir, '1.jpg');
  fs.writeFileSync(from, 'x');
  // 只留一条「上次编号的 1.jpg」旧记录，磁盘上没有这个文件（待编号的新图会改名叫 1.jpg）

  const ins = db.prepare('INSERT INTO images (abs_path, tags, created_at, source) VALUES (?, ?, ?, ?)');
  const now = new Date().toISOString();
  const fromId = Number(ins.run(from, '新品,运营A', now, 'barcode').lastInsertRowid);
  const targetId = Number(ins.run(target, '旧标签', now, 'barcode').lastInsertRowid);

  const handler = handlers.get('/api/barcode/number');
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
  await handler(
    { body: { folders: [{ code: '46359-Y01Y0001-QA03', dir, files: ['DSC0009.JPG'] }] } },
    res
  );
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.results[0].errors, []);

  const rows = db.prepare('SELECT id, abs_path, tags FROM images WHERE abs_path LIKE ?').all(`${dir}%`);
  assert.equal(rows.length, 1, '同一张图只保留一条记录');
  assert.equal(rows[0].id, targetId, '保留原有目标记录，旧路径记录并入后删除');
  assert.equal(rows[0].abs_path, target);
  const tags = rows[0].tags.split(',');
  for (const t of ['旧标签', '新品', '运营A']) {
    assert.ok(tags.includes(t), `缺少标签 ${t}：${rows[0].tags}`);
  }
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM images WHERE id = ?').get(fromId).n,
    0,
    '旧路径记录应被删除'
  );
});

