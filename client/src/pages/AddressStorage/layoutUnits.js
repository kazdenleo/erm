/** Масштаб плана склада и размеры объектов в миллиметрах. */

export const DEFAULT_CELL_MM = 500;

const DEFAULT_HEIGHT_MM = {
  rack: 2000,
  wall: 3000,
  door: 2200,
  table: 750,
  desk: 750,
  shelf: 40,
  zone: 0,
  label: 0,
  aisle: 0,
  column: 3000,
  stairs: 3000,
};

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

export function cellMmOf(layout) {
  const n = Math.round(Number(layout?.cellMm));
  if (!Number.isFinite(n)) return DEFAULT_CELL_MM;
  return clamp(n, 50, 5000);
}

export function mmToCells(mm, cellMm) {
  return Math.round((Number(mm) / cellMm) * 100) / 100;
}

export function cellsToMm(cells, cellMm) {
  return Math.round(Number(cells) * cellMm);
}

export function defaultHeightMm(kind, rack = null) {
  if (kind === 'rack') {
    const shelves = Math.max(1, rack?.shelves?.length || 1);
    return Math.max(DEFAULT_HEIGHT_MM.rack, shelves * 450);
  }
  return DEFAULT_HEIGHT_MM[kind] ?? 0;
}

export function hasHeight(kind) {
  return (
    kind === 'rack' ||
    kind === 'wall' ||
    kind === 'door' ||
    kind === 'table' ||
    kind === 'desk' ||
    kind === 'shelf' ||
    kind === 'column' ||
    kind === 'stairs'
  );
}

export function hasElevation(kind) {
  return kind === 'shelf' || kind === 'rack';
}

export function canStack(kind) {
  return kind === 'shelf' || kind === 'rack';
}

export function itemElevationMm(item) {
  if (!hasElevation(item?.kind)) return 0;
  const n = Math.round(Number(item?.elevationMm));
  if (!Number.isFinite(n) || n < 0) return 0;
  return clamp(n, 0, 24000);
}

export function withItemMm(item, cellMm, rack = null) {
  const minSide = item.kind === 'rack' ? 100 : 50;
  const widthMm = Number(item.widthMm) > 0 ? Math.round(Number(item.widthMm)) : cellsToMm(item.w, cellMm);
  const depthMm = Number(item.depthMm) > 0 ? Math.round(Number(item.depthMm)) : cellsToMm(item.h, cellMm);
  const next = {
    ...item,
    widthMm: clamp(widthMm, minSide, 50000),
    depthMm: clamp(depthMm, minSide, 50000),
    w: mmToCells(clamp(widthMm, minSide, 50000), cellMm),
    h: mmToCells(clamp(depthMm, minSide, 50000), cellMm),
  };
  if (item.kind === 'rack' || item.kind === 'table') {
    const front = Math.round(Number(item.front));
    next.front = Number.isFinite(front)
      ? ((Math.round(front / 90) * 90) % 360 + 360) % 360
      : next.w >= next.h
        ? 90
        : 0;
  } else {
    delete next.front;
  }
  if (!hasHeight(item.kind)) {
    delete next.heightMm;
    delete next.elevationMm;
    return next;
  }
  const heightMm = Number(item.heightMm) > 0 ? Math.round(Number(item.heightMm)) : defaultHeightMm(item.kind, rack);
  if (item.kind === 'shelf') {
    next.heightMm = clamp(heightMm, 20, 400);
    next.elevationMm = itemElevationMm(item);
    return next;
  }
  next.heightMm = clamp(heightMm, item.kind === 'table' || item.kind === 'desk' ? 400 : 200, 12000);
  if (item.kind === 'rack') next.elevationMm = itemElevationMm(item);
  else delete next.elevationMm;
  return next;
}

