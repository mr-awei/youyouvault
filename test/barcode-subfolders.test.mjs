/**
 * 已选文件夹（现成文件夹）的多级嵌套：
 * 历史素材常是 2026/10月/20261009/编码/1.jpg 这种结构，只读一层会把「10月」当成 SKU，
 * 缺完整编码红条一挡，整批历史文件夹都没法编号 / 入库 / 上传。
 * 这里锁住递归识别的规则：
 *   - 目录里直接有图片 → 就是产品文件夹（不再往下拆）；
 *   - 目录名本身就是编码 → 也算产品文件夹（图放在机位子目录里也算同一个产品）；
 *   - 其余中间层（年 / 月 / 日期）继续往下找。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-barcode-subfolders-'));
process.env.TUKU_USER_DATA = tmp;
process.env.TUKU_DATA_DIR = path.join(tmp, 'data');
process.env.TUKU_DEFAULT_STORAGE_DIR = path.join(tmp, 'storage');

const { register } = await import('../server/routes/barcode.js');

const handlers = new Map();
register(
  {
    post: (route, fn) => handlers.set(route, fn),
    get: (route, fn) => handlers.set(route, fn),
  },
  { asyncRoute: (fn) => fn, sseBroadcast: () => {} }
);

test.after(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* Windows：句柄未释放时删不掉，留给系统临时目录 */
  }
});

function touch(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x');
}

async function callSubfolders(dir) {
  const handler = handlers.get('/api/barcode/subfolders');
  assert.ok(handler, 'subfolders handler 必须注册');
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
  await handler({ query: { dir } }, res);
  return { status, body };
}

test('多级嵌套：递归找到真正的编码文件夹，name 是末级夹名、rel 是相对路径', async () => {
  const root = path.join(tmp, '产品图');
  const a = path.join(root, '2026', '10月', '20261009', '43931-W02M0001-X0059GKTW5');
  const b = path.join(root, '2026', '10月', '20261009', '44331-G02R0001-X001EDFLMT');
  const c = path.join(root, '2026', '11月', '20261102', '44933-Y01A0001-QA01');
  touch(path.join(a, '1.jpg'));
  touch(path.join(a, '2.jpg'));
  touch(path.join(b, '1.jpg'));
  touch(path.join(c, '1.jpg'));
  // 空目录不能变成「没有图片的产品文件夹」
  fs.mkdirSync(path.join(root, '2026', '12月', '空文件夹'), { recursive: true });
  // Eagle 资源目录整棵跳过
  touch(path.join(root, '2026', '10月', 'xxx.library', 'assets', '1.jpg'));

  const r = await callSubfolders(root);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(
    r.body.folders.map((f) => [f.rel, f.name, f.files]),
    [
      ['2026/10月/20261009/43931-W02M0001-X0059GKTW5', '43931-W02M0001-X0059GKTW5', 2],
      ['2026/10月/20261009/44331-G02R0001-X001EDFLMT', '44331-G02R0001-X001EDFLMT', 1],
      ['2026/11月/20261102/44933-Y01A0001-QA01', '44933-Y01A0001-QA01', 1],
    ]
  );
});

test('直接含图片的目录就是产品文件夹，不再往下拆', async () => {
  const root = path.join(tmp, '日期夹');
  const leaf = path.join(root, '20261028', '机身A');
  touch(path.join(leaf, '1.jpg'));
  touch(path.join(leaf, '2.jpg'));

  const r = await callSubfolders(root);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(
    r.body.folders.map((f) => [f.rel, f.name, f.files]),
    [['20261028/机身A', '机身A', 2]]
  );
});

test('编码夹里的机位子目录算同一个产品，图片数按递归统计', async () => {
  const root = path.join(tmp, '机位');
  const codeDir = path.join(root, '20261009', '45117-Y01D0001-QC06');
  touch(path.join(codeDir, '1.jpg'));
  touch(path.join(codeDir, '机位B', '2.jpg'));

  const r = await callSubfolders(root);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(
    r.body.folders.map((f) => [f.rel, f.name, f.files]),
    [['20261009/45117-Y01D0001-QC06', '45117-Y01D0001-QC06', 2]]
  );
});

test('编码夹里又套编码夹：外层当收集夹，里面的编码各自成组', async () => {
  // 现场事故：摄影师把当天 8 个产品都丢进了第一个产品的夹里，
  // 结果 143 张图全被算成一个产品，1:1 / 编号 / 入库全部错位。
  const root = path.join(tmp, '收集夹');
  const outer = path.join(root, '20261123', '44124-Y01D0001-QC09');
  touch(path.join(outer, '44124-Y01D0001-QC09', '1.jpg'));
  touch(path.join(outer, '44124-Y01D0001-QC09', '2.jpg'));
  touch(path.join(outer, '37641-Y10R0002-A03', '1.jpg'));
  touch(path.join(outer, '44125-Y01D0001-QC09', '机位A', '1.jpg'));
  touch(path.join(outer, '46018-Y01Y0001-B02', '1.jpg'));
  touch(path.join(outer, '46018-Y01Y0001-B02', '正面', '2.jpg'));

  const r = await callSubfolders(root);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(
    r.body.folders.map((f) => [f.rel, f.name, f.files]),
    [
      ['20261123/44124-Y01D0001-QC09/37641-Y10R0002-A03', '37641-Y10R0002-A03', 1],
      ['20261123/44124-Y01D0001-QC09/44124-Y01D0001-QC09', '44124-Y01D0001-QC09', 2],
      ['20261123/44124-Y01D0001-QC09/44125-Y01D0001-QC09', '44125-Y01D0001-QC09', 1],
      ['20261123/44124-Y01D0001-QC09/46018-Y01Y0001-B02', '46018-Y01Y0001-B02', 2],
    ]
  );
});

test('收集夹自己也有图时，只数自己的图，不把子编码夹的张数算进来', async () => {
  const root = path.join(tmp, '收集夹带图');
  const outer = path.join(root, '20261123', '44124-Y01D0001-QC09');
  touch(path.join(outer, '1.jpg'));
  touch(path.join(outer, '机位A', '2.jpg'));
  touch(path.join(outer, '37641-Y10R0002-A03', '1.jpg'));
  touch(path.join(outer, '37641-Y10R0002-A03', '2.jpg'));

  const r = await callSubfolders(root);
  assert.deepEqual(
    r.body.folders.map((f) => [f.name, f.files]),
    [
      ['44124-Y01D0001-QC09', 2],
      ['37641-Y10R0002-A03', 2],
    ]
  );
});

test('日期夹用「2026-10-29」这种写法时不能被当成编码夹截断', async () => {
  const root = path.join(tmp, '连字符日期');
  const codeDir = path.join(root, '2026-10-29', '45661-Y01Y0001-QD08');
  touch(path.join(codeDir, '机位A', '1.jpg'));

  const r = await callSubfolders(root);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(
    r.body.folders.map((f) => [f.rel, f.name, f.files]),
    [['2026-10-29/45661-Y01Y0001-QD08', '45661-Y01Y0001-QD08', 1]]
  );
});
