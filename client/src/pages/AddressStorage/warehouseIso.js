/**
 * Фиксированная изометрия склада: один ракурс, без вращения камеры.
 * Координаты плана (x, y) поднимаются по числу полок стеллажа.
 */

import { compareText, shelfKeysEqual, splitAddress } from './addressStorageUtils';
import { itemBaseHeight, itemDrawHeight } from './layoutUnits';

export const ISO = { x: 18, y: 10, z: 13 };

const SHELF_H = 0.62;
const MAX_DRAW_SHELVES = 8;

export function project(x, y, z) {
  return {
    x: (x - y) * ISO.x,
    y: (x + y) * ISO.y - z * ISO.z,
  };
}

export function pointsAttr(points) {
  return points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
}

function rotatePoint(x, y, cx, cy, deg) {
  if (!deg) return { x, y };
  const rad = (deg * Math.PI) / 180;
  const dx = x - cx;
  const dy = y - cy;
  return {
    x: cx + dx * Math.cos(rad) - dy * Math.sin(rad),
    y: cy + dx * Math.sin(rad) + dy * Math.cos(rad),
  };
}

/** Перед стеллажа: 0 вправо, 90 вниз, 180 влево, 270 вверх — в осях самого стеллажа. */
export function normRackFront(value, item = null) {
  const n = Math.round(Number(value));
  if (Number.isFinite(n)) return ((Math.round(n / 90) * 90) % 360 + 360) % 360;
  const w = Number(item?.w) || 0;
  const h = Number(item?.h) || 0;
  return w >= h ? 90 : 0;
}

/** Направление, куда выезжают полки: перед стеллажа с учётом его поворота. */
export function rackFrontDir(item) {
  const front = normRackFront(item?.front, item);
  const rot = Number(item?.rot) || 0;
  const rad = ((front + rot) * Math.PI) / 180;
  return { x: Math.cos(rad), y: Math.sin(rad) };
}

export function rotatePlanPoint(x, y, origin, angleDeg) {
  return rotatePoint(x, y, origin.x, origin.y, angleDeg);
}

export function rotateLayoutItem(item, origin, angleDeg) {
  if (!angleDeg) return item;
  const w = Number(item.w) || 0;
  const h = Number(item.h) || 0;
  const cx = Number(item.x) + w / 2;
  const cy = Number(item.y) + h / 2;
  const center = rotatePoint(cx, cy, origin.x, origin.y, angleDeg);
  return {
    ...item,
    x: center.x - w / 2,
    y: center.y - h / 2,
    rot: (Number(item.rot) || 0) + angleDeg,
  };
}

/** Если перед стеллажа отвёрнут от камеры, разворачиваем план на 180°. */
export function aisleViewAngleDeg(item) {
  const dir = rackFrontDir(item);
  return dir.x + dir.y > 0.2 ? 0 : 180;
}

/** Углы основания: 0 юго-запад плана, дальше по часовой в координатах плана. */
export function footprintCorners(item) {
  const rot = Number(item.rot) || 0;
  const cx = item.x + item.w / 2;
  const cy = item.y + item.h / 2;
  return [
    rotatePoint(item.x, item.y, cx, cy, rot),
    rotatePoint(item.x + item.w, item.y, cx, cy, rot),
    rotatePoint(item.x + item.w, item.y + item.h, cx, cy, rot),
    rotatePoint(item.x, item.y + item.h, cx, cy, rot),
  ];
}

export function itemDepth(item) {
  const corners = footprintCorners(item);
  return corners.reduce((sum, p) => sum + p.x + p.y, 0) / corners.length;
}

/** Ближний к камере угол: длинная стена иначе рисуется раньше стеллажа и стеллаж её пересекает. */
export function itemNearDepth(item) {
  const corners = footprintCorners(item);
  return corners.reduce((max, p) => Math.max(max, p.x + p.y), -Infinity);
}

/** Камера смотрит со стороны больших x+y: такая стена стоит перед складом и закрывает стеллажи. */
export function isNearCameraWall(item, layout) {
  const cx = Number(item?.x) + Number(item?.w) / 2;
  const cy = Number(item?.y) + Number(item?.h) / 2;
  const mid = (Number(layout?.width) || 0) / 2 + (Number(layout?.height) || 0) / 2;
  return cx + cy >= mid - 0.01;
}

