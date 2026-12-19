import test from 'node:test';
import assert from 'node:assert/strict';
import { orderReserveCoveredByOnHand } from '../src/services/kitStock.service.js';

test('на сборку пускаем резерв, который целиком лежит в наличии', () => {
  assert.equal(orderReserveCoveredByOnHand({ net: 1, onHand: 3, fromIncoming: 0 }), true);
});

test('резерв с в пути на сборку не пускаем, даже если наличие на складе есть', () => {
  assert.equal(orderReserveCoveredByOnHand({ net: 1, onHand: 3, fromIncoming: 1 }), false);
});

test('резерв больше наличия на сборку не пускаем', () => {
  assert.equal(orderReserveCoveredByOnHand({ net: 2, onHand: 1, fromIncoming: 0 }), false);
});
