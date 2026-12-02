import {
  parseMarketplaceNewsSettings,
  allowedSourcesFromSettings,
} from '../src/utils/marketplaceNewsSettings.js';

describe('marketplaceNewsSettings', () => {
  test('defaults enable all sources', () => {
    expect(parseMarketplaceNewsSettings(null)).toEqual({
      enabled: true,
      sources: { ozon: true, wildberries: true, yandex: true },
    });
  });

  test('allowedSourcesFromSettings respects toggles', () => {
    expect(
      allowedSourcesFromSettings({
        enabled: true,
        sources: { ozon: true, wildberries: false, yandex: true },
      })
    ).toEqual(['ozon', 'yandex']);
    expect(allowedSourcesFromSettings({ enabled: false, sources: { ozon: true } })).toEqual([]);
  });
});
