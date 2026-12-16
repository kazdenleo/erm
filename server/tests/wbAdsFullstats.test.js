import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregateFullstats,
  aggregateFullstatsV4,
  isWbFullstatsStatus,
} from '../src/services/ads/wbAds.adapter.js';

test('aggregateFullstatsV4 sums direct spend and ignores non-direct costs', () => {
  const byNm = aggregateFullstatsV4({
    rows: [
      {
        nmId: 101,
        date: '2026-11-20',
        conversionType: 'direct',
        sum: 100,
        sumPrice: 1000,
        views: 50,
        clicks: 5,
        orders: 2,
      },
      {
        nmId: 101,
        date: '2026-11-20',
        conversionType: 'associated',
        sum: 999,
        sumPrice: 200,
        views: 10,
        clicks: 3,
        orders: 1,
      },
    ],
  });
  const agg = byNm.get('101');
  assert.ok(agg);
  assert.equal(agg.spend, 100);
  assert.equal(agg.clicks, 5);
  assert.equal(agg.revenue, 1200);
  assert.equal(agg.views, 60);
  assert.equal(agg.orders, 3);
  assert.equal(agg.daily.get('2026-11-20').spend, 100);
});

test('v4 fullstats принимает только статусы 7, 9 и 11', () => {
  assert.equal(isWbFullstatsStatus(7), true);
  assert.equal(isWbFullstatsStatus(9), true);
  assert.equal(isWbFullstatsStatus(11), true);
  assert.equal(isWbFullstatsStatus(4), false);
  assert.equal(isWbFullstatsStatus(8), false);
});

test('aggregateFullstats keeps nested v3 shape', () => {
  const byNm = aggregateFullstats([
    {
      days: [
        {
          date: '2026-11-19',
          apps: [
            {
              nms: [{ nm: 55, sum: 40, sum_price: 400, views: 10, clicks: 2, orders: 1 }],
            },
          ],
        },
      ],
    },
  ]);
  const agg = byNm.get('55');
  assert.ok(agg);
  assert.equal(agg.spend, 40);
  assert.equal(agg.revenue, 400);
});
