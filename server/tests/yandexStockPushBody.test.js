import { describe, expect, test } from '@jest/globals';
import {
  buildYandexOfferStockItem,
  buildYandexOfferStocksBody,
  yandexStockRejectionIsGroupedWarehouse,
} from '../src/utils/yandexWarehouseMapping.js';

describe('yandex stock push body', () => {
  test('sends offers, not offerItems, and keeps zero count', () => {
    const item = buildYandexOfferStockItem({
      offerId: 'DT501500500',
      count: 0,
      updatedAt: '2026-12-12T10:00:00.000Z',
      partnerWarehouseId: '2384892',
      campaignId: '149210464',
    });
    expect(buildYandexOfferStocksBody(item)).toEqual({
      offers: [
        {
          offerId: 'DT501500500',
          count: 0,
          updatedAt: '2026-12-12T10:00:00.000Z',
          partnerWarehouseId: 2384892,
        },
      ],
    });
  });

  test('uses campaignId when there is no partner warehouse', () => {
    expect(
      buildYandexOfferStockItem({
        offerId: 'SKU',
        count: 3,
        campaignId: '149210464',
      })
    ).toEqual({ offerId: 'SKU', count: 3, campaignId: 149210464 });
  });

  test('detects grouped warehouse rejection', () => {
    expect(
      yandexStockRejectionIsGroupedWarehouse([
        { errors: [{ code: 'GROUPED_WAREHOUSE', message: 'grouped' }] },
      ])
    ).toBe(true);
    expect(yandexStockRejectionIsGroupedWarehouse([{ errors: [{ code: 'OFFER_NOT_FOUND' }] }])).toBe(
      false
    );
  });
});
