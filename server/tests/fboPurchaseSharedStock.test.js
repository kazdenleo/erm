import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allocateSharedStockAcrossProductRows,
  coveredComponentQtyByWholeKits,
} from '../src/services/fboSuppliesPurchaseCalc.service.js';

test('комплекты делят общий остаток комплектующей', () => {
  const rows = [
    {
      key: 'kit:772:p:217',
      rowType: 'component',
      productId: 217,
      kitProductId: 772,
      supplyQty: { 1: 34 },
      stockForPurchase: 38,
      incoming: 0,
    },
    {
      key: 'kit:790:p:217',
      rowType: 'component',
      productId: 217,
      kitProductId: 790,
      supplyQty: { 2: 2 },
      stockForPurchase: 38,
      incoming: 0,
    },
    {
      key: 'kit:757:p:217',
      rowType: 'component',
      productId: 217,
      kitProductId: 757,
      supplyQty: { 3: 4 },
      stockForPurchase: 38,
      incoming: 0,
    },
  ];

  allocateSharedStockAcrossProductRows(rows);

  const byKey = Object.fromEntries(rows.map((row) => [row.key, row._availableForPurchase]));
  assert.equal(byKey['kit:757:p:217'], 4);
  assert.equal(byKey['kit:772:p:217'], 34);
  assert.equal(byKey['kit:790:p:217'], 0);
});

test('отдельная строка и комплекты делят один остаток артикула', () => {
  const rows = [
    {
      key: 'p:295',
      rowType: 'plain',
      productId: 295,
      supplyQty: { 1: 2 },
      stockForPurchase: 0,
      incoming: 20,
    },
    {
      key: 'kit:294:p:295',
      rowType: 'component',
      productId: 295,
      kitProductId: 294,
      supplyQty: { 1: 24 },
      supplyCells: { 1: { isKitComponent: true, quantity: 24, perKit: 1 } },
      stockForPurchase: 0,
      incoming: 20,
    },
  ];

  allocateSharedStockAcrossProductRows(rows);

  const byKey = Object.fromEntries(rows.map((row) => [row.key, row._availableForPurchase]));
  assert.equal(byKey['p:295'], 2);
  assert.equal(byKey['kit:294:p:295'], 18);
});

test('одна строка артикула сохраняет полный остаток', () => {
  const rows = [
    {
      key: 'p:10',
      rowType: 'plain',
      productId: 10,
      supplyQty: { 1: 8 },
      stockForPurchase: 3,
      incoming: 1,
    },
  ];

  allocateSharedStockAcrossProductRows(rows);
  assert.equal(rows[0]._availableForPurchase, undefined);
});

test('готовые комплекты закрывают потребность в комплектующих', () => {
  assert.equal(
    coveredComponentQtyByWholeKits({
      rowType: 'component',
      kitProductId: 409,
      perKit: 1,
      supplyQty: { 229: 5, 236: 1 },
      wholeKitAvailable: 12,
    }),
    6
  );
  assert.equal(
    coveredComponentQtyByWholeKits({
      rowType: 'component',
      kitProductId: 344,
      perKit: 2,
      supplyQty: { 226: 4, 232: 4 },
      supplyCells: {
        226: { isKitComponent: true, quantity: 2, perKit: 2 },
        232: { isKitComponent: true, quantity: 2, perKit: 2 },
      },
      wholeKitAvailable: 3,
    }),
    6
  );
});

test('комплект с готовыми комплектами не забирает общий остаток комплектующей', () => {
  const rows = [
    {
      key: 'kit:409:p:539',
      rowType: 'component',
      productId: 539,
      kitProductId: 409,
      perKit: 1,
      supplyQty: { 1: 6 },
      stockForPurchase: 2,
      incoming: 0,
      wholeKitAvailable: 6,
    },
    {
      key: 'kit:500:p:539',
      rowType: 'component',
      productId: 539,
      kitProductId: 500,
      perKit: 1,
      supplyQty: { 2: 4 },
      stockForPurchase: 2,
      incoming: 0,
      wholeKitAvailable: 0,
    },
  ];

  allocateSharedStockAcrossProductRows(rows);

  const byKey = Object.fromEntries(rows.map((row) => [row.key, row._availableForPurchase]));
  assert.equal(byKey['kit:409:p:539'], 6);
  assert.equal(byKey['kit:500:p:539'], 2);
});
