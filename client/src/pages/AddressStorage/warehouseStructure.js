/** Роли уровней адреса, типы мест и этажи плана. */

export const LEVEL_ROLES = [
  { key: 'building', label: 'Корпус' },
  { key: 'floor', label: 'Этаж' },
  { key: 'zone', label: 'Зона' },
  { key: 'aisle', label: 'Проход' },
  { key: 'rack', label: 'Стеллаж' },
  { key: 'bay', label: 'Секция' },
  { key: 'shelf', label: 'Полка' },
  { key: 'cell', label: 'Ячейка' },
];

export const LEVEL_PRESETS = [
  {
    key: 'simple',
    label: 'Стеллаж · полка · ячейка',
    levels: [
      { key: 'rack', label: 'Стеллаж' },
      { key: 'shelf', label: 'Полка' },
      { key: 'cell', label: 'Ячейка' },
    ],
  },
  {
    key: 'zoned',
    label: 'Зона · стеллаж · полка · ячейка',
    levels: [
      { key: 'zone', label: 'Зона' },
      { key: 'rack', label: 'Стеллаж' },
      { key: 'shelf', label: 'Полка' },
      { key: 'cell', label: 'Ячейка' },
    ],
  },
  {
    key: 'complex',
    label: 'Этаж · зона · проход · стеллаж · полка · ячейка',
    levels: [
      { key: 'floor', label: 'Этаж' },
      { key: 'zone', label: 'Зона' },
      { key: 'aisle', label: 'Проход' },
      { key: 'rack', label: 'Стеллаж' },
      { key: 'shelf', label: 'Полка' },
      { key: 'cell', label: 'Ячейка' },
    ],
  },
];

export const STORAGE_KIND_LABELS = {
  shelf: 'Полка',
  pallet: 'Паллет',
  floor: 'Пол',
  mezzanine: 'Мезонин',
};

export const ZONE_TYPE_LABELS = {
  storage: 'Хранение',
  picking: 'Отбор',
  receiving: 'Приёмка',
  shipping: 'Отгрузка',
  pack: 'Упаковка',
  buffer: 'Буфер',
  quarantine: 'Карантин',
  returns: 'Возвраты',
  defect: 'Брак',
  crossdock: 'Кросс-док',
};

export const DEFAULT_FLOORS = [{ id: '1', label: '1 этаж', elevationMm: 0 }];

const ROLE_KEYS = new Set(LEVEL_ROLES.map((r) => r.key));
const ROLE_BY_LABEL = {
  корпус: 'building',
  здание: 'building',
  этаж: 'floor',
  ярус: 'floor',
  зона: 'zone',
  проход: 'aisle',
  ряд: 'aisle',
  стеллаж: 'rack',
  секция: 'bay',
  полка: 'shelf',
  ячейка: 'cell',
};

export function inferLevelRole(level) {
  const key = String(level?.key ?? '').trim();
  if (ROLE_KEYS.has(key)) return key;
  const label = String(level?.label ?? '')
    .trim()
    .toLowerCase();
  return ROLE_BY_LABEL[label] || '';
}

export function normalizeFloors(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  const seen = new Set();
  for (const it of list) {
    const id = String(it?.id ?? '').trim().slice(0, 16);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const elevationMm = Math.max(0, Math.min(120000, Math.round(Number(it?.elevationMm) || 0)));
    out.push({
      id,
      label: String(it?.label ?? '').trim().slice(0, 32) || `${out.length + 1} этаж`,
      elevationMm,
    });
  }
  return out.length ? out : DEFAULT_FLOORS.map((f) => ({ ...f }));
}

export function itemFloorId(item, floors = DEFAULT_FLOORS) {
  const id = String(item?.floorId ?? '').trim();
  if (id && floors.some((f) => f.id === id)) return id;
  return floors[0]?.id || '1';
}

export function floorIdForAddress(floors, floorPart) {
  const list = normalizeFloors(floors);
  const part = String(floorPart ?? '').trim();
  if (!part) return list[0].id;
  const hit = list.find((f) => f.id === part || f.label === part || f.label.startsWith(part));
  return hit?.id || list[0].id;
}
