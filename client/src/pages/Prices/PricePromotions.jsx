/**
 * Price Promotions Page
 * Страница акций маркетплейсов (Ozon / WB / YM)
 */

import React, { useState, useEffect } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { pricesApi } from '../../services/prices.api.js';
import { productCardPath } from '../../utils/productCardPath.js';
import './Prices.css';
import { PageHeading } from '../../components/layout/PageHeading/PageHeading.jsx';

function formatRub(value) {
  if (value == null || value === '') return '—';
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '—';
  return `${n} ₽`;
}

/**
 * Предлагаемая цена для входа в акцию Ozon.
 * Обычные акции: alert_max_action_price.
 * Эластичный бустинг (ELASTIC_BOOSTING): alert_max_action_price = 0,
 * цена входа — max_action_price / price_min_elastic.
 */
function ozonSuggestedEntryPrice(p) {
  if (!p) return null;
  const alert = Number(p.alert_max_action_price);
  if (Number.isFinite(alert) && alert > 0) return alert;
  const maxAction = Number(p.max_action_price);
  if (Number.isFinite(maxAction) && maxAction > 0) return maxAction;
  const minElastic = Number(p.price_min_elastic);
  if (Number.isFinite(minElastic) && minElastic > 0) return minElastic;
  return null;
}

/** У доступных к акции action_price=0 — показываем цену входа. */
function ozonDisplayActionPrice(p) {
  const ap = Number(p?.action_price);
  if (Number.isFinite(ap) && ap > 0) return ap;
  return ozonSuggestedEntryPrice(p);
}

function promoTabStyle(active, color) {
  const darkText = color === '#fc0';
  return {
    padding: '8px 14px',
    background: active ? color : 'transparent',
    border: `1px solid ${active ? color : 'var(--border, #e5e7eb)'}`,
    borderRadius: 6,
    color: active ? (darkText ? '#111' : '#fff') : 'var(--text, #222)',
    cursor: 'pointer',
    fontSize: 13,
  };
}

/** Счётчик с МП: 0 показываем, null/undefined — «—». */
function promoCount(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : '—';
}

function tabCountLabel(erpCount, mpCount) {
  const erp = Number.isFinite(Number(erpCount)) ? Number(erpCount) : null;
  const mp = Number.isFinite(Number(mpCount)) ? Number(mpCount) : null;
  if (erp == null && mp == null) return '';
  if (mp == null) return ` (${erp})`;
  if (erp == null) return ` (${mp} на МП)`;
  if (erp === mp) return ` (${erp})`;
  return ` (${erp} в MySell · ${mp} на МП)`;
}

function joinTitle(row) {
  if (row?.join_block_reason === 'below_floor') return 'Цена входа ниже минимальной — продажа в минус';
  if (row?.join_block_reason === 'no_floor') return 'Минимальная цена не посчитана — вход закрыт';
  if (row?.join_block_reason === 'no_entry_price') return 'Нет цены входа';
  if (row?.join_block_reason === 'negative_profit') return 'Прогноз прибыли отрицательный — вход закрыт';
  return 'Войти в акцию';
}

function joinButtonLabel(row, busy) {
  if (busy) return '...';
  if (!row?.join_block_reason) return 'Войти';
  if (row.join_block_reason === 'below_floor') return 'Ниже мин.';
  if (row.join_block_reason === 'no_floor') return 'Нет мин.';
  if (row.join_block_reason === 'no_entry_price') return 'Нет цены';
  if (row.join_block_reason === 'negative_profit') return 'Убыток';
  return 'Закрыто';
}

/** Товары, в которые можно войти, выше закрытых. Порядок внутри группы сохраняется. */
function joinableFirst(rows) {
  const list = Array.isArray(rows) ? rows : [];
  return list
    .map((row, index) => ({ row, index, blocked: row?.join_block_reason ? 1 : 0 }))
    .sort((a, b) => a.blocked - b.blocked || a.index - b.index)
    .map((item) => item.row);
}

function chunkList(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

function SelectJoinBox({ checked, indeterminate, onChange, disabled, label }) {
  const ref = React.useRef(null);
  React.useEffect(() => {
    if (ref.current) ref.current.indeterminate = Boolean(indeterminate) && !checked;
  }, [indeterminate, checked]);
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      disabled={disabled}
      aria-label={label || 'Выбрать товар'}
      onChange={onChange}
      onClick={(event) => event.stopPropagation()}
    />
  );
}

function positivePrice(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Мин. цена из карточки: FBS и FBO, если они различаются. */
function cardMinParts(row) {
  const fbs = positivePrice(row?.card_min_fbs);
  const fbo = positivePrice(row?.card_min_fbo);
  const plain = positivePrice(row?.card_min ?? row?.floor ?? row?.min_price_ozon);
  if (fbs != null && fbo != null && fbs !== fbo) {
    return [
      { key: 'fbs', label: 'FBS', value: fbs },
      { key: 'fbo', label: 'FBO', value: fbo },
    ];
  }
  const one = fbs ?? fbo ?? plain;
  return one != null ? [{ key: 'min', label: '', value: one }] : [];
}

function minPriceCell(row) {
  const parts = cardMinParts(row);
  if (!parts.length) return '—';
  if (parts.length === 1 && !parts[0].label) return formatRub(parts[0].value);
  return (
    <div>
      {parts.map((part) => (
        <div key={part.key} style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
          {part.label} {formatRub(part.value)}
        </div>
      ))}
    </div>
  );
}

function formatLevelProfit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  const rounded = Math.round(n);
  return `${rounded > 0 ? '+' : ''}${rounded} ₽`;
}

function BoostSlider({ row, promoBusyKey, onSet }) {
  const levels = Array.isArray(row?.boost_levels) ? row.boost_levels : [];
  const currentIndex = levels.findIndex((level) => level.current);
  const initial = currentIndex >= 0 ? currentIndex : 0;
  const [index, setIndex] = useState(initial);
  useEffect(() => {
    setIndex(initial);
  }, [row?.id, initial, levels.length]);
  if (!levels.length) return '—';
  const safeIndex = Math.min(Math.max(index, 0), levels.length - 1);
  const level = levels[safeIndex];
  const busy = promoBusyKey === `ozon-boost-${row.id}-${level.boost}`;
  const profitNum = Number(level.profit_rub);
  const hasProfit = Number.isFinite(profitNum);
  const color = hasProfit && profitNum < 0 ? 'var(--danger, #ef4444)' : 'var(--success, #22c55e)';
  const sameAsNow = Boolean(level.current);
  const blocked = Boolean(level.join_block_reason);
  return (
    <div className="ozon-boost-slider" onMouseDown={(event) => event.stopPropagation()}>
      <span className="ozon-boost-slider__edge">{levels[0].boost}%</span>
      <input
        type="range"
        min={0}
        max={levels.length - 1}
        step={1}
        value={safeIndex}
        aria-label="Уровень бустинга"
        title="Слева меньший бустинг и выше цена, справа больший бустинг и ниже цена. Промежуточные точки — прямая между краями Ozon"
        onChange={(event) => setIndex(Number(event.target.value))}
      />
      <span className="ozon-boost-slider__edge">{levels[levels.length - 1].boost}%</span>
      <span className="ozon-boost-slider__value">
        <b>{level.boost}%</b>
        {' · '}
        {formatRub(level.price)}
        {' · '}
        <b style={{ color: hasProfit ? color : 'var(--muted)' }}>{formatLevelProfit(level.profit_rub)}</b>
      </span>
      <button
        type="button"
        disabled={blocked || sameAsNow || busy}
        title={
          blocked
            ? joinTitle({ join_block_reason: level.join_block_reason })
            : (sameAsNow
              ? 'Уже эта цена в акции'
              : 'Поставить эту предельную цену. Она же станет ценой в разделе «Цены»')
        }
        onClick={() => onSet(level)}
      >
        {busy ? '...' : (sameAsNow ? 'Сейчас' : 'Поставить')}
      </button>
    </div>
  );
}

function profitCell(row) {
  const raw = row?.profit_rub;
  const n = raw == null || raw === '' ? null : Number(raw);
  const hasProfit = Number.isFinite(n);
  const markup = Number(row?.markup_rub);
  const hasMarkup = Number.isFinite(markup) && markup >= 0;
  if (!hasProfit && !hasMarkup) return '—';
  const color = hasProfit && n < 0 ? 'var(--danger, #ef4444)' : 'var(--success, #22c55e)';
  const markupText = hasMarkup ? `${Number.isInteger(markup) ? markup : Math.round(markup * 100) / 100} ₽` : null;
  return (
    <div title="Чистая прибыль при продаже по цене входа в акцию. Ниже — мин. наценка из карточки товара.">
      <div style={{ color: hasProfit ? color : 'var(--muted)', fontWeight: hasProfit ? 600 : 400 }}>
        {hasProfit ? `${n > 0 ? `+${n}` : n} ₽` : '—'}
      </div>
      {markupText ? (
        <div style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 500, marginTop: 2, whiteSpace: 'nowrap' }}>
          наценка {markupText}
        </div>
      ) : null}
    </div>
  );
}