export function normalizeLayout(layout, racks = []) {
  const cellMm = cellMmOf(layout);
  const rackByKey = new Map((racks || []).map((r) => [r.key, r]));
  const floors = Array.isArray(layout?.floors) && layout.floors.length ? layout.floors : [{ id: '1', label: '1 этаж', elevationMm: 0 }];
  const floorIds = new Set(floors.map((f) => String(f.id)));
  return {
    ...layout,
    cellMm,
    floors,
    items: (layout.items || []).map((it) => {
      const next = withItemMm(it, cellMm, rackByKey.get(it.rackKey));
      const floorId = String(it.floorId || floors[0].id);
      next.floorId = floorIds.has(floorId) ? floorId : floors[0].id;
      next.lockPos = it.lockPos === true;
      next.lockSize = it.lockSize === true;
      if (next.kind === 'rack' && !next.storageKind) next.storageKind = 'shelf';
      if (next.kind === 'zone' && !next.zoneType) next.zoneType = 'storage';
      return next;
    }),
  };
}

/** Патч объекта: миллиметры главнее клеток, клетки пересчитываются в миллиметры. */
export function applyItemPatch(item, patch, cellMm) {
  const next = { ...item, ...patch };
  if (patch.kind && patch.kind !== item.kind) {
    next.heightMm = defaultHeightMm(patch.kind);
    next.elevationMm = hasElevation(patch.kind) ? 0 : undefined;
  }
  if (patch.widthMm != null) next.w = mmToCells(patch.widthMm, cellMm);
  else if (patch.w != null) next.widthMm = cellsToMm(next.w, cellMm);
  if (patch.depthMm != null) next.h = mmToCells(patch.depthMm, cellMm);
  else if (patch.h != null) next.depthMm = cellsToMm(next.h, cellMm);
  if (patch.xMm != null) next.x = mmToCells(patch.xMm, cellMm);
  else if (patch.x != null) next.xMm = cellsToMm(next.x, cellMm);
  if (patch.yMm != null) next.y = mmToCells(patch.yMm, cellMm);
  else if (patch.y != null) next.yMm = cellsToMm(next.y, cellMm);
  if (patch.heightMm != null) next.heightMm = Math.round(Number(patch.heightMm) || 0);
  if (patch.elevationMm != null) next.elevationMm = Math.round(Number(patch.elevationMm) || 0);
  // Пока число набирают, не поднимаем его до минимума: иначе «2» сразу станет 100.
  if (
    patch.widthMm != null ||
    patch.depthMm != null ||
    patch.heightMm != null ||
    patch.elevationMm != null ||
    patch.xMm != null ||
    patch.yMm != null
  ) {
    return next;
  }
  return withItemMm(next, cellMm);
}

export function rescaleItems(layout, nextCellMm) {
  const cellMm = cellMmOf({ cellMm: nextCellMm });
  return {
    ...layout,
    cellMm,
    items: (layout.items || []).map((it) => withItemMm(it, cellMm)),
  };
}

export function itemBaseHeight(item, cellMm) {
  return itemElevationMm(item) / (Number(cellMm) || DEFAULT_CELL_MM);
}

export function itemDrawHeight(item, rack, cellMm) {
  if (item.kind === 'zone' || item.kind === 'label' || item.kind === 'aisle') return 0.08;
  const heightMm = Number(item.heightMm) > 0 ? Number(item.heightMm) : defaultHeightMm(item.kind, rack);
  const z = heightMm / (Number(cellMm) || DEFAULT_CELL_MM);
  if (item.kind === 'table') return z + 0.45;
  if (item.kind === 'shelf') return itemBaseHeight(item, cellMm) + Math.max(0.08, z);
  if (item.kind === 'rack') return itemBaseHeight(item, cellMm) + Math.max(0.12, z);
  return Math.max(0.12, z);
}

const SOLID_KINDS = new Set(['rack', 'wall', 'door', 'table', 'desk', 'shelf', 'column', 'stairs']);
const TOUCH_EPS = 0.001;

function itemCorners(item) {
  const w = Number(item.w) || 0;
  const h = Number(item.h) || 0;
  const rot = ((Number(item.rot) || 0) * Math.PI) / 180;
  const cx = item.x + w / 2;
  const cy = item.y + h / 2;
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  return [
    [item.x, item.y],
    [item.x + w, item.y],
    [item.x + w, item.y + h],
    [item.x, item.y + h],
  ].map(([x, y]) => {
    const dx = x - cx;
    const dy = y - cy;
    return { x: cx + dx * cos - dy * sin, y: cy + dx * sin + dy * cos };
  });
}