export const WALL_CUTAWAY_MM = 400;

/** Прямоугольник внутри повёрнутого элемента: координаты от его левого верхнего угла плана. */
export function localCorners(item, u0, v0, u1, v1) {
  const rot = Number(item.rot) || 0;
  const cx = item.x + item.w / 2;
  const cy = item.y + item.h / 2;
  return [
    rotatePoint(item.x + u0, item.y + v0, cx, cy, rot),
    rotatePoint(item.x + u1, item.y + v0, cx, cy, rot),
    rotatePoint(item.x + u1, item.y + v1, cx, cy, rot),
    rotatePoint(item.x + u0, item.y + v1, cx, cy, rot),
  ];
}

export function shelvesBottomUp(rack) {
  const shelves = [...(rack?.shelves || [])].sort((a, b) => compareText(a.shelf, b.shelf));
  return shelves.length ? shelves : [{ shelf: '', cells: rack?.locations || [] }];
}

export function rackHeight(rack, item = null, cellMm = 500) {
  const heightMm = Number(item?.heightMm);
  if (Number.isFinite(heightMm) && heightMm > 0) {
    return Math.max(0.4, heightMm / (Number(cellMm) || 500));
  }
  const n = Math.min(MAX_DRAW_SHELVES, Math.max(1, shelvesBottomUp(rack).length));
  return n * SHELF_H + 0.18;
}

export function shelfBand(rack, shelfIndex, drawHeight = null, baseZ = 0) {
  const shelves = shelvesBottomUp(rack);
  const drawn = Math.min(MAX_DRAW_SHELVES, Math.max(1, shelves.length));
  const idx = Math.max(0, Math.min(drawn - 1, shelfIndex));
  const height = drawHeight || rackHeight(rack);
  const shelfH = Math.max(0.18, (height - 0.16) / drawn);
  const z0 = (Number(baseZ) || 0) + 0.08 + idx * shelfH;
  return { z0, z1: z0 + shelfH * 0.72, shelf: shelves[Math.min(idx, shelves.length - 1)] };
}

export function hitTargets(locations, productId, separator, levels = null) {
  if (!productId) return [];
  const hits = [];
  for (const loc of locations || []) {
    if (loc.isActive === false) continue;
    if (!(loc.products || []).some((p) => Number(p.productId) === Number(productId))) continue;
    const parts = splitAddress(loc.parts, separator, levels);
    hits.push({
      locationId: loc.id,
      code: loc.code,
      rackKey: parts.rackKey,
      shelf: parts.shelf,
      cell: parts.cell,
      floor: parts.floor,
    });
  }
  return hits;
}

export function hitsFromCodes(locations, codes, separator, levels = null) {
  const byCode = new Map((locations || []).map((loc) => [loc.code, loc]));
  const hits = [];
  const seen = new Set();
  for (const raw of codes || []) {
    const code = String(raw || '').trim();
    if (!code || seen.has(code)) continue;
    const loc = byCode.get(code);
    if (!loc || loc.isActive === false) continue;
    seen.add(code);
    const parts = splitAddress(loc.parts, separator, levels);
    hits.push({
      locationId: loc.id,
      code: loc.code,
      rackKey: parts.rackKey,
      shelf: parts.shelf,
      cell: parts.cell,
      floor: parts.floor,
    });
  }
  return hits;
}

function itemAabb(item, pad = 0) {
  const corners = footprintCorners(item);
  const xs = corners.map((c) => c.x);
  const ys = corners.map((c) => c.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x: x - pad, y: y - pad, w: Math.max(...xs) - x + pad * 2, h: Math.max(...ys) - y + pad * 2 };
}

function pointBlocked(layout, x, y) {
  if (x < 0.28 || y < 0.28 || x > layout.width - 0.28 || y > layout.height - 0.28) return true;
  for (const item of layout.items || []) {
    if (item.kind === 'zone' || item.kind === 'aisle' || item.kind === 'label' || item.kind === 'door') continue;
    const box = itemAabb(item, 0.16);
    if (x >= box.x && x <= box.x + box.w && y >= box.y && y <= box.y + box.h) return true;
  }
  return false;
}

