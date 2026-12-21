import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createIntegrity } from '../electron/main/integrity.js';

function sha(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function write(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
  return { rel, size: Buffer.byteLength(text), sha256: sha(Buffer.from(text)) };
}

test('增量热更只改部分文件：未改动的内置文件回落 asar 校验，不误报缺失', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-integrity-'));
  try {
    const appRoot = path.join(base, 'app');
    const overlay = path.join(base, 'overlay');
    const overlayA = write(overlay, 'server/a.js', 'hotfix-a'); // 热更只覆盖 a.js
    write(appRoot, 'server/a.js', 'builtin-a');
    const entries = [
      ['server/a.js', overlayA],
      ['server/b.js', write(appRoot, 'server/b.js', 'builtin-b')],
      ['web/index.html', write(appRoot, 'dist/web/index.html', '<html>builtin')],
      ['shared/oms-auth.mjs', write(appRoot, 'shared/oms-auth.mjs', 'export const x = 1;')],
    ].map(([p, { size, sha256 }]) => ({ path: p, size, sha256 }));
    fs.mkdirSync(path.join(appRoot, 'electron'), { recursive: true });
    fs.writeFileSync(
      path.join(appRoot, 'electron', 'integrity-manifest.json'),
      JSON.stringify({ version: '1.0.0', files: entries })
    );
    const integ = createIntegrity({
      appRoot,
      serverRoot: () => path.join(overlay, 'server'),
      webRoot: () => path.join(overlay, 'web'), // web-only 场景下目录不存在
      fallbackServerRoot: () => path.join(appRoot, 'server'),
      fallbackWebRoot: () => path.join(appRoot, 'dist/web'),
      overlayRoot: () => overlay,
      shellVersion: '1.0.0',
      isPackaged: true,
    });
    const r = await integ.verify();
    assert.equal(r.ok, true, JSON.stringify({ missing: r.missing, corrupted: r.corrupted }));
    assert.equal(r.checked, 4);

    // 真缺失仍要报出来
    fs.rmSync(path.join(appRoot, 'shared/oms-auth.mjs'));
    const bad = await integ.verify();
    assert.equal(bad.ok, false);
    assert.deepEqual(bad.missing.map((x) => x.path), ['shared/oms-auth.mjs']);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});