function projectCorners(corners, axis) {
  let min = Infinity;
  let max = -Infinity;
  for (const corner of corners) {
    const value = corner.x * axis.x + corner.y * axis.y;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return [min, max];
}

function edgeAxes(corners) {
  const axes = [];
  for (let i = 0; i < corners.length; i += 1) {
    const a = corners[i];
    const b = corners[(i + 1) % corners.length];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    axes.push({ x: -dy / len, y: dx / len });
  }
  return axes;
}

function itemZRange(item) {
  const base = itemElevationMm(item);
  const height = Number(item.heightMm) > 0 ? Number(item.heightMm) : defaultHeightMm(item.kind);
  return [base, base + Math.max(0, height)];
}

function zRangesOverlap(a, b) {
  const [a0, a1] = itemZRange(a);
  const [b0, b1] = itemZRange(b);
  return a0 < b1 - 1 && b0 < a1 - 1;
}

function isSolidKind(kind) {
  return SOLID_KINDS.has(kind);
}

function pairMayOverlap(a, b) {
  const kinds = [a.kind, b.kind];
  return kinds.includes('door') && kinds.includes('wall');
}

/** Касание сторон разрешено, пересечение площади — нет. */
export function footprintsOverlap(a, b) {
  const ca = itemCorners(a);
  const cb = itemCorners(b);
  for (const axis of [...edgeAxes(ca), ...edgeAxes(cb)]) {
    const [amin, amax] = projectCorners(ca, axis);
    const [bmin, bmax] = projectCorners(cb, axis);
    if (amax <= bmin + TOUCH_EPS || bmax <= amin + TOUCH_EPS) return false;
  }
  return true;
}

export function itemsCollide(a, b) {
  if (!a || !b || a.id === b.id) return false;
  if (!isSolidKind(a.kind) || !isSolidKind(b.kind)) return false;
  if (pairMayOverlap(a, b)) return false;
  if (!zRangesOverlap(a, b)) return false;
  return footprintsOverlap(a, b);
}

function itemHeightMm(item) {
  return Number(item?.heightMm) > 0 ? Number(item.heightMm) : defaultHeightMm(item?.kind);
}

function itemTopMm(item) {
  return itemElevationMm(item) + itemHeightMm(item);
}

function isSupportFor(item, other) {
  if (!other || other.id === item.id || !canStack(other.kind)) return false;
  if (itemElevationMm(other) > itemElevationMm(item) + 1) return false;
  return footprintsOverlap(item, other);
}

/** Верх стеллажей и полок, на которые можно поставить этот объект. */
export function supportTopUnderItem(item, items, floors) {
  if (!canStack(item?.kind)) return 0;
  const floorId = String(item.floorId || floors?.[0]?.id || '1');
  let top = 0;
  for (const other of items || []) {
    if (String(other?.floorId || floors?.[0]?.id || '1') !== floorId) continue;
    if (!isSupportFor(item, other)) continue;
    top = Math.max(top, itemTopMm(other));
  }
  return top;
}

/** Высота опоры под полкой: стеллаж или другая полка. */
export function rackTopUnderShelf(shelf, items, floors) {
  return supportTopUnderItem(shelf, items, floors);
}

/** Если объект пересекает стеллаж или полку по плану, поднимает его на верх опоры. */
export function liftItemOntoSupports(item, items, floors) {
  if (!canStack(item?.kind)) return item;
  const top = supportTopUnderItem(item, items, floors);
  if (!top || itemElevationMm(item) >= top) return item;
  return { ...item, elevationMm: top };
}

export function liftShelfOntoRacks(shelf, items, floors) {
  return liftItemOntoSupports(shelf, items, floors);
}

function shouldLiftRack(item, liftRackIds) {
  if (item?.kind !== 'rack') return false;
  if (liftRackIds?.has(item.id)) return true;
  return itemElevationMm(item) > 0;
}

/** Поднимает полки и уже стоящие сверху стеллажи на опоры под ними. */
export function liftStackedItems(layout, liftRackIds = null) {
  const floors = Array.isArray(layout?.floors) && layout.floors.length ? layout.floors : [{ id: '1' }];
  const rackIds = liftRackIds instanceof Set ? liftRackIds : new Set(liftRackIds || []);
  let items = layout?.items || [];
  for (let pass = 0; pass < items.length + 1; pass += 1) {
    let changed = false;
    const current = items;
    const next = current.map((it) => {
      if (it?.kind !== 'shelf' && !shouldLiftRack(it, rackIds)) return it;
      const lifted = liftItemOntoSupports(it, current, floors);
      if (lifted !== it) changed = true;
      return lifted;
    });
    items = next;
    if (!changed) break;
  }
  return { ...layout, items };
}

export function liftShelvesOntoRacks(layout) {
  return liftStackedItems(layout);
}

export function placementBlocked(next, items, floors, current = null, lift = true) {
  const placed = lift && canStack(next?.kind) ? liftItemOntoSupports(next, items, floors) : next;
  if (!isSolidKind(placed?.kind)) return false;
  const floorId = String(placed.floorId || floors?.[0]?.id || '1');
  const currentPlaced = canStack(current?.kind) ? liftItemOntoSupports(current, items, floors) : current;
  for (const other of items || []) {
    if (!other || other.id === placed.id) continue;
    if (String(other.floorId || floors?.[0]?.id || '1') !== floorId) continue;
    if (!itemsCollide(placed, other)) continue;
    if (currentPlaced && itemsCollide(currentPlaced, other)) continue;
    return true;
  }
  return false;
}

export function layoutHasCollision(items, floors) {
  const list = liftStackedItems({ items, floors }).items;
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      const a = list[i];
      const b = list[j];
      const floorA = String(a?.floorId || floors?.[0]?.id || '1');
      const floorB = String(b?.floorId || floors?.[0]?.id || '1');
      if (floorA !== floorB) continue;
      if (itemsCollide(a, b)) return true;
    }
  }
  return false;
}

