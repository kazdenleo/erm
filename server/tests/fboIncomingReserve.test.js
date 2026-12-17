import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allocateFboReserveTopUp,
  allocateFboUnreserveSplit,
  pickFboReserveDonors,
  planFboWarehouseReserve,
  splitFboReserveNet,
  splitPurchaseLockRelease,
  allocateShownFboReserve,
} from '../src/services/fboSupplyReserve.service.js';
import { purchaseReserveTargets } from '../src/services/fboPurchaseCalcSession.service.js';

test('splitFboReserveNet: старый резерв без meta — с наличия', () => {
  assert.deepEqual(splitFboReserveNet(20, 0, 0), { onHand: 20, incoming: 0, net: 20 });
});

test('splitFboReserveNet: резерв с пути', () => {
  assert.deepEqual(splitFboReserveNet(20, 0, 20), { onHand: 0, incoming: 20, net: 20 });
});

test('splitFboReserveNet: смешанный', () => {
  assert.deepEqual(splitFboReserveNet(12, 5, 7), { onHand: 5, incoming: 7, net: 12 });
});

test('allocateShownFboReserve: наличие закрывает журнал, лишнее не рисуем', () => {
  const pools = new Map([[1, { onHand: 5, reserved: 6 }]]);
  assert.deepEqual(
    allocateShownFboReserve([{ supplyItemId: 7, warehouseId: 1, net: 6 }], pools, 0),
    [{ supplyItemId: '7', onHand: 5, incoming: 0 }]
  );
});

test('allocateShownFboReserve: чужой резерв в пути не занимает полку', () => {
  const pools = new Map([[1, { onHand: 16, reserved: 16 }]]);
  assert.deepEqual(
    allocateShownFboReserve(
      [{ supplyItemId: 12356, warehouseId: 1, net: 17, onHandNet: 16 }],
      pools,
      2
    ),
    [{ supplyItemId: '12356', onHand: 16, incoming: 1 }]
  );
});

test('allocateShownFboReserve: чужой резерв с полки остаётся занятым', () => {
  const pools = new Map([[1, { onHand: 10, reserved: 5 }]]);
  assert.deepEqual(
    allocateShownFboReserve([{ supplyItemId: 1, warehouseId: 1, net: 8, onHandNet: 2 }], pools, 0),
    [{ supplyItemId: '1', onHand: 7, incoming: 0 }]
  );
});

test('allocateShownFboReserve: открытая закупка добивает хвост, чужой резерв не трогаем', () => {
  const pools = new Map([[1, { onHand: 4, reserved: 6 }]]);
  assert.deepEqual(
    allocateShownFboReserve(
      [
        { supplyItemId: 1, warehouseId: 1, net: 3 },
        { supplyItemId: 2, warehouseId: 1, net: 3 },
      ],
      pools,
      1
    ),
    [
      { supplyItemId: '1', onHand: 3, incoming: 0 },
      { supplyItemId: '2', onHand: 1, incoming: 1 },
    ]
  );
  const blocked = new Map([[1, { onHand: 4, reserved: 10 }]]);
  assert.deepEqual(
    allocateShownFboReserve([{ supplyItemId: 9, warehouseId: 1, net: 3 }], blocked, 2),
    [{ supplyItemId: '9', onHand: 0, incoming: 2 }]
  );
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

test('planFboWarehouseReserve: резерв заказа с пути не отдаём поставке', () => {
  const plan = planFboWarehouseReserve([{ supply_item_id: 9, quantity: 17 }], {
    onHand: 16,
    incoming: 1,
    othersIncoming: 1,
  });
  assert.deepEqual(plan, [{ supplyItemId: '9', onHand: 16, incoming: 0, total: 16 }]);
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

test('planFboWarehouseReserve: закреплённая закупка забирает путь раньше FIFO', () => {
  const plan = planFboWarehouseReserve(
    [
      { supply_item_id: 1, quantity: 15 },
      { supply_item_id: 2, quantity: 15 },
    ],
    { onHand: 0, incoming: 20, pinnedByItem: { 2: 10 } }
  );
  assert.deepEqual(plan, [
    { supplyItemId: '1', onHand: 0, incoming: 10, total: 10 },
    { supplyItemId: '2', onHand: 0, incoming: 10, total: 10 },
  ]);
});

test('purchaseReserveTargets: обычная строка и комплектующее', () => {
  const plain = purchaseReserveTargets(
    {
      supplyCells: {
        10: { supplyItemId: 100, quantity: 4 },
        12: { supplyItemId: 120, quantity: 2 },
      },
    },
    [12, 10]
  );
  assert.deepEqual(plain, [
    { supplyId: 12, supplyItemId: 120, demand: 2, kitProductId: null },
    { supplyId: 10, supplyItemId: 100, demand: 4, kitProductId: null },
  ]);
  const component = purchaseReserveTargets(
    {
      rowType: 'component',
      kitProductId: 9,
      supplyCells: {
        3: { supplyItemId: 30, quantity: 2, perKit: 4, isKitComponent: true, kitProductId: 9 },
      },
    },
    [3]
  );
  assert.deepEqual(component, [
    { supplyId: 3, supplyItemId: 30, demand: 8, kitProductId: 9 },
  ]);
});

test('pickFboReserveDonors: забирает чужой резерв и не трогает свои строки', () => {
  const picks = pickFboReserveDonors(
    [
      { itemId: '10', supplyId: '1', warehouseId: 6, unlocked: 31 },
      { itemId: '20', supplyId: '2', warehouseId: 6, unlocked: 14 },
      { itemId: '30', supplyId: '3', warehouseId: 6, unlocked: 8 },
    ],
    { protectItemIds: [20], limit: 20 }
  );
  assert.deepEqual(picks, [
    { itemId: '10', supplyId: '1', warehouseId: 6, unlocked: 31, take: 20 },
  ]);
});

test('splitPurchaseLockRelease: сначала снимает закреплённый путь', () => {
  assert.deepEqual(splitPurchaseLockRelease(4, 6, 6), {
    onHand: 0,
    incoming: 6,
    freeOnHand: 4,
    freeIncoming: 0,
  });
});

test('allocateFboReserveTopUp: чужой резерв не трогает, свободное отдаёт ранней дырке', () => {
  const adds = allocateFboReserveTopUp(
    [
      { supply_item_id: 191, quantity: 4, held: 4 },
      { supply_item_id: 193, quantity: 6, held: 0 },
    ],
    { freeOnHand: 2, freeIncoming: 0 }
  );
  assert.deepEqual(adds, [
    { supplyItemId: '191', addOnHand: 0, addIncoming: 0 },
    { supplyItemId: '193', addOnHand: 2, addIncoming: 0 },
  ]);
});

test('allocateFboReserveTopUp: свободное сначала закрывает самую раннюю недопоставку', () => {
  const adds = allocateFboReserveTopUp(
    [
      { supply_item_id: 191, quantity: 10, held: 6 },
      { supply_item_id: 193, quantity: 10, held: 0 },
    ],
    { freeOnHand: 3, freeIncoming: 1 }
  );
  assert.deepEqual(adds, [
    { supplyItemId: '191', addOnHand: 3, addIncoming: 1 },
    { supplyItemId: '193', addOnHand: 0, addIncoming: 0 },
  ]);
});

test('allocateFboUnreserveSplit: сначала снимает путь', () => {
  assert.deepEqual(allocateFboUnreserveSplit(12, { onHand: 10, incoming: 8 }), {
    onHand: 4,
    incoming: 8,
  });
});
