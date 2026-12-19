import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';

const StockSectionHeaderContext = createContext(null);

export function StockSectionHeaderProvider({ children }) {
  const [hidden, setHidden] = useState(false);
  const [actions, setActions] = useState(null);
  const value = useMemo(() => ({ hidden, setHidden, actions, setActions }), [hidden, actions]);
  return (
    <StockSectionHeaderContext.Provider value={value}>{children}</StockSectionHeaderContext.Provider>
  );
}

export function useStockSectionHeaderHidden() {
  return useContext(StockSectionHeaderContext)?.hidden === true;
}

export function useStockSectionHeaderActions() {
  return useContext(StockSectionHeaderContext)?.actions ?? null;
}

/** Скрыть заголовок раздела, пока открыта карточка документа со своим заголовком. */
export function useHideStockSectionHeader(hidden) {
  const ctx = useContext(StockSectionHeaderContext);
  useEffect(() => {
    if (!ctx) return undefined;
    ctx.setHidden(Boolean(hidden));
    return () => ctx.setHidden(false);
  }, [ctx, hidden]);
}

/** Кнопка справа от заголовка раздела. */
export function useStockSectionHeaderAction(action) {
  const ctx = useContext(StockSectionHeaderContext);
  useEffect(() => {
    if (!ctx) return undefined;
    ctx.setActions(action || null);
    return () => ctx.setActions(null);
  }, [ctx, action]);
}
