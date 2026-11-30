/**
 * Unit-тесты durable антидубля отправки поставщику.
 */

import {
  pendingSubmissionKeysFromLines,
  filterLinesToClaimedKeys,
  basketByProductFromAdapterLines,
  keysForAcceptedProducts,
  submissionKey,
} from '../src/utils/supplierOrderSubmitGuard.js';

describe('pendingSubmissionKeysFromLines', () => {
  test('собирает незакрытые source_orders', () => {
    const keys = pendingSubmissionKeysFromLines([
      {
        product_id: 10,
        source_orders: [
          { marketplace: 'ozon', orderId: 'A1', supplierSubmittedAt: '2026-01-01' },
          { marketplace: 'ozon', orderId: 'A2' },
        ],
      },
    ]);
    expect(keys).toEqual([{ marketplace: 'ozon', orderId: 'A2', productId: 10 }]);
  });

  test('force включает уже отправленные', () => {
    const keys = pendingSubmissionKeysFromLines(
      [
        {
          product_id: 10,
          source_orders: [
            { marketplace: 'wb', orderId: 'W1', supplierSubmittedAt: '2026-01-01' },
          ],
        },
      ],
      { force: true }
    );
    expect(keys).toHaveLength(1);
    expect(keys[0].orderId).toBe('W1');
  });
});

describe('filterLinesToClaimedKeys', () => {
  test('подрезает source_orders до claimed', () => {
    const lines = [
      {
        product_id: 57,
        expected_quantity: 2,
        source_orders: [
          { marketplace: 'ozon', orderId: '111', quantity: 1 },
          { marketplace: 'ozon', orderId: '222', quantity: 1 },
        ],
      },
    ];
    const claimed = [{ marketplace: 'ozon', orderId: '222', productId: 57 }];
    const out = filterLinesToClaimedKeys(lines, claimed);
    expect(out).toHaveLength(1);
    expect(out[0].source_orders).toHaveLength(1);
    expect(out[0].source_orders[0].orderId).toBe('222');
    expect(out[0].expected_quantity).toBe(1);
  });

  test('legacy без source_orders остаётся', () => {
    const lines = [{ product_id: 1, expected_quantity: 3 }];
    const out = filterLinesToClaimedKeys(lines, [
      { marketplace: 'ozon', orderId: 'x', productId: 99 },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].product_id).toBe(1);
  });
});

describe('basketByProductFromAdapterLines / keysForAcceptedProducts', () => {
  test('map basket ids', () => {
    const map = basketByProductFromAdapterLines([
      { productId: 5, basketItemId: 'b-1' },
      { product_id: 6, basket_item_id: 'b-2' },
    ]);
    expect(map.get(5)).toBe('b-1');
    expect(map.get(6)).toBe('b-2');
  });

  test('фильтр ключей по принятым productId', () => {
    const keys = [
      { marketplace: 'ozon', orderId: '1', productId: 10 },
      { marketplace: 'ozon', orderId: '2', productId: 20 },
    ];
    expect(keysForAcceptedProducts(keys, [20])).toEqual([
      { marketplace: 'ozon', orderId: '2', productId: 20 },
    ]);
  });
});

describe('submissionKey', () => {
  test('нормализует marketplace и orderId', () => {
    expect(submissionKey('Wildberries', 'AbC', 1)).toBe(submissionKey('wb', 'abc', 1));
  });
});