/** Коды типов акций Ozon (GET /v1/actions → action_type) в формулировках кабинета. */
const OZON_ACTION_TYPE = {
  UNSPECIFIED: 'Не указан',
  ACTION_TYPE_UNSPECIFIED: 'Не указан',
  DISCOUNT: 'Скидка',
  STOCK_DISCOUNT: 'Скидка на сток',
  ADDITIONAL_DISCOUNT: 'Дополнительная скидка',
  MARKETPLACE_MULTI_LEVEL_DISCOUNT_ON_AMOUNT: 'Многоуровневая скидка от суммы',
  ELASTIC_BOOSTING: 'Эластичный бустинг',
  VOUCHER: 'Промокод',
  INSTALLMENT: 'Рассрочка',
};

const OZON_DISCOUNT_TYPE = {
  UNKNOWN: 'Не указан',
  PERCENT: 'Процент',
  CURRENCY: 'Сумма',
  FIXED: 'Фиксированная сумма',
  RUB: 'Сумма',
  FINAL_PRICE: 'Итоговая цена',
};

const WB_PROMO_TYPE = {
  regular: 'Обычная',
  auto: 'Автоакция',
};

function promoTypeLabel(code, dict) {
  if (code == null || String(code).trim() === '') return '—';
  const key = String(code).trim();
  if (/[а-яё]/i.test(key)) return key;
  return dict[key] || dict[key.toUpperCase()] || dict[key.toLowerCase()] || key;
}

function ozonActionTypeLabel(action) {
  if (action?.action_type) return promoTypeLabel(action.action_type, OZON_ACTION_TYPE);
  if (action?.discount_type) return promoTypeLabel(action.discount_type, OZON_DISCOUNT_TYPE);
  return '—';
}

const PROMO_MARKETPLACES = [
  { key: 'ozon', label: 'Ozon', shortLabel: 'OZ' },
  { key: 'wb', label: 'Wildberries', shortLabel: 'WB' },
  { key: 'ym', label: 'Яндекс.Маркет', shortLabel: 'YM' },
];

const YM_STATUS = {
  AUTO: 'автоматически',
  PARTIALLY_AUTO: 'частично автоматически',
  MANUAL: 'вручную',
  NOT_PARTICIPATING: 'не участвует',
  RENEWED: 'перенесён',
  RENEW_FAILED: 'не перенесён',
  MINIMUM_FOR_PROMOS: 'по минимуму акции',
};

