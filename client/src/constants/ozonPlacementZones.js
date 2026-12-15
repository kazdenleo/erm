/**
 * Зоны размещения Ozon FBO (клиент).
 */

const SORTABLE_ZONES = new Set(['SORT', 'SORTABLE']);
const NON_SORTABLE_ZONES = new Set(['NON_SORT', 'NONSORT', 'NON_SORTABLE', 'UNSORTED', 'UNSORT']);

const SORTABLE_TAGS = new Set(['SORTABLE', 'SORT']);
const NON_SORTABLE_TAGS = new Set(['NON_SORTABLE', 'NON_SORT', 'NONSORT', 'UNSORTED', 'UNSORT']);

const ZONE_LABELS = {
  SORT: 'Сорт.',
  SORTABLE: 'Сорт.',
  NON_SORT: 'Несорт',
  NONSORT: 'Несорт',
  NON_SORTABLE: 'Несорт',
  UNSORTED: 'Несорт',
  UNSORT: 'Несорт',
  FOOD: 'Продукты',
  DANGEROUS: 'Опасный груз',
  ZONE_A: 'Зона A',
  ZONE_B: 'Зона B',
  ZONE_C: 'Зона C',
};

function normalizeTags(ozonTags) {
  if (!ozonTags) return [];
  if (Array.isArray(ozonTags)) {
    return ozonTags.map((t) => String(t).trim().toUpperCase()).filter(Boolean);
  }
  return [];
}

export function ozonPlacementZoneLabel(placementZone, ozonTags) {
  const zone = placementZone != null ? String(placementZone).trim().toUpperCase() : '';
  const tags = normalizeTags(ozonTags);

  if (zone && SORTABLE_ZONES.has(zone)) return 'Сорт.';
  if (zone && NON_SORTABLE_ZONES.has(zone)) return 'Несорт';

  for (const tag of tags) {
    if (SORTABLE_TAGS.has(tag)) return 'Сорт.';
    if (NON_SORTABLE_TAGS.has(tag)) return 'Несорт';
  }

  if (!zone) return '—';
  return ZONE_LABELS[zone] || zone;
}

export function summarizeOzonPlacementZones(items) {
  const counts = new Map();
  for (const it of items || []) {
    const label = ozonPlacementZoneLabel(it.placementZone, it.ozonTags);
    const qty = parseInt(it.quantity, 10) || 1;
    counts.set(label, (counts.get(label) || 0) + qty);
  }
  if (!counts.size) return '—';
  return Array.from(counts.entries())
    .map(([label, qty]) => `${label}: ${qty}`)
    .join(' · ');
}
