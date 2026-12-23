/**
 * Адресное хранение: группировка ячеек по стеллажам, цвета тепловой карты, подписи.
 */

import { STORAGE_KIND_LABELS } from './warehouseStructure';

export const LOCATION_TYPE_LABELS = {
  storage: 'Хранение',
  picking: 'Отбор',
  receiving: 'Приёмка',
  shipping: 'Отгрузка',
  defect: 'Брак',
  returns: 'Возвраты',
  quarantine: 'Карантин',
  buffer: 'Буфер',
  pack: 'Упаковка',
  crossdock: 'Кросс-док',
};

export { STORAGE_KIND_LABELS };

export const MODE_LABELS = {
  fixed: 'Закреплённое — у каждого товара своя ячейка',
  dynamic: 'Динамическое — кладём в любую свободную ячейку',
  mixed: 'Смешанное — закреплённая ячейка отбора, излишки где угодно',
};

const collator = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' });

export function compareText(a, b) {
  return collator.compare(String(a ?? ''), String(b ?? ''));
}

/** «03» и «3» — одна полка: иначе на стеллаже появляется лишний ярус и сетка съезжает. */
export function shelfGroupKey(shelf) {
  const s = String(shelf ?? '').trim();
  if (/^\d+$/.test(s)) return String(parseInt(s, 10));
  return s;
}

export function shelfKeysEqual(a, b) {
  return shelfGroupKey(a) === shelfGroupKey(b);
}

function preferShelfLabel(current, next) {
  const a = String(current ?? '');
  const b = String(next ?? '');
  if (b.length !== a.length) return b.length > a.length ? b : a;
  return compareText(b, a) < 0 ? b : a;
}

export function compareParts(a = [], b = []) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const c = compareText(a[i], b[i]);
    if (c !== 0) return c;
  }
  return 0;
}

function levelRole(level) {
  const key = String(level?.key ?? '').trim();
  if (['building', 'floor', 'zone', 'aisle', 'rack', 'bay', 'shelf', 'cell'].includes(key)) return key;
  const label = String(level?.label ?? '')
    .trim()
    .toLowerCase();
  return (
    {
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
    }[label] || ''
  );
}

/**
 * Стеллаж = все уровни, кроме полки и ячейки.
 * Если у шаблона заданы роли, полка и ячейка берутся по роли, иначе — два последних уровня.
 */
export function splitAddress(parts = [], separator = '-', levels = null) {
  const n = parts.length;
  const useRoles = Array.isArray(levels) && levels.length === n;
  const roles = useRoles ? levels.map((level) => levelRole(level)) : [];
  const indexOf = (role) => roles.findIndex((r) => r === role);
  let shelfIdx = indexOf('shelf');
  let cellIdx = indexOf('cell');
  if (shelfIdx < 0 && cellIdx < 0) {
    if (n >= 3) {
      shelfIdx = n - 2;
      cellIdx = n - 1;
    } else if (n === 2) {
      return {
        rackKey: parts[0],
        shelf: parts[1],
        cell: '',
        floor: '',
        zone: '',
        aisle: '',
      };
    } else {
      return { rackKey: '', shelf: '', cell: parts[0] ?? '', floor: '', zone: '', aisle: '' };
    }
  } else {
    if (cellIdx < 0) cellIdx = n - 1;
    if (shelfIdx < 0 && cellIdx > 0) shelfIdx = cellIdx - 1;
  }
  const skip = new Set([shelfIdx, cellIdx].filter((i) => i >= 0));
  const rackParts = parts.filter((_, i) => !skip.has(i));
  const partAt = (role) => {
    const i = indexOf(role);
    return i >= 0 ? parts[i] ?? '' : '';
  };
  return {
    rackKey: rackParts.join(separator),
    shelf: shelfIdx >= 0 ? parts[shelfIdx] ?? '' : '',
    cell: cellIdx >= 0 ? parts[cellIdx] ?? '' : '',
    floor: partAt('floor'),
    zone: partAt('zone'),
    aisle: partAt('aisle'),
  };
}

/** [{ key, shelves: [{ shelf, cells: [location] }], locations }] — полки сверху вниз (старшая сверху). На стеллаже только активные ячейки. */
export function groupRacks(locations = [], separator = '-', levels = null) {
  const racks = new Map();
  for (const loc of locations) {
    if (loc.isActive === false) continue;
    const { rackKey, shelf } = splitAddress(loc.parts, separator, levels);
    if (!racks.has(rackKey)) racks.set(rackKey, { key: rackKey, shelvesMap: new Map(), locations: [] });
    const rack = racks.get(rackKey);
    rack.locations.push(loc);
    const key = shelfGroupKey(shelf);
    if (!rack.shelvesMap.has(key)) rack.shelvesMap.set(key, { shelf, cells: [] });
    const group = rack.shelvesMap.get(key);
    group.shelf = preferShelfLabel(group.shelf, shelf);
    group.cells.push(loc);
  }
  return [...racks.values()]
    .sort((a, b) => compareText(a.key, b.key))
    .map((r) => ({
      key: r.key,
      locations: r.locations,
      shelves: [...r.shelvesMap.values()]
        .sort((a, b) => compareText(b.shelf, a.shelf))
        .map((group) => ({
          shelf: group.shelf,
          cells: [...group.cells].sort((a, b) => compareParts(a.parts, b.parts)),
        })),
    }));
}

export const HEAT_METRICS = [
  { key: 'type', label: 'Тип ячейки' },
  { key: 'fill', label: 'Заполненность' },
  { key: 'shipped', label: 'Отгрузки' },
  { key: 'idle', label: 'Без движения' },
];

