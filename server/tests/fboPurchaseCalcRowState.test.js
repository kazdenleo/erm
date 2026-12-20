import test from 'node:test';
import assert from 'node:assert/strict';
import { applyRowState } from '../src/services/fboPurchaseCalcSession.service.js';

test('applyRowState: обычный расчёт без недозакупки сохраняет строки', () => {
  const calc = {
    rows: [
      {
        key: 'p:10',
        rowType: 'plain',
        productId: 10,
        productName: 'Фильтр',
        sku: 'F-10',
        toPurchase: 4,
        cost: 100,
      },
      {
        key: 'kit:1',
        rowType: 'kit',
        isKitHeader: true,
        productId: 1,
        productName: 'Комплект',
        sku: 'K-1',
      },
      {
        key: 'kit:1:p:11',
        rowType: 'component',
        productId: 11,
        productName: 'Деталь',
        sku: 'D-11',
        toPurchase: 2,
        cost: 50,
      },
    ],
  };

  const merged = applyRowState(calc, {
    byKey: new Map(),
    byProductId: new Map(),
    unboughtByProductId: new Map(),
  });

  assert.equal(merged.rows.length, 3);
  assert.equal(merged.totals.toPurchaseQty, 6);
  assert.equal(merged.rows.find((r) => r.key === 'p:10').remainingToPurchase, 4);
});
