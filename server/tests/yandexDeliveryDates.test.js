import assert from 'node:assert/strict';
import {
  parseYandexMarketDate,
  yandexDeliveryDates,
  yandexOrderCampaignId,
} from '../src/services/orders.sync.service.js';

assert.equal(parseYandexMarketDate('23-09-2022'), '2022-09-23T12:00:00+03:00');
assert.equal(parseYandexMarketDate('23-09-2022 09:12:41'), '2022-09-23T09:12:41+03:00');
assert.equal(parseYandexMarketDate(''), null);
assert.equal(parseYandexMarketDate('32-13-2022'), null);
assert.equal(parseYandexMarketDate('2022-09-23T09:12:41+03:00'), '2022-09-23T09:12:41+03:00');

assert.deepEqual(yandexDeliveryDates(null), { from: null, to: null });
assert.deepEqual(yandexDeliveryDates({}), { from: null, to: null });
assert.deepEqual(yandexDeliveryDates({ dates: null }), { from: null, to: null });
assert.deepEqual(yandexDeliveryDates({ dates: {} }), { from: null, to: null });
assert.deepEqual(yandexDeliveryDates({ dates: { fromDate: '23-09-2022' } }), {
  from: '2022-09-23T12:00:00+03:00',
  to: '2022-09-23T12:00:00+03:00',
});
assert.deepEqual(
  yandexDeliveryDates({ dates: { fromDate: '23-09-2022', toDate: '25-09-2022' } }),
  {
    from: '2022-09-23T12:00:00+03:00',
    to: '2022-09-25T12:00:00+03:00',
  }
);

assert.equal(yandexOrderCampaignId({ campaignId: 148631291 }), '148631291');
assert.equal(yandexOrderCampaignId({ campaignId: '15' }), '15');
assert.equal(yandexOrderCampaignId({}), null);
assert.equal(yandexOrderCampaignId({ campaignId: null }), null);
assert.equal(yandexOrderCampaignId({ campaignId: '' }), null);
assert.equal(yandexOrderCampaignId({ campaignId: 0 }), null);

console.log('yandexDeliveryDates: ok');
