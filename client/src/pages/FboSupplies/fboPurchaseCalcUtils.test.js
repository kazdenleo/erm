import {
  collapsePurchaseRowsByProduct,
  expandCollapsedPurchaseItems,
  filterPurchaseRowsNeedingSupplyFix,
  mergePurchasedProgress,
  rowNeedsSupplyFix,
  shortfallCollapsedPurchaseItems,
} from './fboPurchaseCalcUtils';

describe('недозакупка в расчёте FBO', () => {
  const kitA = {
    key: 'c:1:10',
    productId: 10,
    rowType: 'component',
    remainingToPurchase: 4,
    toPurchase: 4,
    supplyQtyTotal: 4,
    purchasedQty: 0,
  };
  const kitB = {
    key: 'c:2:10',
    productId: 10,
    rowType: 'component',
    remainingToPurchase: 6,
    toPurchase: 6,
    supplyQtyTotal: 6,
    purchasedQty: 0,
  };
  const plain = {
    key: 'p:20',
    productId: 20,
    rowType: 'plain',
    remainingToPurchase: 3,
    toPurchase: 3,
    supplyQtyTotal: 3,
    purchasedQty: 0,
  };

  test('схлопнутая строка распределяет купленное FIFO, остаток — недозакупка', () => {
    const collapsed = collapsePurchaseRowsByProduct([kitA, kitB, plain]);
    const sku10 = collapsed.find((r) => r.productId === 10);
    expect(sku10.remainingToPurchase).toBe(10);

    const bought = expandCollapsedPurchaseItems(collapsed, { [sku10.key]: '7', 'p:20': '3' });
    expect(bought).toEqual([
      { rowKey: 'c:1:10', productId: 10, quantity: 4 },
      { rowKey: 'c:2:10', productId: 10, quantity: 3 },
      { rowKey: 'p:20', productId: 20, quantity: 3 },
    ]);

    const declined = shortfallCollapsedPurchaseItems(collapsed, {
      [sku10.key]: '7',
      'p:20': '3',
    });
    expect(declined).toEqual([{ rowKey: 'c:2:10', productId: 10, quantity: 3 }]);
  });

  test('нулевая закупка отмечает всю потребность как незакупленную', () => {
    const collapsed = collapsePurchaseRowsByProduct([plain]);
    expect(expandCollapsedPurchaseItems(collapsed, { 'p:20': '0' })).toEqual([]);
    expect(shortfallCollapsedPurchaseItems(collapsed, { 'p:20': '0' })).toEqual([
      { rowKey: 'p:20', productId: 20, quantity: 3 },
    ]);
  });

  test('подсветка пропадает, когда поставки уменьшили до нулевой потребности', () => {
    const rows = mergePurchasedProgress(
      [
        { key: 'kit:1', rowType: 'kit', isKitHeader: true, productId: 1, supplyQty: { 5: 1 } },
        {
          key: 'c:1:10',
          rowType: 'component',
          productId: 10,
          toPurchase: 0,
          supplyQtyTotal: 0,
          unboughtQty: 3,
        },
      ],
      [{ key: 'c:1:10', productId: 10, purchasedQty: 0, unboughtQty: 3 }]
    );
    const component = rows.find((r) => r.key === 'c:1:10');
    expect(component.remainingToPurchase).toBe(0);
    expect(rowNeedsSupplyFix(component)).toBe(false);
    expect(rowNeedsSupplyFix(rows.find((r) => r.key === 'kit:1'))).toBe(false);
  });

  test('комплект остаётся в фильтре, если комплектующую не купили', () => {
    const rows = mergePurchasedProgress(
      [
        { key: 'kit:1', rowType: 'kit', isKitHeader: true, productId: 1, supplyQty: { 5: 2 } },
        {
          key: 'c:1:10',
          rowType: 'component',
          productId: 10,
          toPurchase: 4,
          supplyQtyTotal: 4,
        },
        {
          key: 'p:20',
          rowType: 'plain',
          productId: 20,
          toPurchase: 3,
          supplyQtyTotal: 3,
        },
      ],
      [{ key: 'c:1:10', productId: 10, purchasedQty: 1, unboughtQty: 3 }]
    );
    expect(rowNeedsSupplyFix(rows.find((r) => r.key === 'kit:1'))).toBe(true);
    expect(filterPurchaseRowsNeedingSupplyFix(rows).map((r) => r.key)).toEqual([
      'kit:1',
      'c:1:10',
    ]);
  });
});
