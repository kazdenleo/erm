/**
 * План склада сверху: редактор элементов на сетке и просмотр с тепловой картой по стеллажам.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '../../components/common/Button/Button';
import { addressStorageApi, addressStorageError } from '../../services/addressStorage.api';
import { ProductPicker } from './ProductPicker';
import { HeatControls } from './HeatLegend';
import { useHeatmap } from './useHeatmap';
import { colorForHeat, compareText, groupRacks, rackHeat } from './addressStorageUtils';
import { WarehouseIsoView } from './WarehouseIsoView';
import { LayoutItemGlyph } from './layoutGlyphs';
import { PLAN } from './planTheme';
import { hitTargets, normRackFront, viewLayout } from './warehouseIso';
import {
  DEFAULT_FLOORS,
  STORAGE_KIND_LABELS,
  ZONE_TYPE_LABELS,
  itemFloorId,
  normalizeFloors,
} from './warehouseStructure';
import {
  applyItemPatch,
  cellMmOf,
  cellsToMm,
  clampItemToLayout,
  clampMoveDelta,
  findFreePlacement,
  fitLayoutItems,
  canStack,
  hasElevation,
  hasHeight,
  itemFitsLayout,
  itemFootprintBounds,
  layoutHasCollision,
  liftItemOntoSupports,
  liftStackedItems,
  normalizeLayout,
  placementBlocked,
  supportTopUnderItem,
  rescaleItems,
  snapMoveDelta,
  withItemMm,
} from './layoutUnits';

const KINDS = {
  rack: { label: 'Стеллаж', w: 4, h: 1 },
  zone: { label: 'Зона', w: 8, h: 6 },
  wall: { label: 'Стена', w: 6, h: 0.5 },
  door: { label: 'Ворота / дверь', w: 2, h: 0.5 },
  table: { label: 'Стол упаковки', w: 3, h: 2 },
  desk: { label: 'Стол', w: 2, h: 1.2 },
  shelf: { label: 'Полка', w: 4, h: 1 },
  aisle: { label: 'Проход', w: 8, h: 1.5 },
  column: { label: 'Колонна', w: 0.6, h: 0.6 },
  stairs: { label: 'Лестница', w: 2, h: 3 },
  label: { label: 'Подпись', w: 4, h: 1 },
};

const round2 = (v) => Math.round(v * 100) / 100;
const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const normAngle = (v) => ((Math.round(Number(v) || 0) % 360) + 360) % 360;
const LAYOUT_GUTTER = 36;

const RACK_FRONT_SIDES = [
  { value: 270, label: 'Верх' },
  { value: 0, label: 'Право' },
  { value: 90, label: 'Низ' },
  { value: 180, label: 'Лево' },
];

/** Оранжевая кромка и стрелка: куда выезжают полки. Координаты в осях самого стеллажа. */
function RackFrontMark({ x, y, w, h, front }) {
  const thick = Math.max(3.2, Math.min(w, h) * 0.16);
  const inset = 3;
  const arrow = Math.max(6, Math.min(11, Math.min(w, h) * 0.28));
  let line;
  let tip;
  if (front === 0) {
    line = { x1: x + w, y1: y + inset, x2: x + w, y2: y + h - inset };
    const my = y + h / 2;
    tip = `${x + w + 1},${my - arrow * 0.45} ${x + w + arrow},${my} ${x + w + 1},${my + arrow * 0.45}`;
  } else if (front === 90) {
    line = { x1: x + inset, y1: y + h, x2: x + w - inset, y2: y + h };
    const mx = x + w / 2;
    tip = `${mx - arrow * 0.45},${y + h + 1} ${mx},${y + h + arrow} ${mx + arrow * 0.45},${y + h + 1}`;
  } else if (front === 180) {
    line = { x1: x, y1: y + inset, x2: x, y2: y + h - inset };
    const my = y + h / 2;
    tip = `${x - 1},${my - arrow * 0.45} ${x - arrow},${my} ${x - 1},${my + arrow * 0.45}`;
  } else {
    line = { x1: x + inset, y1: y, x2: x + w - inset, y2: y };
    const mx = x + w / 2;
    tip = `${mx - arrow * 0.45},${y - 1} ${mx},${y - arrow} ${mx + arrow * 0.45},${y - 1}`;
  }
  return (
    <g className="address-layout__front">
      <line {...line} stroke="#e8590c" strokeWidth={thick} strokeLinecap="butt" />
      <polygon points={tip} fill="#e8590c" />
    </g>
  );
}
let idSeq = 0;
const newId = () => `i${Date.now().toString(36)}${(idSeq += 1)}`;

const RESIZE_HANDLES = [
  { id: 'nw', x: 0, y: 0, cursor: 'nwse-resize' },
  { id: 'n', x: 0.5, y: 0, cursor: 'ns-resize' },
  { id: 'ne', x: 1, y: 0, cursor: 'nesw-resize' },
  { id: 'e', x: 1, y: 0.5, cursor: 'ew-resize' },
  { id: 'se', x: 1, y: 1, cursor: 'nwse-resize' },
  { id: 's', x: 0.5, y: 1, cursor: 'ns-resize' },
  { id: 'sw', x: 0, y: 1, cursor: 'nesw-resize' },
  { id: 'w', x: 0, y: 0.5, cursor: 'ew-resize' },
];

function snapAngle(deg, step = 15) {
  return normAngle(Math.round(deg / step) * step);
}

function resizeMinCells(kind, cellMm) {
  const minMm = kind === 'rack' ? 100 : 50;
  return minMm / (Number(cellMm) || 500);
}

function snapResizeCells(cells, cellMm) {
  const mm = Number(cellMm) || 500;
  return (Math.round((cells * mm) / 50) * 50) / mm;
}