export function itemFootprintBounds(item) {
  const corners = itemCorners(item);
  return corners.reduce(
    (b, p) => ({
      minX: Math.min(b.minX, p.x),
      minY: Math.min(b.minY, p.y),
      maxX: Math.max(b.maxX, p.x),
      maxY: Math.max(b.maxY, p.y),
    }),
    { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }
  );
}

export function itemFitsLayout(item, layout) {
  const width = Number(layout?.width) || 40;
  const height = Number(layout?.height) || 24;
  const b = itemFootprintBounds(item);
  return b.minX >= -TOUCH_EPS && b.minY >= -TOUCH_EPS && b.maxX <= width + TOUCH_EPS && b.maxY <= height + TOUCH_EPS;
}

/** Сдвигает объект так, чтобы повёрнутый контур остался внутри плана. */
export function clampItemToLayout(item, layout) {
  const width = Number(layout?.width) || 40;
  const height = Number(layout?.height) || 24;
  const b = itemFootprintBounds(item);
  let dx = 0;
  let dy = 0;
  if (b.minX < 0) dx = -b.minX;
  if (b.maxX + dx > width) dx = width - b.maxX;
  if (b.minX + dx < 0) dx = -b.minX;
  if (b.minY < 0) dy = -b.minY;
  if (b.maxY + dy > height) dy = height - b.maxY;
  if (b.minY + dy < 0) dy = -b.minY;
  if (Math.abs(dx) < 1e-9 && Math.abs(dy) < 1e-9) return item;
  return {
    ...item,
    x: Math.round((Number(item.x) + dx) * 100) / 100,
    y: Math.round((Number(item.y) + dy) * 100) / 100,
  };
}

export function fitLayoutItems(layout) {
  return {
    ...layout,
    items: (layout.items || []).map((it) => clampItemToLayout(it, layout)),
  };
}

const MOVE_GRID = 0.5;
const EDGE_SNAP = 0.35;

function snapGrid(value, step = MOVE_GRID) {
  return Math.round(value / step) * step;
}

function pickSnapDelta(raw, gridValue, candidates, threshold = EDGE_SNAP) {
  let best = gridValue;
  let bestDist = Math.abs(gridValue - raw);
  for (const candidate of candidates) {
    const dist = Math.abs(candidate - raw);
    if (dist <= threshold && dist <= bestDist + 1e-9) {
      best = candidate;
      bestDist = dist;
    }
  }
  return best;
}

