import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allocateFboUnreserveSplit,
  planFboWarehouseReserve,
  splitFboReserveNet,
} from '../src/services/fboSupplyReserve.service.js';

test('splitFboReserveNet: старый резерв без meta — с наличия', () => {
  assert.deepEqual(splitFboReserveNet(20, 0, 0), { onHand: 20, incoming: 0, net: 20 });
});

test('splitFboReserveNet: резерв с пути', () => {
  assert.deepEqual(splitFboReserveNet(20, 0, 20), { onHand: 0, incoming: 20, net: 20 });
});

test('splitFboReserveNet: смешанный', () => {
  assert.deepEqual(splitFboReserveNet(12, 5, 7), { onHand: 5, incoming: 7, net: 12 });
});

test('planFboWarehouseReserve: только в пути', () => {
  const plan = planFboWarehouseReserve([{ supply_item_id: 1, quantity: 20 }], {
    onHand: 0,
    incoming: 20,
  });
  assert.deepEqual(plan, [{ supplyItemId: '1', onHand: 0, incoming: 20, total: 20 }]);
});

test('planFboWarehouseReserve: сначала наличие, остаток с пути', () => {
  const plan = planFboWarehouseReserve([{ supply_item_id: 7, quantity: 25 }], {
    onHand: 10,
    incoming: 20,
  });
  assert.deepEqual(plan, [{ supplyItemId: '7', onHand: 10, incoming: 15, total: 25 }]);
});

test('planFboWarehouseReserve: чужой резерв с пути не занимаем повторно', () => {
  const plan = planFboWarehouseReserve([{ supply_item_id: 3, quantity: 20 }], {
    onHand: 0,
    incoming: 20,
    othersIncoming: 20,
  });
  assert.deepEqual(plan, [{ supplyItemId: '3', onHand: 0, incoming: 0, total: 0 }]);
});

test('planFboWarehouseReserve: FIFO двух поставок делит путь', () => {
  const plan = planFboWarehouseReserve(
    [
      { supply_item_id: 1, quantity: 15 },
      { supply_item_id: 2, quantity: 15 },
    ],
    { onHand: 0, incoming: 20 }
  );
  assert.deepEqual(plan, [
    { supplyItemId: '1', onHand: 0, incoming: 15, total: 15 },
    { supplyItemId: '2', onHand: 0, incoming: 5, total: 5 },
  ]);
});

test('allocateFboUnreserveSplit: сначала снимает путь', () => {
  assert.deepEqual(allocateFboUnreserveSplit(12, { onHand: 10, incoming: 8 }), {
    onHand: 4,
    incoming: 8,
  });
});
