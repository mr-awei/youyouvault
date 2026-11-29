import test from 'node:test';
import assert from 'node:assert/strict';
import { isHighQualityTarget, planUpscaleStages } from '../server/lib/upscale-plan.js';

test('4K / 8K 才算高画质，2K 不算', () => {
  assert.equal(isHighQualityTarget(2560, 1440), false);
  assert.equal(isHighQualityTarget(3840, 2160), true);
  assert.equal(isHighQualityTarget(7680, 4320), true);
});

test('已达标或无需放大时不产出阶段', () => {
  assert.deepEqual(planUpscaleStages({ curW: 1920, curH: 1080, targetW: 1920, targetH: 1080 }), []);
  assert.deepEqual(planUpscaleStages({ curW: 2560, curH: 1440, targetW: 1920, targetH: 1080 }), []);
});

test('2K → 4K 高画质拆成两轮，每轮不超过 2 倍', () => {
  const stages = planUpscaleStages({
    curW: 2560,
    curH: 1440,
    targetW: 3840,
    targetH: 2160,
    maxPerPass: 2,
    minRounds: 2,
  });
  assert.equal(stages.length, 2);
  for (const s of stages) assert.ok(s.scale <= 2.001, `单轮倍率 ${s.scale} 应 ≤ 2`);
  assert.equal(stages.at(-1).width, 3840);
  assert.equal(stages.at(-1).height, 2160);
});

test('1080p → 8K 多轮渐进，最终尺寸达标且单轮产物受内存保护限制', () => {
  const stages = planUpscaleStages({
    curW: 1920,
    curH: 1080,
    targetW: 7680,
    targetH: 4320,
    maxPerPass: 2,
    minRounds: 2,
    guardPixels: 180_000_000,
  });
  assert.ok(stages.length >= 2);
  assert.equal(stages.at(-1).width, 7680);
  assert.equal(stages.at(-1).height, 4320);
  for (const s of stages) assert.ok(s.width * s.height <= 180_000_000);
});

test('AI 整数倍率模式：8K 目标拆成两轮 2×，倍率都在 2~4 之间', () => {
  const stages = planUpscaleStages({
    curW: 1920,
    curH: 1080,
    targetW: 7680,
    targetH: 4320,
    maxPerPass: 4,
    minRounds: 2,
    integerScale: true,
  });
  assert.equal(stages.length, 2);
  for (const s of stages) {
    assert.ok(Number.isInteger(s.scale));
    assert.ok(s.scale >= 2 && s.scale <= 4);
  }
});

test('低画质目标只跑一轮', () => {
  const stages = planUpscaleStages({
    curW: 960,
    curH: 540,
    targetW: 1920,
    targetH: 1080,
    maxPerPass: 4,
    minRounds: 1,
    integerScale: true,
  });
  assert.equal(stages.length, 1);
  assert.equal(stages[0].scale, 2);
});
