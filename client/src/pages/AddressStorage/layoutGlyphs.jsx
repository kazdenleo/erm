/**
 * Условные обозначения объектов на плане сверху.
 */

import React from 'react';
import { PLAN } from './planTheme';

function DoorGlyph({ x, y, w, h }) {
  const horizontal = w >= h;
  const thick = Math.max(3, Math.min(w, h) * 0.28);
  if (horizontal) {
    const hingeX = x + thick;
    const hingeY = y + h;
    const radius = Math.max(8, w - thick * 2);
    return (
      <g className="address-layout__glyph">
        <rect x={x} y={y} width={thick} height={h} fill={PLAN.door} />
        <rect x={x + w - thick} y={y} width={thick} height={h} fill={PLAN.door} />
        <line x1={hingeX} y1={hingeY} x2={hingeX} y2={hingeY + radius} stroke={PLAN.door} strokeWidth="1.4" />
        <path
          d={`M ${hingeX} ${hingeY + radius} A ${radius} ${radius} 0 0 1 ${hingeX + radius} ${hingeY}`}
          fill="rgba(232, 89, 12, 0.08)"
          stroke={PLAN.door}
          strokeWidth="1.2"
        />
      </g>
    );
  }
  const hingeX = x;
  const hingeY = y + thick;
  const radius = Math.max(8, h - thick * 2);
  return (
    <g className="address-layout__glyph">
      <rect x={x} y={y} width={w} height={thick} fill={PLAN.door} />
      <rect x={x} y={y + h - thick} width={w} height={thick} fill={PLAN.door} />
      <line x1={hingeX} y1={hingeY} x2={hingeX - radius} y2={hingeY} stroke={PLAN.door} strokeWidth="1.4" />
      <path
        d={`M ${hingeX - radius} ${hingeY} A ${radius} ${radius} 0 0 0 ${hingeX} ${hingeY + radius}`}
        fill="rgba(232, 89, 12, 0.08)"
        stroke={PLAN.door}
        strokeWidth="1.2"
      />
    </g>
  );
}

function WallGlyph({ x, y, w, h }) {
  const horizontal = w >= h;
  if (horizontal) {
    return (
      <g className="address-layout__glyph">
        <line x1={x + 4} y1={y + h / 2} x2={x + w - 4} y2={y + h / 2} stroke="rgba(255,255,255,0.28)" strokeWidth="1" />
      </g>
    );
  }
  return (
    <g className="address-layout__glyph">
      <line x1={x + w / 2} y1={y + 4} x2={x + w / 2} y2={y + h - 4} stroke="rgba(255,255,255,0.28)" strokeWidth="1" />
    </g>
  );
}

function RackGlyph({ x, y, w, h, rack }) {
  const horizontal = w >= h;
  const bays = Math.max(2, Math.min(8, rack?.shelves?.[0]?.cells?.length || Math.round((horizontal ? w : h) / 18) || 3));
  const lines = [];
  if (horizontal) {
    for (let i = 1; i < bays; i += 1) {
      const px = x + (w * i) / bays;
      lines.push(<line key={`b${i}`} x1={px} y1={y + 3} x2={px} y2={y + h - 3} stroke={PLAN.mute} strokeWidth="1" />);
    }
    lines.push(<line key="post-l" x1={x + 3} y1={y + 2} x2={x + 3} y2={y + h - 2} stroke={PLAN.line} strokeWidth="2" />);
    lines.push(<line key="post-r" x1={x + w - 3} y1={y + 2} x2={x + w - 3} y2={y + h - 2} stroke={PLAN.line} strokeWidth="2" />);
  } else {
    for (let i = 1; i < bays; i += 1) {
      const py = y + (h * i) / bays;
      lines.push(<line key={`b${i}`} x1={x + 3} y1={py} x2={x + w - 3} y2={py} stroke={PLAN.mute} strokeWidth="1" />);
    }
    lines.push(<line key="post-t" x1={x + 2} y1={y + 3} x2={x + w - 2} y2={y + 3} stroke={PLAN.line} strokeWidth="2" />);
    lines.push(<line key="post-b" x1={x + 2} y1={y + h - 3} x2={x + w - 2} y2={y + h - 3} stroke={PLAN.line} strokeWidth="2" />);
  }
  return <g className="address-layout__glyph">{lines}</g>;
}

