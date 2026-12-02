import test from 'node:test';
import assert from 'node:assert/strict';

// 守住「自动选最优设备」的口径：
// - 量化模型不上显卡是实测结论，不是保守 —— 有 RTX 也不该改主意
// - 只有虚拟/基础显示适配器时必须走 CPU：把 DML 交上去不是慢，是 0xC0000005 打死进程
// - 读不到显卡清单 ≠ 没有显卡，要乐观试一次，失败再回退
// - 用户显式强制 CPU 时，任何机器信息都不该翻盘
const { planDevice, FORM } = await import('../server/lib/device-policy.js');

const rtx = { name: 'NVIDIA GeForce RTX 3070', kind: 'real' };
const basic = { name: 'Microsoft Basic Display Adapter', kind: 'basic' };
const virtual = { name: 'GameViewer Virtual Display Adapter', kind: 'virtual' };

test('强制 CPU 时最高优先级，哪怕有独显、模型是浮点', () => {
  const p = planDevice({ form: FORM.float, gpus: [rtx], gpuAvailable: true, forcedOff: true });
  assert.equal(p.device, 'cpu');
  assert.equal(p.code, 'forced-off');
});

test('平台没有显卡执行器时走 CPU，并沿用已有的阻断原因', () => {
  const p = planDevice({
    form: FORM.float,
    gpus: [rtx],
    gpuAvailable: false,
    blockedReason: '上次尝试显卡后端时进程未正常结束',
  });
  assert.equal(p.device, 'cpu');
  assert.equal(p.code, 'no-ep');
  assert.match(p.reason, /未正常结束/);
});

test('量化模型有独显也不上显卡：DML 上会退回 CPU，实测更慢', () => {
  const p = planDevice({ form: FORM.quantized, gpus: [rtx], gpuAvailable: true });
  assert.equal(p.device, 'cpu');
  assert.equal(p.code, 'quantized');
});

test('只有基础显示适配器 / 虚拟显卡时走 CPU', () => {
  for (const gpus of [[basic], [virtual], [basic, virtual]]) {
    const p = planDevice({ form: FORM.float, gpus, gpuAvailable: true });
    assert.equal(p.device, 'cpu');
    assert.equal(p.code, 'no-real-gpu');
  }
});

test('混合显卡：虚拟适配器在列表里也不影响，只要有一块真卡就用显卡', () => {
  const p = planDevice({ form: FORM.float, gpus: [virtual, rtx, basic], gpuAvailable: true });
  assert.equal(p.device, 'auto');
  assert.equal(p.code, 'gpu');
  assert.match(p.reason, /RTX 3070/);
});

test('读不到显卡清单时乐观试一次，不能当成没有显卡', () => {
  for (const gpus of [[], null, undefined]) {
    const p = planDevice({ form: FORM.float, gpus, gpuAvailable: true });
    assert.equal(p.device, 'auto');
    assert.equal(p.code, 'unknown-gpu');
  }
});

test('量化模型在没有独显的机器上同样是 CPU（两条规则不打架）', () => {
  const p = planDevice({ form: FORM.quantized, gpus: [basic], gpuAvailable: true });
  assert.equal(p.device, 'cpu');
});