function nearestFree(layout, point) {
  if (!pointBlocked(layout, point.x, point.y)) return point;
  for (let r = 0.25; r <= 3; r += 0.25) {
    for (let a = 0; a < 16; a += 1) {
      const ang = (a / 16) * Math.PI * 2;
      const next = { x: point.x + Math.cos(ang) * r, y: point.y + Math.sin(ang) * r };
      if (!pointBlocked(layout, next.x, next.y)) return next;
    }
  }
  return point;
}

function itemCenter(item) {
  const corners = footprintCorners(item);
  return {
    x: corners.reduce((s, c) => s + c.x, 0) / corners.length,
    y: corners.reduce((s, c) => s + c.y, 0) / corners.length,
  };
}

function rackArrivalPoint(rack, from) {
  const center = itemCenter(rack);
  const corners = footprintCorners(rack);
  let corner = corners[0];
  let best = Infinity;
  for (const point of corners) {
    const dist = Math.hypot(point.x - from.x, point.y - from.y);
    if (dist < best) {
      best = dist;
      corner = point;
    }
  }
  return {
    x: corner.x + (center.x - corner.x) * 0.28,
    y: corner.y + (center.y - corner.y) * 0.28,
  };
}

function packingTable(layout) {
  const tables = (layout.items || []).filter((it) => it.kind === 'table');
  return tables.find((it) => /упаков/i.test(String(it.label || ''))) || tables[0] || null;
}

function rackFrontEdge(item) {
  const corners = footprintCorners(item);
  const center = itemCenter(item);
  const dir = rackFrontDir(item);
  let best = null;
  for (let i = 0; i < 4; i += 1) {
    const a = corners[i];
    const b = corners[(i + 1) % 4];
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const len = Math.hypot(mid.x - center.x, mid.y - center.y) || 1;
    const out = { x: (mid.x - center.x) / len, y: (mid.y - center.y) / len };
    const score = out.x * dir.x + out.y * dir.y;
    if (!best || score > best.score) best = { score, a, b, mid };
  }
  return best;
}

/** Рабочая сторона стола: туда смотрит заданный перед. */
export function tableFrontEdge(table) {
  return rackFrontEdge(table);
}

/** Середина рабочей стороны стола: туда смотрит заданный перед. */
export function tableFrontMid(table) {
  return rackFrontEdge(table)?.mid || itemCenter(table);
}

/** Пол перед рабочей стороной стола: место, где встаёт человек. */
export function tableStandPoint(layout, table, distance = 0.62) {
  const front = tableFrontMid(table);
  const dir = rackFrontDir(table);
  const point = { x: front.x + dir.x * distance, y: front.y + dir.y * distance };
  if (!layout || !pointBlocked(layout, point.x, point.y)) return point;
  return nearestFree(layout, point);
}

/** Пол перед стеллажом, напротив искомой ячейки: место, где встаёт человек. */
export function rackStandPoint(item, rack, hit, distance = 0.62) {
  if (!item) return null;
  const front = rackFrontEdge(item);
  if (!front) return null;
  const shelves = shelvesBottomUp(rack);
  const drawn = shelves.slice(0, 8);
  const shelfIndex = Math.max(
    0,
    drawn.findIndex((shelf) => shelfKeysEqual(shelf.shelf, hit?.shelf))
  );
  const shelf = drawn[shelfIndex] || drawn[0];
  const cells = shelf?.cells || [];
  const slots = Math.max(cells.length, 1);
  const cellIndex = Math.max(
    0,
    cells.findIndex((cell) => cell.id === hit?.locationId || cell.code === hit?.code)
  );
  const along = Math.hypot(front.b.x - front.a.x, front.b.y - front.a.y) || 1;
  const inset = Math.min(0.28, 0.22 / along);
  const t = inset + ((cellIndex + 0.5) / slots) * (1 - inset * 2);
  const mid = {
    x: front.a.x + (front.b.x - front.a.x) * t,
    y: front.a.y + (front.b.y - front.a.y) * t,
  };
  const dir = rackFrontDir(item);
  return { x: mid.x + dir.x * distance, y: mid.y + dir.y * distance };
}

function itemContains(item, x, y, pad = 0.22) {
  if (!item) return false;
  const box = itemAabb(item, pad);
  return x >= box.x && x <= box.x + box.w && y >= box.y && y <= box.y + box.h;
}