function TableGlyph({ x, y, w, h }) {
  const inset = Math.max(3, Math.min(w, h) * 0.14);
  return (
    <g className="address-layout__glyph">
      <rect
        x={x + inset}
        y={y + inset}
        width={Math.max(4, w - inset * 2)}
        height={Math.max(4, h - inset * 2)}
        rx="2"
        fill="#fff8ee"
        stroke={PLAN.table}
        strokeWidth="1"
      />
    </g>
  );
}

function ShelfGlyph({ x, y, w, h }) {
  return (
    <g className="address-layout__glyph">
      <rect
        x={x + 3}
        y={y + h * 0.28}
        width={Math.max(4, w - 6)}
        height={Math.max(2, h * 0.44)}
        rx="1"
        fill="#fff8ee"
        stroke={PLAN.shelf}
        strokeWidth="1"
      />
    </g>
  );
}

function ZoneGlyph({ x, y, w, h }) {
  const lines = [];
  const step = 14;
  for (let i = -h; i < w; i += step) {
    lines.push(
      <line
        key={i}
        x1={x + Math.max(0, i)}
        y1={y + Math.max(0, -i)}
        x2={x + Math.min(w, i + h)}
        y2={y + Math.min(h, h - i)}
        stroke="rgba(116, 143, 252, 0.18)"
        strokeWidth="1"
      />
    );
  }
  return <g className="address-layout__glyph">{lines}</g>;
}

function AisleGlyph({ x, y, w, h }) {
  const horizontal = w >= h;
  return (
    <g className="address-layout__glyph">
      {horizontal ? (
        <line
          x1={x + 6}
          y1={y + h / 2}
          x2={x + w - 6}
          y2={y + h / 2}
          stroke="#1faa6e"
          strokeWidth="1.6"
          strokeDasharray="6 4"
        />
      ) : (
        <line
          x1={x + w / 2}
          y1={y + 6}
          x2={x + w / 2}
          y2={y + h - 6}
          stroke="#1faa6e"
          strokeWidth="1.6"
          strokeDasharray="6 4"
        />
      )}
    </g>
  );
}

function ColumnGlyph({ x, y, w, h }) {
  return (
    <g className="address-layout__glyph">
      <rect x={x + 3} y={y + 3} width={Math.max(2, w - 6)} height={Math.max(2, h - 6)} fill="#868e96" />
    </g>
  );
}

function StairsGlyph({ x, y, w, h }) {
  const steps = 4;
  const lines = [];
  for (let i = 1; i < steps; i += 1) {
    const py = y + (h * i) / steps;
    lines.push(<line key={i} x1={x + 3} y1={py} x2={x + w - 3} y2={py} stroke="#495057" strokeWidth="1.2" />);
  }
  return <g className="address-layout__glyph">{lines}</g>;
}

export function LayoutItemGlyph({ kind, x, y, w, h, rack = null }) {
  if (kind === 'door') return <DoorGlyph x={x} y={y} w={w} h={h} />;
  if (kind === 'wall') return <WallGlyph x={x} y={y} w={w} h={h} />;
  if (kind === 'rack') return <RackGlyph x={x} y={y} w={w} h={h} rack={rack} />;
  if (kind === 'table' || kind === 'desk') return <TableGlyph x={x} y={y} w={w} h={h} />;
  if (kind === 'shelf') return <ShelfGlyph x={x} y={y} w={w} h={h} />;
  if (kind === 'zone') return <ZoneGlyph x={x} y={y} w={w} h={h} />;
  if (kind === 'aisle') return <AisleGlyph x={x} y={y} w={w} h={h} />;
  if (kind === 'column') return <ColumnGlyph x={x} y={y} w={w} h={h} />;
  if (kind === 'stairs') return <StairsGlyph x={x} y={y} w={w} h={h} />;
  return null;
}
