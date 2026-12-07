import {
  formatOzonDraftErrors,
  ozonSkuFromProductRow,
  pickWbDraftId,
  warehouseIsOpen,
} from '../src/services/fboSupplyCreate.service.js';

describe('fboSupplyCreate helpers', () => {
  test('prefers Ozon market sku from card extra', () => {
    expect(
      ozonSkuFromProductRow({
        marketplace_product_id: 11,
        mp_extra: { ozonSku: 998877 },
      })
    ).toBe(998877);
    expect(ozonSkuFromProductRow({ marketplace_product_id: '42' })).toBe(42);
    expect(ozonSkuFromProductRow({ marketplace_product_id: null })).toBe(null);
  });

  test('reads WB draft id and skips closed warehouses', () => {
    expect(pickWbDraftId({ result: { draftId: 'abc' } })).toBe('abc');
    expect(
      warehouseIsOpen({
        availability_status: { state: 'WAREHOUSE_SCORING_STATUS_FULL_AVAILABLE', invalid_reason: 'UNSPECIFIED' },
      })
    ).toBe(true);
    expect(
      warehouseIsOpen({
        status: { is_available: false, invalid_reason: 'WAREHOUSE_SCORING_INVALID_REASON_NOT_AVAILABLE' },
      })
    ).toBe(false);
  });

  test('formats rejected sku errors', () => {
    const text = formatOzonDraftErrors([
      {
        message: 'часть товаров не прошла',
        items_validation: [{ rejected_items: [{ sku: 5, reasons: ['OUT_OF_ASSORTMENT'] }] }],
      },
    ]);
    expect(text).toContain('часть товаров не прошла');
    expect(text).toContain('SKU 5');
  });
});