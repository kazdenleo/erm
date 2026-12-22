/**
 * Layout раздела склада.
 * Переключение подразделов — в боковом меню (Склад → подпункты).
 */

import React from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import { StockSectionHeader } from './StockSectionHeader';
import { resolveStockSectionHeader } from './stockSectionHeaders';
import {
  StockSectionHeaderProvider,
  useStockSectionHeaderActions,
  useStockSectionHeaderHidden,
} from './stockSectionHeaderContext.jsx';
import './StockLevelsLayout.css';

function StockLevelsLayoutBody() {
  const location = useLocation();
  const sectionHeader = resolveStockSectionHeader(location.pathname, location.search);
  const headerHidden = useStockSectionHeaderHidden();
  const headerActions = useStockSectionHeaderActions();

  return (
    <div className="card stock-levels-layout">
      {sectionHeader && !headerHidden ? (
        <StockSectionHeader
          title={sectionHeader.title}
          iconClass={sectionHeader.iconClass}
          subtitle={sectionHeader.subtitle}
          inlineSubtitle={sectionHeader.inlineSubtitle}
          actions={headerActions}
        />
      ) : null}
      <div className="stock-levels-content">
        <Outlet />
      </div>
    </div>
  );
}

export function StockLevelsLayout() {
  return (
    <StockSectionHeaderProvider>
      <StockLevelsLayoutBody />
    </StockSectionHeaderProvider>
  );
}
