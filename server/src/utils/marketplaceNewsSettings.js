/**
 * Персональные настройки ленты новостей маркетплейсов.
 */

export const MARKETPLACE_NEWS_SOURCES = ['ozon', 'wildberries', 'yandex'];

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

function asBool(v, fallback = true) {
  if (v === true || v === 1 || v === '1' || v === 'true') return true;
  if (v === false || v === 0 || v === '0' || v === 'false') return false;
  return fallback;
}

export function parseMarketplaceNewsSettings(raw) {
  const base = defaultMarketplaceNewsSettings();
  if (raw == null || raw === '') return base;
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return base;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return base;

  const sourcesIn = obj.sources && typeof obj.sources === 'object' && !Array.isArray(obj.sources)
    ? obj.sources
    : {};
  const sources = {};
  for (const key of MARKETPLACE_NEWS_SOURCES) {
    sources[key] = asBool(sourcesIn[key], true);
  }

  return {
    enabled: asBool(obj.enabled, true),
    sources,
  };
}

/** Список source, которые пользователь хочет видеть (пусто = ничего). */
export function allowedSourcesFromSettings(settings) {
  const s = parseMarketplaceNewsSettings(settings);
  if (!s.enabled) return [];
  return MARKETPLACE_NEWS_SOURCES.filter((key) => s.sources[key] === true);
}
