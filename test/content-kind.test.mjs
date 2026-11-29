// @ts-check
/**
 * 内容类型判定的回归用例：重点守住「人物不能被判成产品」。
 * 纯分数输入，不加载 CLIP 模型。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { pickContentKind } from '../server/lib/content-kind.js';

test('人物与产品分数接近时判人物', () => {
  const r = pickContentKind({ person: 0.232, product: 0.226, document: 0.21, event: 0.2 });
  assert.equal(r.kind, 'person');
});

test('白底人像：产品分略高也不能盖过人物', () => {
  const r = pickContentKind({ product: 0.25, person: 0.245, document: 0.22, landscape: 0.2 });
  assert.equal(r.kind, 'person');
});

test('商品棚拍人物分很低时判产品', () => {
  const r = pickContentKind({ product: 0.26, person: 0.19, document: 0.21, landscape: 0.18 });
  assert.equal(r.kind, 'product');
});

test('界面截图明显领先时判文档，不被内嵌产品图带跑', () => {
  const r = pickContentKind({ document: 0.27, product: 0.24, person: 0.22, landscape: 0.2 });
  assert.equal(r.kind, 'document');
});

test('动漫插画分接近顶部且高于人物时判动漫', () => {
  const r = pickContentKind({ document: 0.229, anime: 0.222, person: 0.219, product: 0.214 });
  assert.equal(r.kind, 'anime');
});

test('风景明显领先时判风景', () => {
  const r = pickContentKind({ landscape: 0.26, document: 0.252, product: 0.236, person: 0.221 });
  assert.equal(r.kind, 'landscape');
});
