import test from 'node:test';
import assert from 'node:assert/strict';
import { advertDisplayName, extractNmIdsFromAdvert } from '../src/services/ads/wbAds.adapter.js';

test('extractNmIdsFromAdvert reads settings.nms[].nmId (v3)', () => {
  const nms = extractNmIdsFromAdvert({
    advertId: 42,
    status: 9,
    settings: {
      name: 'Тест',
      paymentType: 'cpm',
      nms: [{ nmId: 111 }, { nmId: 222 }],
    },
  });
  assert.deepEqual(nms.sort(), ['111', '222']);
});

test('advertDisplayName prefers settings.name for v3', () => {
  assert.equal(
    advertDisplayName({
      advertId: 1,
      settings: { name: 'Кампания v3' },
    }),
    'Кампания v3'
  );
  assert.equal(advertDisplayName({ name: 'Legacy' }), 'Legacy');
});
