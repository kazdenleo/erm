import test from 'node:test';
import assert from 'node:assert/strict';
import {
  availableFromOnHand,
  onHandFromAvailable,
  stockEditAvailableFloor,
} from '../../client/src/utils/kitStockMetrics.js';

test('доступно и наличие пересчитывают друг друга', () => {
  const parts = { incoming: 74, reserved: 106, suppliers: 0 };
  assert.equal(stockEditAvailableFloor(parts), 74 - 106);
  assert.equal(availableFromOnHand(32, parts), 0);
  assert.equal(onHandFromAvailable(0, parts), 32);
  assert.equal(onHandFromAvailable(-32, parts), 0);
  assert.equal(onHandFromAvailable(-33, parts), null);
  assert.equal(availableFromOnHand(40, parts), 8);
  assert.equal(onHandFromAvailable(8, parts), 40);
});

test('с поставщиками пол не опускается ниже их остатка', () => {
  const parts = { incoming: 0, reserved: 0, suppliers: 5 };
  assert.equal(stockEditAvailableFloor(parts), 5);
  assert.equal(availableFromOnHand(0, parts), 5);
  assert.equal(onHandFromAvailable(5, parts), 0);
  assert.equal(onHandFromAvailable(4, parts), null);
  assert.equal(onHandFromAvailable(7, parts), 2);
});
