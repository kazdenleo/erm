/**
 * Заголовки подразделов «Склад» (h2.title + p.subtitle в StockLevelsLayout).
 */

import { warehouseOpFromSearch } from './warehouseTabs.js';

/** @type {Record<string, { title: string, subtitle?: string }>} */
export const STOCK_SECTION_HEADERS = {
  table: {
    title: 'Остатки склада',
    iconClass: 'pe-7s-display2',
  },
  purchases: {
    title: 'Закупка',
    iconClass: 'pe-7s-cart',
  },
  edo: {
    title: 'Входящие ЭДО',
    iconClass: 'pe-7s-note2',
    subtitle: 'УПД, счета и акты из Диадок, СБИС, Такском и Астрал',
  },
  receipts_list: {
    title: 'Приёмка',
    iconClass: 'pe-7s-download',
  },
  transfer: {
    title: 'Перемещение',
    iconClass: 'pe-7s-shuffle',
    subtitle: 'Перемещение товаров между складами одной организации',
  },
  return_supplier: {
    title: 'Возврат поставщику',
    iconClass: 'pe-7s-back',
    subtitle: 'Оформление возврата товара поставщику и возвратные накладные',
  },
  return_customer: {
    title: 'Возвраты от клиентов',
    iconClass: 'pe-7s-back-2',
    subtitle:
      'Возвраты с маркетплейсов, готовые к выдаче, и приёмка возвращённого товара на склад',
  },
  inventory: {
    title: 'Инвентаризация',
    iconClass: 'pe-7s-check',
  },
  writeoff: {
    title: 'Списание',
    iconClass: 'pe-7s-trash',
    subtitle: 'Списание товара со склада по скану штрихкода или из списка',
  },
  address_storage: {
    title: 'Адресное хранение',
    iconClass: 'pe-7s-map-marker',
    subtitle: 'Ячейки склада, закрепление товаров, размещение и план склада',
  },
  marking: {
    title: 'Маркировка (Честный знак)',
    iconClass: 'pe-7s-ticket',
    subtitle: 'КИ и документы ГИС МТ текущей организации: закупка, опт, FBO, FBS и списание себе',
  },
  fbo_supplies: {
    title: 'Поставки FBO',
    iconClass: 'pe-7s-box2',
    subtitle: 'Поставки товаров на склады маркетплейсов (FBO)',
    inlineSubtitle: true,
  },
  fbo_forecasting: {
    title: 'Прогнозирование поставок',
    iconClass: 'pe-7s-graph2',
    subtitle: 'Прогноз потребности и планирование поставок Wildberries по кластерам',
  },
  fbo_purchase_calc: {
    title: 'Расчёт закупки FBO',
    iconClass: 'pe-7s-calculator',
    subtitle: 'Расчёт закупки под незакрытые поставки FBO',
  },
};

/** Заголовок для текущего маршрута; null — страница со своим заголовком (карточка поставки). */
export function resolveStockSectionHeader(pathname, search = '') {
  const path = String(pathname || '');

  if (/^\/stock-levels\/purchases\/[^/]+\/receipts\/[^/]+/.test(path)) {
    return null;
  }
  if (path.startsWith('/stock-levels/purchases/forecast')) {
    return STOCK_SECTION_HEADERS.purchases;
  }
  if (/^\/stock-levels\/purchases\/[^/]+/.test(path)) {
    return null;
  }
  if (path.startsWith('/stock-levels/purchases')) {
    return STOCK_SECTION_HEADERS.purchases;
  }
  if (path.startsWith('/stock-levels/edo')) {
    return STOCK_SECTION_HEADERS.edo;
  }
  if (path.startsWith('/stock-levels/marking')) {
    return STOCK_SECTION_HEADERS.marking;
  }
  if (path.startsWith('/stock-levels/address-storage')) {
    return STOCK_SECTION_HEADERS.address_storage;
  }

  if (/^\/stock-levels\/fbo-supplies\/[^/]+/.test(path)) {
    if (path.includes('/forecasting')) return STOCK_SECTION_HEADERS.fbo_forecasting;
    // purchase-calc рисует свой StockSectionHeader (кнопка «Удалить» справа)
    if (path.includes('/purchase-calc')) return null;
    return null;
  }
  if (path.startsWith('/stock-levels/fbo-supplies/forecasting')) {
    return STOCK_SECTION_HEADERS.fbo_forecasting;
  }
  if (path.startsWith('/stock-levels/fbo-supplies/purchase-calc')) {
    return null;
  }
  if (path.startsWith('/stock-levels/fbo-supplies')) {
    return STOCK_SECTION_HEADERS.fbo_supplies;
  }

  if (path.startsWith('/stock-levels/warehouse')) {
    const op = warehouseOpFromSearch(new URLSearchParams(search || ''));
    // Таблица остатков рисует свой h1 в WarehouseStocks
    if (op === 'table') return null;
    return STOCK_SECTION_HEADERS[op] || null;
  }

  return null;
}
