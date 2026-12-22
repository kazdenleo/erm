import {
  collapsePurchaseRowsByProduct,
  expandCollapsedPurchaseItems,
  filterPurchaseRowsNeedingSupplyFix,
  mergePurchasedProgress,
  recalcPurchaseRows,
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

  test('общий остаток комплектующей не обнуляет закупку по всем комплектам', () => {
    const rows = recalcPurchaseRows([
      {
        key: 'kit:772:p:217',
        productId: 217,
        kitProductId: 772,
        rowType: 'component',
        supplyQty: { 1: 34 },
        stockForPurchase: 38,
        onHand: 0,
        incoming: 0,
      },
      {
        key: 'kit:790:p:217',
        productId: 217,
        kitProductId: 790,
        rowType: 'component',
        supplyQty: { 2: 2 },
        stockForPurchase: 38,
        onHand: 0,
        incoming: 0,
      },
      {
        key: 'kit:791:p:217',
        productId: 217,
        kitProductId: 791,
        rowType: 'component',
        supplyQty: { 3: 2 },
        stockForPurchase: 38,
        onHand: 0,
        incoming: 0,
      },
      {
        key: 'kit:803:p:217',
        productId: 217,
        kitProductId: 803,
        rowType: 'component',
        supplyQty: { 4: 2 },
        stockForPurchase: 38,
        onHand: 0,
        incoming: 0,
      },
      {
        key: 'kit:712:p:217',
        productId: 217,
        kitProductId: 712,
        rowType: 'component',
        supplyQty: { 5: 1 },
        stockForPurchase: 38,
        onHand: 0,
        incoming: 0,
      },
      {
        key: 'kit:757:p:217',
        productId: 217,
        kitProductId: 757,
        rowType: 'component',
        supplyQty: { 6: 4 },
        stockForPurchase: 38,
        onHand: 0,
        incoming: 0,
      },
    ]);
    const byKey = Object.fromEntries(rows.map((row) => [row.key, row.toPurchase]));
    expect(byKey['kit:712:p:217']).toBe(0);
    expect(byKey['kit:757:p:217']).toBe(0);
    expect(byKey['kit:772:p:217']).toBe(1);
    expect(byKey['kit:790:p:217']).toBe(2);
    expect(byKey['kit:791:p:217']).toBe(2);
    expect(byKey['kit:803:p:217']).toBe(2);
    expect(rows.reduce((sum, row) => sum + row.toPurchase, 0)).toBe(7);

    const collapsed = collapsePurchaseRowsByProduct(
      mergePurchasedProgress(rows, [])
    );
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0].supplyQtyTotal).toBe(45);
    expect(collapsed[0].remainingToPurchase).toBe(7);
  });

  test('отдельная строка и комплекты делят один остаток артикула', () => {
    const rows = recalcPurchaseRows([
      {
        key: 'p:295',
        productId: 295,
        rowType: 'plain',
        supplyQty: { 1: 2 },
        stockForPurchase: 0,
        onHand: 0,
        incoming: 20,
      },
      {
        key: 'kit:294:p:295',
        productId: 295,
        kitProductId: 294,
        rowType: 'component',
        supplyQty: { 1: 24 },
        stockForPurchase: 0,
        onHand: 0,
        incoming: 20,
      },
    ]);
    const byKey = Object.fromEntries(rows.map((row) => [row.key, row.toPurchase]));
    expect(byKey['p:295']).toBe(0);
    expect(byKey['kit:294:p:295']).toBe(6);
    expect(rows.reduce((sum, row) => sum + row.toPurchase, 0)).toBe(6);

    const collapsed = collapsePurchaseRowsByProduct(mergePurchasedProgress(rows, []));
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0].supplyQtyTotal).toBe(26);
    expect(collapsed[0].remainingToPurchase).toBe(6);
  });

  test('готовые комплекты убирают закупку комплектующих', () => {
    const rows = recalcPurchaseRows([
      {
        key: 'kit:409:p:539',
        productId: 539,
        kitProductId: 409,
        rowType: 'component',
        perKit: 1,
        supplyQty: { 229: 5, 236: 1 },
        stockForPurchase: 0,
        onHand: 0,
        incoming: 0,
        wholeKitAvailable: 12,
      },
      {
        key: 'kit:344:p:474',
        productId: 474,
        kitProductId: 344,
        rowType: 'component',
        perKit: 2,
        supplyQty: { 226: 4, 232: 4 },
        supplyCells: {
          226: { isKitComponent: true, quantity: 2, perKit: 2 },
          232: { isKitComponent: true, quantity: 2, perKit: 2 },
        },
        stockForPurchase: 0,
        onHand: 0,
        incoming: 0,
        wholeKitAvailable: 3,
      },
    ]);
    const byKey = Object.fromEntries(rows.map((row) => [row.key, row.toPurchase]));
    expect(byKey['kit:409:p:539']).toBe(0);
    expect(byKey['kit:344:p:474']).toBe(2);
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
