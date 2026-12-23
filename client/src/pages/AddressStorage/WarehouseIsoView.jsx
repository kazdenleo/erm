/**
 * Склад с одного фиксированного ракурса. Камеру не крутят:
 * подсвечивается стеллаж, полка и ячейка выбранного товара.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  aisleViewAngleDeg,
  collectBounds,
  footprintCorners,
  isNearCameraWall,
  itemNearDepth,
  localCorners,
  pickRoute,
  pointsAttr,
  project,
  rackFrontDir,
  rackHeight,
  rackStandPoint,
  tableFrontMid,
  tableStandPoint,
  rotateLayoutItem,
  rotatePlanPoint,
  shelfBand,
  shelvesBottomUp,
  viewLayout,
  WALL_CUTAWAY_MM,
} from './warehouseIso';
import { shelfKeysEqual } from './addressStorageUtils';
import { footprintsOverlap, itemBaseHeight, itemDrawHeight } from './layoutUnits';
import { ISO_MARK, ISO_TONE, PLAN } from './planTheme';

function easeOutCubic(t) {
  return 1 - (1 - t) ** 3;
}

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2;
}

const ROUTE_TRAVEL_MS = 2600;
const VIEW_TURN_DELAY_MS = 900;
const VIEW_TURN_MS = 1200;

function useViewTurn(targetAngle, replayKey) {
  const needsTurn = Math.abs(Number(targetAngle) || 0) > 0.5;
  const [angle, setAngle] = useState(0);
  const [done, setDone] = useState(!needsTurn);

  useEffect(() => {
    const reduce = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    if (!needsTurn || reduce) {
      setAngle(Number(targetAngle) || 0);
      setDone(true);
      return undefined;
    }
    setAngle(0);
    setDone(false);
    let raf = 0;
    const timer = window.setTimeout(() => {
      const start = performance.now();
      const tick = (now) => {
        const t = Math.min(1, (now - start) / VIEW_TURN_MS);
        setAngle((Number(targetAngle) || 0) * easeInOutCubic(t));
        if (t < 1) {
          raf = requestAnimationFrame(tick);
          return;
        }
        setAngle(Number(targetAngle) || 0);
        setDone(true);
      };
      raf = requestAnimationFrame(tick);
    }, VIEW_TURN_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      cancelAnimationFrame(raf);
    };
  }, [targetAngle, replayKey, needsTurn]);

  return { angle, done };
}

function useRouteArrival(routeKey, enabled) {
  const [arrived, setArrived] = useState(!enabled);

  useEffect(() => {
    if (!enabled) {
      setArrived(false);
      return undefined;
    }
    const reduce = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    if (reduce) {
      setArrived(true);
      return undefined;
    }
    setArrived(false);
    const timer = window.setTimeout(() => setArrived(true), ROUTE_TRAVEL_MS);
    return () => window.clearTimeout(timer);
  }, [routeKey, enabled]);

  return arrived;
}

function useRackOpenProgress(open, replayKey = '') {
  const [progress, setProgress] = useState(0);
  const progressRef = useRef(progress);
  progressRef.current = progress;

  useEffect(() => {
    const reduce = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    if (reduce) {
      setProgress(open ? 1 : 0);
      return undefined;
    }
    if (open) {
      setProgress(0);
      progressRef.current = 0;
    }
    const from = open ? 0 : progressRef.current;
    const to = open ? 1 : 0;
    if (!open && Math.abs(from - to) < 0.001) return undefined;
    const duration = open ? 300 : 240;
    const hold = open ? 90 : 0;
    let raf = 0;
    const timer = window.setTimeout(() => {
      const start = performance.now();
      const tick = (now) => {
        const t = Math.min(1, (now - start) / duration);
        setProgress(from + (to - from) * easeOutCubic(t));
        if (t < 1) raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    }, hold);
    return () => {
      window.clearTimeout(timer);
      cancelAnimationFrame(raf);
    };
  }, [open, replayKey]);

  return progress;
}

function shiftPoint(p, dir, amount) {
  return { x: p.x + dir.x * amount, y: p.y + dir.y * amount };
}

function cornersAabb(corners) {
  const xs = corners.map((c) => c.x);
  const ys = corners.map((c) => c.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

function aabbOverlap(a, b) {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

function rackOpenMotion(item, items) {
  const dir = rackFrontDir(item);
  const corners = footprintCorners(item);
  const others = items.filter((other) => other.id !== item.id && other.kind !== 'zone' && other.kind !== 'label');
  let space = 1.15;
  for (let step = 0.15; step <= 1.15; step += 0.15) {
    const moved = cornersAabb(corners.map((c) => shiftPoint(c, dir, step)));
    if (others.some((other) => aabbOverlap(moved, cornersAabb(footprintCorners(other))))) {
      space = Math.max(0.22, step - 0.18);
      break;
    }
  }
  return { dir, space };
}

function boundsFromPoints(pts) {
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

function lerpBounds(a, b, t) {
  return {
    minX: a.minX + (b.minX - a.minX) * t,
    minY: a.minY + (b.minY - a.minY) * t,
    maxX: a.maxX + (b.maxX - a.maxX) * t,
    maxY: a.maxY + (b.maxY - a.maxY) * t,
  };
}

function focusRackBounds(items, racksByKey, cellMm) {
  const pts = [];
  for (const item of items) {
    const rack = racksByKey.get(item.rackKey) || null;
    const z0 = itemBaseHeight(item, cellMm);
    const height = z0 + rackHeight(rack, item, cellMm);
    const corners = footprintCorners(item);
    const cx = corners.reduce((s, c) => s + c.x, 0) / corners.length;
    const cy = corners.reduce((s, c) => s + c.y, 0) / corners.length;
    for (const c of corners) {
      const dx = c.x - cx;
      const dy = c.y - cy;
      const len = Math.hypot(dx, dy) || 1;
      const ex = c.x + (dx / len) * 2.4;
      const ey = c.y + (dy / len) * 2.4;
      pts.push(project(ex, ey, z0), project(ex, ey, height + 0.2));
    }
  }
  return boundsFromPoints(pts);
}

function shade(kind, hit) {
  if (hit) return ISO_TONE.hit;
  if (kind === 'wall') return ISO_TONE.dark;
  if (kind === 'door') return ISO_TONE.door;
  if (kind === 'table' || kind === 'desk' || kind === 'shelf') return ISO_TONE.table;
  if (kind === 'column' || kind === 'stairs') return ISO_TONE.mid;
  return ISO_TONE.light;
}

function faceVisible(a, b) {
  const mx = (a.x + b.x) / 2;
  const my = (a.y + b.y) / 2;
  const nx = b.y - a.y;
  const ny = a.x - b.x;
  // Камера смотрит со стороны больших x+y: оставляем грани, которые смотрят туда же.
  return nx + ny > 0.0001 || (Math.abs(nx + ny) <= 0.0001 && mx + my > 0);
}

const RACK_POST = 0.12;
const RACK_POST_GAP = 0.1;
const RACK_CELL_SLIDE = 0.4;

function floorAnchor(point) {
  if (!point) return null;
  return { ...project(point.x, point.y, 0), plan: point };
}

function screenHull(item, height, z0 = 0) {
  const corners = footprintCorners(item);
  const pts = [
    ...corners.map((c) => project(c.x, c.y, z0)),
    ...corners.map((c) => project(c.x, c.y, height)),
  ].sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i -= 1) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function pointInPoly(pt, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i, i += 1) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;
    const hit = yi > pt.y !== yj > pt.y && pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi) + xi;
    if (hit) inside = !inside;
  }
  return inside;
}

function segmentHitsPoly(a, b, poly) {
  for (let i = 0; i <= 16; i += 1) {
    const t = i / 16;
    if (pointInPoly({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }, poly)) return true;
  }
  return false;
}

function extrudeFaces(item, z0, z1) {
  const corners = footprintCorners(item);
  const faces = [];
  for (let i = 0; i < 4; i += 1) {
    const a = corners[i];
    const b = corners[(i + 1) % 4];
    if (!faceVisible(a, b)) continue;
    faces.push({
      a,
      b,
      points: [project(a.x, a.y, z0), project(b.x, b.y, z0), project(b.x, b.y, z1), project(a.x, a.y, z1)],
    });
  }
  const top = corners.map((c) => project(c.x, c.y, z1));
  return { faces, top, corners };
}

function lerp(a, b, t) {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

function IsoFaceLabel({ quad, text, fill = '#0c1210' }) {
  if (!text || !quad?.length) return null;
  const [bl, br, tr, tl] = quad;
  let ux = br.x - bl.x;
  let uy = br.y - bl.y;
  const ulen = Math.hypot(ux, uy) || 1;
  ux /= ulen;
  uy /= ulen;
  if (ux < 0) {
    ux = -ux;
    uy = -uy;
  }
  let vx = tl.x - bl.x;
  let vy = tl.y - bl.y;
  const vlen = Math.hypot(vx, vy) || 1;
  vx /= vlen;
  vy /= vlen;
  const cx = (bl.x + br.x + tr.x + tl.x) / 4;
  const cy = (bl.y + br.y + tr.y + tl.y) / 4;
  const size = Math.max(9, Math.min(18, ulen * 0.46, vlen * 0.62));
  return (
    <g transform={`matrix(${ux.toFixed(4)} ${uy.toFixed(4)} ${(-vx).toFixed(4)} ${(-vy).toFixed(4)} ${cx.toFixed(1)} ${cy.toFixed(1)})`}>
      <text
        x="0"
        y="0"
        textAnchor="middle"
        dominantBaseline="central"
        fontSize={size}
        fontWeight="700"
        fill={fill}
        className="address-iso__cell"
      >
        {text}
      </text>
    </g>
  );
}

function faceQuad(a, b, z0, z1) {
  return [project(a.x, a.y, z0), project(b.x, b.y, z0), project(b.x, b.y, z1), project(a.x, a.y, z1)];
}

function IsoBox({ item, z, z0 = 0, kind, hit, label, onClick }) {
  const colors = shade(kind, hit);
  const { faces, top } = extrudeFaces(item, z0, z);
  const cx = top.reduce((s, p) => s + p.x, 0) / top.length;
  const cy = top.reduce((s, p) => s + p.y, 0) / top.length;
  return (
    <g className={`address-iso__item${hit ? ' address-iso__item--hit' : ''}`} onClick={onClick} style={{ cursor: onClick ? 'pointer' : 'default' }}>
      {faces.map((face, i) => (
        <polygon
          key={i}
          points={pointsAttr(face.points)}
          fill={i === 0 ? colors.left : colors.right}
          stroke={colors.stroke}
          strokeWidth={hit ? 1.4 : 1}
        />
      ))}
      <polygon points={pointsAttr(top)} fill={colors.top} stroke={colors.stroke} strokeWidth={hit ? 1.4 : 1} />
      {label ? (
        <text x={cx} y={cy} textAnchor="middle" dominantBaseline="central" className="address-iso__label">
          {label}
        </text>
      ) : null}
    </g>
  );
}

function extrudeCorners(corners, z0, z1) {
  const faces = [];
  for (let i = 0; i < 4; i += 1) {
    const a = corners[i];
    const b = corners[(i + 1) % 4];
    if (!faceVisible(a, b)) continue;
    faces.push([project(a.x, a.y, z0), project(b.x, b.y, z0), project(b.x, b.y, z1), project(a.x, a.y, z1)]);
  }
  return { faces, top: corners.map((c) => project(c.x, c.y, z1)) };
}

function IsoPrism({ corners, z0, z1, fillTop, fillLeft, fillRight, stroke }) {
  const { faces, top } = extrudeCorners(corners, z0, z1);
  return (
    <g>
      {faces.map((pts, i) => (
        <polygon key={i} points={pointsAttr(pts)} fill={i === 0 ? fillLeft : fillRight} stroke={stroke} strokeWidth="0.8" />
      ))}
      <polygon points={pointsAttr(top)} fill={fillTop} stroke={stroke} strokeWidth="0.9" />
    </g>
  );
}

function IsoShadow({ item }) {
  const corners = footprintCorners(item).map((c) => project(c.x + 0.1, c.y + 0.14, 0));
  return <polygon points={pointsAttr(corners)} fill="rgba(33, 37, 41, 0.1)" />;
}

function IsoTable({ item, cellMm, plain = false }) {
  const w = item.w;
  const h = item.h;
  const leg = Math.min(0.16, w * 0.1, h * 0.12);
  const inset = Math.min(0.2, w * 0.12, h * 0.14);
  const topZ1 = Math.max(0.5, (Number(item.heightMm) || 750) / (Number(cellMm) || 500));
  const topZ0 = Math.max(0.35, topZ1 - 0.12);
  const shelfZ0 = Math.max(0.12, topZ1 * 0.32);
  const shelfZ1 = shelfZ0 + 0.06;
  const legs = [
    [inset, inset],
    [w - inset - leg, inset],
    [inset, h - inset - leg],
    [w - inset - leg, h - inset - leg],
  ].sort((a, b) => a[0] + a[1] - (b[0] + b[1]));
  const boxes = [
    { u: w * 0.12, v: h * 0.18, w: w * 0.28, h: h * 0.34, z: 0.28, top: '#f4d6a8', left: '#e0b57a', right: '#c99655' },
    { u: w * 0.46, v: h * 0.22, w: w * 0.22, h: h * 0.28, z: 0.2, top: '#f8e2c0', left: '#e6c08a', right: '#d0a56a' },
    { u: w * 0.62, v: h * 0.52, w: w * 0.2, h: h * 0.24, z: 0.16, top: '#efe0c4', left: '#d7c09a', right: '#c2a67c' },
  ];
  const tone = ISO_TONE.table;
  const wood = ISO_TONE.wood;
  const frontMid = tableFrontMid(item);
  const frontDir = rackFrontDir(item);
  const labelPos = {
    x: project(frontMid.x + frontDir.x * 0.85, frontMid.y + frontDir.y * 0.85, 0).x,
    y: project(frontMid.x + frontDir.x * 0.85, frontMid.y + frontDir.y * 0.85, 0).y + 16,
  };
  const tape = localCorners(item, w * 0.38, h * 0.58, w * 0.38 + Math.min(0.28, w * 0.16), h * 0.58 + Math.min(0.22, h * 0.16));
  const plainCenter = footprintCorners(item).reduce(
    (sum, corner) => ({ x: sum.x + corner.x / 4, y: sum.y + corner.y / 4 }),
    { x: 0, y: 0 }
  );
  const plainLabel = project(plainCenter.x, plainCenter.y, topZ1);

  return (
    <g className="address-iso__item address-iso__item--table">
      <title>{item.label || (plain ? 'Стол' : 'Стол упаковки')}</title>
      {legs.map(([u, v], i) => (
        <IsoPrism
          key={`leg-${i}`}
          corners={localCorners(item, u, v, u + leg, v + leg)}
          z0={0}
          z1={topZ0}
          fillTop={wood.top}
          fillLeft={wood.left}
          fillRight={wood.right}
          stroke={wood.stroke}
        />
      ))}
      <IsoPrism
        corners={localCorners(item, inset * 0.7, inset * 0.7, w - inset * 0.7, h - inset * 0.7)}
        z0={shelfZ0}
        z1={shelfZ1}
        fillTop={ISO_TONE.mid.top}
        fillLeft={ISO_TONE.mid.left}
        fillRight={ISO_TONE.mid.right}
        stroke={ISO_TONE.mid.stroke}
      />
      <IsoPrism
        corners={localCorners(item, 0, 0, w, h)}
        z0={topZ0}
        z1={topZ1}
        fillTop={tone.top}
        fillLeft={tone.left}
        fillRight={tone.right}
        stroke={tone.stroke}
      />
      {plain
        ? null
        : boxes.map((box, i) => (
            <IsoPrism
              key={`box-${i}`}
              corners={localCorners(item, box.u, box.v, box.u + box.w, box.v + box.h)}
              z0={topZ1}
              z1={topZ1 + box.z}
              fillTop={ISO_TONE.box.top}
              fillLeft={ISO_TONE.box.left}
              fillRight={ISO_TONE.box.right}
              stroke={ISO_TONE.box.stroke}
            />
          ))}
      {plain ? null : (
        <IsoPrism
          corners={tape}
          z0={topZ1}
          z1={topZ1 + 0.1}
          fillTop={ISO_MARK.soft}
          fillLeft={ISO_MARK.soft2}
          fillRight={ISO_MARK.line}
          stroke={ISO_MARK.muted}
        />
      )}
      <text
        x={plain ? plainLabel.x : labelPos.x}
        y={plain ? plainLabel.y : labelPos.y}
        textAnchor="middle"
        className="address-iso__label"
      >
        {item.label || (plain ? 'Стол' : 'Упаковка')}
      </text>
    </g>
  );
}

function facePoint(face, t, z) {
  const p = lerp(face.a, face.b, t);
  return project(p.x, p.y, z);
}

function IsoDoor({ item, cellMm }) {
  const z = Math.max(1.2, itemDrawHeight(item, null, cellMm));
  const w = item.w;
  const h = item.h;
  const alongW = w >= h;
  const jamb = Math.min(0.1, (alongW ? w : h) * 0.08, (alongW ? h : w) * 0.35);
  const posts = alongW
    ? [
        [0, 0, jamb, h],
        [w - jamb, 0, w, h],
      ]
    : [
        [0, 0, w, jamb],
        [0, h - jamb, w, h],
      ];
  const leaf = alongW ? [jamb + 0.02, h * 0.12, w - jamb - 0.02, h * 0.88] : [w * 0.12, jamb + 0.02, w * 0.88, h - jamb - 0.02];
  const handle = alongW
    ? [w - jamb - 0.18, h * 0.46, w - jamb - 0.08, h * 0.54]
    : [w * 0.46, h - jamb - 0.18, w * 0.54, h - jamb - 0.08];
  const leafCorners = localCorners(item, leaf[0], leaf[1], leaf[2], leaf[3]);
  const faces = [];
  for (let i = 0; i < 4; i += 1) {
    const a = leafCorners[i];
    const b = leafCorners[(i + 1) % 4];
    if (!faceVisible(a, b)) continue;
    faces.push({ a, b });
  }
  const label = item.label || 'Дверь';
  const top = footprintCorners(item).map((c) => project(c.x, c.y, z + 0.15));
  const cx = top.reduce((s, p) => s + p.x, 0) / top.length;
  const cy = top.reduce((s, p) => s + p.y, 0) / top.length;
  const tone = ISO_TONE.door;

  return (
    <g className="address-iso__item address-iso__item--door">
      <title>{label}</title>
      <IsoShadow item={item} />
      {posts.map(([u0, v0, u1, v1], i) => (
        <IsoPrism
          key={`jamb-${i}`}
          corners={localCorners(item, u0, v0, u1, v1)}
          z0={0}
          z1={z}
          fillTop={ISO_TONE.mid.top}
          fillLeft={ISO_TONE.mid.left}
          fillRight={ISO_TONE.mid.right}
          stroke={ISO_TONE.mid.stroke}
        />
      ))}
      <IsoPrism
        corners={localCorners(item, 0, 0, w, h)}
        z0={z - 0.12}
        z1={z}
        fillTop={ISO_TONE.light.top}
        fillLeft={ISO_TONE.light.left}
        fillRight={ISO_TONE.light.right}
        stroke={ISO_TONE.light.stroke}
      />
      <IsoPrism
        corners={localCorners(item, leaf[0], leaf[1], leaf[2], leaf[3])}
        z0={0.04}
        z1={z - 0.14}
        fillTop={ISO_MARK.card}
        fillLeft={ISO_MARK.soft}
        fillRight={ISO_MARK.line}
        stroke={ISO_MARK.muted}
      />
      {faces.map((face, faceIndex) => (
        <g key={`reveal-${faceIndex}`}>
          <polygon
            points={pointsAttr([
              facePoint(face, 0.16, z * 0.16),
              facePoint(face, 0.84, z * 0.16),
              facePoint(face, 0.84, z * 0.48),
              facePoint(face, 0.16, z * 0.48),
            ])}
            fill="rgba(243, 247, 245, 0.7)"
            stroke="#d7e3dc"
            strokeWidth="0.7"
          />
          <polygon
            points={pointsAttr([
              facePoint(face, 0.16, z * 0.54),
              facePoint(face, 0.84, z * 0.54),
              facePoint(face, 0.84, z * 0.86),
              facePoint(face, 0.16, z * 0.86),
            ])}
            fill="rgba(243, 247, 245, 0.45)"
            stroke="#d7e3dc"
            strokeWidth="0.7"
          />
        </g>
      ))}
      <IsoPrism
        corners={localCorners(item, handle[0], handle[1], handle[2], handle[3])}
        z0={z * 0.48}
        z1={z * 0.52}
        fillTop={ISO_TONE.wood.top}
        fillLeft={ISO_TONE.wood.left}
        fillRight={ISO_TONE.wood.right}
        stroke={ISO_TONE.wood.stroke}
      />
      <text x={cx} y={cy - 6} textAnchor="middle" className="address-iso__label">
        {label}
      </text>
    </g>
  );
}

function IsoWall({ item, cellMm, cutaway = false }) {
  const full = itemDrawHeight(item, null, cellMm);
  const z = cutaway ? Math.min(full, WALL_CUTAWAY_MM / (Number(cellMm) || 500)) : full;
  const colors = shade('wall', false);
  const { faces, top } = extrudeFaces(item, 0, z);
  const cx = top.reduce((s, p) => s + p.x, 0) / top.length;
  const cy = top.reduce((s, p) => s + p.y, 0) / top.length;
  return (
    <g className="address-iso__item address-iso__item--wall">
      <title>{item.label || 'Стена'}</title>
      {faces.map((face, faceIndex) => (
        <polygon
          key={faceIndex}
          points={pointsAttr(face.points)}
          fill={faceIndex === 0 ? colors.left : colors.right}
          stroke={colors.stroke}
          strokeWidth="1"
        />
      ))}
      <polygon points={pointsAttr(top)} fill={colors.top} stroke={colors.stroke} strokeWidth="1" />
      <IsoPrism
        corners={localCorners(item, 0, 0, item.w, item.h)}
        z0={z}
        z1={z + 0.05}
        fillTop="#adb5bd"
        fillLeft={ISO_TONE.dark.left}
        fillRight={ISO_TONE.dark.right}
        stroke={colors.stroke}
      />
      {item.label ? (
        <text x={cx} y={cy} textAnchor="middle" dominantBaseline="central" className="address-iso__label" fill="#fff">
          {item.label}
        </text>
      ) : null}
    </g>
  );
}

function IsoShelf({ item, cellMm }) {
  const z0 = itemBaseHeight(item, cellMm);
  const z1 = itemDrawHeight(item, null, cellMm);
  const w = item.w;
  const h = item.h;
  const bracket = Math.min(0.12, w * 0.08, h * 0.18);
  const elevated = z0 > 0.05;
  const supports = elevated
    ? [
        [w * 0.16, h * 0.15, w * 0.16 + bracket, h * 0.85],
        [w * 0.78, h * 0.15, w * 0.78 + bracket, h * 0.85],
      ]
    : [
        [0.06, 0.08, 0.06 + bracket, 0.08 + bracket],
        [w - 0.06 - bracket, 0.08, w - 0.06, 0.08 + bracket],
        [0.06, h - 0.08 - bracket, 0.06 + bracket, h - 0.08],
        [w - 0.06 - bracket, h - 0.08 - bracket, w - 0.06, h - 0.08],
      ];
  const top = footprintCorners(item).map((c) => project(c.x, c.y, z1));
  const cx = top.reduce((s, p) => s + p.x, 0) / top.length;
  const cy = top.reduce((s, p) => s + p.y, 0) / top.length;
  return (
    <g className="address-iso__item address-iso__item--shelf">
      <title>{item.label || 'Полка'}</title>
      {supports.map(([u0, v0, u1, v1], i) => (
        <IsoPrism
          key={`sup-${i}`}
          corners={localCorners(item, u0, v0, u1, v1)}
          z0={elevated ? Math.max(0, z0 - 0.28) : 0}
          z1={z0}
          fillTop={ISO_TONE.wood.top}
          fillLeft={ISO_TONE.wood.left}
          fillRight={ISO_TONE.wood.right}
          stroke={ISO_TONE.wood.stroke}
        />
      ))}
      <IsoPrism
        corners={localCorners(item, 0, 0, w, h)}
        z0={z0}
        z1={z1}
        fillTop={ISO_TONE.table.top}
        fillLeft={ISO_TONE.table.left}
        fillRight={ISO_TONE.table.right}
        stroke={ISO_TONE.table.stroke}
      />
      <text x={cx} y={cy} textAnchor="middle" dominantBaseline="central" className="address-iso__label">
        {item.label || 'Полка'}
      </text>
    </g>
  );
}

function IsoRack({ item, rack, hits, onClick, cellMm, open = false, slideDir = { x: 0, y: 1 }, slideMax = 0.7, cutaway = false, faded = false, ghost = false }) {
  const shelves = shelvesBottomUp(rack);
  const zBase = itemBaseHeight(item, cellMm);
  const rackH = cutaway ? 0.22 : rackHeight(rack, item, cellMm);
  const height = zBase + rackH;
  const progress = useRackOpenProgress(open, hits.map((h) => h.code).join(','));
  if (ghost) {
    const floor = footprintCorners(item).map((c) => project(c.x, c.y, 0.03));
    const cx = floor.reduce((s, p) => s + p.x, 0) / floor.length;
    const cy = floor.reduce((s, p) => s + p.y, 0) / floor.length;
    return (
      <g className="address-iso__item address-iso__item--rack" opacity="0.72">
        <polygon points={pointsAttr(floor)} fill="rgba(233, 236, 239, 0.92)" stroke="#868e96" strokeDasharray="4 3" />
        <text x={cx} y={cy} textAnchor="middle" dominantBaseline="central" className="address-iso__label">
          {item.label || item.rackKey || 'Стеллаж'}
        </text>
      </g>
    );
  }
  const rackHits = hits.filter((h) => h.rackKey === item.rackKey);
  const hit = rackHits.length > 0;
  const colors = shade('rack', false);
  const corners = footprintCorners(item);
  const top = corners.map((c) => project(c.x, c.y, height));
  const label = item.label || item.rackKey || 'Стеллаж';
  const cx = top.reduce((s, p) => s + p.x, 0) / top.length;
  const cy = top.reduce((s, p) => s + p.y, 0) / top.length;
  const drawnShelves = shelves.slice(0, 8);
  const rackCenter = {
    x: corners.reduce((s, c) => s + c.x, 0) / 4,
    y: corners.reduce((s, c) => s + c.y, 0) / 4,
  };
  const allFaces = [];
  for (let i = 0; i < 4; i += 1) {
    const a = corners[i];
    const b = corners[(i + 1) % 4];
    allFaces.push({
      a,
      b,
      visible: faceVisible(a, b),
      points: [project(a.x, a.y, zBase), project(b.x, b.y, zBase), project(b.x, b.y, height), project(a.x, a.y, height)],
    });
  }
  const faceOutward = (face) => {
    const faceMid = { x: (face.a.x + face.b.x) / 2, y: (face.a.y + face.b.y) / 2 };
    const faceLen = Math.hypot(faceMid.x - rackCenter.x, faceMid.y - rackCenter.y) || 1;
    return {
      x: (faceMid.x - rackCenter.x) / faceLen,
      y: (faceMid.y - rackCenter.y) / faceLen,
    };
  };
  const faces = allFaces
    .filter((face) => {
      if (face.visible) return true;
      const faceOut = faceOutward(face);
      return (hit || progress > 0.02) && faceOut.x * slideDir.x + faceOut.y * slideDir.y > 0.5;
    })
    .sort((a, b) => {
      const aFront = faceOutward(a).x * slideDir.x + faceOutward(a).y * slideDir.y > 0.5;
      const bFront = faceOutward(b).x * slideDir.x + faceOutward(b).y * slideDir.y > 0.5;
      if ((hit || progress > 0.02) && aFront !== bFront) return Number(aFront) - Number(bFront);
      return Number(a.visible) - Number(b.visible);
    });
  const pulledCells = [];

  return (
    <g
      className={`address-iso__item address-iso__item--rack${hit ? ' address-iso__item--hit' : ''}${
        progress > 0.02 ? ' address-iso__item--open' : ''
      }`}
      onClick={
        onClick
          ? (e) => {
              e.stopPropagation();
              onClick();
            }
          : undefined
      }
      style={{ cursor: onClick ? 'pointer' : 'default' }}
      opacity={faded ? 0.28 : 1}
    >
      <title>
        {[label, rack ? `${rack.locations.length} яч.` : '', rackHits.length ? rackHits.map((h) => h.code).join(', ') : '']
          .filter(Boolean)
          .join(' · ')}
      </title>
      <IsoShadow item={item} />
      {faces.map((face, faceIndex) => {
        const faceOut = faceOutward(face);
        const opens = faceOut.x * slideDir.x + faceOut.y * slideDir.y > 0.5;
        const outward = opens ? slideDir : faceOut;
        const cavityA = shiftPoint(face.a, outward, -0.08);
        const cavityB = shiftPoint(face.b, outward, -0.08);
        return (
          <g key={faceIndex}>
            <polygon
              points={pointsAttr(face.points)}
              fill={faceIndex === 0 ? colors.left : colors.right}
              stroke={colors.stroke}
              strokeWidth={1}
            />
            {opens && progress > 0.02 ? (
              <polygon
                points={pointsAttr([
                  project(cavityA.x, cavityA.y, zBase + 0.06),
                  project(cavityB.x, cavityB.y, zBase + 0.06),
                  project(cavityB.x, cavityB.y, height - 0.06),
                  project(cavityA.x, cavityA.y, height - 0.06),
                ])}
                fill={faceIndex === 0 ? ISO_MARK.bg : ISO_MARK.line}
                stroke={ISO_MARK.line}
                strokeWidth="0.6"
                opacity={0.55 * progress}
              />
            ) : null}
            {!cutaway && (hit || progress > 0.02 ? opens : true)
              ? drawnShelves.map((shelf, shelfIndex) => {
              const band = shelfBand(rack, shelfIndex, rackH, zBase);
              const shelfHit = rackHits.some((h) => shelfKeysEqual(h.shelf, shelf.shelf));
              const cells = shelf.cells || [];
              const slots = Math.max(cells.length, 1);
              const pullShelf = opens && shelfHit && progress > 0.02;
              const along = Math.hypot(face.b.x - face.a.x, face.b.y - face.a.y) || 1;
              const inset = opens ? Math.min(0.28, (RACK_POST + RACK_POST_GAP) / along) : 0;
              const span0 = lerp(face.a, face.b, inset);
              const span1 = lerp(face.a, face.b, 1 - inset);
              return (
                <g key={`${shelf.shelf}-${shelfIndex}`}>
                  {shelfHit ? (
                    <polygon
                      points={pointsAttr(faceQuad(span0, span1, band.z0 - 0.03, band.z1 + 0.03))}
                      fill={ISO_MARK.soft}
                      stroke={ISO_MARK.brand}
                      strokeWidth="1.2"
                    />
                  ) : null}
                  {Array.from({ length: slots }).map((_, cellIndex) => {
                    const t0 = inset + (cellIndex / slots) * (1 - inset * 2);
                    const t1 = inset + ((cellIndex + 1) / slots) * (1 - inset * 2);
                    const a0 = lerp(face.a, face.b, t0);
                    const a1 = lerp(face.a, face.b, t1);
                    const cell = cells[cellIndex];
                    const cellHit = Boolean(
                      cell && rackHits.some((h) => h.locationId === cell.id || h.code === cell.code)
                    );
                    const cellLabel = cell?.parts?.[cell.parts.length - 1] || '';
                    const slide = cellHit && pullShelf ? progress * Math.min(slideMax, RACK_CELL_SLIDE) : 0;
                    const sa0 = shiftPoint(a0, outward, slide);
                    const sa1 = shiftPoint(a1, outward, slide);
                    if (cellHit && slide > 0.04) {
                      const front = faceQuad(sa0, sa1, band.z0, band.z1);
                      pulledCells.push(
                        <g key={`pulled-${cell?.id || cellIndex}`}>
                          <polygon
                            points={pointsAttr([
                              project(a0.x, a0.y, band.z0),
                              project(a1.x, a1.y, band.z0),
                              project(sa1.x, sa1.y, band.z0),
                              project(sa0.x, sa0.y, band.z0),
                            ])}
                            fill={ISO_MARK.soft}
                            stroke={ISO_MARK.brand}
                            strokeWidth="1"
                          />
                          <polygon
                            points={pointsAttr([
                              project(a0.x, a0.y, band.z0),
                              project(sa0.x, sa0.y, band.z0),
                              project(sa0.x, sa0.y, band.z1),
                              project(a0.x, a0.y, band.z1),
                            ])}
                            fill={ISO_MARK.soft2}
                            stroke={ISO_MARK.brand}
                            strokeWidth="1.1"
                          />
                          <polygon
                            points={pointsAttr([
                              project(a1.x, a1.y, band.z0),
                              project(sa1.x, sa1.y, band.z0),
                              project(sa1.x, sa1.y, band.z1),
                              project(a1.x, a1.y, band.z1),
                            ])}
                            fill={ISO_MARK.brand}
                            stroke={ISO_MARK.brandStrong}
                            strokeWidth="1.1"
                          />
                          <polygon points={pointsAttr(front)} fill={ISO_MARK.brand} stroke={ISO_MARK.brandStrong} strokeWidth="1.4" />
                          <IsoFaceLabel quad={front} text={cellLabel} fill="#ffffff" />
                        </g>
                      );
                      return (
                        <polygon
                          key={cell?.id || cellIndex}
                          points={pointsAttr(faceQuad(a0, a1, band.z0, band.z1))}
                          fill={ISO_MARK.soft}
                          stroke={ISO_MARK.brand}
                          strokeWidth="0.8"
                        />
                      );
                    }
                    const quad = faceQuad(a0, a1, band.z0, band.z1);
                    return (
                      <g key={cell?.id || cellIndex}>
                        <polygon
                          points={pointsAttr(quad)}
                          fill={cellHit ? ISO_MARK.brand : shelfHit ? ISO_MARK.soft : PLAN.surface}
                          stroke={cellHit || shelfHit ? ISO_MARK.brand : ISO_MARK.line}
                          strokeWidth={cellHit ? 1.1 : 0.7}
                        />
                        {cellHit && cellLabel ? <IsoFaceLabel quad={quad} text={cellLabel} fill="#ffffff" /> : null}
                      </g>
                    );
                  })}
                </g>
              );
            })
              : null}
            {!cutaway && (opens || progress > 0.02)
              ? [0, 1].map((postIndex) => {
                  const alongLen = Math.hypot(face.b.x - face.a.x, face.b.y - face.a.y) || 1;
                  const dir = { x: (face.b.x - face.a.x) / alongLen, y: (face.b.y - face.a.y) / alongLen };
                  const origin = postIndex === 0 ? face.a : shiftPoint(face.b, dir, -RACK_POST);
                  const p1 = shiftPoint(origin, dir, RACK_POST);
                  return (
                    <polygon
                      key={`post-${postIndex}`}
                      points={pointsAttr([
                        project(origin.x, origin.y, zBase),
                        project(p1.x, p1.y, zBase),
                        project(p1.x, p1.y, height),
                        project(origin.x, origin.y, height),
                      ])}
                      fill={faceIndex === 0 ? ISO_MARK.line : ISO_MARK.muted}
                      stroke={ISO_MARK.muted}
                      strokeWidth="0.6"
                    />
                  );
                })
              : null}
          </g>
        );
      })}
      {!cutaway ? faces.filter((face) => faceOutward(face).x * slideDir.x + faceOutward(face).y * slideDir.y > 0.5).map((face, faceIndex) => {
        const alongLen = Math.hypot(face.b.x - face.a.x, face.b.y - face.a.y) || 1;
        const dir = { x: (face.b.x - face.a.x) / alongLen, y: (face.b.y - face.a.y) / alongLen };
        return [0, 1].map((postIndex) => {
          const origin = postIndex === 0 ? face.a : shiftPoint(face.b, dir, -RACK_POST);
          const p1 = shiftPoint(origin, dir, RACK_POST);
          return (
            <polygon
              key={`front-post-${faceIndex}-${postIndex}`}
              points={pointsAttr([
                project(origin.x, origin.y, zBase),
                project(p1.x, p1.y, zBase),
                project(p1.x, p1.y, height),
                project(origin.x, origin.y, height),
              ])}
              fill={ISO_MARK.muted}
              stroke={ISO_MARK.ink}
              strokeWidth="0.7"
            />
          );
        });
      }) : null}
      <polygon points={pointsAttr(top)} fill={colors.top} stroke={colors.stroke} strokeWidth="1" />
      {hit && !cutaway
        ? drawnShelves.map((shelf, shelfIndex) => {
            if (!rackHits.some((h) => shelfKeysEqual(h.shelf, shelf.shelf))) return null;
            const band = shelfBand(rack, shelfIndex, rackH, zBase);
            const ends = allFaces
              .map((face) => {
                const faceOut = faceOutward(face);
                const alongFront = Math.abs(faceOut.x * slideDir.x + faceOut.y * slideDir.y);
                const mid = { x: (face.a.x + face.b.x) / 2, y: (face.a.y + face.b.y) / 2 };
                return { face, alongFront, depth: mid.x + mid.y };
              })
              .filter((row) => row.alongFront < 0.5)
              .sort((a, b) => b.depth - a.depth);
            const end = ends[0]?.face;
            if (!end) return null;
            const quad = faceQuad(end.a, end.b, band.z0, band.z1);
            return (
              <g key={`shelf-end-${shelf.shelf}`}>
                <polygon points={pointsAttr(quad)} fill={ISO_MARK.brand} stroke={ISO_MARK.brandStrong} strokeWidth="1.4" />
                <IsoFaceLabel quad={quad} text={String(shelf.shelf)} fill="#ffffff" />
              </g>
            );
          })
        : null}
      {pulledCells}
      <text x={cx} y={cy} textAnchor="middle" dominantBaseline="central" className="address-iso__label">
        {label}
      </text>
    </g>
  );
}

export function WarehouseIsoView({
  layout,
  racks,
  hits = [],
  onRackClick = null,
  onBackgroundClick = null,
  openRackKeys = null,
  autoOpenHits = false,
  compact = false,
  aisleFocus = false,
  focusCode = '',
  usedRackKeys = null,
}) {
  const racksByKey = useMemo(() => new Map((racks || []).map((r) => [r.key, r])), [racks]);
  const baseView = useMemo(() => viewLayout(layout, racks), [layout, racks]);
  const focusHit = hits.find((h) => h.code === focusCode) || hits[0] || null;
  const focusRackItem = baseView.items.find((it) => it.kind === 'rack' && it.rackKey === focusHit?.rackKey) || null;
  const targetViewAngle = aisleFocus && focusRackItem ? aisleViewAngleDeg(focusRackItem) : 0;
  const viewTurn = useViewTurn(targetViewAngle, `${focusHit?.rackKey || ''}|${focusCode}`);
  const viewAngle = viewTurn.angle;
  const viewOrigin = useMemo(() => {
    if (!focusRackItem) return { x: 0, y: 0 };
    return {
      x: focusRackItem.x + focusRackItem.w / 2,
      y: focusRackItem.y + focusRackItem.h / 2,
    };
  }, [focusRackItem]);
  const view = useMemo(() => {
    if (!viewAngle) return baseView;
    const floorCorners = [
      { x: 0, y: 0 },
      { x: baseView.width, y: 0 },
      { x: baseView.width, y: baseView.height },
      { x: 0, y: baseView.height },
    ].map((p) => rotatePlanPoint(p.x, p.y, viewOrigin, viewAngle));
    return {
      ...baseView,
      items: baseView.items.map((item) => rotateLayoutItem(item, viewOrigin, viewAngle)),
      floorCorners,
    };
  }, [baseView, viewAngle, viewOrigin]);
  const route = useMemo(() => {
    return pickRoute(view, hits, racks);
  }, [view, hits, racks]);
  const bounds = useMemo(() => {
    const base = collectBounds(view, racksByKey);
    if (route.length < 2) return base;
    return route.reduce((box, point) => {
      const floorPt = project(point.x, point.y, 0);
      const raised = project(point.x, point.y, 0.35);
      return {
        minX: Math.min(box.minX, floorPt.x, raised.x),
        minY: Math.min(box.minY, floorPt.y, raised.y),
        maxX: Math.max(box.maxX, floorPt.x, raised.x),
        maxY: Math.max(box.maxY, floorPt.y, raised.y),
      };
    }, base);
  }, [view, racksByKey, route]);
  const targetOpened = useMemo(() => {
    if (openRackKeys) return new Set(openRackKeys);
    if (aisleFocus && focusHit?.rackKey) return new Set([focusHit.rackKey]);
    if (autoOpenHits) return new Set(hits.map((h) => h.rackKey).filter(Boolean));
    return new Set();
  }, [openRackKeys, aisleFocus, focusHit, autoOpenHits, hits]);
  const routeKey = `${focusCode}|${route.map((point) => `${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(';')}`;
  const delayCellOpen = !openRackKeys && route.length >= 2 && (aisleFocus || autoOpenHits);
  const routeArrived = useRouteArrival(`${routeKey}|${viewTurn.done ? 1 : 0}`, delayCellOpen && viewTurn.done);
  const opened = useMemo(() => {
    if (!delayCellOpen) return targetOpened;
    if (!viewTurn.done || !routeArrived) return new Set();
    return targetOpened;
  }, [delayCellOpen, viewTurn.done, routeArrived, targetOpened]);
  const shownHits = aisleFocus && !viewTurn.done ? [] : hits;
  const focusItems = useMemo(
    () => view.items.filter((it) => it.kind === 'rack' && targetOpened.has(it.rackKey)),
    [view.items, targetOpened]
  );
  const focusBounds = useMemo(
    () => (focusItems.length ? focusRackBounds(focusItems, racksByKey, view.cellMm) : bounds),
    [focusItems, racksByKey, view.cellMm, bounds]
  );
  const focusProgress = useRackOpenProgress(focusItems.length > 0);
  const routeStart = useMemo(() => {
    const table =
      view.items.find((it) => it.kind === 'table' && /упаков/i.test(String(it.label || ''))) ||
      view.items.find((it) => it.kind === 'table');
    return table ? floorAnchor(tableStandPoint(view, table)) : null;
  }, [view]);
  const routeAnchor = useMemo(() => {
    const item = view.items.find((it) => it.kind === 'rack' && it.rackKey === focusHit?.rackKey);
    const rack = focusHit?.rackKey ? racksByKey.get(focusHit.rackKey) : null;
    if (!item || !rack || !focusHit) return null;
    return floorAnchor(rackStandPoint(item, rack, focusHit));
  }, [view.items, focusHit, racksByKey]);
  const framed = (() => {
    let box = aisleFocus && focusItems.length
      ? focusBounds
      : route.length >= 2
        ? bounds
        : lerpBounds(bounds, focusBounds, focusProgress * (compact ? 0.34 : 0.48));
    if (!(aisleFocus && route.length >= 2)) return box;
    const next = { ...box };
    for (const point of route) {
      const floorPt = project(point.x, point.y, 0);
      next.minX = Math.min(next.minX, floorPt.x);
      next.minY = Math.min(next.minY, floorPt.y);
      next.maxX = Math.max(next.maxX, floorPt.x);
      next.maxY = Math.max(next.maxY, floorPt.y);
    }
    const table =
      view.items.find((it) => it.kind === 'table' && /упаков/i.test(String(it.label || ''))) ||
      view.items.find((it) => it.kind === 'table');
    if (table) {
      for (const corner of footprintCorners(table)) {
        const floorPt = project(corner.x, corner.y, 0);
        const topPt = project(corner.x, corner.y, 0.9);
        next.minX = Math.min(next.minX, floorPt.x, topPt.x);
        next.minY = Math.min(next.minY, floorPt.y, topPt.y);
        next.maxX = Math.max(next.maxX, floorPt.x, topPt.x);
        next.maxY = Math.max(next.maxY, floorPt.y, topPt.y);
      }
    }
    if (routeStart) {
      next.minX = Math.min(next.minX, routeStart.x);
      next.minY = Math.min(next.minY, routeStart.y);
      next.maxX = Math.max(next.maxX, routeStart.x);
      next.maxY = Math.max(next.maxY, routeStart.y);
    }
    if (routeAnchor) {
      next.minX = Math.min(next.minX, routeAnchor.x);
      next.minY = Math.min(next.minY, routeAnchor.y);
      next.maxX = Math.max(next.maxX, routeAnchor.x);
      next.maxY = Math.max(next.maxY, routeAnchor.y);
    }
    return next;
  })();
  const pad = compact ? 16 : 26;
  const vb = `${framed.minX - pad} ${framed.minY - pad} ${framed.maxX - framed.minX + pad * 2} ${framed.maxY - framed.minY + pad * 2}`;
  const focusViewRack = view.items.find((it) => it.kind === 'rack' && it.rackKey === focusHit?.rackKey) || null;
  const wallHidesFocus = (item) => {
    if (focusViewRack) return itemNearDepth(item) > itemNearDepth(focusViewRack) + 0.05;
    return isNearCameraWall(item, view);
  };
  const routeScreen = (() => {
    if (route.length < 2) return [];
    const pts = route.map((p) => project(p.x, p.y, 0));
    if (routeStart) pts[0] = routeStart;
    if (routeAnchor) pts[pts.length - 1] = routeAnchor;
    return pts;
  })();
  const rackScreenPoly = (item) => {
    const rack = racksByKey.get(item.rackKey) || null;
    const z0 = itemBaseHeight(item, view.cellMm);
    return screenHull(item, z0 + rackHeight(rack, item, view.cellMm), z0);
  };
  const usedRacks = useMemo(() => {
    if (Array.isArray(usedRackKeys) && usedRackKeys.length) return new Set(usedRackKeys);
    return new Set((hits || []).map((hit) => hit.rackKey).filter(Boolean));
  }, [usedRackKeys, hits]);
  const coversRoute = (item) => {
    if (routeScreen.length < 2) return false;
    const poly = rackScreenPoly(item);
    if (routeAnchor && pointInPoly(routeAnchor, poly)) return true;
    if (routeStart && pointInPoly(routeStart, poly)) return true;
    for (let i = 1; i < routeScreen.length; i += 1) {
      if (segmentHitsPoly(routeScreen[i - 1], routeScreen[i], poly)) return true;
    }
    return false;
  };
  const fadedRack = (item) => {
    if (!aisleFocus || !focusViewRack || item.rackKey === focusViewRack.rackKey) return false;
    if (!usedRacks.has(item.rackKey)) return true;
    return coversRoute(item);
  };

  const floor = (view.floorCorners || [
    { x: 0, y: 0 },
    { x: view.width, y: 0 },
    { x: view.width, y: view.height },
    { x: 0, y: view.height },
  ]).map((p) => project(p.x, p.y, 0));

  const zones = view.items.filter((it) => it.kind === 'zone');
  const aisles = view.items.filter((it) => it.kind === 'aisle');
  const solids = view.items
    .filter((it) => it.kind !== 'zone' && it.kind !== 'label' && it.kind !== 'aisle')
    .slice()
    .sort((a, b) => {
      const depth = itemNearDepth(a) - itemNearDepth(b);
      if (Math.abs(depth) > 0.05) return depth;
      return itemBaseHeight(a, view.cellMm) - itemBaseHeight(b, view.cellMm);
    });
  for (let i = 0; i < solids.length; i += 1) {
    const shelf = solids[i];
    if ((shelf.kind !== 'shelf' && shelf.kind !== 'rack') || itemBaseHeight(shelf, view.cellMm) <= 0.05) continue;
    let insertAfter = i;
    for (let j = i + 1; j < solids.length; j += 1) {
      if (footprintsOverlap(shelf, solids[j])) insertAfter = j;
    }
    if (insertAfter > i) {
      solids.splice(i, 1);
      solids.splice(insertAfter, 0, shelf);
      i -= 1;
    }
  }
  const openMotion = useMemo(() => {
    const map = new Map();
    for (const item of view.items) {
      if (item.kind === 'rack') map.set(item.rackKey, rackOpenMotion(item, view.items));
    }
    return map;
  }, [view.items]);
  const labels = view.items.filter((it) => it.kind === 'label' && it.label);

  return (
    <svg
      className={`address-iso${compact ? ' address-iso--compact' : ''}${focusProgress > 0.02 ? ' address-iso--focused' : ''}`}
      viewBox={vb}
      role="img"
      aria-label="Склад с одного ракурса"
      onClick={onBackgroundClick || undefined}
    >
      <polygon points={pointsAttr(floor)} fill={ISO_MARK.bg} stroke={ISO_MARK.line} />
      {zones.map((item) => {
        const top = footprintCorners(item).map((c) => project(c.x, c.y, 0.02));
        const cx = top.reduce((s, p) => s + p.x, 0) / top.length;
        const cy = top.reduce((s, p) => s + p.y, 0) / top.length;
        const hatch = [];
        const steps = Math.max(3, Math.round((item.w + item.h) * 1.4));
        for (let i = 1; i < steps; i += 1) {
          const t = i / steps;
          const a = localCorners(item, 0, item.h * t, item.w * t, 0);
          hatch.push(
            <line
              key={`hatch-${i}`}
              x1={project(a[0].x, a[0].y, 0.03).x}
              y1={project(a[0].x, a[0].y, 0.03).y}
              x2={project(a[2].x, a[2].y, 0.03).x}
              y2={project(a[2].x, a[2].y, 0.03).y}
              stroke="rgba(116, 143, 252, 0.22)"
              strokeWidth="1"
            />
          );
        }
        return (
          <g key={item.id}>
            <polygon points={pointsAttr(top)} fill="rgba(116, 143, 252, 0.12)" stroke="#748ffc" strokeDasharray="5 4" />
            {hatch}
            {item.label ? (
              <text x={cx} y={cy} textAnchor="middle" className="address-iso__zone">
                {item.label}
              </text>
            ) : (
              <text x={cx} y={cy} textAnchor="middle" className="address-iso__zone">
                Зона
              </text>
            )}
          </g>
        );
      })}
      {aisles.map((item) => {
        const top = footprintCorners(item).map((c) => project(c.x, c.y, 0.03));
        const cx = top.reduce((s, p) => s + p.x, 0) / top.length;
        const cy = top.reduce((s, p) => s + p.y, 0) / top.length;
        return (
          <g key={item.id}>
            <polygon points={pointsAttr(top)} fill="rgba(31, 170, 110, 0.12)" stroke="#1faa6e" strokeDasharray="6 4" />
            <text x={cx} y={cy} textAnchor="middle" className="address-iso__zone">
              {item.label || 'Проход'}
            </text>
          </g>
        );
      })}
      {solids.map((item) => {
        if (item.kind === 'rack') {
          const rack = racksByKey.get(item.rackKey) || null;
          return (
            <IsoRack
              key={item.id}
              item={item}
              rack={rack}
              hits={shownHits}
              cellMm={view.cellMm}
              open={opened.has(item.rackKey)}
              slideDir={openMotion.get(item.rackKey)?.dir}
              slideMax={openMotion.get(item.rackKey)?.space}
              faded={fadedRack(item)}
              onClick={!compact && onRackClick && rack ? () => onRackClick(rack.key) : undefined}
            />
          );
        }
        if (item.kind === 'table' || item.kind === 'desk') {
          return (
            <g key={item.id}>
              <IsoShadow item={item} />
              <IsoTable item={item} cellMm={view.cellMm} plain={item.kind === 'desk'} />
            </g>
          );
        }
        if (item.kind === 'shelf') return <IsoShelf key={item.id} item={item} cellMm={view.cellMm} />;
        if (item.kind === 'door') return <IsoDoor key={item.id} item={item} cellMm={view.cellMm} />;
        if (item.kind === 'wall') {
          if (aisleFocus && wallHidesFocus(item)) return null;
          return (
            <g key={item.id}>
              <IsoShadow item={item} />
              <IsoWall item={item} cellMm={view.cellMm} cutaway={isNearCameraWall(item, view)} />
            </g>
          );
        }
        const z = itemDrawHeight(item, null, view.cellMm);
        return (
          <IsoBox
            key={item.id}
            item={item}
            z={z}
            kind={item.kind}
            hit={false}
            label={item.label}
          />
        );
      })}
      {labels.map((item) => {
        const p = project(item.x + item.w / 2, item.y + item.h / 2, 0.2);
        return (
          <text key={item.id} x={p.x} y={p.y} textAnchor="middle" className="address-iso__zone">
            {item.label}
          </text>
        );
      })}
      {viewTurn.done && route.length >= 2 ? (
        <IsoRoute key={routeKey} points={route} startScreen={routeStart} endScreen={routeAnchor} />
      ) : null}
    </svg>
  );
}

function IsoRoute({ points, startScreen = null, endScreen = null }) {
  const projected = points.map((p) => project(p.x, p.y, 0));
  if (startScreen) projected[0] = startScreen;
  if (endScreen) projected[projected.length - 1] = endScreen;
  const d = projected.map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
  const start = projected[0];
  const end = projected[projected.length - 1];
  const reduce =
    typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  return (
    <g className="address-iso__route" pointerEvents="none">
      <path
        d={d}
        fill="none"
        stroke="#1faa6e"
        strokeWidth="4.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <ellipse cx={start.x} cy={start.y} rx="8" ry="4.2" fill="rgba(31, 170, 110, 0.2)" />
      <ellipse cx={end.x} cy={end.y} rx="8.5" ry="4.4" fill="rgba(31, 170, 110, 0.2)" />
      <circle cx={start.x} cy={start.y} r="4.4" fill="#1faa6e" stroke="#ffffff" strokeWidth="1.2" />
      <circle cx={end.x} cy={end.y} r="5" fill="#1faa6e" stroke="#ffffff" strokeWidth="1.2" />
      {reduce ? null : (
        <circle r="3.5" fill="#ffffff" stroke="#1faa6e" strokeWidth="1.6">
          <animateMotion dur={`${ROUTE_TRAVEL_MS / 1000}s`} repeatCount="indefinite" path={d} />
        </circle>
      )}
    </g>
  );
}
