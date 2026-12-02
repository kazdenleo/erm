/**
 * Текст урока с кликабельными ссылками на разделы MySell.
 */
import React, { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { SECTION_LINK_LABELS } from '../../pages/Training/content/visualRoutes.js';

const PATH_RE = /(\/(?:[a-z0-9][\w-]*)(?:\/[\w.?=&%-]+)*)/gi;

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildLabelRegex() {
  const parts = SECTION_LINK_LABELS.map(([label]) => escapeRegExp(label));
  // «Товары» и Товары
  return new RegExp(`(?:«|")?(${parts.join('|')})(?:»|")?`, 'g');
}

const LABEL_RE = buildLabelRegex();
const LABEL_TO = new Map(SECTION_LINK_LABELS);

function tokenize(text) {
  const src = String(text || '');
  if (!src) return [];

  /** @type {{ start: number, end: number, to: string, label: string }[]} */
  const hits = [];

  for (const m of src.matchAll(PATH_RE)) {
    const raw = m[0];
    if (!raw.startsWith('/') || raw.length < 2) continue;
    // не цеплять окончания предложений вроде /products.
    const clean = raw.replace(/[.,;:!?)]+$/, '');
    if (clean.length < 2) continue;
    hits.push({
      start: m.index,
      end: m.index + clean.length,
      to: clean,
      label: clean,
    });
  }

  for (const m of src.matchAll(LABEL_RE)) {
    const label = m[1];
    const to = LABEL_TO.get(label);
    if (!to) continue;
    hits.push({
      start: m.index,
      end: m.index + m[0].length,
      to,
      label: m[0],
    });
  }

  hits.sort((a, b) => a.start - b.start || b.end - a.end);

  const picked = [];
  let cursor = 0;
  for (const h of hits) {
    if (h.start < cursor) continue;
    picked.push(h);
    cursor = h.end;
  }

  const nodes = [];
  let i = 0;
  let key = 0;
  for (const h of picked) {
    if (h.start > i) nodes.push(src.slice(i, h.start));
    nodes.push(
      <Link key={`l-${key++}`} to={h.to} className="training-inline-link">
        {h.label}
      </Link>
    );
    i = h.end;
  }
  if (i < src.length) nodes.push(src.slice(i));
  return nodes;
}

export function TrainingRichText({ text, as: Tag = 'span', className }) {
  const nodes = useMemo(() => tokenize(text), [text]);
  if (!text) return null;
  return (
    <Tag className={className}>
      {nodes.map((n, idx) =>
        typeof n === 'string' ? <React.Fragment key={`t-${idx}`}>{n}</React.Fragment> : n
      )}
    </Tag>
  );
}
