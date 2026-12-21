/**
 * Бейджи маркетплейсов в таблицах и фильтрах (OZ / WB / YM / РУЧ).
 */
export const MARKETPLACE_TABLE_BADGES = [
  { name: 'Ozon', code: 'ozon', badgeClass: 'ozon', shortLabel: 'OZ' },
  { name: 'Wildberries', code: 'wildberries', badgeClass: 'wb', shortLabel: 'WB' },
  { name: 'Яндекс Маркет', code: 'yandex', badgeClass: 'ym', shortLabel: 'YM' },
  { name: 'Ручной', code: 'manual', badgeClass: 'manual', shortLabel: 'РУЧ' },
];

/** Возвраты бывают только с маркетплейсов. */
export const MARKETPLACE_RETURN_BADGES = MARKETPLACE_TABLE_BADGES.filter((b) => b.code !== 'manual');

export function normalizeMarketplaceUiCode(marketplace) {
  const m = String(marketplace ?? '')
    .trim()
    .toLowerCase();
  if (m === 'wb') return 'wildberries';
  if (m === 'ym' || m === 'yandexmarket') return 'yandex';
  return m;
}

export function getMarketplaceTableBadge(marketplace) {
  const code = normalizeMarketplaceUiCode(marketplace);
  return MARKETPLACE_TABLE_BADGES.find((b) => b.code === code) || null;
}
