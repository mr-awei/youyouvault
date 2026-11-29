// @ts-check
/**
 * 图片类型识别：增强前的「自动选算法」靠它决定走 AI 还是插值。
 * 用合成图固定住每一类的判定，避免以后调阈值时把截图/文档误判成照片（AI 重绘小字）。
 */
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { analyzeImageProfile, resolveAutoPlan } from '../server/lib/image-profile.js';

const dir = path.join(os.tmpdir(), `tuku-profile-test-${process.pid}`);

test.before(async () => {
  await fsp.mkdir(dir, { recursive: true });
});

test.after(async () => {
  await fsp.rm(dir, { recursive: true, force: true });
});

/** 合成一张图：底色 + 若干色块 */
async function make(name, w, h, bg, rects = []) {
  const overlays = rects.map((r) => ({
    input: Buffer.from(
      `<svg width="${r.w}" height="${r.h}"><rect width="100%" height="100%" fill="${r.fill}"${
        r.stroke ? ` stroke="${r.stroke}" stroke-width="${r.sw || 3}"` : ''
      }/></svg>`
    ),
    left: r.x,
    top: r.y,
  }));
  const file = path.join(dir, `${name}.png`);
  await sharp({ create: { width: w, height: h, channels: 3, background: bg } })
    .composite(overlays)
    .png()
    .toFile(file);
  return file;
}

test('白底细笔画判为文档，并强制走插值保边', async () => {
  const rects = [];
  for (let y = 24; y < 300; y += 16) {
    for (let x = 30; x < 330; x += 9) rects.push({ x, y, w: 6, h: 3, fill: '#222222' });
  }
  const file = await make('doc', 480, 320, '#ffffff', rects);
  const p = await analyzeImageProfile(file);
  assert.equal(p.kind, 'document');
  const plan = resolveAutoPlan(p);
  assert.equal(plan.model, 'sharp-standard');
  assert.match(plan.reason, /插值/);
});

test('纯色块界面判为截图，不交给 AI', async () => {
  const file = await make('shot', 480, 320, '#f7f7fa', [
    { x: 0, y: 0, w: 480, h: 44, fill: '#ffffff' },
    { x: 24, y: 70, w: 180, h: 90, fill: '#e8eef7' },
    { x: 220, y: 70, w: 220, h: 90, fill: '#eef7ee' },
  ]);
  const p = await analyzeImageProfile(file);
  assert.equal(p.kind, 'screenshot');
  assert.equal(resolveAutoPlan(p).model, 'sharp-standard');
});

test('白底主体在内容未知时按白底照片处理，不下产品结论', async () => {
  const file = await make('product', 480, 320, '#ffffff', [
    { x: 140, y: 60, w: 200, h: 200, fill: '#2f6fd0' },
    { x: 180, y: 100, w: 120, h: 60, fill: '#8fc3ff' },
  ]);
  const p = await analyzeImageProfile(file);
  assert.equal(p.kind, 'product');
  const plan = resolveAutoPlan(p);
  assert.match(plan.model, /^onnxsr-/);
  assert.ok(plan.detail > 1);
  assert.notEqual(plan.label, '产品');
});

test('内容识别为人物时，即使像素规则像白底产品也按人物处理', async () => {
  const file = await make('white-portrait', 480, 320, '#ffffff', [
    { x: 140, y: 40, w: 200, h: 260, fill: '#2f6fd0' },
  ]);
  const p = await analyzeImageProfile(file);
  assert.equal(p.kind, 'product');
  const plan = resolveAutoPlan(p, { kind: 'person', label: '人物', confidence: 0.7 });
  assert.match(plan.model, /^onnxsr-/);
  assert.equal(plan.label, '人物');
  assert.equal(plan.detail, 1);
});

test('内容识别确认产品时才用产品参数', async () => {
  const file = await make('product-confirmed', 480, 320, '#ffffff', [
    { x: 140, y: 60, w: 200, h: 200, fill: '#2f6fd0' },
  ]);
  const p = await analyzeImageProfile(file);
  const plan = resolveAutoPlan(p, { kind: 'product', label: '产品', confidence: 0.7 });
  assert.equal(plan.model, 'onnxsr-fast');
  assert.equal(plan.label, '产品');
  assert.ok(plan.detail > 1);
});

test('高饱和平涂判为动漫，改用 anime 专用网络并加强线条锐化', async () => {
  const file = await make('anime', 480, 320, '#ffe066', [
    { x: 20, y: 20, w: 200, h: 130, fill: '#ff5d8f', stroke: '#111111', sw: 6 },
    { x: 250, y: 80, w: 200, h: 200, fill: '#38d9a9', stroke: '#111111', sw: 6 },
  ]);
  const p = await analyzeImageProfile(file);
  assert.equal(p.kind, 'anime');
  const plan = resolveAutoPlan(p);
  // 照片模型会把平涂涂成油彩、把线条磨圆，动漫必须走 anime 6B
  assert.equal(plan.model, 'onnxsr-anime');
  assert.ok(plan.detail >= 1.2);
});

test('暗光图先提亮再超分', async () => {
  const file = await make('night', 320, 240, '#101018', [
    { x: 40, y: 120, w: 60, h: 90, fill: '#1c2230' },
    { x: 120, y: 100, w: 40, h: 110, fill: '#181e2a' },
  ]);
  const p = await analyzeImageProfile(file);
  assert.equal(p.kind, 'lowlight');
  const plan = resolveAutoPlan(p);
  assert.ok(plan.brighten > 1);
  assert.match(plan.model, /^onnxsr-/);
});

test('高噪点图先抑噪，并降低锐化', async () => {
  const w = 320;
  const h = 240;
  const buf = Buffer.alloc(w * h * 3);
  // 确定性噪声：不用 Math.random，避免用例偶发飘
  for (let i = 0; i < w * h; i++) {
    const v = 120 + (Math.sin(i * 12.9898) * 43758.5453) % 1 * 24;
    buf[i * 3] = v;
    buf[i * 3 + 1] = v;
    buf[i * 3 + 2] = v;
  }
  const file = path.join(dir, 'noisy.png');
  await sharp(buf, { raw: { width: w, height: h, channels: 3 } }).png().toFile(file);
  const p = await analyzeImageProfile(file);
  assert.equal(p.kind, 'noisy');
  const plan = resolveAutoPlan(p);
  assert.equal(plan.denoise, true);
  assert.ok(plan.detail < 1);
});

test('普通彩色渐变照片走 AI 细节重建', async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="320">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#6d9dc5"/><stop offset="0.55" stop-color="#c7a07a"/><stop offset="1" stop-color="#4a6b4f"/>
    </linearGradient></defs>
    <rect width="480" height="320" fill="url(#g)"/>
    <circle cx="150" cy="110" r="55" fill="#e8d7b8" opacity="0.9"/>
    <path d="M0 260 Q120 190 240 250 T480 230 L480 320 L0 320Z" fill="#3d5742"/>
  </svg>`;
  const file = path.join(dir, 'photo.png');
  await sharp(Buffer.from(svg)).png().toFile(file);
  const p = await analyzeImageProfile(file);
  assert.equal(p.kind, 'photo');
  const plan = resolveAutoPlan(p);
  assert.match(plan.model, /^onnxsr-/);
  assert.equal(plan.detail, 1);
});