function lineClear(layout, from, to, ignore = []) {
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  const steps = Math.max(2, Math.ceil(dist / 0.15));
  for (let i = 1; i < steps; i += 1) {
    const t = i / steps;
    const x = from.x + (to.x - from.x) * t;
    const y = from.y + (to.y - from.y) * t;
    if (ignore.some((item) => itemContains(item, x, y))) continue;
    if (pointBlocked(layout, x, y)) return false;
  }
  return true;
}

function walkGrid(layout, from, to, ignore = []) {
  if (lineClear(layout, from, to, ignore)) return [from, to];
  const step = 0.5;
  const cols = Math.max(2, Math.round(layout.width / step));
  const rows = Math.max(2, Math.round(layout.height / step));
  const key = (c, r) => `${c}:${r}`;
  const toCell = (p) => ({
    c: Math.max(0, Math.min(cols - 1, Math.round(p.x / step))),
    r: Math.max(0, Math.min(rows - 1, Math.round(p.y / step))),
  });
  const toPoint = (c, r) => ({ x: c * step, y: r * step });
  const start = toCell(from);
  const goal = toCell(to);
  const open = [start];
  const prev = new Map([[key(start.c, start.r), null]]);
  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  while (open.length) {
    const cur = open.shift();
    if (cur.c === goal.c && cur.r === goal.r) break;
    for (const [dc, dr] of dirs) {
      const nc = cur.c + dc;
      const nr = cur.r + dr;
      if (nc < 0 || nr < 0 || nc >= cols || nr >= rows) continue;
      const id = key(nc, nr);
      if (prev.has(id)) continue;
      const p = toPoint(nc, nr);
      const isGoal = nc === goal.c && nr === goal.r;
      if (!isGoal && pointBlocked(layout, p.x, p.y)) continue;
      prev.set(id, cur);
      open.push({ c: nc, r: nr });
    }
  }
  if (!prev.has(key(goal.c, goal.r))) return [from, to];
  const cells = [];
  let cur = goal;
  while (cur) {
    cells.push(cur);
    cur = prev.get(key(cur.c, cur.r));
  }
  cells.reverse();
  const raw = [from, ...cells.map((cell) => toPoint(cell.c, cell.r)), to];
  const simplified = [raw[0]];
  for (let i = 1; i < raw.length - 1; i += 1) {
    const a = simplified[simplified.length - 1];
    const b = raw[i];
    const c = raw[i + 1];
    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const bcx = c.x - b.x;
    const bcy = c.y - b.y;
    if (Math.abs(abx * bcy - aby * bcx) > 0.001 || abx * bcx + aby * bcy < 0) simplified.push(b);
  }
  simplified.push(raw[raw.length - 1]);
  return simplified;
}

/** Маршрут по свободному полу: от стола упаковки к стеллажам искомых ячеек. */
export function pickRoute(layout, hits = [], racks = []) {
  if (!layout || !hits.length) return [];
  const rackKeys = [];
  for (const hit of hits) {
    if (hit.rackKey && !rackKeys.includes(hit.rackKey)) rackKeys.push(hit.rackKey);
  }
  const table = packingTable(layout);
  const door = (layout.items || []).find((it) => it.kind === 'door');
  const start = table
    ? tableStandPoint(layout, table)
    : nearestFree(
        layout,
        door ? { x: door.x + door.w / 2, y: door.y + door.h + 0.7 } : { x: 1.2, y: 1.2 }
      );
  const racksByKey = new Map((racks || []).map((rack) => [rack.key, rack]));
  const points = [start];
  let from = start;
  for (const rackKey of rackKeys) {
    const rackItem = (layout.items || []).find((it) => it.kind === 'rack' && it.rackKey === rackKey);
    if (!rackItem) continue;
    const hit = hits.find((row) => row.rackKey === rackKey) || null;
    const stand = rackStandPoint(rackItem, racksByKey.get(rackKey), hit) || rackArrivalPoint(rackItem, from);
    const ignore = [table, rackItem].filter(Boolean);
    const segment = walkGrid(layout, from, stand, ignore);
    points.push(...segment.slice(1));
    from = stand;
  }
  return points.length > 1 ? points : [];
}

