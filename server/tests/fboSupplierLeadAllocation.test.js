import { allocateQtyByLeadDays, calendarDaysUntil } from '../src/utils/fboSupplierLeadAllocation.js';
import { takeStockFromNamedWarehouse } from '../src/services/supplierOrderAdapters/shared.js';

describe('allocateQtyByLeadDays', () => {
  const today = '2026-12-16';

  test('сначала самый ранний склад, в пределах срока', () => {
    const out = allocateQtyByLeadDays(
      8,
      [
        { warehouseName: 'СПб', stock: 10, plannedDeliveryYmd: '2026-12-19' },
        { warehouseName: 'Москва', stock: 3, plannedDeliveryYmd: '2026-12-17' },
        { warehouseName: 'Казань', stock: 4, plannedDeliveryYmd: '2026-12-18' },
        { warehouseName: 'Дальний', stock: 20, plannedDeliveryYmd: '2026-12-25' },
      ],
      { maxWaitDays: 3, todayYmd: today }
    );
    expect(out.allocations.map((a) => [a.warehouseName, a.quantity])).toEqual([
      ['Москва', 3],
      ['Казань', 4],
      ['СПб', 1],
    ]);
    expect(out.missing).toBe(0);
  });

  test('не хватает в срок — остаток не берём', () => {
    const out = allocateQtyByLeadDays(
      5,
      [{ warehouseName: 'Москва', stock: 2, plannedDeliveryYmd: '2026-12-16' }],
      { maxWaitDays: 0, todayYmd: today }
    );
    expect(out.bought).toBe(2);
    expect(out.missing).toBe(3);
  });

  test('дни между датами', () => {
    expect(calendarDaysUntil('2026-12-16', '2026-12-18')).toBe(2);
    expect(calendarDaysUntil('2026-12-16', '2026-12-15')).toBe(-1);
  });
});

describe('takeStockFromNamedWarehouse', () => {
  test('собирает количество только с названного склада', () => {
    const out = takeStockFromNamedWarehouse(
      [
        { zakazCode: 'a', warehouseName: 'Москва', stock: 2 },
        { zakazCode: 'b', warehouseName: 'Москва', stock: 4 },
        { zakazCode: 'c', warehouseName: 'СПб', stock: 20 },
      ],
      { warehouseName: 'Москва', quantity: 5 }
    );
    expect(out.missing).toBe(0);
    expect(out.parts.map((p) => [p.line.zakazCode, p.quantity])).toEqual([
      ['b', 4],
      ['a', 1],
    ]);
  });

  test('Москва не забирает остаток Москва2', () => {
    const out = takeStockFromNamedWarehouse(
      [
        { zakazCode: 'a', warehouseName: 'Москва', stock: 1 },
        { zakazCode: 'b', warehouseName: 'Москва2', stock: 9 },
      ],
      { warehouseName: 'Москва', quantity: 4 }
    );
    expect(out.parts.map((p) => p.line.zakazCode)).toEqual(['a']);
    expect(out.missing).toBe(3);
  });

  test('чужой склад не подставляет', () => {
    const out = takeStockFromNamedWarehouse(
      [{ zakazCode: 'c', warehouseName: 'СПб', stock: 20 }],
      { warehouseName: 'Москва', quantity: 2 }
    );
    expect(out.parts).toEqual([]);
    expect(out.missing).toBe(2);
  });
});
