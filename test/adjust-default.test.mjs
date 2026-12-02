/**
 * 崩溃守门：按文件夹存的「参数映射」取值时，key 不存在必须当成默认值而不是崩溃。
 *
 * 为什么需要这条测试：`Record<string, AdjustParams>` 在 strict 模式下会把一个不存在的 key
 * 说成「一定有值」，于是 `isAdjustDefault(params[key])` 这类调用在 TS 里是绿的，
 * 运行时却是 destructure undefined —— 2026-12-02 批量白平衡面板一打开就整页白屏，
 * 报的就是 `Cannot destructure property 'curves' of 'p' as it is undefined`。
 *
 * 两道闸：
 *   1) 运行时：isAdjustDefault / hasAnyCurve 对 undefined / null / 缺字段的老对象都要安全；
 *   2) 静态：web/src 里不许再出现 `Record<string, AdjustParams>`（必须带 | undefined），
 *      否则漏写 guard 又只能在用户点开面板时才发现。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADJUST_DEFAULTS, hasAnyCurve, isAdjustDefault } from '../web/src/types.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB_SRC = path.join(ROOT, 'web', 'src');

function listSources(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) listSources(full, out);
    else if (/\.(ts|tsx)$/.test(ent.name)) out.push(full);
  }
  return out;
}

test('isAdjustDefault：undefined / null 视为全默认，不解构、不抛错', () => {
  assert.equal(isAdjustDefault(undefined), true);
  assert.equal(isAdjustDefault(null), true);
});

test('isAdjustDefault：默认参数返回 true，改过的返回 false', () => {
  assert.equal(isAdjustDefault(ADJUST_DEFAULTS), true);
  assert.equal(isAdjustDefault({ ...ADJUST_DEFAULTS, temperature: 12 }), false);
  assert.equal(isAdjustDefault({ ...ADJUST_DEFAULTS, curves: { ...ADJUST_DEFAULTS.curves, rgb: [[0, 0], [128, 190], [255, 255]] } }), false);
});

test('isAdjustDefault：老版本存下来的残缺参数也不崩（缺 curves / 调色分级）', () => {
  // 升级前的持久化数据没有 curves 字段，读回来直接喂给判定
  const legacy = { temperature: 0, tint: 0, exposure: 0 };
  assert.equal(isAdjustDefault(legacy), true);
});

test('hasAnyCurve：undefined / 空通道都不算画过曲线', () => {
  assert.equal(hasAnyCurve(undefined), false);
  assert.equal(hasAnyCurve({ rgb: [], r: [], g: [], b: [] }), false);
  assert.equal(hasAnyCurve({ rgb: [[0, 0], [128, 200], [255, 255]], r: [], g: [], b: [] }), true);
});

test('静态守门：按文件夹存的参数映射必须声明成 Record<string, AdjustParams | undefined>', () => {
  const bad = [];
  for (const file of listSources(WEB_SRC)) {
    // 注释里也会写这种类型名（正是本次修复的说明），比对前先剥掉注释
    const text = fs
      .readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    // 只找「值类型是裸 AdjustParams」的映射声明，带 | undefined 的不算
    const re = /Record<\s*string\s*,\s*AdjustParams\s*>/g;
    if (re.test(text)) bad.push(path.relative(ROOT, file));
  }
  assert.deepEqual(
    bad,
    [],
    `这些文件把参数映射写成了 Record<string, AdjustParams>，读不存在的 key 会被 TS 认为有值：\n${bad.join('\n')}`
  );
});
