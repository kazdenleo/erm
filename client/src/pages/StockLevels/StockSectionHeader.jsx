import React from 'react';

/** Заголовок подраздела: как на странице «Закупка» (h2.title + p.subtitle). */
export function StockSectionHeader({ title, subtitle, actions = null }) {
  if (!title) return null;
  return (
    <header className="stock-section-header">
      <div className="stock-section-header__row">
        <div className="stock-section-header__text">
          <h2 className="title">{title}</h2>
          {subtitle ? <p className="subtitle">{subtitle}</p> : null}
        </div>
        {actions ? <div className="stock-section-header__actions">{actions}</div> : null}
      </div>
    </header>
  );
}
