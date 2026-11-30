/**
 * Персональные настройки ленты новостей МП (зеркало server utils).
 */

export const MARKETPLACE_NEWS_SOURCE_OPTIONS = [
  { key: 'ozon', label: 'Ozon' },
  { key: 'wildberries', label: 'Wildberries' },
  { key: 'yandex', label: 'Яндекс Маркет' },
];

export function defaultMarketplaceNewsSettings() {
  return {
    enabled: true,
    sources: {
      ozon: true,
      wildberries: true,
      yandex: true,
    },
  };
}

export function parseMarketplaceNewsSettings(raw) {
  const base = defaultMarketplaceNewsSettings();
  if (!raw || typeof raw !== 'object') return base;
  const sourcesIn = raw.sources && typeof raw.sources === 'object' ? raw.sources : {};
  return {
    enabled: raw.enabled !== false,
    sources: {
      ozon: sourcesIn.ozon !== false,
      wildberries: sourcesIn.wildberries !== false,
      yandex: sourcesIn.yandex !== false,
    },
  };
}
