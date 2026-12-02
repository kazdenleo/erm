import {
  assignEmptyErpPackDims,
  describeDimensionReview,
  selectWbDimensionFact,
} from '../src/utils/packDimensionsDiff.js';
import { normalizeWbMeasurementReport } from '../src/services/wbWarehouseMeasurements.service.js';
import { mapOzonCardToUpdates } from '../src/services/marketplaceProductCardPull.service.js';

describe('assignEmptyErpPackDims', () => {
  test('не затирает уже заполненное «Основное»', () => {
    const updates = {};
    assignEmptyErpPackDims(
      updates,
      { length: 300, width: 200, height: 80, weight: 500 },
      { length: 320, width: 210, height: 90, weight: 540 }
    );
    expect(updates).toEqual({});
  });

  test('заполняет только пустые оси', () => {
    const updates = {};
    assignEmptyErpPackDims(
      updates,
      { length: 300, width: null, height: '', weight: 500 },
      { length: 320, width: 210, height: 90, weight: 540 }
    );
    expect(updates).toEqual({ width: 210, height: 90 });
  });
});

describe('describeDimensionReview', () => {
  test('Ozon: расхождение карточки с ERP и пометка, что замер закреплён', () => {
    const review = describeDimensionReview(
      {
        length: 300,
        width: 200,
        height: 80,
        weight: 500,
        ozon_draft: {
          dimensionsLocked: true,
          dimensionsSent: { length: 300, width: 200, height: 80, weight: 500 },
          dimensions: { length: 320, width: 210, height: 90, weight: 540 },
          measurement: { length: 320, width: 210, height: 90, weight: 540, source: 'ozon' },
        },
      },
      'ozon'
    );
    expect(review.active).toBe(true);
    expect(review.locked).toBe(true);
    expect(review.cardDiffers).toBe(true);
    expect(review.sentDiffers).toBe(true);
    expect(review.hint).toContain('Ozon закрепил замер');
    expect(review.hint).toContain('Мы отправляли');
  });

  test('совпавшие размеры не попадают в очередь', () => {
    const review = describeDimensionReview(
      {
        length: 300,
        width: 200,
        height: 80,
        weight: 500,
        ym_draft: { weightDimensions: { length: 30, width: 20, height: 8, weight: 0.5 } },
      },
      'ym'
    );
    expect(review.active).toBe(false);
  });

  test('WB: замер склада отличается от карточки, удержание поднимает строку', () => {
    const product = {
      length: 300,
      width: 200,
      height: 80,
      weight: 400,
      wb_draft: { dimensions: { length: 300, width: 200, height: 80, weight: 400 } },
    };
    const penalty = {
      length_mm: 320,
      width_mm: 210,
      height_mm: 90,
      volume_l: 6.05,
      seller_volume_l: 4.8,
      penalty_amount: 449.83,
      photo_urls: ['https://static-basket.example/a.jpg', 'javascript:alert(1)'],
    };
    const picked = selectWbDimensionFact(
      { length: 300, width: 200, height: 80, weight: 400 },
      penalty,
      null
    );
    expect(picked.measurementDiffers).toBe(true);
    expect(picked.penaltyAmount).toBe(449.83);

    const review = describeDimensionReview(product, 'wb', { penalty, warehouse: null });
    expect(review.active).toBe(true);
    expect(review.measurementDiffers).toBe(true);
    expect(review.cardDiffers).toBe(false);
    expect(review.penaltyAmount).toBe(449.83);
    expect(review.photoUrls).toEqual(['https://static-basket.example/a.jpg']);
    expect(review.hint).toContain('Удержание 449.83');
    expect(review.fingerprint).toContain('450');
  });

  test('WB: замер в тех же сантиметрах не считается расхождением', () => {
    const base = { length: 254, width: 200, height: 80 };
    const picked = selectWbDimensionFact(base, { length_mm: 250, width_mm: 200, height_mm: 80 }, null);
    expect(picked.measurementDiffers).toBe(false);
  });
});

describe('normalizeWbMeasurementReport', () => {
  test('сантиметры отчёта переводит в миллиметры и берёт dtBonus', () => {
    const row = normalizeWbMeasurementReport(
      {
        nmId: 10,
        dimId: 99,
        volume: 6.47,
        width: 7,
        length: 28,
        height: 33,
        volumeSup: 4.95,
        widthSup: 30,
        lengthSup: 33,
        heightSup: 5,
        photoUrls: ['https://cdn.example/p.jpg'],
        dtBonus: '2025-06-02T00:00:00Z',
        penaltyAmount: 120,
        prcOver: 130.71,
        isValid: true,
      },
      'wb_penalty'
    );
    expect(row).toMatchObject({
      source: 'wb_penalty',
      externalId: '99',
      nmId: '10',
      lengthMm: 280,
      widthMm: 70,
      heightMm: 330,
      sellerLengthMm: 330,
      sellerWidthMm: 300,
      sellerHeightMm: 50,
      penaltyAmount: 120,
      measuredAt: '2025-06-02T00:00:00.000Z',
    });
  });
});

describe('mapOzonCardToUpdates', () => {
  test('импорт Ozon не переписывает заполненные габариты ERP', () => {
    const updates = mapOzonCardToUpdates(
      {
        length: 300,
        width: 200,
        height: 80,
        weight: 500,
        ozon_draft: { dimensionsSent: { length: 300, width: 200, height: 80, weight: 500 } },
        ozon_attributes: {},
        barcodes: [],
      },
      {
        dimension_x: 210,
        dimension_y: 90,
        dimension_z: 320,
        weight: 540,
        attributes: [],
      }
    );
    expect(updates.length).toBeUndefined();
    expect(updates.width).toBeUndefined();
    expect(updates.height).toBeUndefined();
    expect(updates.weight).toBeUndefined();
    expect(updates.ozon_draft.dimensions).toMatchObject({
      length: 320,
      width: 210,
      height: 90,
      weight: 540,
    });
    expect(updates.ozon_draft.dimensionsSent).toMatchObject({ length: 300, width: 200 });
    expect(updates.ozon_draft.measurement).toBeUndefined();
  });

  test('пустые поля ERP заполняются, закреплённый замер пишется отдельно', () => {
    const updates = mapOzonCardToUpdates(
      { length: null, width: null, height: null, weight: null, ozon_attributes: {}, barcodes: [] },
      {
        dimension_x: 210,
        dimension_y: 90,
        dimension_z: 320,
        weight: 540,
        attributes: [],
        errors: [{ code: 'SKU_VWC_IS_NOT_EDITABLE' }],
      }
    );
    expect(updates).toMatchObject({ length: 320, width: 210, height: 90, weight: 540 });
    expect(updates.ozon_draft.dimensionsLocked).toBe(true);
    expect(updates.ozon_draft.measurement).toMatchObject({
      length: 320,
      width: 210,
      height: 90,
      weight: 540,
      source: 'ozon',
    });
  });
});
