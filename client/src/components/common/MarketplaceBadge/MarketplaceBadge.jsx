/**
 * Единый бейдж МП (OZ / WB / YM) — как в фильтрах заказов и сборки.
 */
import React from 'react';
import { getMarketplaceTableBadge } from '../../../constants/marketplaceUi.js';

export function MarketplaceBadge({ marketplace, className = '' }) {
  const meta = getMarketplaceTableBadge(marketplace);
  if (!meta) {
    const raw = String(marketplace || '').trim();
    if (!raw) return <span className="text-muted">—</span>;
    return (
      <span
        className={`mp-badge mp-unknown${className ? ` ${className}` : ''}`}
        title={raw}
        aria-label={raw}
      >
        {raw.slice(0, 3).toUpperCase()}
      </span>
    );
  }
  return (
    <span
      className={`mp-badge ${meta.badgeClass}${className ? ` ${className}` : ''}`}
      title={meta.name}
      aria-label={meta.name}
    >
      {meta.shortLabel}
    </span>
  );
}
