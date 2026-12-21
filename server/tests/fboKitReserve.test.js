import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allocateKitReservePriority,
  computeAssemblableFromComponentPoolMap,
  resolveComplementaryKitReserveUnits,
} from '../src/services/kitStock.service.js';
import {
  adjustFboReserveSplit,
  fboReserveStatusRank,
  freePoolsReturningQueueNet,
  planKitLineReserveTopUp,
  simulateKitReserveFromPools,
  splitShownKitReserve,
} from '../src/services/fboSupplyReserve.service.js';

test('allocateKitReservePriority: whole first, then components', () => {
  const alloc = allocateKitReservePriority(5, {
    wholeReserveAvail: 2,
    fromComponents: 4,
    fromComponentsOnHand: 4,
    physicalOnHand: 2,
  });
  assert.deepEqual(alloc, {
    kitsToReserve: 5,
    fromWhole: 2,
    fromComponents: 3,
    fromWholeOnHand: 2,
    fromComponentsOnHand: 3,
    fromWholeIncoming: 0,
    fromComponentsIncoming: 0,
  });
});

test('computeAssemblableFromComponentPoolMap: min by composition', () => {
  const components = [
    { component_product_id: 10, quantity: 1 },
    { component_product_id: 20, quantity: 2 },
  ];
  const pools = new Map([
    [10, 5],
    [20, 6],
  ]);
  assert.equal(computeAssemblableFromComponentPoolMap(components, pools), 3);
});

test('resolveComplementaryKitReserveUnits for FBO line without double count', () => {
  assert.equal(resolveComplementaryKitReserveUnits(0, 4, 10), 4);
  assert.equal(resolveComplementaryKitReserveUnits(3, 0, 10), 3);
  assert.equal(resolveComplementaryKitReserveUnits(2, 3, 10), 5);
});

test('freePoolsReturningQueueNet: свой резерв с пути возвращается в пул', () => {
  assert.deepEqual(
    freePoolsReturningQueueNet({ onHand: 0, incoming: 20, reserved: 20 }, 20),
    { onHand: 0, incoming: 20 }
  );
  assert.deepEqual(
    freePoolsReturningQueueNet({ onHand: 0, incoming: 20, reserved: 5 }, 0),
    { onHand: 0, incoming: 15 }
  );
  assert.deepEqual(
    freePoolsReturningQueueNet({ onHand: 20, incoming: 0, reserved: 20 }, 20),
    { onHand: 20, incoming: 0 }
  );
});

test('planKitLineReserveTopUp: уже закреплённая деталь добирает вторую', () => {
  const components = [
    { component_product_id: 16, quantity: 1 },
    { component_product_id: 22, quantity: 1 },
  ];
  const plan = planKitLineReserveTopUp({
    lineQty: 4,
    components,
    heldPieces: new Map([
      [16, 4],
      [22, 0],
    ]),
    freeOnHand: new Map([
      [16, 0],
      [22, 0],
    ]),
    freeIncoming: new Map([
      [16, 0],
      [22, 42],
    ]),
  });
  assert.equal(plan.addByComponent.get(16), 0);
  assert.equal(plan.addByComponent.get(22), 4);
  assert.equal(plan.completeTarget, 4);
});

test('planKitLineReserveTopUp: свободная деталь закрепляется, даже если комплект ещё неполный', () => {
  const components = [
    { component_product_id: 16, quantity: 1 },
    { component_product_id: 24, quantity: 1 },
  ];
  const plan = planKitLineReserveTopUp({
    lineQty: 2,
    components,
    freeOnHand: new Map([
      [16, 0],
      [24, 10],
    ]),
    freeIncoming: new Map([
      [16, 0],
      [24, 0],
    ]),
  });
  assert.equal(plan.addByComponent.get(16), 0);
  assert.equal(plan.addByComponent.get(24), 2);
  assert.equal(plan.completeTarget, 0);
});

test('planKitLineReserveTopUp: уже полный резерв строки больше не добирает', () => {
  const components = [
    { component_product_id: 1, quantity: 1 },
    { component_product_id: 2, quantity: 2 },
  ];
  const plan = planKitLineReserveTopUp({
    lineQty: 3,
    components,
    heldPieces: new Map([
      [1, 3],
      [2, 6],
    ]),
    freeOnHand: new Map([
      [1, 5],
      [2, 5],
    ]),
  });
  assert.equal(plan.addByComponent.get(1), 0);
  assert.equal(plan.addByComponent.get(2), 0);
});

