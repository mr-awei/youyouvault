import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// 打包遗漏 shared/ 会导致安装版启动时报 ERR_MODULE_NOT_FOUND：
// server / electron 源码里所有相对 import 的目标，都必须被 build.files 打进 app.asar。
const ROOT = path.resolve(import.meta.dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const patterns = (pkg.build?.files || []).filter((p) => typeof p === 'string' && !p.startsWith('!'));

function included(rel) {
  const n = rel.replace(/\\/g, '/');
  return patterns.some((p) => {
    const prefix = p.replace(/\/\*\*\/\*$/, '/');
    return prefix !== p ? n.startsWith(prefix) : n === p;
  });
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) walk(abs, out);
    else if (/\.(js|mjs|cjs)$/.test(e.name)) out.push(abs);
  }
  return out;
}

test('打包清单覆盖 server/electron 相对导入的外部目录（如 shared/）', () => {
  const importRe = /(?:from\s*|import\s*\(\s*)['"](\.\.?\/[^'"]+)['"]/g;
  const missing = [];
  for (const base of ['server', 'electron']) {
    for (const file of walk(path.join(ROOT, base))) {
      const code = fs.readFileSync(file, 'utf8');
      for (const m of code.matchAll(importRe)) {
        const target = path.resolve(path.dirname(file), m[1]);
        const rel = path.relative(ROOT, target).replace(/\\/g, '/');
        // 运行期动态拼接路径只检查固定目录层面的文件；相对导入全部按实际目标核对
        if (!included(rel) && !included(`${rel}.js`) && !included(`${rel}.mjs`)) {
          missing.push(`${path.relative(ROOT, file)} -> ${rel}`);
        }
      }
    }
  }
  assert.deepEqual(missing, [], `以下相对导入不会被 electron-builder 打进安装包：\n${missing.join('\n')}`);
});