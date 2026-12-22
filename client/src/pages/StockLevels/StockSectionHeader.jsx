import React from 'react';
import { PageHeading } from '../../components/layout/PageHeading/PageHeading.jsx';

/** Заголовок подраздела: как на странице «Закупка» (h2.title + p.subtitle). */
export function StockSectionHeader({ title, iconClass, subtitle, actions = null, inlineSubtitle = false }) {
  if (!title) return null;
  return (
    <header className="stock-section-header">
      <div className="stock-section-header__row">
        <div
          className={`stock-section-header__text${
            inlineSubtitle ? ' stock-section-header__text--inline' : ''
          }`}
        >
          <PageHeading as="h2" iconClass={iconClass}>{title}</PageHeading>
          {subtitle ? <p className="subtitle">{subtitle}</p> : null}
        </div>
        {actions ? <div className="stock-section-header__actions">{actions}</div> : null}
      </div>
    </header>
  );
}
