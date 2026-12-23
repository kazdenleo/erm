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
  return kind === 'shelf';
}

export function itemElevationMm(item) {
  if (!hasElevation(item?.kind)) return 0;
  const n = Math.round(Number(item?.elevationMm));
  if (!Number.isFinite(n) || n < 0) return 0;
  return clamp(n, 0, 12000);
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
  delete next.elevationMm;
  next.heightMm = clamp(heightMm, item.kind === 'table' || item.kind === 'desk' ? 400 : 200, 12000);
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
  return Math.max(0.12, z);
}

function itemAabb(item) {
  const rot = ((Number(item.rot) || 0) * Math.PI) / 180;
  const cx = item.x + item.w / 2;
  const cy = item.y + item.h / 2;
  const corners = [
    [item.x, item.y],
    [item.x + item.w, item.y],
    [item.x + item.w, item.y + item.h],
    [item.x, item.y + item.h],
  ].map(([x, y]) => {
    const dx = x - cx;
    const dy = y - cy;
    return {
      x: cx + dx * Math.cos(rot) - dy * Math.sin(rot),
      y: cy + dx * Math.sin(rot) + dy * Math.cos(rot),
    };
  });
  const xs = corners.map((c) => c.x);
  const ys = corners.map((c) => c.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

export function footprintsOverlap(a, b) {
  const aa = itemAabb(a);
  const bb = itemAabb(b);
  return aa.x < bb.x + bb.w && aa.x + aa.w > bb.x && aa.y < bb.y + bb.h && aa.y + aa.h > bb.y;
}