const TYPE_COLORS = {
  storage: '#ffffff',
  picking: '#d0ebff',
  receiving: '#fff3bf',
  shipping: '#d3f9d8',
  defect: '#ffe3e3',
  returns: '#f3d9fa',
  quarantine: '#ffe8cc',
  buffer: '#e7f5ff',
  pack: '#fff4e6',
  crossdock: '#e6fcf5',
};

function mix(a, b, t) {
  const pa = a.match(/\w\w/g).map((h) => parseInt(h, 16));
  const pb = b.match(/\w\w/g).map((h) => parseInt(h, 16));
  const k = Math.max(0, Math.min(1, t));
  return `#${pa.map((v, i) => Math.round(v + (pb[i] - v) * k).toString(16).padStart(2, '0')).join('')}`;
}

/** Значение для метрики: { value 0..1, over } по ячейке (stat из тепловой карты). */
export function heatValue(metric, loc, stat, maxima) {
  if (metric === 'fill') {
    const qty = stat?.quantity ?? loc.stockQty ?? 0;
    const occupied = qty > 0 || (loc.products || []).length > 0;
    if (loc.capacity) return { value: qty / loc.capacity, over: qty > loc.capacity, occupied };
    if (maxima.quantity > 0 && qty > 0) return { value: qty / maxima.quantity, occupied };
    return { value: occupied ? 0.15 : 0, occupied };
  }
  if (metric === 'shipped') {
    const v = stat?.shipped ?? 0;
    return { value: maxima.shipped > 0 ? v / maxima.shipped : 0, occupied: (stat?.products ?? 0) > 0 };
  }
  if (metric === 'idle') {
    if (!stat?.products) return { value: 0, occupied: false };
    const d = stat.idleDays == null ? 180 : stat.idleDays;
    return { value: Math.min(1, d / 90), occupied: true };
  }
  return { value: 0, occupied: (loc.products || []).length > 0 };
}

/** Цвет по нормированному значению метрики { value, over, occupied }. */
export function colorForHeat(metric, h) {
  if (!h.occupied && h.value === 0) return '#f8f9fa';
  if (metric === 'fill') return h.over ? '#ff8787' : mix('ebfbee', '2f9e44', 0.15 + h.value * 0.85);
  if (metric === 'shipped') return mix('fff4e6', 'e03131', h.value);
  if (metric === 'idle') return mix('e7f5ff', '364fc7', h.value);
  return '#fff';
}

export function heatColor(metric, loc, stat, maxima) {
  if (!loc.isActive) return '#e9ecef';
  if (metric === 'type') return TYPE_COLORS[loc.type] || '#fff';
  return colorForHeat(metric, heatValue(metric, loc, stat, maxima));
}

/** Сводная метрика стеллажа для плана склада. */
export function rackHeat(metric, rackLocations, statsById, rackMaxShipped) {
  const total = rackLocations.length || 1;
  if (metric === 'fill') {
    let qty = 0;
    let cap = 0;
    let occupied = 0;
    let over = false;
    for (const l of rackLocations) {
      const q = statsById.get(l.id)?.quantity ?? 0;
      if (q > 0 || l.products.length) occupied += 1;
      if (l.capacity) {
        qty += q;
        cap += l.capacity;
        if (q > l.capacity) over = true;
      }
    }
    const value = cap > 0 ? qty / cap : occupied / total;
    return { value: Math.min(1, value), over, occupied: occupied > 0 };
  }
  if (metric === 'shipped') {
    const sum = rackLocations.reduce((s, l) => s + (statsById.get(l.id)?.shipped ?? 0), 0);
    return { value: rackMaxShipped > 0 ? sum / rackMaxShipped : 0, occupied: sum > 0, sum };
  }
  if (metric === 'idle') {
    const vals = rackLocations
      .map((l) => statsById.get(l.id))
      .filter((s) => s?.products)
      .map((s) => Math.min(1, (s.idleDays == null ? 180 : s.idleDays) / 90));
    if (!vals.length) return { value: 0, occupied: false };
    return { value: vals.reduce((a, b) => a + b, 0) / vals.length, occupied: true };
  }
  return { value: 0, occupied: false };
}

export function heatMaxima(cells = []) {
  return cells.reduce(
    (m, c) => ({ quantity: Math.max(m.quantity, c.quantity || 0), shipped: Math.max(m.shipped, c.shipped || 0) }),
    { quantity: 0, shipped: 0 }
  );
}

export function assignedCellProducts(loc) {
  return (loc?.products || []).filter((p) => p?.assigned);
}

export function locationTooltip(loc, stat) {
  const lines = [loc.code, LOCATION_TYPE_LABELS[loc.type] || loc.type];
  if (loc.storageKind && loc.storageKind !== 'shelf') {
    lines.push(STORAGE_KIND_LABELS[loc.storageKind] || loc.storageKind);
  }
  if (loc.capacity != null) lines.push(`Вместимость: ${loc.capacity}`);
  if (stat) {
    lines.push(`В ячейке: ${stat.quantity} шт`);
    if (stat.shipped) lines.push(`Отгружено: ${stat.shipped} шт`);
    if (stat.idleDays != null) lines.push(`Без движения: ${stat.idleDays} дн.`);
  }
  for (const p of assignedCellProducts(loc)) {
    lines.push(`📌 ${p.sku || ''} ${p.name || ''}`.trim());
  }
  if (!loc.isActive) lines.push('Отключена');
  return lines.join('\n');
}

export function downloadBlob(blob, filename) {
  const typed =
    blob instanceof Blob && blob.type
      ? blob
      : new Blob([blob], { type: 'application/pdf' });
  const url = URL.createObjectURL(typed);
  // После async-запроса window.open часто блокируется — всегда качаем через <a download>.
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'download.pdf';
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