/** Сдвиг к сетке, а рядом со стеной, объектом или краем плана — вплотную к краю. */
export function snapMoveDelta(moving, others, layout, rawDx, rawDy) {
  const xCands = [];
  const yCands = [];
  const planW = Number(layout?.width) || 40;
  const planH = Number(layout?.height) || 24;
  for (const item of moving || []) {
    const box = itemFootprintBounds(item);
    xCands.push(-box.minX, planW - box.maxX);
    yCands.push(-box.minY, planH - box.maxY);
    for (const other of others || []) {
      if (!other || other.id === item.id) continue;
      const edge = itemFootprintBounds(other);
      xCands.push(edge.maxX - box.minX, edge.minX - box.maxX, edge.minX - box.minX, edge.maxX - box.maxX);
      yCands.push(edge.maxY - box.minY, edge.minY - box.maxY, edge.minY - box.minY, edge.maxY - box.maxY);
    }
  }
  return {
    dx: pickSnapDelta(rawDx, snapGrid(rawDx), xCands),
    dy: pickSnapDelta(rawDy, snapGrid(rawDy), yCands),
  };
}

function movedItems(items, ids, dx, dy, origs = null) {
  const idSet = new Set(ids);
  const origById = origs ? new Map(origs.map((it) => [it.id, it])) : null;
  return (items || []).map((it) => {
    if (!idSet.has(it.id) || it.lockPos) return it;
    const base = origById?.get(it.id) || it;
    return { ...it, x: Math.round((base.x + dx) * 100) / 100, y: Math.round((base.y + dy) * 100) / 100 };
  });
}

function moveBlocked(nextItems, ids, layout, floors, currentItems) {
  const idSet = new Set(ids);
  const oldById = new Map((currentItems || []).map((it) => [it.id, it]));
  for (const it of nextItems) {
    if (!idSet.has(it.id) || it.lockPos) continue;
    if (!itemFitsLayout(it, layout)) return true;
    const placed = canStack(it.kind) ? liftItemOntoSupports(it, nextItems, floors) : it;
    if (placementBlocked(placed, nextItems, floors, oldById.get(it.id))) return true;
  }
  return false;
}

/** Если сдвиг упирается в стену или объект, останавливает группу вплотную к препятствию. */
export function clampMoveDelta(items, ids, dx, dy, layout, floors, origs = null) {
  const next = movedItems(items, ids, dx, dy, origs);
  if (!moveBlocked(next, ids, layout, floors, items)) return { dx, dy };
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 14; i += 1) {
    const mid = (lo + hi) / 2;
    const trial = movedItems(items, ids, dx * mid, dy * mid, origs);
    if (moveBlocked(trial, ids, layout, floors, items)) hi = mid;
    else lo = mid;
  }
  let nextDx = Math.round(dx * lo * 100) / 100;
  let nextDy = Math.round(dy * lo * 100) / 100;
  if (moveBlocked(movedItems(items, ids, nextDx, nextDy, origs), ids, layout, floors, items)) {
    nextDx = Math.round(dx * lo * 1000) / 1000;
    nextDy = Math.round(dy * lo * 1000) / 1000;
  }
  if (moveBlocked(movedItems(items, ids, nextDx, nextDy, origs), ids, layout, floors, items)) {
    return { dx: 0, dy: 0 };
  }
  return { dx: nextDx, dy: nextDy };
}

export function findFreePlacement(item, items, layout) {
  const floors = Array.isArray(layout?.floors) && layout.floors.length ? layout.floors : [{ id: '1' }];
  const start = clampItemToLayout(item, layout);
  if (itemFitsLayout(start, layout) && !placementBlocked(start, items, floors, null, false)) return start;
  const maxX = Math.max(0, (Number(layout?.width) || 40) - 0.5);
  const maxY = Math.max(0, (Number(layout?.height) || 24) - 0.5);
  for (let y = 0; y <= maxY + 1e-6; y = Math.round((y + 0.5) * 100) / 100) {
    for (let x = 0; x <= maxX + 1e-6; x = Math.round((x + 0.5) * 100) / 100) {
      const next = clampItemToLayout({ ...item, x, y }, layout);
      if (itemFitsLayout(next, layout) && !placementBlocked(next, items, floors, null, false)) return next;
    }
  }
  return start;
}