export function PricePromotions() {
  const navigate = useNavigate();
  const splat = useParams()['*'] || '';
  const pathParts = splat.split('/').filter(Boolean);
  const [routeMp, routePromoId] = pathParts[0] === 'pulse' ? [] : pathParts;

  useEffect(() => {
    if (pathParts[0] === 'pulse') navigate('/prices/promotions', { replace: true });
  }, [splat, navigate]);
  const detailMp = routeMp === 'ozon' || routeMp === 'wb' || routeMp === 'ym' ? routeMp : null;
  const detailId = detailMp && routePromoId ? routePromoId : null;

  const [activePromoMarketplace, setActivePromoMarketplace] = useState(detailMp || 'ozon'); // 'ozon' | 'wb' | 'ym'
  const [ozonActions, setOzonActions] = useState([]);
  const ozonActionsCountRef = React.useRef(0);
  const [ozonActionsLoading, setOzonActionsLoading] = useState(false);
  const [ozonActionsError, setOzonActionsError] = useState(null);
  const [wbActions, setWbActions] = useState([]);
  const [wbActionsLoading, setWbActionsLoading] = useState(false);
  const [wbActionsError, setWbActionsError] = useState(null);
  const [actionModalTab, setActionModalTab] = useState('participating');
  const [actionProducts, setActionProducts] = useState([]);
  const [actionCandidates, setActionCandidates] = useState([]);
  const [actionProductsLoading, setActionProductsLoading] = useState(false);
  const [actionCandidatesLoading, setActionCandidatesLoading] = useState(false);
  const [actionProductsError, setActionProductsError] = useState(null);
  const [actionCandidatesError, setActionCandidatesError] = useState(null);
  const [wbActionDetails, setWbActionDetails] = useState(null);
  const [wbActionDetailsLoading, setWbActionDetailsLoading] = useState(false);
  const [wbActionDetailsError, setWbActionDetailsError] = useState(null);
  const [wbActionModalTab, setWbActionModalTab] = useState('details'); // 'details' | 'participating' | 'candidates'
  const [wbNomenclaturesIn, setWbNomenclaturesIn] = useState([]);
  const [wbNomenclaturesOut, setWbNomenclaturesOut] = useState([]);
  const [wbNomenclaturesInLoading, setWbNomenclaturesInLoading] = useState(false);
  const [wbNomenclaturesOutLoading, setWbNomenclaturesOutLoading] = useState(false);
  const [wbNomenclaturesInError, setWbNomenclaturesInError] = useState(null);
  const [wbNomenclaturesOutError, setWbNomenclaturesOutError] = useState(null);
  const [wbNomenclaturesInNotApplicable, setWbNomenclaturesInNotApplicable] = useState(false);
  const [wbNomenclaturesOutNotApplicable, setWbNomenclaturesOutNotApplicable] = useState(false);
  const [promoReload, setPromoReload] = useState(0);
  const ozonLoadedActionId = React.useRef('');
  const wbLoadedPromoId = React.useRef('');
  const ymLoadedPromoId = React.useRef('');
  const [promoBusyKey, setPromoBusyKey] = useState('');
  const [promoNotice, setPromoNotice] = useState(null);
  const [selectedJoinIds, setSelectedJoinIds] = useState(() => new Set());
  const [ymPromos, setYmPromos] = useState([]);
  const [ymPromosLoading, setYmPromosLoading] = useState(false);
  const [ymPromosError, setYmPromosError] = useState(null);
  const [ymOffers, setYmOffers] = useState([]);
  const [ymOffersLoading, setYmOffersLoading] = useState(false);
  const [ymOffersError, setYmOffersError] = useState(null);
  const [ymModalTab, setYmModalTab] = useState('participating');

  const ozonAction = detailMp === 'ozon'
    ? (ozonActions.find((a) => String(a.id) === String(detailId)) || { id: detailId, title: '' })
    : null;
  const actionModal = { isOpen: Boolean(ozonAction), action: ozonAction };
  const wbPromotion = detailMp === 'wb'
    ? (wbActions.find((a) => String(a.id) === String(detailId)) || { id: detailId, name: '' })
    : null;
  const wbActionModal = { isOpen: Boolean(wbPromotion), promotion: wbPromotion };
  const ymPromoItem = detailMp === 'ym'
    ? (ymPromos.find((a) => String(a.id) === String(detailId)) || { id: detailId, name: '' })
    : null;
  const ymModal = { isOpen: Boolean(ymPromoItem), promo: ymPromoItem };

  const openPromo = (marketplace, id) => {
    navigate(`/prices/promotions/${marketplace}/${id}`);
  };

  // При открытии страницы акции — загружаем участвующие и доступные товары
  useEffect(() => {
    if (!actionModal.isOpen || !actionModal.action?.id) {
      return;
    }
    const actionId = actionModal.action.id;
    const silent = ozonLoadedActionId.current === String(actionId);
    ozonLoadedActionId.current = String(actionId);
    if (!silent) {
      setActionProducts([]);
      setActionCandidates([]);
      setActionProductsError(null);
      setActionCandidatesError(null);
    }

    let cancelled = false;
    (async () => {
      if (!silent) setActionProductsLoading(true);
      try {
        const res = await pricesApi.getOzonActionProducts(actionId);
        if (cancelled) return;
        const data = res?.data ?? res;
        setActionProducts(Array.isArray(data) ? data : []);
        const ozonTotal = Number(res?.ozonTotal);
        if (Number.isFinite(ozonTotal) && ozonTotal >= 0) {
          setOzonActions((list) => list.map((action) => (
            String(action.id) === String(actionId)
              ? { ...action, participating_products_count: ozonTotal }
              : action
          )));
        }
        if (res?.error) setActionProductsError(res.error);
      } catch (err) {
        if (!cancelled) {
          setActionProductsError(err.response?.data?.error || err.message || 'Ошибка загрузки');
          setActionProducts([]);
        }
      } finally {
        if (!cancelled) setActionProductsLoading(false);
      }
    })();

    if (!silent) setActionCandidatesLoading(true);
    (async () => {
      try {
        const res = await pricesApi.getOzonActionCandidates(actionId);
        if (cancelled) return;
        const data = res?.data ?? res;
        setActionCandidates(Array.isArray(data) ? data : []);
        if (res?.notApplicable) {
          setActionCandidatesError(res.error || 'Ozon не отдаёт список доступных товаров для этой акции');
        } else if (res?.error) setActionCandidatesError(res.error);
      } catch (err) {
        if (!cancelled) {
          setActionCandidatesError(err.response?.data?.error || err.message || 'Ошибка загрузки');
          setActionCandidates([]);
        }
      } finally {
        if (!cancelled) setActionCandidatesLoading(false);
      }
    })();

    return () => { cancelled = true; };
  }, [actionModal.isOpen, actionModal.action?.id, promoReload]);

  // Загрузка акций Ozon при открытии списка. Повторно — когда вернулись из акции,
  // чтобы «В акции» подтянуло фактическое число участников.
  useEffect(() => {
    if (activePromoMarketplace !== 'ozon' || detailId) return;
    let cancelled = false;
    const load = async () => {
      if (ozonActionsCountRef.current === 0) setOzonActionsLoading(true);
      setOzonActionsError(null);
      try {
        const res = await pricesApi.getOzonActions();
        const data = res?.data ?? res;
        if (cancelled) return;
        const nextActions = Array.isArray(data) ? data : [];
        ozonActionsCountRef.current = nextActions.length;
        setOzonActions(nextActions);
        if (!Array.isArray(data) && res?.error) setOzonActionsError(res.error);
      } catch (err) {
        if (!cancelled) {
          setOzonActionsError(err.response?.data?.error || err.message || 'Ошибка загрузки акций');
          setOzonActions([]);
        }
      } finally {
        if (!cancelled) setOzonActionsLoading(false);
      }
    };
    load();
    return () => { cancelled = true; };
  }, [activePromoMarketplace, detailId]);

  // При открытии модалки акции WB — загружаем детали и номенклатуры (участвующие / доступные)
  useEffect(() => {
    if (!wbActionModal.isOpen || !wbActionModal.promotion?.id) {
      setWbActionDetails(null);
      setWbNomenclaturesIn([]);
      setWbNomenclaturesOut([]);
      setWbActionModalTab('details');
      return;
    }
    const promotionId = wbActionModal.promotion.id;
    const silent = wbLoadedPromoId.current === String(promotionId);
    wbLoadedPromoId.current = String(promotionId);
    let cancelled = false;
    if (!silent) {
      setWbActionDetails(null);
      setWbActionDetailsError(null);
      setWbActionDetailsLoading(true);
      setWbNomenclaturesIn([]);
      setWbNomenclaturesOut([]);
      setWbNomenclaturesInError(null);
      setWbNomenclaturesOutError(null);
      setWbNomenclaturesInNotApplicable(false);
      setWbNomenclaturesOutNotApplicable(false);
    }

    (async () => {
      try {
        const res = await pricesApi.getWBPromotionDetails(promotionId);
        if (cancelled) return;
        const data = res?.data ?? res;
        setWbActionDetails(data || null);
        if (res?.error) setWbActionDetailsError(res.error);
      } catch (err) {
        if (!cancelled) {
          setWbActionDetailsError(err.response?.data?.error || err.message || 'Ошибка загрузки деталей акции');
          setWbActionDetails(null);
        }
      } finally {
        if (!cancelled) setWbActionDetailsLoading(false);
      }
    })();

    if (!silent) setWbNomenclaturesInLoading(true);
    (async () => {
      try {
        const res = await pricesApi.getWBPromotionNomenclatures(promotionId, true, 1000, 0);
        if (cancelled) return;
        const data = res?.data ?? res;
        setWbNomenclaturesIn(Array.isArray(data) ? data : []);
        setWbNomenclaturesInNotApplicable(res?.notApplicable === true);
        if (res?.error) setWbNomenclaturesInError(res.error);
      } catch (err) {
        if (!cancelled) {
          setWbNomenclaturesInError(err.response?.data?.error || err.message || 'Ошибка загрузки');
          setWbNomenclaturesIn([]);
        }
      } finally {
        if (!cancelled) setWbNomenclaturesInLoading(false);
      }
    })();

    if (!silent) setWbNomenclaturesOutLoading(true);
    (async () => {
      try {
        const res = await pricesApi.getWBPromotionNomenclatures(promotionId, false, 1000, 0);
        if (cancelled) return;
        const data = res?.data ?? res;
        setWbNomenclaturesOut(Array.isArray(data) ? data : []);
        setWbNomenclaturesOutNotApplicable(res?.notApplicable === true);
        if (res?.error) setWbNomenclaturesOutError(res.error);
      } catch (err) {
        if (!cancelled) {
          setWbNomenclaturesOutError(err.response?.data?.error || err.message || 'Ошибка загрузки');
          setWbNomenclaturesOut([]);
        }
      } finally {
        if (!cancelled) setWbNomenclaturesOutLoading(false);
      }
    })();

    return () => { cancelled = true; };
  }, [wbActionModal.isOpen, wbActionModal.promotion?.id, promoReload]);

  // Загрузка акций WB при открытии вкладки Wildberries
  useEffect(() => {
    if (activePromoMarketplace !== 'wb') return;
    let cancelled = false;
    const load = async () => {
      setWbActionsLoading(true);
      setWbActionsError(null);
      try {
        const res = await pricesApi.getWBActions();
        const data = res?.data ?? res;
        if (cancelled) return;
        setWbActions(Array.isArray(data) ? data : []);
        if (!Array.isArray(data) && res?.error) setWbActionsError(res.error);
      } catch (err) {
        if (!cancelled) {
          setWbActionsError(err.response?.data?.error || err.message || 'Ошибка загрузки акций WB');
          setWbActions([]);
        }
      } finally {
        if (!cancelled) setWbActionsLoading(false);
      }
    };
    load();
    return () => { cancelled = true; };
  }, [activePromoMarketplace]);

  useEffect(() => {
    if (activePromoMarketplace !== 'ym') return;
    let cancelled = false;
    (async () => {
      setYmPromosLoading(true);
      setYmPromosError(null);
      try {
        const res = await pricesApi.getYmPromos();
        if (cancelled) return;
        const data = res?.data ?? [];
        setYmPromos(Array.isArray(data) ? data : []);
        if (res?.ok === false) setYmPromosError(res.error || 'Ошибка загрузки акций');
      } catch (err) {
        if (!cancelled) {
          setYmPromosError(err.response?.data?.error || err.message || 'Ошибка загрузки акций Яндекс Маркета');
          setYmPromos([]);
        }
      } finally {
        if (!cancelled) setYmPromosLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [activePromoMarketplace]);

  useEffect(() => {
    if (!ymModal.isOpen || !ymModal.promo?.id) return;
    const silent = ymLoadedPromoId.current === String(ymModal.promo.id);
    ymLoadedPromoId.current = String(ymModal.promo.id);
    let cancelled = false;
    (async () => {
      if (!silent) setYmOffersLoading(true);
      setYmOffersError(null);
      try {
        const res = await pricesApi.getYmPromoOffers(ymModal.promo.id);
        if (cancelled) return;
        const data = res?.data ?? [];
        setYmOffers(Array.isArray(data) ? data : []);
        if (res?.ok === false) setYmOffersError(res.error || 'Ошибка загрузки товаров');
      } catch (err) {
        if (!cancelled) {
          setYmOffersError(err.response?.data?.error || err.message || 'Ошибка загрузки товаров');
          setYmOffers([]);
        }
      } finally {
        if (!cancelled) setYmOffersLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [ymModal.isOpen, ymModal.promo?.id, promoReload]);

  useEffect(() => {
    if (detailMp && detailMp !== activePromoMarketplace) setActivePromoMarketplace(detailMp);
  }, [detailMp, activePromoMarketplace]);

  useEffect(() => {
    setActionModalTab('participating');
    setWbActionModalTab('details');
    setYmModalTab('participating');
    setPromoNotice(null);
    setSelectedJoinIds(new Set());
  }, [detailMp, detailId]);

  useEffect(() => {
    setSelectedJoinIds(new Set());
  }, [actionModalTab, wbActionModalTab, ymModalTab]);

  const toggleJoinId = (id) => {
    const key = String(id);
    setSelectedJoinIds((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const selectJoinIds = (ids, on) => {
    const keys = ids.map(String);
    setSelectedJoinIds((prev) => {
      const next = new Set(prev);
      keys.forEach((key) => (on ? next.add(key) : next.delete(key)));
      return next;
    });
  };

  const joinSelectedRows = async (busyKey, rows, idOf, requestChunk) => {
    if (!rows.length) return;
    setPromoBusyKey(busyKey);
    setPromoNotice(null);
    const joinedIds = new Set();
    const blocked = [];
    const rejected = [];
    let error = '';
    try {
      for (const chunk of chunkList(rows, 100)) {
        const res = await requestChunk(chunk);
        const chunkBlocked = Array.isArray(res?.blocked) ? res.blocked : [];
        const chunkRejected = Array.isArray(res?.rejected) ? res.rejected : [];
        blocked.push(...chunkBlocked);
        rejected.push(...chunkRejected);
        const blockedIds = new Set(chunkBlocked.map((item) => String(
          item?.ozonProductId ?? item?.product_id ?? item?.nmId ?? item?.offerId ?? item?.offer_id ?? ''
        )));
        const rejectedIds = new Set(chunkRejected.map((item) => String(
          item?.product_id ?? item?.ozonProductId ?? item?.nmId ?? item?.offerId ?? item?.offer_id ?? item?.id ?? ''
        )));
        const chunkAdded = Number(res?.added) || 0;
        if (res?.ok === false && chunkAdded === 0) {
          error = res?.error || error || 'Не удалось добавить';
          continue;
        }
        chunk.forEach((row) => {
          const id = String(idOf(row));
          if (!blockedIds.has(id) && !rejectedIds.has(id)) joinedIds.add(id);
        });
      }
      if (!joinedIds.size) {
        setPromoNotice({ type: 'error', text: error || 'Не удалось добавить выбранные товары' });
        return;
      }
      const skipped = blocked.length + rejected.length;
      setPromoNotice({
        type: 'ok',
        text: `Вошли: ${joinedIds.size}.${skipped ? ` Не вошли: ${skipped}.` : ''}${error ? ` ${error}` : ''}`,
      });
      setSelectedJoinIds(new Set());
      return joinedIds;
    } catch (err) {
      setPromoNotice({
        type: 'error',
        text: err.response?.data?.error || err.message || 'Не удалось выполнить действие',
      });
      return null;
    } finally {
      setPromoBusyKey('');
    }
  };

  const runPromoAction = async (key, fn, onSuccess, { reload = true } = {}) => {
    setPromoBusyKey(key);
    setPromoNotice(null);
    try {
      const res = await fn();
      if (res?.ok === false) {
        setPromoNotice({ type: 'error', text: res.error || 'Не удалось выполнить действие' });
      } else {
        onSuccess?.(res);
        const skipped = Array.isArray(res?.blocked) && res.blocked.length ? ` Не вошли: ${res.blocked.length}.` : '';
        setPromoNotice({ type: 'ok', text: res?.notice || `Готово.${skipped}` });
        if (reload) setPromoReload((n) => n + 1);
      }
    } catch (err) {
      setPromoNotice({
        type: 'error',
        text: err.response?.data?.error || err.message || 'Не удалось выполнить действие',
      });
    } finally {
      setPromoBusyKey('');
    }
  };

  const ozonJoinable = joinableFirst(actionCandidates).filter((row) => !row.join_block_reason);
  const wbJoinable = joinableFirst(wbNomenclaturesOut).filter((row) => row.our_product_id && !row.join_block_reason);
  const ymJoinable = joinableFirst(ymOffers.filter((row) => !row.participating)).filter((row) => !row.join_block_reason);

  const joinSelectedOzon = async () => {
    const rows = ozonJoinable.filter((row) => selectedJoinIds.has(String(row.id)));
    const joinedIds = await joinSelectedRows('ozon-in-bulk', rows, (row) => row.id, (chunk) => (
      pricesApi.joinOzonAction(actionModal.action.id, chunk.map((row) => ({
        ozonProductId: row.id,
        actionPrice: row.entry_price ?? ozonDisplayActionPrice(row),
        ourProductId: row.our_product_id,
        stock: row.stock,
      })))
    ));
    if (!joinedIds?.size) return;
    setActionCandidates((list) => list.filter((row) => !joinedIds.has(String(row.id))));
    setActionProducts((list) => {
      const have = new Set(list.map((row) => String(row.id)));
      const extra = rows
        .filter((row) => joinedIds.has(String(row.id)) && !have.has(String(row.id)))
        .map((row) => ({ ...row, action_price: row.entry_price ?? ozonDisplayActionPrice(row) }));
      return extra.length ? [...extra, ...list] : list;
    });
  };

  const joinSelectedWb = async () => {
    const rows = wbJoinable.filter((row) => selectedJoinIds.has(String(row.id)));
    const joinedIds = await joinSelectedRows('wb-in-bulk', rows, (row) => row.id, (chunk) => (
      pricesApi.joinWbPromotion(wbActionModal.promotion.id, chunk.map((row) => ({
        nmId: row.id,
        planPrice: row.entry_price ?? row.planPrice,
        ourProductId: row.our_product_id,
      })))
    ));
    if (joinedIds?.size) setPromoReload((n) => n + 1);
  };

  const joinSelectedYm = async () => {
    const rows = ymJoinable.filter((row) => selectedJoinIds.has(String(row.offer_id)));
    const joinedIds = await joinSelectedRows('ym-in-bulk', rows, (row) => row.offer_id, (chunk) => (
      pricesApi.joinYmPromo(ymModal.promo.id, chunk.map((row) => ({
        offerId: row.offer_id,
        promoPrice: row.max_promo_price ?? row.entry_price,
      })))
    ));
    if (joinedIds?.size) setPromoReload((n) => n + 1);
  };

  const noticeBox = promoNotice ? (
    <p style={{ color: promoNotice.type === 'error' ? 'var(--danger, #ef4444)' : 'var(--success, #22c55e)', marginBottom: 12 }}>
      {promoNotice.text}
    </p>
  ) : null;

  return (
    <div className="card">
      {!detailId && (<>
      <PageHeading iconClass="pe-7s-cash">Акции</PageHeading>
      <p className="subtitle">
        Акции маркетплейсов. В списке счётчики — как отдаёт МП; внутри акции — только товары, связанные с каталогом MySell. Вход закрыт, если цена ниже минимума.
        {' · '}
        <Link to="/prices" style={{ color: 'var(--primary)' }}>Минимальные цены</Link>
      </p>

      <div className="erp-filter-row promo-mp-tabs" role="tablist" aria-label="Маркетплейс">
        {PROMO_MARKETPLACES.map(({ key, label, shortLabel }) => {
          const active = activePromoMarketplace === key;
          return (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={active}
              className={`erp-filter-btn promo-mp-tab promo-mp-tab--${key}${active ? ' promo-mp-tab--active' : ''}`}
              onClick={() => setActivePromoMarketplace(key)}
            >
              <span className={`mp-badge ${key}`}>{shortLabel}</span>
              <span className="erp-filter-btn__label">{label}</span>
            </button>
          );
        })}
      </div>

      {/* Контент вкладки Ozon */}
      {activePromoMarketplace === 'ozon' && (
        <div className="prices-table-container" style={{ marginTop: '16px' }}>
          {ozonActionsLoading ? (
            <p style={{ color: 'var(--muted)' }}>Загрузка акций...</p>
          ) : ozonActionsError ? (
            <p style={{ color: 'var(--danger, #ef4444)' }}>⚠️ {ozonActionsError}</p>
          ) : ozonActions.length === 0 ? (
            <p style={{ color: 'var(--muted)' }}>Акций нет</p>
          ) : (
            <table className="prices-table table">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Название</th>
                  <th>Тип</th>
                  <th>Начало</th>
                  <th>Окончание</th>
                  <th title="Товары уже в акции (данные Ozon)">В акции</th>
                  <th title="Товары, которые можно добавить (данные Ozon)">Доступно</th>
                </tr>
              </thead>
              <tbody>
                {ozonActions.map((a) => (
                  <tr
                    key={a.id}
                    onClick={() => openPromo('ozon', a.id)}
                    style={{ cursor: 'pointer' }}
                    title="Нажмите, чтобы открыть товары акции"
                  >
                    <td style={{ fontSize: '13px', color: 'var(--muted)' }}>{a.id}</td>
                    <td>{a.title || '—'}</td>
                    <td title={a.action_type || a.discount_type || undefined}>{ozonActionTypeLabel(a)}</td>
                    <td style={{ fontSize: '13px' }}>
                      {a.date_start ? new Date(a.date_start).toLocaleDateString('ru-RU') : '—'}
                    </td>
                    <td style={{ fontSize: '13px' }}>
                      {a.date_end ? new Date(a.date_end).toLocaleDateString('ru-RU') : '—'}
                    </td>
                    <td style={{ textAlign: 'center' }}>{promoCount(a.participating_products_count)}</td>
                    <td style={{ textAlign: 'center' }}>{promoCount(a.potential_products_count)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {activePromoMarketplace === 'wb' && (
        <div className="prices-table-container" style={{ marginTop: '16px' }}>
          {wbActionsLoading ? (
            <p style={{ color: 'var(--muted)' }}>Загрузка акций WB...</p>
          ) : wbActionsError ? (
            <p style={{ color: 'var(--danger, #ef4444)' }}>⚠️ {wbActionsError}</p>
          ) : wbActions.length === 0 ? (
            <p style={{ color: 'var(--muted)' }}>Акций WB нет</p>
          ) : (
            <table className="prices-table table">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Название</th>
                  <th>Тип</th>
                  <th>Начало</th>
                  <th>Окончание</th>
                  <th title="Товаров в акции">В акции</th>
                  <th title="Товаров не в акции (могут участвовать)">Не в акции</th>
                  <th>% участия</th>
                </tr>
              </thead>
              <tbody>
                {wbActions.map((a) => (
                  <tr
                    key={a.id}
                    style={{ cursor: 'pointer' }}
                    onClick={() => openPromo('wb', a.id)}
                    title="Нажмите, чтобы открыть детали акции"
                  >
                    <td style={{ fontSize: '13px', color: 'var(--muted)' }}>{a.id}</td>
                    <td>{a.name || '—'}</td>
                    <td title={a.type || undefined}>{promoTypeLabel(a.type, WB_PROMO_TYPE)}</td>
                    <td style={{ fontSize: '13px' }}>
                      {a.startDateTime ? new Date(a.startDateTime).toLocaleDateString('ru-RU') : '—'}
                    </td>
                    <td style={{ fontSize: '13px' }}>
                      {a.endDateTime ? new Date(a.endDateTime).toLocaleDateString('ru-RU') : '—'}
                    </td>
                    <td style={{ textAlign: 'center' }}>{promoCount(a.inPromoActionTotal ?? a.inPromoActionLeftovers)}</td>
                    <td style={{ textAlign: 'center' }}>{promoCount(a.notInPromoActionTotal ?? a.notInPromoActionLeftovers)}</td>
                    <td style={{ textAlign: 'center' }}>
                      {Number.isFinite(Number(a.participationPercentage))
                        ? `${Number(a.participationPercentage)}%`
                        : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
      {activePromoMarketplace === 'ym' && (
        <div className="prices-table-container" style={{ marginTop: '16px' }}>
          {ymPromosLoading ? (
            <p style={{ color: 'var(--muted)' }}>Загрузка акций Яндекс Маркета...</p>
          ) : ymPromosError ? (
            <p style={{ color: 'var(--danger, #ef4444)' }}>⚠️ {ymPromosError}</p>
          ) : ymPromos.length === 0 ? (
            <p style={{ color: 'var(--muted)' }}>Акций Яндекс Маркета нет</p>
          ) : (
            <table className="prices-table table">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Название</th>
                  <th>Начало</th>
                  <th>Окончание</th>
                  <th title="Товары уже в акции (данные Яндекс Маркета)">В акции</th>
                  <th title="Товары, которые можно добавить (данные Яндекс Маркета)">Доступно</th>
                </tr>
              </thead>
              <tbody>
                {ymPromos.map((a) => (
                  <tr
                    key={a.id}
                    style={{ cursor: 'pointer' }}
                    onClick={() => openPromo('ym', a.id)}
                    title="Открыть товары акции"
                  >
                    <td style={{ fontSize: '13px', color: 'var(--muted)' }}>{a.id}</td>
                    <td>{a.name || '—'}</td>
                    <td style={{ fontSize: '13px' }}>{a.period?.fromDate ? new Date(a.period.fromDate).toLocaleDateString('ru-RU') : (a.period?.dateTimeFrom ? new Date(a.period.dateTimeFrom).toLocaleDateString('ru-RU') : '—')}</td>
                    <td style={{ fontSize: '13px' }}>{a.period?.toDate ? new Date(a.period.toDate).toLocaleDateString('ru-RU') : (a.period?.dateTimeTo ? new Date(a.period.dateTimeTo).toLocaleDateString('ru-RU') : '—')}</td>
                    <td style={{ textAlign: 'center' }}>{promoCount(a.assortmentInfo?.activeOffers ?? a.activeOffers)}</td>
                    <td style={{ textAlign: 'center' }}>{promoCount(a.assortmentInfo?.potentialOffers ?? a.potentialOffers)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
      </>)}

      {actionModal.isOpen && (
      <>
        <p style={{ margin: '0 0 8px' }}>
          <Link to="/prices/promotions" style={{ color: 'var(--primary)', fontSize: 14 }}>← Все акции</Link>
        </p>
        <PageHeading iconClass="pe-7s-cash">Акция: {actionModal.action.title || actionModal.action.id}</PageHeading>
        <div style={{ marginBottom: '12px', display: 'flex', gap: '8px', borderBottom: '1px solid var(--border)', paddingBottom: '8px' }}>
          <button type="button" onClick={() => setActionModalTab('participating')} style={promoTabStyle(actionModalTab === 'participating', '#005bff')}>
            Участвующие
            {tabCountLabel(actionProducts.length, actionModal.action?.participating_products_count)}
          </button>
          <button type="button" onClick={() => setActionModalTab('candidates')} style={promoTabStyle(actionModalTab === 'candidates', '#005bff')}>
            Доступные
            {tabCountLabel(actionCandidates.length, actionModal.action?.potential_products_count)}
          </button>
        </div>
        <p style={{ color: 'var(--muted)', fontSize: '12px', margin: '0 0 10px' }}>
          В таблице только товары, привязанные к каталогу MySell; цифры «на МП» — полный счётчик Ozon.
          У товара одна предельная цена: вход по цене акции обновляет её и в разделе «Цены». Если она не выше требуемой цены акции, товар участвует; чтобы выйти — поднимите предельную цену выше этого порога или снимите товар с акции. У эластичного бустинга шкала: чем ниже цена, тем выше процент. Края присылает Ozon, промежуточные цены считаются по прямой между ними.
        </p>
        {noticeBox}
        {actionModalTab === 'participating' && (
          <div className="prices-table-container">
            {actionProductsLoading ? (
              <p style={{ color: 'var(--muted)' }}>Загрузка...</p>
            ) : actionProductsError ? (
              <p style={{ color: 'var(--danger, #ef4444)' }}>⚠️ {actionProductsError}</p>
            ) : actionProducts.length === 0 ? (
              <p style={{ color: 'var(--muted)' }}>Нет товаров из нашей системы, участвующих в этой акции</p>
            ) : (
              <div style={{ overflowX: 'auto', maxWidth: '100%' }}>
                <table className="prices-table table">
                  <thead>
                    <tr>
                      <th></th>
                      <th>Наш товар</th>
                      <th>Артикул</th>
                      <th>ID Ozon</th>
                      <th title="Минимальная цена из карточки товара">Мин. цена, ₽</th>
                      <th title="Чистая прибыль при продаже по цене входа в акцию. Под цифрой — мин. наценка из карточки">Прибыль, ₽</th>
                      <th>Цена, ₽</th>
                      <th title="У участвующих — текущая цена в акции. У доступных Ozon отдаёт 0 — показываем предлагаемую цену входа">
                        Цена по акции, ₽
                      </th>
                      <th title="Цена выше рекомендуемой">⚠ Превышена</th>
                      <th title="Для обычных акций — alert_max_action_price. Для эластичного бустинга Ozon отдаёт 0; берём max_action_price / цену мин. бустинга">
                        Предлагаемая цена входа, ₽
                      </th>
                      <th>Макс. цена акции, ₽</th>
                      <th>Режим</th>
                      <th>Мин. остаток</th>
                      <th>Остаток</th>
                      <th title="Ползунок по прямой между краями Ozon. Слева меньший бустинг, справа больший. Рядом цена и прибыль при продаже по ней">
                        Бустинг
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {actionProducts.map((p) => (
                      <tr key={p.id} style={p.below_floor || p.alert_max_action_price_failed ? { backgroundColor: 'rgba(239,68,68,0.08)' } : undefined}>
                        <td>
                          <button
                            type="button"
                            disabled={promoBusyKey === `ozon-out-${p.id}`}
                            onClick={() => runPromoAction(`ozon-out-${p.id}`, () => pricesApi.leaveOzonAction(actionModal.action.id, [{
                              ozonProductId: p.id,
                              price: p.price,
                              maxActionPrice: p.max_action_price,
                              floor: p.floor ?? p.card_min,
                            }]))}
                            title="Снять с акции. Для бустинга Ozon не даёт исключить товар: предельная цена поднимается до обычной цены"
                            style={{ padding: '4px 8px', fontSize: 12 }}
                          >
                            {promoBusyKey === `ozon-out-${p.id}` ? '...' : 'Выйти'}
                          </button>
                        </td>
                        <td style={{ maxWidth: '200px', overflow: 'hidden', textOverflow: 'ellipsis' }} title={p.our_product_name || ''}>
                          {p.our_product_id != null ? (
                            <Link
                              to={productCardPath(p.our_product_id)}
                              title="Открыть карточку товара"
                              style={{ color: 'inherit', textDecoration: 'underline' }}
                            >
                              {p.our_product_name || '—'}
                            </Link>
                          ) : (
                            p.our_product_name || '—'
                          )}
                        </td>
                        <td style={{ fontSize: '13px', color: 'var(--muted)' }}>
                          {p.our_product_id != null ? (
                            <Link
                              to={productCardPath(p.our_product_id)}
                              title="Открыть карточку товара"
                              style={{ color: 'inherit', textDecoration: 'underline' }}
                            >
                              {p.our_sku ?? p.offer_id ?? '—'}
                            </Link>
                          ) : (
                            p.our_sku ?? p.offer_id ?? '—'
                          )}
                        </td>
                        <td style={{ fontSize: '12px', color: 'var(--muted)' }}>{p.id}</td>
                        <td>{minPriceCell(p)}</td>
                        <td>{profitCell(p)}</td>
                        <td>{formatRub(p.price)}</td>
                        <td>{formatRub(p.entry_price ?? ozonDisplayActionPrice(p))}</td>
                        <td title={p.alert_max_action_price_failed ? 'Цена выше рекомендуемой, товар может быть исключён' : ''}>{p.alert_max_action_price_failed ? '⚠ Да' : '—'}</td>
                        <td title={Number(p.alert_max_action_price) > 0 ? 'alert_max_action_price' : 'Для эластичного бустинга: max_action_price / price_min_elastic'}>
                          {formatRub(ozonSuggestedEntryPrice(p))}
                        </td>
                        <td>{formatRub(p.max_action_price)}</td>
                        <td style={{ fontSize: '12px' }}>{p.add_mode || '—'}</td>
                        <td>{p.min_stock != null ? p.min_stock : '—'}</td>
                        <td>{p.stock != null ? p.stock : '—'}</td>
                        <td><BoostSlider row={p} promoBusyKey={promoBusyKey} onSet={(level) => runPromoAction(`ozon-boost-${p.id}-${level.boost}`, () => pricesApi.setOzonActionPrice(actionModal.action.id, [{
                          ozonProductId: p.id,
                          actionPrice: level.price,
                          boost: level.boost,
                          ourProductId: p.our_product_id,
                        }]))} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
        {actionModalTab === 'candidates' && (
          <div className="prices-table-container">
            {actionCandidatesLoading ? (
              <p style={{ color: 'var(--muted)' }}>Загрузка...</p>
            ) : actionCandidatesError ? (
              <p style={{ color: actionCandidatesError.startsWith('Ozon не отдаёт') ? 'var(--muted)' : 'var(--danger, #ef4444)' }}>
                {actionCandidatesError.startsWith('Ozon не отдаёт') ? actionCandidatesError : `⚠️ ${actionCandidatesError}`}
              </p>
            ) : actionCandidates.length === 0 ? (
              <p style={{ color: 'var(--muted)' }}>Нет товаров из нашей системы, доступных к добавлению в эту акцию</p>
            ) : (
              <div style={{ overflowX: 'auto', maxWidth: '100%' }}>
                <div style={{ display: 'flex', gap: 12, alignItems: 'center', marginBottom: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    disabled={!ozonJoinable.some((row) => selectedJoinIds.has(String(row.id))) || promoBusyKey === 'ozon-in-bulk'}
                    onClick={joinSelectedOzon}
                    style={{ padding: '6px 12px', fontSize: 13 }}
                  >
                    {promoBusyKey === 'ozon-in-bulk'
                      ? 'Входим...'
                      : `Войти выбранными (${ozonJoinable.filter((row) => selectedJoinIds.has(String(row.id))).length})`}
                  </button>
                  <span style={{ color: 'var(--muted)', fontSize: 12 }}>
                    Отметьте товары и войдите одним действием. Строки ниже минимальной цены не выбираются.
                  </span>
                </div>
                <table className="prices-table table">
                  <thead>
                    <tr>
                      <th>
                        <SelectJoinBox
                          checked={ozonJoinable.length > 0 && ozonJoinable.every((row) => selectedJoinIds.has(String(row.id)))}
                          indeterminate={ozonJoinable.some((row) => selectedJoinIds.has(String(row.id)))}
                          disabled={!ozonJoinable.length || promoBusyKey === 'ozon-in-bulk'}
                          label="Выбрать все, кто может войти"
                          onChange={(event) => selectJoinIds(ozonJoinable.map((row) => row.id), event.target.checked)}
                        />
                      </th>
                      <th></th>
                      <th>Наш товар</th>
                      <th>Артикул</th>
                      <th>ID Ozon</th>
                      <th title="Минимальная цена из карточки товара">Мин. цена, ₽</th>
                      <th title="Чистая прибыль при продаже по цене входа в акцию. Под цифрой — мин. наценка из карточки">Прибыль, ₽</th>
                      <th>Цена, ₽</th>
                      <th title="У участвующих — текущая цена в акции. У доступных Ozon отдаёт 0 — показываем предлагаемую цену входа">
                        Цена по акции, ₽
                      </th>
                      <th title="Цена выше рекомендуемой">⚠ Превышена</th>
                      <th title="Для обычных акций — alert_max_action_price. Для эластичного бустинга Ozon отдаёт 0; берём max_action_price / цену мин. бустинга">
                        Предлагаемая цена входа, ₽
                      </th>
                      <th>Макс. цена акции, ₽</th>
                      <th>Режим</th>
                      <th>Мин. остаток</th>
                      <th>Остаток</th>
                      <th title="Ползунок по прямой между краями Ozon. Слева меньший бустинг, справа больший. Рядом цена и прибыль при продаже по ней">
                        Бустинг
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {joinableFirst(actionCandidates).map((p) => (
                      <tr key={p.id} style={p.below_floor || p.alert_max_action_price_failed ? { backgroundColor: 'rgba(239,68,68,0.08)' } : undefined}>
                        <td>
                          <SelectJoinBox
                            checked={selectedJoinIds.has(String(p.id))}
                            disabled={Boolean(p.join_block_reason) || promoBusyKey === 'ozon-in-bulk'}
                            label={`Выбрать ${p.our_sku || p.our_product_name || p.id}`}
                            onChange={() => toggleJoinId(p.id)}
                          />
                        </td>
                        <td>
                          <button
                            type="button"
                            disabled={Boolean(p.join_block_reason) || promoBusyKey === `ozon-in-${p.id}` || promoBusyKey === 'ozon-in-bulk'}
                            title={joinTitle(p)}
                            onClick={(e) => {
                              e.preventDefault();
                              const joined = {
                                ...p,
                                action_price: p.entry_price ?? ozonDisplayActionPrice(p),
                              };
                              runPromoAction(`ozon-in-${p.id}`, () => pricesApi.joinOzonAction(actionModal.action.id, [{
                                ozonProductId: p.id,
                                actionPrice: joined.action_price,
                                ourProductId: p.our_product_id,
                                stock: p.stock,
                              }]), () => {
                                setActionCandidates((list) => list.filter((row) => String(row.id) !== String(p.id)));
                                setActionProducts((list) => (
                                  list.some((row) => String(row.id) === String(p.id)) ? list : [joined, ...list]
                                ));
                              }, { reload: false });
                            }}
                            style={{
                              padding: '4px 8px',
                              fontSize: 12,
                              whiteSpace: 'nowrap',
                              color: p.join_block_reason ? 'var(--danger, #b91c1c)' : undefined,
                            }}
                          >
                            {joinButtonLabel(p, promoBusyKey === `ozon-in-${p.id}`)}
                          </button>
                        </td>
                        <td style={{ maxWidth: '200px', overflow: 'hidden', textOverflow: 'ellipsis' }} title={p.our_product_name || ''}>{p.our_product_name || '—'}</td>
                        <td style={{ fontSize: '13px', color: 'var(--muted)' }}>{p.our_sku ?? p.offer_id ?? '—'}</td>
                        <td style={{ fontSize: '12px', color: 'var(--muted)' }}>{p.id}</td>
                        <td>{minPriceCell(p)}</td>
                        <td>{profitCell(p)}</td>
                        <td>{formatRub(p.price)}</td>
                        <td>{formatRub(p.entry_price ?? ozonDisplayActionPrice(p))}</td>
                        <td title={p.alert_max_action_price_failed ? 'Цена выше рекомендуемой' : ''}>{p.alert_max_action_price_failed ? '⚠ Да' : '—'}</td>
                        <td title={Number(p.alert_max_action_price) > 0 ? 'alert_max_action_price' : 'Для эластичного бустинга: max_action_price / price_min_elastic'}>
                          {formatRub(ozonSuggestedEntryPrice(p))}
                        </td>
                        <td>{formatRub(p.max_action_price)}</td>
                        <td style={{ fontSize: '12px' }}>{p.add_mode || '—'}</td>
                        <td>{p.min_stock != null ? p.min_stock : '—'}</td>
                        <td>{p.stock != null ? p.stock : '—'}</td>
                        <td><BoostSlider row={p} promoBusyKey={promoBusyKey} onSet={(level) => runPromoAction(`ozon-boost-${p.id}-${level.boost}`, () => pricesApi.setOzonActionPrice(actionModal.action.id, [{
                          ozonProductId: p.id,
                          actionPrice: level.price,
                          boost: level.boost,
                          ourProductId: p.our_product_id,
                        }]))} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </>)}

      {wbActionModal.isOpen && (
      <>
        <p style={{ margin: '0 0 8px' }}>
          <Link to="/prices/promotions" style={{ color: 'var(--primary)', fontSize: 14 }}>← Все акции</Link>
        </p>
        <PageHeading iconClass="pe-7s-cash">Акция WB: {wbActionModal.promotion.name || wbActionModal.promotion.id}</PageHeading>
        <div style={{ marginBottom: '12px', display: 'flex', gap: '8px', borderBottom: '1px solid var(--border)', paddingBottom: '8px' }}>
          <button type="button" onClick={() => setWbActionModalTab('details')} style={promoTabStyle(wbActionModalTab === 'details', '#cb11ab')}>
            Детали
          </button>
          <button type="button" onClick={() => setWbActionModalTab('participating')} style={promoTabStyle(wbActionModalTab === 'participating', '#cb11ab')}>
            Участвующие
            {tabCountLabel(
              wbNomenclaturesIn.length,
              wbActionDetails?.inPromoActionTotal ?? wbActionModal.promotion?.inPromoActionTotal
            )}
          </button>
          <button type="button" onClick={() => setWbActionModalTab('candidates')} style={promoTabStyle(wbActionModalTab === 'candidates', '#cb11ab')}>
            Доступные
            {tabCountLabel(
              wbNomenclaturesOut.length,
              wbActionDetails?.notInPromoActionTotal ?? wbActionModal.promotion?.notInPromoActionTotal
            )}
          </button>
        </div>
        {noticeBox}
        <p style={{ color: 'var(--muted)', fontSize: 12, marginTop: 0 }}>
          Выйти из акции Wildberries через API нельзя: площадка принимает только добавление. Убрать товар можно в кабинете WB. Автоакции список товаров не отдают.
        </p>

        {wbActionModalTab === 'details' && (
          <>
            {wbActionDetailsLoading ? (
              <p style={{ color: 'var(--muted)' }}>Загрузка деталей акции...</p>
            ) : wbActionDetailsError ? (
              <p style={{ color: 'var(--danger, #ef4444)' }}>⚠️ {wbActionDetailsError}</p>
            ) : wbActionDetails ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                {wbActionDetails.description && (
                  <div>
                    <strong style={{ color: 'var(--muted)', fontSize: '12px', textTransform: 'uppercase' }}>Описание</strong>
                    <p style={{ margin: '6px 0 0', whiteSpace: 'pre-wrap' }}>{wbActionDetails.description}</p>
                  </div>
                )}
                {Array.isArray(wbActionDetails.advantages) && wbActionDetails.advantages.length > 0 && (
                  <div>
                    <strong style={{ color: 'var(--muted)', fontSize: '12px', textTransform: 'uppercase' }}>Преимущества</strong>
                    <ul style={{ margin: '6px 0 0', paddingLeft: '20px' }}>
                      {wbActionDetails.advantages.map((adv, i) => (
                        <li key={i}>{adv}</li>
                      ))}
                    </ul>
                  </div>
                )}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '16px 24px' }}>
                  <div>
                    <span style={{ color: 'var(--muted)', fontSize: '12px' }}>Тип</span>
                    <div title={wbActionDetails.type || undefined}>{promoTypeLabel(wbActionDetails.type, WB_PROMO_TYPE)}</div>
                  </div>
                  <div>
                    <span style={{ color: 'var(--muted)', fontSize: '12px' }}>Начало</span>
                    <div>{wbActionDetails.startDateTime ? new Date(wbActionDetails.startDateTime).toLocaleString('ru-RU') : '—'}</div>
                  </div>
                  <div>
                    <span style={{ color: 'var(--muted)', fontSize: '12px' }}>Окончание</span>
                    <div>{wbActionDetails.endDateTime ? new Date(wbActionDetails.endDateTime).toLocaleString('ru-RU') : '—'}</div>
                  </div>
                  <div>
                    <span style={{ color: 'var(--muted)', fontSize: '12px' }}>В акции (остаток / всего)</span>
                    <div>{wbActionDetails.inPromoActionLeftovers != null || wbActionDetails.inPromoActionTotal != null ? `${wbActionDetails.inPromoActionLeftovers ?? '—'} / ${wbActionDetails.inPromoActionTotal ?? '—'}` : '—'}</div>
                  </div>
                  <div>
                    <span style={{ color: 'var(--muted)', fontSize: '12px' }}>Не в акции (остаток / всего)</span>
                    <div>{wbActionDetails.notInPromoActionLeftovers != null || wbActionDetails.notInPromoActionTotal != null ? `${wbActionDetails.notInPromoActionLeftovers ?? '—'} / ${wbActionDetails.notInPromoActionTotal ?? '—'}` : '—'}</div>
                  </div>
                  <div>
                    <span style={{ color: 'var(--muted)', fontSize: '12px' }}>% участия</span>
                    <div>{wbActionDetails.participationPercentage != null ? `${wbActionDetails.participationPercentage}%` : '—'}</div>
                  </div>
                  {wbActionDetails.exceptionProductsCount != null && (
                    <div>
                      <span style={{ color: 'var(--muted)', fontSize: '12px' }}>Исключённых товаров</span>
                      <div>{wbActionDetails.exceptionProductsCount}</div>
                    </div>
                  )}
                </div>
                {Array.isArray(wbActionDetails.ranging) && wbActionDetails.ranging.length > 0 && (
                  <div>
                    <strong style={{ color: 'var(--muted)', fontSize: '12px', textTransform: 'uppercase' }}>Ранжирование</strong>
                    <div style={{ overflowX: 'auto', marginTop: '8px' }}>
                      <table className="prices-table table" style={{ minWidth: '280px' }}>
                        <thead>
                          <tr>
                            <th>Условие</th>
                            <th>% участия</th>
                            <th>Буст</th>
                          </tr>
                        </thead>
                        <tbody>
                          {wbActionDetails.ranging.map((r, i) => (
                            <tr key={i}>
                              <td>{r.condition || '—'}</td>
                              <td>{r.participationRate != null ? `${r.participationRate}%` : '—'}</td>
                              <td>{r.boost != null ? r.boost : '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <p style={{ color: 'var(--muted)' }}>Нет деталей по акции</p>
            )}
          </>
        )}

        {wbActionModalTab === 'participating' && (
          <div className="prices-table-container">
            {wbNomenclaturesInLoading ? (
              <p style={{ color: 'var(--muted)' }}>Загрузка товаров в акции...</p>
            ) : wbNomenclaturesInError ? (
              <p style={{ color: 'var(--danger, #ef4444)' }}>⚠️ {wbNomenclaturesInError}</p>
            ) : wbNomenclaturesIn.length === 0 ? (
              <p style={{ color: 'var(--muted)' }}>
                {wbNomenclaturesInNotApplicable
                  ? 'Для этой акции список товаров недоступен (например, авто-акция).'
                  : 'Нет товаров, участвующих в этой акции'}
              </p>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table className="prices-table table">
                  <thead>
                    <tr>
                      <th>Товар</th>
                      <th>ID (nm)</th>
                      <th>Мин. цена, ₽</th>
                      <th title="Чистая прибыль при продаже по плановой цене акции. Под цифрой — мин. наценка из карточки">Прибыль, ₽</th>
                      <th>Цена, ₽</th>
                      <th>План. цена, ₽</th>
                      <th>Скидка, %</th>
                      <th>План. скидка, %</th>
                    </tr>
                  </thead>
                  <tbody>
                    {wbNomenclaturesIn.map((n) => (
                      <tr key={n.id} style={n.below_floor ? { backgroundColor: 'rgba(239,68,68,0.08)' } : undefined}>
                        <td>{n.our_sku || n.our_product_name || '—'}</td>
                        <td style={{ fontSize: '13px', color: 'var(--muted)' }}>{n.id}</td>
                        <td>{minPriceCell(n)}</td>
                        <td>{profitCell(n)}</td>
                        <td>{n.price != null ? `${n.price}` : '—'}</td>
                        <td>{n.planPrice != null ? `${n.planPrice}` : '—'}</td>
                        <td>{n.discount != null ? `${n.discount}%` : '—'}</td>
                        <td>{n.planDiscount != null ? `${n.planDiscount}%` : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {wbActionModalTab === 'candidates' && (
          <div className="prices-table-container">
            {wbNomenclaturesOutLoading ? (
              <p style={{ color: 'var(--muted)' }}>Загрузка товаров, доступных к акции...</p>
            ) : wbNomenclaturesOutError ? (
              <p style={{ color: 'var(--danger, #ef4444)' }}>⚠️ {wbNomenclaturesOutError}</p>
            ) : wbNomenclaturesOut.length === 0 ? (
              <p style={{ color: 'var(--muted)' }}>
                {wbNomenclaturesOutNotApplicable
                  ? 'Для этой акции список товаров недоступен (например, авто-акция).'
                  : 'Нет товаров, доступных к добавлению в эту акцию'}
              </p>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <div style={{ display: 'flex', gap: 12, alignItems: 'center', marginBottom: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    disabled={!wbJoinable.some((row) => selectedJoinIds.has(String(row.id))) || promoBusyKey === 'wb-in-bulk'}
                    onClick={joinSelectedWb}
                    style={{ padding: '6px 12px', fontSize: 13 }}
                  >
                    {promoBusyKey === 'wb-in-bulk'
                      ? 'Входим...'
                      : `Войти выбранными (${wbJoinable.filter((row) => selectedJoinIds.has(String(row.id))).length})`}
                  </button>
                  <span style={{ color: 'var(--muted)', fontSize: 12 }}>
                    Отметьте товары и войдите одним действием. Строки ниже минимальной цены не выбираются.
                  </span>
                </div>
                <table className="prices-table table">
                  <thead>
                    <tr>
                      <th>
                        <SelectJoinBox
                          checked={wbJoinable.length > 0 && wbJoinable.every((row) => selectedJoinIds.has(String(row.id)))}
                          indeterminate={wbJoinable.some((row) => selectedJoinIds.has(String(row.id)))}
                          disabled={!wbJoinable.length || promoBusyKey === 'wb-in-bulk'}
                          label="Выбрать все, кто может войти"
                          onChange={(event) => selectJoinIds(wbJoinable.map((row) => row.id), event.target.checked)}
                        />
                      </th>
                      <th></th>
                      <th>Товар</th>
                      <th>ID (nm)</th>
                      <th>Мин. цена, ₽</th>
                      <th title="Чистая прибыль при продаже по плановой цене акции. Под цифрой — мин. наценка из карточки">Прибыль, ₽</th>
                      <th>Цена, ₽</th>
                      <th>План. цена, ₽</th>
                      <th>Скидка, %</th>
                      <th>План. скидка, %</th>
                    </tr>
                  </thead>
                  <tbody>
                    {joinableFirst(wbNomenclaturesOut).map((n) => (
                      <tr key={n.id} style={n.below_floor ? { backgroundColor: 'rgba(239,68,68,0.08)' } : undefined}>
                        <td>
                          <SelectJoinBox
                            checked={selectedJoinIds.has(String(n.id))}
                            disabled={Boolean(n.join_block_reason) || !n.our_product_id || promoBusyKey === 'wb-in-bulk'}
                            label={`Выбрать ${n.our_sku || n.our_product_name || n.id}`}
                            onChange={() => toggleJoinId(n.id)}
                          />
                        </td>
                        <td>
                          <button
                            type="button"
                            disabled={Boolean(n.join_block_reason) || !n.our_product_id || promoBusyKey === `wb-in-${n.id}` || promoBusyKey === 'wb-in-bulk'}
                            title={n.our_product_id ? joinTitle(n) : 'Товар не найден в каталоге'}
                            onClick={() => runPromoAction(`wb-in-${n.id}`, () => pricesApi.joinWbPromotion(wbActionModal.promotion.id, [{
                              nmId: n.id,
                              planPrice: n.entry_price ?? n.planPrice,
                              ourProductId: n.our_product_id,
                            }]))}
                            style={{ padding: '4px 8px', fontSize: 12 }}
                          >
                            {promoBusyKey === `wb-in-${n.id}` ? '...' : 'Войти'}
                          </button>
                        </td>
                        <td>{n.our_sku || n.our_product_name || '—'}</td>
                        <td style={{ fontSize: '13px', color: 'var(--muted)' }}>{n.id}</td>
                        <td>{minPriceCell(n)}</td>
                        <td>{profitCell(n)}</td>
                        <td>{n.price != null ? `${n.price}` : '—'}</td>
                        <td>{n.planPrice != null ? `${n.planPrice}` : '—'}</td>
                        <td>{n.discount != null ? `${n.discount}%` : '—'}</td>
                        <td>{n.planDiscount != null ? `${n.planDiscount}%` : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </>)}

      {ymModal.isOpen && (
      <>
        <p style={{ margin: '0 0 8px' }}>
          <Link to="/prices/promotions" style={{ color: 'var(--primary)', fontSize: 14 }}>← Все акции</Link>
        </p>
        <PageHeading iconClass="pe-7s-cash">Акция Яндекс Маркета: {ymModal.promo.name || ymModal.promo.id}</PageHeading>
        <div style={{ marginBottom: '12px', display: 'flex', gap: '8px' }}>
          <button type="button" onClick={() => setYmModalTab('participating')} style={promoTabStyle(ymModalTab === 'participating', '#fc0')}>
            Участвующие
            {tabCountLabel(
              ymOffers.filter((r) => r.participating).length,
              ymModal.promo?.assortmentInfo?.activeOffers
            )}
          </button>
          <button type="button" onClick={() => setYmModalTab('candidates')} style={promoTabStyle(ymModalTab === 'candidates', '#fc0')}>
            Можно добавить
            {tabCountLabel(
              ymOffers.filter((r) => !r.participating).length,
              ymModal.promo?.assortmentInfo?.potentialOffers
            )}
          </button>
        </div>
        {noticeBox}
        <p style={{ color: 'var(--muted)', fontSize: 12 }}>
          В таблице — офферы, связанные с MySell; «на МП» — счётчик Яндекс Маркета. Изменения на Маркете применяются несколько часов.
        </p>
        {ymOffersLoading ? (
          <p style={{ color: 'var(--muted)' }}>Загрузка товаров...</p>
        ) : ymOffersError ? (
          <p style={{ color: 'var(--danger, #ef4444)' }}>⚠️ {ymOffersError}</p>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            {ymModalTab === 'candidates' && (
              <div style={{ display: 'flex', gap: 12, alignItems: 'center', marginBottom: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  disabled={!ymJoinable.some((row) => selectedJoinIds.has(String(row.offer_id))) || promoBusyKey === 'ym-in-bulk'}
                  onClick={joinSelectedYm}
                  style={{ padding: '6px 12px', fontSize: 13 }}
                >
                  {promoBusyKey === 'ym-in-bulk'
                    ? 'Входим...'
                    : `Войти выбранными (${ymJoinable.filter((row) => selectedJoinIds.has(String(row.offer_id))).length})`}
                </button>
                <span style={{ color: 'var(--muted)', fontSize: 12 }}>
                  Отметьте товары и войдите одним действием. Строки ниже минимальной цены не выбираются.
                </span>
              </div>
            )}
            <table className="prices-table table">
              <thead>
                <tr>
                  {ymModalTab === 'candidates' && (
                    <th>
                      <SelectJoinBox
                        checked={ymJoinable.length > 0 && ymJoinable.every((row) => selectedJoinIds.has(String(row.offer_id)))}
                        indeterminate={ymJoinable.some((row) => selectedJoinIds.has(String(row.offer_id)))}
                        disabled={!ymJoinable.length || promoBusyKey === 'ym-in-bulk'}
                        label="Выбрать все, кто может войти"
                        onChange={(event) => selectJoinIds(ymJoinable.map((row) => row.offer_id), event.target.checked)}
                      />
                    </th>
                  )}
                  <th></th>
                  <th>Товар</th>
                  <th>Артикул МП</th>
                  <th>Статус</th>
                  <th>Цена, ₽</th>
                  <th>Цена акции, ₽</th>
                  <th>Макс. цена акции, ₽</th>
                  <th>Мин. цена, ₽</th>
                  <th title="Чистая прибыль при продаже по цене входа в акцию. Под цифрой — мин. наценка из карточки">Прибыль, ₽</th>
                </tr>
              </thead>
              <tbody>
                {joinableFirst(ymOffers.filter((row) => (ymModalTab === 'participating' ? row.participating : !row.participating)))
                  .map((row) => (
                    <tr key={row.offer_id} style={row.below_floor ? { backgroundColor: 'rgba(239,68,68,0.08)' } : undefined}>
                      {ymModalTab === 'candidates' && (
                        <td>
                          <SelectJoinBox
                            checked={selectedJoinIds.has(String(row.offer_id))}
                            disabled={Boolean(row.participating) || Boolean(row.join_block_reason) || promoBusyKey === 'ym-in-bulk'}
                            label={`Выбрать ${row.our_sku || row.our_product_name || row.offer_id}`}
                            onChange={() => toggleJoinId(row.offer_id)}
                          />
                        </td>
                      )}
                      <td>
                        {row.participating ? (
                          <button
                            type="button"
                            disabled={promoBusyKey === `ym-out-${row.offer_id}`}
                            onClick={() => runPromoAction(`ym-out-${row.offer_id}`, () => pricesApi.leaveYmPromo(ymModal.promo.id, [row.offer_id]))}
                            style={{ padding: '4px 8px', fontSize: 12 }}
                          >
                            {promoBusyKey === `ym-out-${row.offer_id}` ? '...' : 'Выйти'}
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={Boolean(row.join_block_reason) || promoBusyKey === `ym-in-${row.offer_id}` || promoBusyKey === 'ym-in-bulk'}
                            title={joinTitle(row)}
                            onClick={() => runPromoAction(`ym-in-${row.offer_id}`, () => pricesApi.joinYmPromo(ymModal.promo.id, [{
                              offerId: row.offer_id,
                              promoPrice: row.max_promo_price ?? row.entry_price,
                            }]))}
                            style={{ padding: '4px 8px', fontSize: 12 }}
                          >
                            {promoBusyKey === `ym-in-${row.offer_id}` ? '...' : 'Войти'}
                          </button>
                        )}
                      </td>
                      <td>{row.our_sku || row.our_product_name || '—'}</td>
                      <td style={{ fontSize: 12, color: 'var(--muted)' }}>{row.offer_id}</td>
                      <td>{YM_STATUS[row.status] || row.status || '—'}</td>
                      <td>{formatRub(row.price)}</td>
                      <td>{formatRub(row.promo_price)}</td>
                      <td>{formatRub(row.max_promo_price)}</td>
                      <td>{minPriceCell(row)}</td>
                      <td>{profitCell(row)}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        )}
      </>)}
    </div>
  );
}
