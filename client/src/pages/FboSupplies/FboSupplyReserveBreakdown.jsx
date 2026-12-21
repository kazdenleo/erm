/**
 * Подпись резерва: с наличия / с пути / не в резерве.
 * Нулевые значения не показываем.
 */

import React from 'react';
import { formatFboReserveHoverTitle } from './fboSupplyItemReserve.js';

export function FboSupplyReserveBreakdown({
  reservedFromStock = 0,
  reservedFromIncoming = 0,
  unreserved = 0,
  planned = null,
  reserveDisabled = false,
  inline = false,
  showEmpty = false,
}) {
  const stock = Number(reservedFromStock) || 0;
  const incoming = Number(reservedFromIncoming) || 0;
  const gap = Math.max(0, Number(unreserved) || 0);

  if (reserveDisabled) {
    if (!showEmpty) return null;
    return (
      <span className="fbo-reserve-breakdown fbo-reserve-breakdown--disabled">
        <span
          className="fbo-reserve-breakdown__part fbo-reserve-breakdown__part--empty"
          title="Включите «Списать остатки при отгрузке», чтобы резервировать товар"
        >
          резерв выкл.
        </span>
      </span>
    );
  }

  const parts = [];
  if (stock > 0) {
    parts.push(
      <span key="stock" className="fbo-reserve-breakdown__part fbo-reserve-breakdown__part--stock" title="С наличия на складе списания остатков">
        <span className="fbo-reserve-breakdown__label">нал</span>
        <span className="fbo-reserve-breakdown__value">{stock}</span>
      </span>
    );
  }

  if (incoming > 0) {
    parts.push(
      <span
        key="incoming"
        className="fbo-reserve-breakdown__part fbo-reserve-breakdown__part--incoming"
        title="Из открытых закупок на склад списания FBO"
      >
        <span className="fbo-reserve-breakdown__label">путь</span>
        <span className="fbo-reserve-breakdown__value">{incoming}</span>
      </span>
    );
  }

  if (gap > 0) {
    parts.push(
      <span
        key="gap"
        className="fbo-reserve-breakdown__part fbo-reserve-breakdown__part--gap"
        title="Количество в поставке без покрытия резервом (нал + путь)"
      >
        <span className="fbo-reserve-breakdown__label">не рез</span>
        <span className="fbo-reserve-breakdown__value">{gap}</span>
      </span>
    );
  }

  if (parts.length === 0) return null;

  return (
    <span
      className={['fbo-reserve-breakdown', inline ? 'fbo-reserve-breakdown--inline' : '']
        .filter(Boolean)
        .join(' ')}
      title={formatFboReserveHoverTitle({
        stock,
        incoming,
        unreserved: gap,
        planned,
        reserveDisabled: false,
      })}
    >
      {parts}
    </span>
  );
}