/** Размер за ручку: противоположная сторона остаётся на месте, в том числе у повёрнутого элемента. */
function resizeByHandle(orig, handle, dx, dy, layout) {
  const cellMm = Number(layout?.cellMm) || 500;
  const minCells = resizeMinCells(orig.kind, cellMm);
  const rad = ((orig.rot || 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const ldx = dx * cos + dy * sin;
  const ldy = -dx * sin + dy * cos;
  let left = 0;
  let right = orig.w;
  let top = 0;
  let bottom = orig.h;
  if (handle.includes('w')) left += ldx;
  if (handle.includes('e')) right += ldx;
  if (handle.includes('n')) top += ldy;
  if (handle.includes('s')) bottom += ldy;
  const nextW = right - left;
  const nextH = bottom - top;
  let w = handle.includes('w') || handle.includes('e')
    ? clamp(snapResizeCells(Math.max(minCells, nextW), cellMm), minCells, layout.width)
    : orig.w;
  let h = handle.includes('n') || handle.includes('s')
    ? clamp(snapResizeCells(Math.max(minCells, nextH), cellMm), minCells, layout.height)
    : orig.h;
  if (handle.includes('w')) left = right - w;
  else right = left + w;
  if (handle.includes('n')) top = bottom - h;
  else bottom = top + h;
  const shiftX = (left + right) / 2 - orig.w / 2;
  const shiftY = (top + bottom) / 2 - orig.h / 2;
  const cx = orig.x + orig.w / 2 + shiftX * cos - shiftY * sin;
  const cy = orig.y + orig.h / 2 + shiftX * sin + shiftY * cos;
  return {
    w,
    h,
    x: round2(cx - w / 2),
    y: round2(cy - h / 2),
  };
}

function itemStyle(kind) {
  switch (kind) {
    case 'zone':
      return { fill: 'rgba(116, 143, 252, 0.12)', stroke: '#748ffc', dash: '5 4' };
    case 'aisle':
      return { fill: 'rgba(31, 170, 110, 0.12)', stroke: '#1faa6e', dash: '6 4' };
    case 'column':
      return { fill: '#adb5bd', stroke: '#495057' };
    case 'stairs':
      return { fill: '#e9ecef', stroke: '#495057' };
    case 'wall':
      return { fill: PLAN.wall, stroke: PLAN.wall };
    case 'door':
      return { fill: PLAN.doorFill, stroke: PLAN.door };
    case 'table':
    case 'desk':
      return { fill: PLAN.tableFill, stroke: PLAN.table };
    case 'shelf':
      return { fill: PLAN.shelfFill, stroke: PLAN.shelf };
    case 'label':
      return { fill: 'transparent', stroke: 'transparent' };
    default:
      return { fill: PLAN.surface, stroke: PLAN.line };
  }
}

export function LayoutTab({ warehouseId, settings, locations, setParam }) {
  const [layout, setLayout] = useState(null);
  const [saved, setSaved] = useState(null);
  const [mode, setMode] = useState('view');
  const [cell, setCell] = useState(24);
  const [selectedIds, setSelectedIds] = useState([]);
  const [marquee, setMarquee] = useState(null);
  const [metric, setMetric] = useState('fill');
  const [days, setDays] = useState(30);
  const [highlight, setHighlight] = useState(null);
  const [openRackKey, setOpenRackKey] = useState(null);
  const [viewKind, setViewKind] = useState('iso');
  const [floorId, setFloorId] = useState('1');
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);
  const svgRef = useRef(null);
  const dragRef = useRef(null);

  const { statsById } = useHeatmap(warehouseId, days, locations.length);
  const racks = useMemo(
    () => groupRacks(locations, settings.separator, settings.levels),
    [locations, settings.separator, settings.levels]
  );
  const rackByKey = useMemo(() => new Map(racks.map((r) => [r.key, r])), [racks]);

  useEffect(() => {
    let cancelled = false;
    setLayout(null);
    addressStorageApi
      .getLayout(warehouseId)
      .then((l) => {
        if (cancelled) return;
        const next = liftStackedItems(fitLayoutItems(normalizeLayout(l)));
        setLayout(next);
        setSaved(JSON.stringify(next));
        setFloorId(normalizeFloors(next.floors)[0].id);
        setMode(next.items.length ? 'view' : 'edit');
      })
      .catch((e) => !cancelled && setMessage({ ok: false, text: addressStorageError(e).message }));
    return () => {
      cancelled = true;
    };
  }, [warehouseId]);

  const dirty = layout && saved !== JSON.stringify(layout);
  const items = useMemo(() => layout?.items || [], [layout?.items]);
  const floors = useMemo(() => normalizeFloors(layout?.floors || DEFAULT_FLOORS), [layout?.floors]);
  const floorItems = useMemo(
    () => items.filter((it) => itemFloorId(it, floors) === floorId),
    [items, floors, floorId]
  );
  const selectedOnFloor = floorItems.filter((i) => selectedIds.includes(i.id));
  const selected = selectedOnFloor.length === 1 ? selectedOnFloor[0] : null;
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;
  const floorItemsRef = useRef(floorItems);
  floorItemsRef.current = floorItems;
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const updateItem = useCallback((id, patch) => {
    setLayout((l) => {
      const cellMm = cellMmOf(l);
      const floorsNow = normalizeFloors(l.floors);
      const items = l.items.map((it) => {
        if (it.id !== id) return it;
        const nextPatch = { ...patch };
        if (it.lockPos) {
          const resizing =
            nextPatch.w != null ||
            nextPatch.h != null ||
            nextPatch.widthMm != null ||
            nextPatch.depthMm != null;
          if (!resizing) {
            delete nextPatch.x;
            delete nextPatch.y;
            delete nextPatch.xMm;
            delete nextPatch.yMm;
          }
          delete nextPatch.rot;
        }
        if (it.lockSize) {
          delete nextPatch.w;
          delete nextPatch.h;
          delete nextPatch.widthMm;
          delete nextPatch.depthMm;
          delete nextPatch.heightMm;
        }
        const patched = clampItemToLayout(applyItemPatch(it, nextPatch, cellMm), l);
        const itemsForLift = l.items.map((row) => (row.id === id ? patched : row));
        const next = canStack(patched.kind) ? liftItemOntoSupports(patched, itemsForLift, floorsNow) : patched;
        if (!itemFitsLayout(next, l)) return it;
        if (placementBlocked(next, itemsForLift, floorsNow, it)) return it;
        return next;
      });
      return liftStackedItems({ ...l, items, floors: floorsNow });
    });
  }, []);

  const moveItemsBy = useCallback((ids, dx, dy, origs = null) => {
    if (!ids?.length || (!dx && !dy)) return;
    setLayout((l) => {
      const idSet = new Set(ids);
      const origById = origs ? new Map(origs.map((it) => [it.id, it])) : null;
      const moving = l.items.filter((it) => idSet.has(it.id) && !it.lockPos);
      if (!moving.length) return l;
      let useDx = dx;
      let useDy = dy;
      for (const it of moving) {
        const base = origById?.get(it.id) || it;
        const b = itemFootprintBounds(base);
        useDx = Math.min(useDx, (Number(l.width) || 40) - b.maxX);
        useDx = Math.max(useDx, -b.minX);
        useDy = Math.min(useDy, (Number(l.height) || 24) - b.maxY);
        useDy = Math.max(useDy, -b.minY);
      }
      useDx = round2(useDx);
      useDy = round2(useDy);
      if (!useDx && !useDy && !origById) return l;
      const floorsNow = normalizeFloors(l.floors);
      const sourceItems = origById
        ? l.items.map((it) => {
            const base = origById.get(it.id);
            return base ? { ...it, x: base.x, y: base.y } : it;
          })
        : l.items;
      const clamped = clampMoveDelta(sourceItems, ids, useDx, useDy, l, floorsNow, origs);
      useDx = clamped.dx;
      useDy = clamped.dy;
      if (!useDx && !useDy) return origById ? { ...l, items: sourceItems } : l;
      const nextItems = l.items.map((it) => {
        if (!idSet.has(it.id) || it.lockPos) return it;
        const base = origById?.get(it.id) || it;
        return { ...it, x: round2(base.x + useDx), y: round2(base.y + useDy) };
      });
      return {
        ...l,
        items: liftStackedItems({ items: nextItems, floors: floorsNow }, idSet).items,
      };
    });
  }, []);

  const rackShipMax = useMemo(() => {
    let max = 0;
    for (const r of racks) {
      const s = r.locations.reduce((acc, l) => acc + (statsById.get(l.id)?.shipped ?? 0), 0);
      if (s > max) max = s;
    }
    return max;
  }, [racks, statsById]);

  const hits = useMemo(
    () => hitTargets(locations, highlight?.id, settings.separator, settings.levels),
    [highlight, locations, settings.separator, settings.levels]
  );
  const hitRacks = useMemo(() => new Set(hits.map((h) => h.rackKey)), [hits]);
  const openRack = openRackKey ? rackByKey.get(openRackKey) || null : null;

  useEffect(() => {
    if (!highlight) return;
    const first = hits.find((h) => h.rackKey)?.rackKey;
    if (first) setOpenRackKey(first);
    const hitFloor = hits.find((h) => h.floor)?.floor;
    if (hitFloor) {
      const match = floors.find((f) => f.id === hitFloor || f.label === hitFloor || f.label.startsWith(hitFloor));
      if (match) setFloorId(match.id);
    }
  }, [highlight, hits, floors]);
  const isoLayout = useMemo(() => viewLayout(layout, racks, floorId), [layout, racks, floorId]);

  const placedKeys = useMemo(() => new Set(items.filter((i) => i.kind === 'rack').map((i) => i.rackKey)), [items]);
  const unplacedRacks = racks.filter((r) => !placedKeys.has(r.key));

  const toCells = (evt) => {
    const rect = svgRef.current.getBoundingClientRect();
    return {
      x: (evt.clientX - rect.left - LAYOUT_GUTTER) / cell,
      y: (evt.clientY - rect.top - LAYOUT_GUTTER) / cell,
    };
  };

  useEffect(() => {
    const move = (evt) => {
      const d = dragRef.current;
      if (!d) return;
      const p = toCells(evt);
      const dx = p.x - d.start.x;
      const dy = p.y - d.start.y;
      if (d.type === 'marquee') {
        d.cur = p;
        setMarquee({ x0: d.start.x, y0: d.start.y, x1: p.x, y1: p.y });
      } else if (d.type === 'move') {
        const moving = (d.origs || []).map((orig) => {
          const item = floorItemsRef.current.find((row) => row.id === orig.id) || orig;
          return { ...item, x: orig.x, y: orig.y };
        });
        const movingIds = new Set(d.ids);
        const others = floorItemsRef.current.filter((row) => !movingIds.has(row.id));
        const snapped = snapMoveDelta(moving, others, layoutRef.current, dx, dy);
        moveItemsBy(d.ids, snapped.dx, snapped.dy, d.origs);
      } else if (d.type === 'rotate') {
        const ang = (Math.atan2(p.y - d.cy, p.x - d.cx) * 180) / Math.PI;
        const next = d.orig.rot + (ang - d.startAng);
        updateItem(d.id, { rot: evt.shiftKey ? normAngle(next) : snapAngle(next) });
      } else if (d.type === 'resize') {
        updateItem(d.id, resizeByHandle(d.orig, d.handle, dx, dy, layout));
      }
    };
    const up = () => {
      const d = dragRef.current;
      if (d?.type === 'marquee') {
        const x0 = Math.min(d.start.x, d.cur?.x ?? d.start.x);
        const y0 = Math.min(d.start.y, d.cur?.y ?? d.start.y);
        const x1 = Math.max(d.start.x, d.cur?.x ?? d.start.x);
        const y1 = Math.max(d.start.y, d.cur?.y ?? d.start.y);
        const dragged = Math.hypot(x1 - x0, y1 - y0) > 0.15;
        if (dragged) {
          const hitIds = floorItemsRef.current
            .filter((it) => {
              const b = itemFootprintBounds(it);
              return b.maxX >= x0 && b.minX <= x1 && b.maxY >= y0 && b.minY <= y1;
            })
            .map((it) => it.id);
          setSelectedIds(d.additive ? [...new Set([...d.origIds, ...hitIds])] : hitIds);
        } else if (!d.additive) {
          setSelectedIds([]);
        }
        setMarquee(null);
      }
      dragRef.current = null;
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- toCells зависит только от cell
  }, [cell, layout?.width, layout?.height, updateItem, moveItemsBy]);

  const rotateSelected = useCallback(() => {
    if (!selected || selected.lockPos) return;
    updateItem(selected.id, { rot: normAngle((selected.rot || 0) + 90) });
  }, [selected, updateItem]);

  const cycleFront = useCallback(() => {
    if (!selected || (selected.kind !== 'rack' && selected.kind !== 'table')) return;
    updateItem(selected.id, { front: (normRackFront(selected.front, selected) + 90) % 360 });
  }, [selected, updateItem]);

  useEffect(() => {
    if (mode !== 'edit' || !selectedIds.length) return undefined;
    const onKey = (e) => {
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target?.tagName)) return;
      const step = 0.5;
      const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
      if (e.key === 'Escape') {
        setSelectedIds([]);
      } else if (e.key === 'Delete') {
        const ids = new Set(selectedIds);
        setLayout((l) => ({ ...l, items: l.items.filter((it) => !ids.has(it.id)) }));
        setSelectedIds([]);
      } else if (['r', 'R', 'к', 'К'].includes(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        rotateSelected();
      } else if (
        selected &&
        ['f', 'F', 'а', 'А'].includes(e.key) &&
        (selected.kind === 'rack' || selected.kind === 'table') &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey
      ) {
        e.preventDefault();
        cycleFront();
      } else if (moves[e.key]) {
        e.preventDefault();
        const [dx, dy] = moves[e.key];
        moveItemsBy(selectedIds, dx, dy);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mode, selected, selectedIds, moveItemsBy, rotateSelected, cycleFront]);

  const addItem = (kind, extra = {}) => {
    const def = KINDS[kind];
    const cellMm = cellMmOf(layout);
    const occupiedBottom = floorItems.reduce((m, it) => Math.max(m, it.y + it.h), 0);
    const nextY = occupiedBottom > 0 ? round2(occupiedBottom + 0.5) : 1;
    const base = {
      id: newId(),
      kind,
      x: 1,
      y: clamp(nextY, 0, Math.max(0, layout.height - def.h)),
      w: def.w,
      h: def.h,
      rot: 0,
      label: kind === 'table' ? 'Упаковка' : kind === 'desk' ? 'Стол' : kind === 'aisle' ? 'Проход' : '',
      rackKey: '',
      floorId,
      storageKind: kind === 'rack' ? 'shelf' : undefined,
      zoneType: kind === 'zone' ? 'storage' : undefined,
      ...extra,
    };
    const floorsNow = normalizeFloors(layout.floors);
    let host = layout;
    let placed = findFreePlacement(withItemMm(base, cellMm), layout.items, layout);
    if (placementBlocked(placed, layout.items, floorsNow, null, false)) {
      host = { ...layout, height: Math.min(300, layout.height + Math.ceil(placed.h) + 2) };
      placed = findFreePlacement({ ...placed, x: 1, y: layout.height + 0.5 }, layout.items, host);
    }
    if (placementBlocked(placed, layout.items, floorsNow, null, false)) {
      setMessage({ ok: false, text: 'Нет свободного места: стеллажи, столы, колонны и стены не накладываются друг на друга' });
      return;
    }
    setLayout((l) => ({ ...l, height: Math.max(l.height, host.height), items: [...l.items, placed] }));
    setSelectedIds([placed.id]);
  };

  /** Расставить ещё не размещённые стеллажи рядами с проходами. */
  const autoPlace = () => {
    const sorted = [...unplacedRacks].sort((a, b) => compareText(a.key, b.key));
    const occupiedBottom = floorItems.reduce((m, it) => Math.max(m, it.y + it.h), 0);
    let x = 1;
    let y = occupiedBottom > 0 ? Math.ceil(occupiedBottom) + 2 : 1;
    const added = [];
    for (const r of sorted) {
      const cols = Math.max(...r.shelves.map((s) => s.cells.length), 1);
      const w = clamp(cols, 2, 10);
      if (x + w > layout.width - 1) {
        x = 1;
        y += 3;
      }
      const host = { ...layout, height: Math.min(300, Math.max(layout.height, Math.ceil(y + 2))) };
      const placed = findFreePlacement(
        withItemMm(
          { id: newId(), kind: 'rack', x, y, w, h: 1, label: '', rackKey: r.key, floorId, storageKind: 'shelf' },
          cellMmOf(layout),
          r
        ),
        [...layout.items, ...added],
        host
      );
      if (!placementBlocked(placed, [...layout.items, ...added], normalizeFloors(layout.floors), null, false)) {
        added.push(placed);
      }
      x += w + 1;
    }
    const needH = Math.max(layout.height, Math.ceil(y + 2));
    setLayout((l) => ({ ...l, height: Math.min(300, needH), items: [...l.items, ...added] }));
  };

  const save = async () => {
    const prepared = liftStackedItems(layout);
    if (layoutHasCollision(prepared.items, floors)) {
      setMessage({ ok: false, text: 'Стеллажи, столы, колонны и стены не должны накладываться друг на друга' });
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const r = liftStackedItems(fitLayoutItems(normalizeLayout(await addressStorageApi.saveLayout(warehouseId, prepared))));
      setLayout(r);
      setSaved(JSON.stringify(r));
      setMessage({ ok: true, text: 'План сохранён' });
    } catch (e) {
      setMessage({ ok: false, text: addressStorageError(e).message });
    } finally {
      setBusy(false);
    }
  };

  if (!layout) return <p className="text-muted">Загрузка плана…</p>;

  const W = layout.width * cell;
  const H = layout.height * cell;
  const svgW = W + LAYOUT_GUTTER * 2;
  const svgH = H + LAYOUT_GUTTER * 2;
  const edit = mode === 'edit';

  return (
    <div className="address-layout">
      <div className="address-toolbar">
        <div className="erp-filter-row" style={{ marginBottom: 0 }}>
          <button type="button" className={`erp-filter-btn${!edit ? ' erp-filter-btn--active' : ''}`} onClick={() => setMode('view')}>
            Просмотр
          </button>
          <button type="button" className={`erp-filter-btn${edit ? ' erp-filter-btn--active' : ''}`} onClick={() => setMode('edit')}>
            Редактор
          </button>
        </div>
        {floors.length > 1 || edit ? (
          <div className="erp-filter-row" style={{ marginBottom: 0 }}>
            {floors.map((floor) => (
              <button
                key={floor.id}
                type="button"
                className={`erp-filter-btn${floorId === floor.id ? ' erp-filter-btn--active' : ''}`}
                onClick={() => {
                  setFloorId(floor.id);
                  setSelectedIds([]);
                }}
              >
                {floor.label}
              </button>
            ))}
            {edit ? (
              <button
                type="button"
                className="erp-filter-btn"
                onClick={() => {
                  const nextNum = floors.reduce((m, f) => Math.max(m, Number(f.id) || 0), 0) + 1;
                  const nextId = String(nextNum);
                  const next = { id: nextId, label: `${nextNum} этаж`, elevationMm: (nextNum - 1) * 4000 };
                  setLayout((l) => ({ ...l, floors: [...normalizeFloors(l.floors), next] }));
                  setFloorId(nextId);
                }}
              >
                + этаж
              </button>
            ) : null}
          </div>
        ) : null}
        {!edit ? (
          <div className="erp-filter-row" style={{ marginBottom: 0 }}>
            <button
              type="button"
              className={`erp-filter-btn${viewKind === 'top' ? ' erp-filter-btn--active' : ''}`}
              onClick={() => setViewKind('top')}
            >
              Сверху
            </button>
            <button
              type="button"
              className={`erp-filter-btn${viewKind === 'iso' ? ' erp-filter-btn--active' : ''}`}
              onClick={() => setViewKind('iso')}
            >
              С ракурса
            </button>
          </div>
        ) : null}
        {!edit ? (
          <div className="address-toolbar__picker">
            <ProductPicker
              warehouseId={warehouseId}
              placeholder="Где лежит товар?"
              onPick={(p) => setHighlight({ id: p.id, sku: p.sku, name: p.name })}
            />
          </div>
        ) : null}
        {highlight && !edit ? (
          <span className="address-highlight-info">
            <strong>{highlight.sku}</strong>:{' '}
            {hits.length
              ? hits.map((h) => h.code).join(', ')
              : 'не размещён на этом складе'}
            <button type="button" className="btn btn-link btn-sm" onClick={() => setHighlight(null)}>
              сбросить
            </button>
          </span>
        ) : null}
        <div className="address-toolbar__spacer" />
        {edit || viewKind === 'top' ? (
          <label className="address-layout__zoom muted-hint">
            Масштаб
            <input type="range" min={12} max={40} value={cell} onChange={(e) => setCell(Number(e.target.value))} />
          </label>
        ) : null}
        {dirty ? (
          <>
            <Button size="small" onClick={save} disabled={busy}>
              {busy ? '…' : 'Сохранить план'}
            </Button>
            <Button size="small" variant="secondary" onClick={() => setLayout(JSON.parse(saved))} disabled={busy}>
              Отменить
            </Button>
          </>
        ) : null}
      </div>

      {!edit && viewKind === 'top' ? <HeatControls metric={metric} onMetric={setMetric} days={days} onDays={setDays} /> : null}

      {edit ? (
        <div className="address-toolbar address-toolbar--secondary">
          <span className="muted-hint">Добавить:</span>
          {Object.entries(KINDS).map(([k, v]) => (
            <button key={k} type="button" className="btn btn-sm btn-secondary" onClick={() => addItem(k)}>
              {v.label}
            </button>
          ))}
          {unplacedRacks.length ? (
            <button type="button" className="btn btn-sm btn-primary" onClick={autoPlace}>
              Расставить стеллажи ({unplacedRacks.length})
            </button>
          ) : null}
          <span className="muted-hint">
            Размер плана{' '}
            <input
              type="number"
              className="form-control form-control-sm address-layout__size"
              value={layout.width}
              min={5}
              max={300}
              onChange={(e) =>
                setLayout((l) => fitLayoutItems({ ...l, width: clamp(Number(e.target.value) || 5, 5, 300) }))
              }
            />
            ×
            <input
              type="number"
              className="form-control form-control-sm address-layout__size"
              value={layout.height}
              min={5}
              max={300}
              onChange={(e) =>
                setLayout((l) => fitLayoutItems({ ...l, height: clamp(Number(e.target.value) || 5, 5, 300) }))
              }
            />{' '}
            клеток
          </span>
          {edit ? (
            <label className="muted-hint address-layout__scale">
              Этаж
              <input
                className="form-control form-control-sm address-layout__size"
                value={floors.find((f) => f.id === floorId)?.label || ''}
                maxLength={32}
                onChange={(e) =>
                  setLayout((l) => ({
                    ...l,
                    floors: normalizeFloors(l.floors).map((f) => (f.id === floorId ? { ...f, label: e.target.value } : f)),
                  }))
                }
              />
            </label>
          ) : null}
          <label className="muted-hint address-layout__scale">
            Клетка, мм
            <input
              type="number"
              className="form-control form-control-sm address-layout__size"
              min={50}
              max={5000}
              step={50}
              value={cellMmOf(layout)}
              onChange={(e) => setLayout((l) => rescaleItems(l, Number(e.target.value) || 500))}
            />
          </label>
        </div>
      ) : null}

      {message ? (
        <div className={`alert py-2 ${message.ok ? 'alert-success' : 'alert-danger'}`} role="status">
          {message.text}
        </div>
      ) : null}

      {!items.length && !edit && viewKind === 'top' ? (
        <div className="address-empty">
          <p>План склада ещё не нарисован.</p>
          <Button onClick={() => setMode('edit')}>Открыть редактор</Button>
        </div>
      ) : !edit && viewKind === 'iso' ? (
        <div className="address-layout__body">
          <div className="address-layout__canvas address-layout__canvas--iso">
            {racks.length || items.length ? (
              <WarehouseIsoView
                layout={isoLayout}
                racks={racks}
                hits={hits}
                openRackKeys={openRackKey ? [openRackKey] : []}
                onRackClick={(rackKey) => setOpenRackKey((cur) => (cur === rackKey ? null : rackKey))}
                onBackgroundClick={() => setOpenRackKey(null)}
              />
            ) : (
              <div className="address-empty">
                <p>Сначала создайте ячейки — тогда стеллажи появятся на виде.</p>
              </div>
            )}
          </div>
          <div className="address-iso-side">
            {highlight ? (
              <aside className="address-iso-card">
                <div className="address-iso-card__sku">{highlight.sku}</div>
                <div className="address-iso-card__name">{highlight.name}</div>
                {hits.length ? (
                  hits.map((h) => (
                    <div key={h.locationId} className="address-iso-card__cell">
                      <strong>{h.code}</strong>
                      <span>
                        стеллаж {h.rackKey || '—'}
                        {h.shelf ? ` · полка ${h.shelf}` : ''}
                      </span>
                    </div>
                  ))
                ) : (
                  <p className="muted-hint">На этом складе ячейки нет.</p>
                )}
              </aside>
            ) : null}
            {openRack ? (
              <aside className="address-iso-card address-iso-card--rack">
                <div className="address-iso-card__head">
                  <strong>Стеллаж {openRack.key}</strong>
                  <button type="button" className="btn btn-link btn-sm" onClick={() => setOpenRackKey(null)} aria-label="Закрыть">
                    ✕
                  </button>
                </div>
                <div className="address-iso-card__shelves">
                  {openRack.shelves.map((shelf) => (
                    <div key={shelf.shelf} className="address-iso-card__shelf">
                      {shelf.shelf ? <span className="address-iso-card__shelf-label">{shelf.shelf}</span> : null}
                      <div className="address-iso-card__cells">
                        {shelf.cells.map((loc) => (
                          <span
                            key={loc.id}
                            className={`address-iso-card__slot${hits.some((h) => h.locationId === loc.id) ? ' address-iso-card__slot--hit' : ''}`}
                          >
                            {loc.code}
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  onClick={() => setParam({ tab: 'racks', rack: openRack.key })}
                >
                  Ячейки стеллажа
                </button>
              </aside>
            ) : !highlight ? (
              <aside className="address-iso-card">
                <p className="muted-hint">Нажмите на стеллаж — полки выедут вперёд. Найдите товар, чтобы подсветить ячейку.</p>
              </aside>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="address-layout__body">
          <div className="address-layout__canvas">
            <svg
              ref={svgRef}
              width={svgW}
              height={svgH}
              className={`address-layout__svg${edit ? ' address-layout__svg--edit' : ''}`}
              onPointerDown={(e) => {
                if (e.target === svgRef.current || e.target.dataset?.bg) {
                  if (!edit) {
                    setOpenRackKey(null);
                    return;
                  }
                  const additive = e.shiftKey || e.ctrlKey || e.metaKey;
                  const start = toCells(e);
                  dragRef.current = {
                    type: 'marquee',
                    start,
                    cur: start,
                    additive,
                    origIds: selectedIdsRef.current,
                  };
                  setMarquee({ x0: start.x, y0: start.y, x1: start.x, y1: start.y });
                }
              }}
            >
              <defs>
                <pattern id="address-grid" width={cell} height={cell} patternUnits="userSpaceOnUse" patternTransform={`translate(${LAYOUT_GUTTER} ${LAYOUT_GUTTER})`}>
                  <path d={`M ${cell} 0 L 0 0 0 ${cell}`} fill="none" stroke="#e9ecef" strokeWidth="1" />
                </pattern>
              </defs>
              <rect data-bg="1" width={svgW} height={svgH} fill="#fcfcfd" />
              <g transform={`translate(${LAYOUT_GUTTER} ${LAYOUT_GUTTER})`}>
              <rect data-bg="1" width={W} height={H} fill={edit ? 'url(#address-grid)' : '#fcfcfd'} />
              {[...floorItems]
                .sort((a, b) => {
                  const layer = (it) =>
                    it.kind === 'zone' || it.kind === 'aisle' ? 0 : it.kind === 'wall' ? 1 : it.kind === 'shelf' ? 3 : 2;
                  const layerDiff = layer(a) - layer(b);
                  if (layerDiff) return layerDiff;
                  return (Number(a.elevationMm) || 0) - (Number(b.elevationMm) || 0);
                })
                .map((it) => {
                  const st = itemStyle(it.kind);
                  const rack = it.kind === 'rack' ? rackByKey.get(it.rackKey) : null;
                  let fill = st.fill;
                  if (it.kind === 'rack' && !edit && rack) {
                    fill = metric === 'type' ? '#f1f3f5' : colorForHeat(metric, rackHeat(metric, rack.locations, statsById, rackShipMax));
                  }
                  const hit = it.kind === 'rack' && hitRacks.has(it.rackKey);
                  const missing = it.kind === 'rack' && it.rackKey && !rack;
                  const isSel = edit && selectedIds.includes(it.id);
                  const showHandles = isSel && selectedIds.length === 1;
                  const text =
                    it.label ||
                    (it.kind === 'rack'
                      ? it.rackKey || 'Стеллаж ?'
                      : it.kind === 'door'
                        ? 'Дверь'
                        : it.kind === 'table'
                          ? 'Стол'
                          : it.kind === 'desk'
                            ? 'Стол'
                          : it.kind === 'shelf'
                            ? 'Полка'
                            : it.kind === 'aisle'
                              ? 'Проход'
                              : it.kind === 'column'
                                ? 'Колонна'
                                : it.kind === 'stairs'
                                  ? 'Лестница'
                                  : '');
                  const cellMm = cellMmOf(layout);
                  const wCells = Number(it.widthMm) > 0 ? Number(it.widthMm) / cellMm : it.w;
                  const hCells = Number(it.depthMm) > 0 ? Number(it.depthMm) / cellMm : it.h;
                  const x = it.x * cell;
                  const y = it.y * cell;
                  const w = wCells * cell;
                  const h = hCells * cell;
                  const rot = normAngle(it.rot);
                  const cx = x + w / 2;
                  const cy = y + h / 2;
                  // Надпись вдоль длинной стороны; поворачивается вместе с элементом.
                  const vertical = it.kind !== 'zone' && it.kind !== 'aisle' && h > w * 1.3;
                  const textAngle = vertical ? -90 : 0;
                  const [tw, th] = vertical ? [h, w] : [w, h];
                  const fontSize = Math.max(9, Math.min(14, Math.min(th * 0.6, (tw / Math.max(1, text.length)) * 1.6)));
                  return (
                    <g
                      key={it.id}
                      className={`address-layout__item address-layout__item--${it.kind}${hit ? ' address-layout__item--hit' : ''}${
                        openRackKey && it.rackKey === openRackKey ? ' address-layout__item--open' : ''
                      }${it.lockPos ? ' address-layout__item--lock-pos' : ''}`}
                      onPointerDown={(e) => {
                        if (!edit) return;
                        e.stopPropagation();
                        const additive = e.shiftKey || e.ctrlKey || e.metaKey;
                        let nextIds;
                        if (additive) {
                          nextIds = selectedIds.includes(it.id)
                            ? selectedIds.filter((id) => id !== it.id)
                            : [...selectedIds, it.id];
                        } else if (selectedIds.includes(it.id) && selectedIds.length > 1) {
                          nextIds = selectedIds;
                        } else {
                          nextIds = [it.id];
                        }
                        setSelectedIds(nextIds);
                        if (it.lockPos || !nextIds.includes(it.id)) return;
                        const moveIds = nextIds.filter((id) => {
                          const item = floorItems.find((row) => row.id === id);
                          return item && !item.lockPos;
                        });
                        dragRef.current = {
                          type: 'move',
                          ids: moveIds,
                          start: toCells(e),
                          origs: floorItems
                            .filter((row) => moveIds.includes(row.id))
                            .map((row) => ({ id: row.id, x: row.x, y: row.y, w: row.w, h: row.h, rot: row.rot })),
                        };
                      }}
                      onClick={() => {
                        if (!edit && it.kind === 'rack' && rack) setOpenRackKey((cur) => (cur === rack.key ? null : rack.key));
                      }}
                    >
                      <title>
                        {it.kind === 'rack'
                          ? `${text}${rack ? ` · ${rack.locations.length} яч.` : missing ? ' · нет ячеек с таким стеллажом' : ''}`
                          : `${KINDS[it.kind]?.label || ''}${canStack(it.kind) && Number(it.elevationMm) > 0 ? ` · ${it.elevationMm} мм от пола` : ''}`}
                      </title>
                      <g transform={rot ? `rotate(${rot} ${cx} ${cy})` : undefined}>
                      <rect
                        x={x}
                        y={y}
                        width={w}
                        height={h}
                        rx={it.kind === 'zone' || it.kind === 'aisle' ? 6 : 2}
                        fill={fill}
                        stroke={hit ? PLAN.hit : missing ? '#fa5252' : isSel ? '#1c7ed6' : st.stroke}
                        strokeWidth={hit || isSel ? 3 : 1}
                        strokeDasharray={missing ? '4 3' : canStack(it.kind) && Number(it.elevationMm) > 0 ? '5 3' : st.dash}
                      />
                      <LayoutItemGlyph
                        kind={it.kind}
                        x={x}
                        y={y}
                        w={w}
                        h={h}
                        rack={rack}
                      />
                      {edit && (it.kind === 'rack' || it.kind === 'table') ? (
                        <RackFrontMark x={x} y={y} w={w} h={h} front={normRackFront(it.front, it)} />
                      ) : null}
                      {text ? (
                        <text
                          x={it.kind === 'zone' ? x + 6 : cx}
                          y={it.kind === 'zone' ? y + 14 : cy}
                          fontSize={it.kind === 'zone' ? 12 : fontSize}
                          textAnchor={it.kind === 'zone' ? 'start' : 'middle'}
                          dominantBaseline={it.kind === 'zone' ? 'auto' : 'central'}
                          transform={it.kind !== 'zone' && textAngle ? `rotate(${textAngle} ${cx} ${cy})` : undefined}
                          className="address-layout__text"
                          fill={it.kind === 'wall' ? '#fff' : '#212529'}
                        >
                          {text}
                        </text>
                      ) : null}
                      {it.lockPos || it.lockSize ? (
                        <g className="address-layout__lock" transform={`translate(${x + 4} ${y + 4})`}>
                          <rect width="12" height="10" rx="2" fill="#1faa6e" />
                          <path d="M3.2 5.2 V4.1 a2.8 2.8 0 0 1 5.6 0 V5.2" fill="none" stroke="#fff" strokeWidth="1.2" />
                        </g>
                      ) : null}
                      {showHandles && !it.lockSize
                        ? RESIZE_HANDLES.map((handle) => (
                            <rect
                              key={handle.id}
                              x={x + w * handle.x - 5}
                              y={y + h * handle.y - 5}
                              width={10}
                              height={10}
                              fill="#1c7ed6"
                              className="address-layout__handle"
                              style={{ cursor: handle.cursor }}
                              onPointerDown={(e) => {
                                e.stopPropagation();
                                dragRef.current = {
                                  type: 'resize',
                                  id: it.id,
                                  handle: handle.id,
                                  start: toCells(e),
                                  orig: { ...it, rot },
                                };
                              }}
                            />
                          ))
                        : null}
                      {showHandles && !it.lockPos ? (
                        <g className="address-layout__rotate">
                          <line x1={cx} y1={y} x2={cx} y2={y - 18} stroke="#1faa6e" strokeWidth="1.4" />
                          <circle
                            cx={cx}
                            cy={y - 22}
                            r="8"
                            fill="#1faa6e"
                            className="address-layout__handle address-layout__handle--rotate"
                            onPointerDown={(e) => {
                              e.stopPropagation();
                              const start = toCells(e);
                              dragRef.current = {
                                type: 'rotate',
                                id: it.id,
                                start,
                                orig: { ...it, rot },
                                cx: it.x + it.w / 2,
                                cy: it.y + it.h / 2,
                                startAng: (Math.atan2(start.y - (it.y + it.h / 2), start.x - (it.x + it.w / 2)) * 180) / Math.PI,
                              };
                            }}
                          />
                        </g>
                      ) : null}
                      </g>
                    </g>
                  );
                })}
              {marquee ? (
                <rect
                  x={Math.min(marquee.x0, marquee.x1) * cell}
                  y={Math.min(marquee.y0, marquee.y1) * cell}
                  width={Math.abs(marquee.x1 - marquee.x0) * cell}
                  height={Math.abs(marquee.y1 - marquee.y0) * cell}
                  fill="rgba(28, 126, 214, 0.12)"
                  stroke="#1c7ed6"
                  strokeDasharray="4 3"
                  pointerEvents="none"
                />
              ) : null}
              </g>
            </svg>
          </div>

          {!edit && openRack ? (
            <aside className="address-iso-card address-iso-card--rack">
              <div className="address-iso-card__head">
                <strong>Стеллаж {openRack.key}</strong>
                <button type="button" className="btn btn-link btn-sm" onClick={() => setOpenRackKey(null)} aria-label="Закрыть">
                  ✕
                </button>
              </div>
              <div className="address-iso-card__shelves">
                {openRack.shelves.map((shelf) => (
                  <div key={shelf.shelf} className="address-iso-card__shelf">
                    {shelf.shelf ? <span className="address-iso-card__shelf-label">{shelf.shelf}</span> : null}
                    <div className="address-iso-card__cells">
                      {shelf.cells.map((loc) => (
                        <span
                          key={loc.id}
                          className={`address-iso-card__slot${hits.some((h) => h.locationId === loc.id) ? ' address-iso-card__slot--hit' : ''}`}
                        >
                          {loc.code}
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                onClick={() => setParam({ tab: 'racks', rack: openRack.key })}
              >
                Ячейки стеллажа
              </button>
            </aside>
          ) : null}

          {edit && !selectedIds.length ? (
            <aside className="address-cell-panel">
              <p className="muted-hint">
                Клик выбирает один элемент. Ctrl или Shift и клик добавляют ещё. Рамкой по пустому месту можно выбрать
                несколько сразу.
              </p>
            </aside>
          ) : null}

          {edit && selectedIds.length > 1 ? (
            <aside className="address-cell-panel">
              <div className="address-cell-panel__head">
                <strong>Выбрано: {selectedIds.length}</strong>
                <button type="button" className="btn btn-link btn-sm" onClick={() => setSelectedIds([])} aria-label="Закрыть">
                  ✕
                </button>
              </div>
              <p className="muted-hint">
                Перетаскивайте выбранные элементы вместе. Ctrl или Shift и клик меняют набор. Delete — удалить выбранные.
              </p>
              <div className="address-cell-panel__actions">
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  onClick={() => {
                    const ids = new Set(selectedIds);
                    setLayout((l) => ({ ...l, items: l.items.filter((it) => !ids.has(it.id)) }));
                    setSelectedIds([]);
                  }}
                >
                  Удалить
                </button>
              </div>
            </aside>
          ) : null}
          {edit && selected ? (
            <aside className="address-cell-panel">
              <div className="address-cell-panel__head">
                <strong>{KINDS[selected.kind]?.label}</strong>
                <button type="button" className="btn btn-link btn-sm" onClick={() => setSelectedIds([])} aria-label="Закрыть">
                  ✕
                </button>
              </div>
              <div className="address-generate">
                <label className="address-generate__row">
                  <span>Тип</span>
                  <select
                    className="form-select form-select-sm"
                    value={selected.kind}
                    onChange={(e) => updateItem(selected.id, { kind: e.target.value })}
                  >
                    {Object.entries(KINDS).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v.label}
                      </option>
                    ))}
                  </select>
                </label>
                {selected.kind === 'rack' ? (
                  <label className="address-generate__row">
                    <span>Стеллаж</span>
                    <select
                      className="form-select form-select-sm"
                      value={selected.rackKey}
                      onChange={(e) => updateItem(selected.id, { rackKey: e.target.value })}
                    >
                      <option value="">— не выбран —</option>
                      {racks.map((r) => (
                        <option key={r.key} value={r.key}>
                          {r.key || 'Ячейки'} ({r.locations.length} яч.){placedKeys.has(r.key) && r.key !== selected.rackKey ? ' · уже на плане' : ''}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                {selected.kind === 'rack' ? (
                  <label className="address-generate__row">
                    <span>Хранение</span>
                    <select
                      className="form-select form-select-sm"
                      value={selected.storageKind || 'shelf'}
                      onChange={(e) => updateItem(selected.id, { storageKind: e.target.value })}
                    >
                      {Object.entries(STORAGE_KIND_LABELS).map(([k, v]) => (
                        <option key={k} value={k}>
                          {v}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                {selected.kind === 'zone' ? (
                  <label className="address-generate__row">
                    <span>Назначение</span>
                    <select
                      className="form-select form-select-sm"
                      value={selected.zoneType || 'storage'}
                      onChange={(e) => updateItem(selected.id, { zoneType: e.target.value })}
                    >
                      {Object.entries(ZONE_TYPE_LABELS).map(([k, v]) => (
                        <option key={k} value={k}>
                          {v}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                {floors.length > 1 ? (
                  <label className="address-generate__row">
                    <span>Этаж</span>
                    <select
                      className="form-select form-select-sm"
                      value={itemFloorId(selected, floors)}
                      onChange={(e) => updateItem(selected.id, { floorId: e.target.value })}
                    >
                      {floors.map((floor) => (
                        <option key={floor.id} value={floor.id}>
                          {floor.label}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                {selected.kind === 'rack' || selected.kind === 'table' ? (
                  <label className="address-generate__row">
                    <span>Перед</span>
                    <select
                      className="form-select form-select-sm"
                      value={normRackFront(selected.front, selected)}
                      onChange={(e) => updateItem(selected.id, { front: Number(e.target.value) })}
                    >
                      {RACK_FRONT_SIDES.map((side) => (
                        <option key={side.value} value={side.value}>
                          {side.label}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                <label className="address-generate__row">
                  <span>Положение</span>
                  <label className="address-layout__lock-toggle">
                    <input
                      type="checkbox"
                      checked={selected.lockPos === true}
                      onChange={(e) => updateItem(selected.id, { lockPos: e.target.checked })}
                    />
                    Закрепить
                  </label>
                </label>
                <label className="address-generate__row">
                  <span>Размер</span>
                  <label className="address-layout__lock-toggle">
                    <input
                      type="checkbox"
                      checked={selected.lockSize === true}
                      onChange={(e) => updateItem(selected.id, { lockSize: e.target.checked })}
                    />
                    Закрепить
                  </label>
                </label>
                <label className="address-generate__row">
                  <span>Угол, °</span>
                  <span className="address-moves__field">
                    <input
                      type="number"
                      step={15}
                      min={0}
                      max={359}
                      className="form-control form-control-sm"
                      value={normAngle(selected.rot)}
                      disabled={selected.lockPos === true}
                      onChange={(e) => updateItem(selected.id, { rot: normAngle(e.target.value) })}
                    />
                    <button
                      type="button"
                      className="btn btn-sm btn-secondary"
                      title="Повернуть на 90° (клавиша R)"
                      disabled={selected.lockPos === true}
                      onClick={rotateSelected}
                    >
                      ⟳ 90°
                    </button>
                  </span>
                </label>
                <label className="address-generate__row">
                  <span>Подпись</span>
                  <input
                    className="form-control form-control-sm"
                    value={selected.label}
                    maxLength={64}
                    placeholder={selected.kind === 'rack' ? 'по умолчанию — код стеллажа' : ''}
                    onChange={(e) => updateItem(selected.id, { label: e.target.value })}
                  />
                </label>
                {[
                  ['xMm', 'X, мм', cellsToMm(selected.x, cellMmOf(layout))],
                  ['yMm', 'Y, мм', cellsToMm(selected.y, cellMmOf(layout))],
                  ['widthMm', 'Ширина, мм', selected.widthMm],
                  ['depthMm', 'Длина, мм', selected.depthMm],
                  ...(hasHeight(selected.kind)
                    ? [['heightMm', 'Высота, мм', selected.heightMm]]
                    : []),
                  ...(hasElevation(selected.kind) ? [['elevationMm', 'От пола, мм', selected.elevationMm ?? 0]] : []),
                ].map(([key, label, value]) => (
                  <label key={key} className="address-generate__row">
                    <span>{label}</span>
                    <input
                      type="number"
                      step={10}
                      min={key === 'xMm' || key === 'yMm' || key === 'elevationMm' ? 0 : 50}
                      className="form-control form-control-sm"
                      value={value ?? ''}
                      disabled={
                        ((key === 'xMm' || key === 'yMm') && selected.lockPos) ||
                        ((key === 'widthMm' || key === 'depthMm' || key === 'heightMm') && selected.lockSize)
                      }
                      onChange={(e) => updateItem(selected.id, { [key]: Number(e.target.value) || 0 })}
                    />
                  </label>
                ))}
                {canStack(selected.kind) ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-secondary"
                    onClick={() => {
                      const top = supportTopUnderItem(selected, floorItems, floors);
                      const floorTop = floorItems
                        .filter((it) => canStack(it.kind) && it.id !== selected.id)
                        .reduce((m, it) => Math.max(m, (Number(it.elevationMm) || 0) + (Number(it.heightMm) || (it.kind === 'shelf' ? 40 : 2000))), 0);
                      updateItem(selected.id, { elevationMm: top || floorTop || 2000 });
                    }}
                  >
                    Поставить над стеллажом или полкой
                  </button>
                ) : null}
              </div>
              <p className="muted-hint">
                Перетаскивайте мышью, синие ручки меняют размер, зелёная ручка сверху поворачивает. Shift — свободный
                угол, без Shift шаг 15°. Ctrl или Shift и клик добавляют элемент к выбору, рамкой по пустому месту можно
                выбрать несколько. Стеллажи, столы, колонны и стены не накладываются друг на друга на одном уровне. Закрепите
                положение или размер, чтобы элемент не сдвинулся при правке соседних.
                Стрелки — сдвиг, R — повернуть на 90°, F — сменить перед стеллажа или стола, Delete — удалить. Оранжевая
                кромка — перед: у стеллажа туда выезжают полки, у стола там стоит человек и оттуда начинается маршрут.
                {canStack(selected.kind)
                  ? ' Стеллаж можно поставить над стеллажами, полку — над полками и стеллажами: перетащите объект на опору, он поднимется на её высоту.'
                  : ''}
              </p>
              <div className="address-cell-panel__actions">
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  onClick={() =>
                    addItem(selected.kind, {
                      ...selected,
                      id: newId(),
                      x: selected.x + 1,
                      y: selected.y + 1,
                      rackKey: '',
                      lockPos: false,
                      lockSize: false,
                    })
                  }
                >
                  Дублировать
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  onClick={() => {
                    setLayout((l) => ({ ...l, items: l.items.filter((it) => it.id !== selected.id) }));
                    setSelectedIds([]);
                  }}
                >
                  Удалить
                </button>
              </div>
            </aside>
          ) : null}
        </div>
      )}
      {!edit && viewKind === 'iso' && isoLayout.autoPlaced ? (
        <p className="muted-hint mt-2">
          План ещё не нарисован, поэтому стеллажи расставлены рядами. В редакторе можно разложить их как на складе.
        </p>
      ) : null}
      {!edit && (items.length || viewKind === 'iso') ? (
        <p className="muted-hint mt-2">Нажмите на стеллаж — он откроется, полки выедут вперёд.</p>
      ) : null}
    </div>
  );
}
