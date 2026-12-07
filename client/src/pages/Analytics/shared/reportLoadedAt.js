const MP_LABEL = {
  ozon: 'Ozon',
  wb: 'Wildberries',
  wildberries: 'Wildberries',
  ym: 'Яндекс Маркет',
  yandex: 'Яндекс Маркет',
};

function stamp(value) {
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : 0;
}

export function formatReportLoadedAt(syncs) {
  const latest = new Map();
  for (const row of syncs || []) {
    const mp = String(row?.marketplace || '').toLowerCase();
    const t = stamp(row?.finishedAt);
    if (!mp || !t) continue;
    const prev = latest.get(mp);
    if (!prev || t > prev.t) latest.set(mp, { t, status: row.status, error: row.errorMessage });
  }
  if (!latest.size) return '';
  return [...latest.entries()]
    .map(([mp, row]) => {
      const when = new Date(row.t).toLocaleString('ru-RU', {
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      });
      const failed = row.status && row.status !== 'done' ? `, ${row.status}` : '';
      return `${MP_LABEL[mp] || mp} — ${when}${failed}`;
    })
    .join(' · ');
}

export function formatSyncMoment(value) {
  const t = stamp(value);
  if (!t) return '';
  return new Date(t).toLocaleString('ru-RU', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}
