import test from 'node:test';
import assert from 'node:assert/strict';
import { isBarcodeFlowLocked, setBarcodeFlowLocked } from '../shared/barcode-flow-lock.mjs';

test('条码流程导航锁默认关闭，并可显式开关', () => {
  setBarcodeFlowLocked(false);
  assert.equal(isBarcodeFlowLocked(), false);

  setBarcodeFlowLocked(true);
  assert.equal(isBarcodeFlowLocked(), true);

  setBarcodeFlowLocked(false);
  assert.equal(isBarcodeFlowLocked(), false);
});
