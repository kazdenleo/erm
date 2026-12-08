import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatOzonBidForApi,
  isSearchPromoCampaign,
  mapOzonCampaignState,
  microToRub,
  ozonCampaignBudget,
  parseOzonProductBid,
  rubToMicro,
} from '../src/utils/ozonPerformanceCampaign.js';

test('micro rubles convert to rubles', () => {
  assert.equal(microToRub('35000000'), 35);
  assert.equal(microToRub(1_000_000), 1);
  assert.equal(microToRub(0), null);
  assert.equal(rubToMicro(35), '35000000');
});

test('campaign state and budget kind', () => {
  assert.equal(mapOzonCampaignState('CAMPAIGN_STATE_RUNNING'), 'RUNNING');
  assert.equal(mapOzonCampaignState('CAMPAIGN_STATE_INACTIVE'), 'PAUSED');
  assert.equal(mapOzonCampaignState('CAMPAIGN_STATE_ARCHIVED'), 'ARCHIVED');
  assert.deepEqual(ozonCampaignBudget({ weeklyBudget: '7000000000', dailyBudget: '0' }), {
    amount: 7000,
    budgetKind: 'weekly',
  });
  assert.equal(ozonCampaignBudget({ dailyBudget: '500000000' }).budgetKind, 'daily');
});

test('CPC bid is rubles, CPO bid is percent', () => {
  assert.deepEqual(parseOzonProductBid('15000000', { searchPromo: false }), {
    value: 15,
    scale: 1_000_000,
  });
  assert.deepEqual(parseOzonProductBid(12, { searchPromo: false }), { value: 12, scale: 1 });
  assert.deepEqual(parseOzonProductBid(1500, { searchPromo: true }), { value: 15, scale: 100 });
  assert.deepEqual(parseOzonProductBid(8, { searchPromo: true }), { value: 8, scale: 1 });
  assert.equal(formatOzonBidForApi(15, { searchPromo: false }), '15000000');
  assert.equal(formatOzonBidForApi(15, { searchPromo: true, scale: 100 }), '1500');
  assert.equal(isSearchPromoCampaign({ advObjectType: 'SEARCH_PROMO' }), true);
  assert.equal(isSearchPromoCampaign({ paymentType: 'CPC', advObjectType: 'SKU' }), false);
});
