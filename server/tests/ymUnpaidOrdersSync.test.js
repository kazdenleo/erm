import {
  isYandexUnpaidStatus,
  mapYandexBusinessOrderToInternal,
  shouldSkipUnpaidYandexInsert,
} from '../src/services/orders.sync.service.js';

describe('YM unpaid orders', () => {
  test('detects UNPAID regardless of case', () => {
    expect(isYandexUnpaidStatus('UNPAID')).toBe(true);
    expect(isYandexUnpaidStatus('unpaid')).toBe(true);
    expect(isYandexUnpaidStatus('PROCESSING')).toBe(false);
    expect(isYandexUnpaidStatus('')).toBe(false);
  });

  test('keeps raw YM status on mapped rows', () => {
    const rows = mapYandexBusinessOrderToInternal({
      orderId: 66777589120,
      status: 'UNPAID',
      substatus: 'AWAIT_CASHIER',
      campaignId: 149210464,
      items: [{ offerId: 'DTSN2358-76LR', count: 1, offerName: 'Наконечник' }],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('new');
    expect(rows[0].ymStatus).toBe('UNPAID');
  });

  test('skips a new unpaid order and keeps an already loaded one', () => {
    const incoming = { marketplace: 'yandex', ymStatus: 'UNPAID', orderId: '66777589120' };
    expect(shouldSkipUnpaidYandexInsert(incoming, null)).toBe(true);
    expect(shouldSkipUnpaidYandexInsert(incoming, { status: 'new' })).toBe(false);
  });

  test('loads the order after payment', () => {
    const rows = mapYandexBusinessOrderToInternal({
      orderId: 66777589120,
      status: 'PROCESSING',
      substatus: 'STARTED',
      items: [{ offerId: 'DTSN2358-76LR', count: 1 }],
    });
    expect(rows[0].ymStatus).toBe('PROCESSING');
    expect(rows[0].status).toBe('new');
    expect(shouldSkipUnpaidYandexInsert(rows[0], null)).toBe(false);
  });
});
