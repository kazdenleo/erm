import {
  buildOzonEmptyCargoesBody,
  buildOzonCargoLabelsCreateBody,
  buildOzonPackingSubmitPreview,
  ozonCargoKindFromOzonType,
} from '../src/services/fboSuppliesOzonCargoes.service.js';
import { formatOzonCargoErrorReasons } from '../src/utils/ozonCargoErrors.js';

describe('buildOzonPackingSubmitPreview', () => {
  test('blocks api submit when ozon cargo already filled', () => {
    const preview = buildOzonPackingSubmitPreview(
      {
        cargoUnits: [
          {
            id: 1,
            barcode: '1022086000854000',
            contents: [{ productBarcode: '111', quantity: 2 }],
          },
        ],
      },
      [{ cargoId: '1022086000854000', contentType: 'MONO', bundleId: '' }]
    );
    expect(preview.canSubmitCompositionViaApi).toBe(false);
    expect(preview.filledInSubmitPlan).toEqual(['1022086000854000']);
    expect(preview.filledCargoWarning).toMatch(/Excel/);
  });

  test('allows api submit for empty ozon cargoes', () => {
    const preview = buildOzonPackingSubmitPreview(
      {
        cargoUnits: [
          {
            id: 1,
            barcode: '1022086000854000',
            contents: [{ productBarcode: '111', quantity: 2 }],
          },
        ],
      },
      [{ cargoId: '1022086000854000', contentType: 'NONE', bundleId: '' }]
    );
    expect(preview.canSubmitCompositionViaApi).toBe(true);
    expect(preview.filledCargoWarning).toBeNull();
    expect(preview.cargoCountWarning).toBeNull();
  });

  test('does not block submit when Ozon has more cargoes than the packing', () => {
    const preview = buildOzonPackingSubmitPreview(
      {
        cargoUnits: [
          {
            id: 1,
            barcode: '1022086000854000',
            contents: [{ productBarcode: '111', quantity: 2 }],
          },
        ],
      },
      [
        { cargoId: '1022086000854000', contentType: 'NONE', bundleId: '' },
        { cargoId: '1022086001533000', contentType: 'NONE', bundleId: '' },
      ]
    );
    expect(preview.canSubmitCompositionViaApi).toBe(true);
    expect(preview.ozonCargoIdsNotInErm).toEqual(['1022086001533000']);
    expect(preview.cargoCountWarning).toMatch(/лишние грузоместа/);
  });
});

describe('buildOzonEmptyCargoesBody', () => {
  test('creates box slots without delete_current_version', () => {
    const body = buildOzonEmptyCargoesBody(12345, [{ key: 'erm-1', cargoKind: 'box' }]);
    expect(body.supply_id).toBe(12345);
    expect(body.delete_current_version).toBe(false);
    expect(body.cargoes[0].value.type).toBe('BOX');
    expect(body.cargoes[0].value.items).toBeUndefined();
  });

  test('can include empty items array when requested', () => {
    const body = buildOzonEmptyCargoesBody(
      12345,
      [{ key: 'erm-1', cargoKind: 'pallet' }],
      { includeEmptyItems: true }
    );
    expect(body.cargoes[0].value.type).toBe('PALLET');
    expect(body.cargoes[0].value.items).toEqual([]);
  });
});

describe('buildOzonCargoLabelsCreateBody', () => {
  test('includes BOX and PALLET types per cargo', () => {
    const body = buildOzonCargoLabelsCreateBody(999, [
      { cargoId: '1001', type: 'BOX' },
      { cargoId: '1002', cargoKind: 'pallet' },
    ]);
    expect(body.supply_id).toBe(999);
    expect(body.cargoes).toEqual([
      { cargo_id: 1001, type: 'BOX' },
      { cargo_id: 1002, type: 'PALLET' },
    ]);
  });

  test('keeps long cargo_id as string (Number would corrupt and collide)', () => {
    const a = '1000000000064728284';
    const b = '1000000000064728285';
    expect(Number.isSafeInteger(Number(a))).toBe(false);
    expect(Number(a)).toBe(Number(b)); // Number() схлопывает разные этикетки в один id
    const body = buildOzonCargoLabelsCreateBody('2000069836652', [
      { cargoId: a, type: 'BOX' },
      { cargoId: b, type: 'BOX' },
    ]);
    expect(body.supply_id).toBe(2000069836652);
    expect(body.cargoes.map((c) => c.cargo_id)).toEqual([a, b]);
  });
});

describe('ozonCargoKindFromOzonType', () => {
  test('maps Ozon types to erm kinds', () => {
    expect(ozonCargoKindFromOzonType('PALLET')).toBe('pallet');
    expect(ozonCargoKindFromOzonType('BOX')).toBe('box');
    expect(ozonCargoKindFromOzonType('')).toBe('box');
  });
});

describe('formatOzonCargoErrorReasons', () => {
  test('translates WAREHOUSE_LIMITS_EXCEED', () => {
    const msg = formatOzonCargoErrorReasons({
      error_reasons: ['WAREHOUSE_LIMITS_EXCEED'],
      items_validation: [],
    });
    expect(msg).toMatch(/лимит грузомест/i);
  });

  test('falls back to raw code for unknown reasons', () => {
    expect(formatOzonCargoErrorReasons({ error_reasons: ['SOME_NEW_CODE'] })).toBe('SOME_NEW_CODE');
  });
});