/** Если план ещё не нарисован, расставляем стеллажи рядами только для просмотра. */
export function viewLayout(layout, racks, floorId = null) {
  const width = Number(layout?.width) || 40;
  const height = Number(layout?.height) || 24;
  const cellMm = Number(layout?.cellMm) || 500;
  const allItems = Array.isArray(layout?.items) ? layout.items : [];
  const items = floorId
    ? allItems.filter((it) => String(it.floorId || '1') === String(floorId))
    : allItems;
  const placed = new Set(allItems.filter((it) => it.kind === 'rack' && it.rackKey).map((it) => it.rackKey));
  const missing = (racks || []).filter((r) => !placed.has(r.key));
  if (!missing.length) return { width, height, cellMm, items, floors: layout?.floors, autoPlaced: false };

  const next = [...items];
  let x = 1;
  let y = items.reduce((m, it) => Math.max(m, it.y + it.h), 0);
  y = y > 0 ? Math.ceil(y) + 2 : 1;
  let maxH = height;
  missing
    .slice()
    .sort((a, b) => compareText(a.key, b.key))
    .forEach((rack, i) => {
      const cols = Math.max(...rack.shelves.map((s) => s.cells.length), 1);
      const w = Math.min(10, Math.max(2, cols));
      if (x + w > width - 1) {
        x = 1;
        y += 3;
      }
      next.push({
        id: `auto-${rack.key || i}`,
        kind: 'rack',
        x,
        y,
        w,
        h: 1,
        rot: 0,
        label: '',
        rackKey: rack.key,
        floorId: floorId || '1',
      });
      x += w + 1;
      maxH = Math.max(maxH, Math.ceil(y + 3));
    });
  return { width, height: Math.min(300, maxH), cellMm, items: next, floors: layout?.floors, autoPlaced: true };
}

export function collectBounds(layout, racksByKey) {
  const pts = [];
  const pushBox = (item, z0, z1) => {
    for (const c of footprintCorners(item)) {
      pts.push(project(c.x, c.y, z0));
      pts.push(project(c.x, c.y, z1));
    }
  };
  if (Array.isArray(layout.floorCorners) && layout.floorCorners.length) {
    for (const c of layout.floorCorners) {
      pts.push(project(c.x, c.y, 0));
      pts.push(project(c.x, c.y, 0.05));
    }
  } else {
    pushBox({ x: 0, y: 0, w: layout.width, h: layout.height, rot: 0 }, 0, 0.05);
  }
  for (const item of layout.items) {
    const rack = item.kind === 'rack' ? racksByKey.get(item.rackKey) : null;
    const z0 = item.kind === 'rack' || item.kind === 'shelf' ? itemBaseHeight(item, layout.cellMm) : 0;
    const z1 =
      item.kind === 'rack'
        ? z0 + rackHeight(rack, item, layout.cellMm)
        : item.kind === 'wall' && isNearCameraWall(item, layout)
          ? Math.min(itemDrawHeight(item, rack, layout.cellMm), WALL_CUTAWAY_MM / (Number(layout.cellMm) || 500))
          : itemDrawHeight(item, rack, layout.cellMm);
    pushBox(item, z0, z1);
    if (item.kind === 'rack') {
      const dir = rackFrontDir(item);
      for (const c of footprintCorners(item)) {
        pts.push(project(c.x + dir.x * 0.85, c.y + dir.y * 0.85, z0));
        pts.push(project(c.x + dir.x * 0.85, c.y + dir.y * 0.85, z1));
      }
    }
    if (item.kind === 'table') {
      const front = tableFrontMid(item);
      const dir = rackFrontDir(item);
      pts.push(project(front.x + dir.x * 0.7, front.y + dir.y * 0.7, 0));
      pts.push({ x: project(front.x, front.y, 0).x, y: project(front.x, front.y, 0).y + 24 });
    }
  }
  if (!pts.length) return { minX: 0, minY: 0, maxX: 100, maxY: 80 };
  return pts.reduce(
    (b, p) => ({
      minX: Math.min(b.minX, p.x),
      minY: Math.min(b.minY, p.y),
      maxX: Math.max(b.maxX, p.x),
      maxY: Math.max(b.maxY, p.y),
    }),
    { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }
  );
}