test('simulateKitReserveFromPools: комплектующие в пути закрывают очередь FIFO', () => {
  const components = [
    { component_product_id: 1385, quantity: 1 },
    { component_product_id: 1384, quantity: 1 },
  ];
  const sim = {
    components,
    wholeRemaining: 0,
    wholeIncomingRemaining: 0,
    componentPools: new Map([
      [1385, 0],
      [1384, 0],
    ]),
    componentIncomingPools: new Map([
      [1385, 20],
      [1384, 20],
    ]),
  };
  assert.equal(simulateKitReserveFromPools(sim, 4), 4);
  assert.equal(simulateKitReserveFromPools(sim, 4), 4);
  assert.equal(sim.componentIncomingPools.get(1385), 12);
  assert.equal(simulateKitReserveFromPools(sim, 20), 12);
  assert.equal(sim.componentIncomingPools.get(1384), 0);
});

test('simulateKitReserveFromPools: нал одной ноги и путь другой', () => {
  const components = [
    { component_product_id: 1, quantity: 1 },
    { component_product_id: 2, quantity: 1 },
  ];
  const sim = {
    components,
    wholeRemaining: 0,
    wholeIncomingRemaining: 0,
    componentPools: new Map([
      [1, 3],
      [2, 0],
    ]),
    componentIncomingPools: new Map([
      [1, 0],
      [2, 10],
    ]),
  };
  assert.equal(simulateKitReserveFromPools(sim, 4), 3);
  assert.equal(sim.componentPools.get(1), 0);
  assert.equal(sim.componentIncomingPools.get(2), 7);
});

test('fboReserveStatusRank: ready before collecting/new in reserve queue', () => {
  assert.ok(fboReserveStatusRank('ready_for_supply') < fboReserveStatusRank('new'));
  assert.ok(fboReserveStatusRank('packing') < fboReserveStatusRank('collecting'));
  assert.ok(fboReserveStatusRank('collecting') < fboReserveStatusRank('new'));
});

test('adjustFboReserveSplit: двигает только разницу, общий резерв не обнуляет', () => {
  assert.deepEqual(
    adjustFboReserveSplit({ onHand: 32, incoming: 74 }, { onHand: 32, incoming: 74 }),
    { releaseOnHand: 0, releaseIncoming: 0, addOnHand: 0, addIncoming: 0 }
  );
  assert.deepEqual(
    adjustFboReserveSplit({ onHand: 32, incoming: 74 }, { onHand: 20, incoming: 74 }),
    { releaseOnHand: 12, releaseIncoming: 0, addOnHand: 0, addIncoming: 0 }
  );
  assert.deepEqual(
    adjustFboReserveSplit({ onHand: 5, incoming: 0 }, { onHand: 2, incoming: 3 }),
    { releaseOnHand: 3, releaseIncoming: 0, addOnHand: 0, addIncoming: 3 }
  );
  assert.deepEqual(
    adjustFboReserveSplit({ onHand: 0, incoming: 0 }, { onHand: 4, incoming: 8 }),
    { releaseOnHand: 0, releaseIncoming: 0, addOnHand: 4, addIncoming: 8 }
  );
});

test('splitShownKitReserve: резерв комплектующих без остатка не считается наличием', () => {
  const components = [
    { component_product_id: 1, quantity: 1 },
    { component_product_id: 2, quantity: 1 },
  ];
  const shown = splitShownKitReserve({
    wholeReserved: 0,
    componentReserved: 1,
    wholePhysicalLeft: { value: 8 },
    wholeIncomingLeft: { value: 0 },
    components,
    componentPhysicalLeft: new Map([
      [1, 0],
      [2, 0],
    ]),
    componentFreePools: new Map([
      [1, 0],
      [2, 0],
    ]),
    componentIncomingPools: new Map([
      [1, 0],
      [2, 0],
    ]),
  });
  assert.deepEqual(shown, { reservedFromStock: 0, reservedFromIncoming: 0 });
});

test('splitShownKitReserve: резерв целого комплекта закрывается остатком SKU', () => {
  const wholePhysicalLeft = { value: 8 };
  const shown = splitShownKitReserve({
    wholeReserved: 3,
    componentReserved: 0,
    wholePhysicalLeft,
    wholeIncomingLeft: { value: 0 },
    components: [
      { component_product_id: 1, quantity: 1 },
      { component_product_id: 2, quantity: 1 },
    ],
    componentPhysicalLeft: new Map([
      [1, 0],
      [2, 0],
    ]),
    componentFreePools: new Map(),
    componentIncomingPools: new Map(),
  });
  assert.deepEqual(shown, { reservedFromStock: 3, reservedFromIncoming: 0 });
  assert.equal(wholePhysicalLeft.value, 5);
});
