/**
 * Unit-тесты: не слать поставщику то, что закрыто on_hand-резервом.
 */

import { computeProcurementDeficit } from '../src/utils/orderProcurementCoverage.js';
import { pendingQtyCoveredByOnHandReserve } from '../src/utils/supplierSubmitReserveGuard.js';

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

describe('повторная проверка резерва не вычитает склад второй раз', () => {
  test('дефицит 9 при потребности 10 и резерве 1 остаётся 9', () => {
    expect(
      pendingQtyCoveredByOnHandReserve({
        plannedQty: 9,
        needQty: 10,
        reservedOnHand: 1,
      })
    ).toBe(9);
  });

  test('если в закупку передали полную потребность, резерв вычитается один раз', () => {
    expect(
      pendingQtyCoveredByOnHandReserve({
        plannedQty: 10,
        needQty: 10,
        reservedOnHand: 1,
      })
    ).toBe(9);
  });

  test('резерв вырос после расчёта дефицита — количество уменьшается', () => {
    expect(
      pendingQtyCoveredByOnHandReserve({
        plannedQty: 9,
        needQty: 10,
        reservedOnHand: 4,
      })
    ).toBe(6);
  });

  test('весь заказ закрыт резервом со склада — к поставщику 0', () => {
    expect(
      pendingQtyCoveredByOnHandReserve({
        plannedQty: 9,
        needQty: 10,
        reservedOnHand: 10,
      })
    ).toBe(0);
  });
});
