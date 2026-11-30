/**
 * Unit-тесты: не слать поставщику то, что закрыто on_hand-резервом.
 */

import { computeProcurementDeficit } from '../src/utils/orderProcurementCoverage.js';

describe('on_hand reserve vs supplier submit (coverage math)', () => {
  test('полный on_hand резерв → дефицит 0', () => {
    const c = computeProcurementDeficit({
      quantityNeeded: 1,
      quantityReserved: 1,
      quantityPurchased: 0,
    });
    expect(c.deficit).toBe(0);
  });

  test('без резерва → дефицит = need', () => {
    const c = computeProcurementDeficit({
      quantityNeeded: 2,
      quantityReserved: 0,
      quantityPurchased: 0,
    });
    expect(c.deficit).toBe(2);
  });

  test('частичный резерв → остаток к поставщику', () => {
    const c = computeProcurementDeficit({
      quantityNeeded: 3,
      quantityReserved: 1,
      quantityPurchased: 0,
    });
    expect(c.deficit).toBe(2);
  });
});
