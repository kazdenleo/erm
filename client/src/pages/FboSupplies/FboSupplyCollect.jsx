/**
 * Вкладка «Сборка»: совместный сбор по поставке FBO — скан → печать этикетки, прогресс собрано/нужно.
 */

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { fboSuppliesApi } from '../../services/fboSupplies.api';
import { Button } from '../../components/common/Button/Button';
import { Modal } from '../../components/common/Modal/Modal';
import { BarcodeScanField } from '../../components/common/BarcodeScanField/BarcodeScanField';
import { playEventSound, SOUND_EVENTS } from '../../utils/soundSettings';
import {
  useProductLabelPrint,
  canUsePrintHelper,
  openProductLabelPrintTab,
  buildProductLabelPrintPageUrl,
  resolvePrintHelperUrl,
} from '../../hooks/useProductLabelPrint.js';
import { packedCellClass } from './fboPackedCell.js';
import { filterSupplyItemsByQuery, normalizeProductSearchQuery } from '../../utils/productSearch';
import { useProductAddresses } from '../../hooks/useProductAddresses';
import { AddressBadge } from '../../components/addressStorage/AddressBadge';
import { OrderLabelIcon } from '../../components/common/OrderLabelIcon/OrderLabelIcon';
import { useToastMessage } from '../../context/UiFeedbackContext.jsx';
import '../Assembly/Assembly.css';

const POLL_MS = 3000;
const NO_CATEGORY_VALUE = '__none__';

function fmtTime(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString('ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function cellGroups(address) {
  if (address == null) return [];
  const raw = String(address).trim();
  if (!raw || raw === 'null' || raw === 'undefined' || raw === '—' || raw === '-') return [];
  return raw
    .split(/\s*,\s*/)
    .map((code) => code.split(/[-–—./\s·]+/).filter(Boolean))
    .filter((parts) => parts.length > 0);
}

function CollectCell({ address }) {
  const groups = cellGroups(address);
  if (!groups.length) {
    return <span className="assembly-cell-read__n assembly-cell-read__n--empty">—</span>;
  }
  return (
    <span className="assembly-cell-read__n">
      {groups.map((parts, groupIndex) => (
        <span key={groupIndex} className="assembly-cell-read__code">
          {groupIndex > 0 ? <span className="assembly-cell-read__comma">, </span> : null}
          {parts.map((part, partIndex) => (
            <React.Fragment key={`${part}-${partIndex}`}>
              {partIndex > 0 ? (
                <span className="assembly-cell-read__dot" aria-hidden="true">
                  ·
                </span>
              ) : null}
              <span className="assembly-cell-read__part">{part}</span>
            </React.Fragment>
          ))}
        </span>
      ))}
    </span>
  );
}

function CollectLine({ article, quantity, address, shelfCount, extra = null }) {
  const shelfEmpty = shelfCount === 0;
  return (
    <div className="assembly-hint-line assembly-hint-line--cols">
      <span className="assembly-hint-line__left">
        <span className="assembly-next__sku">
          {article || '—'}
          <span className="assembly-next__qty">×{quantity > 0 ? quantity : '—'}</span>
        </span>
        {extra}
      </span>
      <span className="assembly-cell-read" title="Ячейка хранения">
        <CollectCell address={address} />
      </span>
      <span className={`assembly-shelf-read${shelfEmpty ? ' assembly-shelf-read--empty' : ''}`}>
        <span className="assembly-shelf-read__cap">в ячейке</span>
        <span className="assembly-shelf-read__n">{shelfCount == null ? '—' : shelfCount}</span>
      </span>
    </div>
  );
}

/** «Казаков Денис Леонидович» → «Казаков Д. Л.» */
function personShortName(name) {
  const parts = String(name || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!parts.length) return '—';
  if (parts.length === 1) return parts[0];
  const initials = parts
    .slice(1)
    .map((part) => `${part.charAt(0).toUpperCase()}.`)
    .join(' ');
  return `${parts[0]} ${initials}`;
}

function formatFeedTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('ru-RU', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function CollectItemDetails({
  item,
  addresses,
  onPrint,
  printingId,
  printing,
  showCollector = false,
  packedInCargo = null,
}) {
  const shelf =
    item.sourceOnHand == null || item.sourceOnHand === ''
      ? null
      : Number.isFinite(Number(item.sourceOnHand))
        ? Number(item.sourceOnHand)
        : null;
  const qty = Math.max(0, Number(item.remaining ?? item.planned) || 0) || Number(item.planned) || 0;
  const who = showCollector ? personShortName(item.lastCollectorName || '') : '';
  return (
    <>
      <div className="assembly-next__name-row">
        <span className="assembly-next__name" title={item.productName || item.name || item.sku || ''}>
          {item.productName || item.name || item.sku || '—'}
        </span>
        <span
          className={`assembly-next__kind${
            item.isKit ? ' assembly-next__kind--kit' : ' assembly-next__kind--product'
          }`}
        >
          {item.isKit ? 'Комплект' : 'Товар'}
        </span>
        {!item.complete && item.inStock === false ? (
          <span className="fbo-collect-out-of-stock-badge">нет на складе</span>
        ) : null}
      </div>
      <div className="assembly-hint-cols">
        <div className="assembly-hint-cols__goods">
          <div className="assembly-hint-lines">
            <CollectLine
              article={item.sku || item.productName || '—'}
              quantity={qty}
              address={addresses.addressFor(item.productId)}
              shelfCount={shelf}
            />
            {item.isKit && (item.kitComponents || []).length > 0 ? (
              <>
                <div className="assembly-hint-line assembly-hint-line--section">Комплектующие</div>
                {(item.kitComponents || []).map((c) => {
                  const need = Number(c.need) || 1;
                  const got = Number(c.got) || 0;
                  const left = Math.max(0, need - got);
                  return (
                    <CollectLine
                      key={c.productId}
                      article={c.sku || `#${c.productId}`}
                      quantity={left > 0 ? left : need}
                      address={addresses.addressFor(c.productId)}
                      shelfCount={null}
                      extra={
                        got > 0 ? (
                          <span
                            className={`assembly-hint-line__remaining${
                              left > 0 ? '' : ' assembly-hint-line__remaining--done'
                            }`}
                          >
                            {left > 0 ? `${got}/${need}` : 'готово'}
                          </span>
                        ) : null
                      }
                    />
                  );
                })}
              </>
            ) : null}
          </div>
        </div>
        <dl className="assembly-hint-cols__order">
          <div className="assembly-hint-meta">
            <dt>Собрано</dt>
            <dd>
              {item.collected} / {item.planned}
            </dd>
          </div>
          {packedInCargo != null ? (
            <div className="assembly-hint-meta">
              <dt>В грузоместе</dt>
              <dd>{packedInCargo} шт.</dd>
            </div>
          ) : null}
          <div className="assembly-hint-meta">
            <dt>Упаковка</dt>
            <dd>{item.displayAttributeValue || '—'}</dd>
          </div>
          <div className="assembly-hint-meta">
            <dt>Стикер</dt>
            <dd className="fbo-collect-sticker">
              <span className="fbo-collect-sticker__code">{item.barcode || '—'}</span>
              <button
                type="button"
                className="assembly-label-link assembly-label-link-inline"
                title="Печать 1 этикетки"
                aria-label="Печать этикетки"
                disabled={!item.productId || printingId === item.id || printing}
                onClick={() => onPrint(item)}
              >
                {printingId === item.id ? '…' : <OrderLabelIcon size={18} />}
              </button>
            </dd>
          </div>
          {who ? (
            <div className="assembly-hint-meta">
              <dt>Собрал</dt>
              <dd>{who}</dd>
            </div>
          ) : null}
        </dl>
      </div>
    </>
  );
}

function closePrintSlot(slot) {
  if (!slot || slot.closed) return;
  try {
    slot.close();
  } catch {
    /* ignore */
  }
}

export function FboSupplyCollect({
  supplyId,
  marketplace = 'ozon',
  itemSearchQuery = '',
  onItemSearchQueryChange,
  onSupplyStatusChange,
  printHelperUrl = '',
  deductionWarehouseId = null,
}) {
  const [state, setState] = useState(null);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [err, setErr] = useState(null);
  const [lastMsg, setLastMsg] = useState(null);
  const [overagePrompt, setOveragePrompt] = useState(null);
  const [manualPrintingId, setManualPrintingId] = useState(null);
  const [categoryFilter, setCategoryFilter] = useState('');
  const [lastScannedItemId, setLastScannedItemId] = useState(null);
  const [openCollectedIds, setOpenCollectedIds] = useState(() => new Set());
  const scanLockRef = useRef(false);
  const { printProductLabel, printing, error: printHookError, setError: setPrintHookError } =
    useProductLabelPrint(printHelperUrl);

  const load = useCallback(
    async ({ silent = false, resetPartialProgress = false } = {}) => {
      if (!supplyId) return;
      if (!silent) setLoading(true);
      try {
        // F5 / первый заход: сбросить незакрытый набор комплектующих; стикеры (collected) остаются.
        // Тихий poll сброс не делает — иначе сорвёт текущую сборку комплекта.
        const data = await fboSuppliesApi.getCollect(supplyId, {
          resetPartialProgress: !silent && resetPartialProgress,
        });
        setState(data);
        if (!silent) setErr(null);
      } catch (e) {
        if (!silent) {
          setErr(e.response?.data?.message || e.message || 'Не удалось загрузить сбор');
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [supplyId]
  );

  useEffect(() => {
    load({ resetPartialProgress: true });
    setLastScannedItemId(null);
  }, [load]);

  useEffect(() => {
    if (!supplyId) return undefined;
    const t = setInterval(() => {
      load({ silent: true });
    }, POLL_MS);
    return () => clearInterval(t);
  }, [supplyId, load]);

  const items = useMemo(() => state?.items || [], [state?.items]);
  const searchActive = Boolean(normalizeProductSearchQuery(itemSearchQuery));

  const categoryOptions = useMemo(() => {
    const map = new Map();
    let hasNone = false;
    for (const it of items) {
      const id = it.productCategoryId;
      if (id == null) {
        hasNone = true;
        continue;
      }
      if (!map.has(id)) {
        map.set(id, it.productCategoryName || `Категория #${id}`);
      }
    }
    const opts = [...map.entries()]
      .map(([id, name]) => ({ value: String(id), label: name }))
      .sort((a, b) => a.label.localeCompare(b.label, 'ru'));
    if (hasNone) {
      opts.push({ value: NO_CATEGORY_VALUE, label: 'Без категории' });
    }
    return opts;
  }, [items]);

  const addressProductIds = useMemo(() => {
    const ids = [];
    for (const it of items) {
      if (it.productId) ids.push(it.productId);
      for (const c of it.kitComponents || []) ids.push(c.productId);
    }
    return ids;
  }, [items]);
  // Только ячейки склада списания этой поставки. Закрепления с FBS и других складов не показываем.
  const addresses = useProductAddresses(addressProductIds, { warehouseId: deductionWarehouseId });
  const { routeFor } = addresses;

  const filteredItems = useMemo(() => {
    let list = items;
    if (categoryFilter) {
      list = list.filter((it) => {
        if (categoryFilter === NO_CATEGORY_VALUE) return it.productCategoryId == null;
        return String(it.productCategoryId) === categoryFilter;
      });
    }
    if (searchActive) {
      list = filterSupplyItemsByQuery(list, itemSearchQuery);
    }
    // Комплект обходим по первой ячейке его комплектующих.
    const routeOf = (it) => {
      const pids =
        it.isKit && it.kitComponents?.length ? it.kitComponents.map((c) => c.productId) : [it.productId];
      return Math.min(...pids.map((pid) => routeFor(pid)));
    };
    // Есть на складе — выше; среди них по убыванию «нужно» к сборке. Без остатка и собранные — ниже.
    list = [...list].sort((a, b) => {
      const tier = (it) => {
        if (it.complete) return 3;
        if ((Number(it.collected) || 0) > 0) return 0;
        if (it.inStock === false) return 2;
        return 1;
      };
      const needQty = (it) =>
        Math.max(0, Number(it.remaining ?? it.planned ?? it.quantity) || 0);
      const tA = tier(a);
      const tB = tier(b);
      if (tA !== tB) return tA - tB;
      const needA = needQty(a);
      const needB = needQty(b);
      if (needA !== needB) return needB - needA;
      const rA = routeOf(a);
      const rB = routeOf(b);
      if (rA !== rB) return rA < rB ? -1 : 1;
      return Number(a.id) - Number(b.id);
    });
    if (lastScannedItemId == null) return list;
    const topId = Number(lastScannedItemId);
    const pinned = list.find((it) => Number(it.id) === topId);
    // Полностью собранные (2/2) не держим сверху — уходят вниз по серверному порядку.
    if (!pinned || pinned.complete) return list;
    const rest = list.filter((it) => Number(it.id) !== topId);
    return [pinned, ...rest];
  }, [items, itemSearchQuery, searchActive, categoryFilter, lastScannedItemId, routeFor]);

  const nextItem = useMemo(() => {
    const stickyId =
      state?.myStickySupplyItemId != null ? Number(state.myStickySupplyItemId) : null;
    if (stickyId != null) {
      const mine = filteredItems.find((it) => Number(it.id) === stickyId && !it.complete);
      if (mine) return mine;
    }
    // Только что собирали эту строку (1/N) — предлагаем её снова, не другой комплект с той же щёткой.
    if (lastScannedItemId != null) {
      const last = filteredItems.find(
        (it) => Number(it.id) === Number(lastScannedItemId) && !it.complete
      );
      if (last) return last;
    }
    // Приоритет — комплект, который уже начали (частичный прогресс комплектующих).
    const inProgress = filteredItems.find((it) => {
      if (it.complete || !it.isKit) return false;
      const scanned = Number(it.kitProgress?.scannedPieces) || 0;
      if (scanned > 0) return true;
      return (it.kitComponents || []).some((c) => (Number(c.got) || 0) > 0);
    });
    if (inProgress) return inProgress;
    // «Следующий» — только то, что есть на складе.
    return filteredItems.find((it) => !it.complete && it.inStock !== false) || null;
  }, [filteredItems, state?.myStickySupplyItemId, lastScannedItemId]);
  const queueItems = useMemo(() => filteredItems.filter((it) => !it.complete), [filteredItems]);
  const collectedItems = useMemo(() => {
    return filteredItems
      .filter((it) => it.complete)
      .sort((a, b) => {
        const ta = a.lastCollectedAt ? new Date(a.lastCollectedAt).getTime() : 0;
        const tb = b.lastCollectedAt ? new Date(b.lastCollectedAt).getTime() : 0;
        if (tb !== ta) return tb - ta;
        return Number(b.id) - Number(a.id);
      });
  }, [filteredItems]);
  const collectedFeedRef = useRef(null);
  useLayoutEffect(() => {
    const el = collectedFeedRef.current;
    if (!el || el.scrollTop >= 48) return;
    el.scrollTop = 0;
  }, [collectedItems]);
  const recentFeed = useMemo(
    () => [...(state?.recentScans || [])].slice(0, 12).reverse(),
    [state?.recentScans]
  );
  const recentFeedRef = useRef(null);
  useLayoutEffect(() => {
    const el = recentFeedRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [recentFeed]);

  const sendToPrinter = useCallback(
    async (printInfo, printSlot = null) => {
      if (!printInfo?.productId) {
        closePrintSlot(printSlot);
        return false;
      }
      const copies = Math.max(1, Math.min(99, Number(printInfo.copies) || 1));
      const mp = printInfo.marketplace || marketplace || undefined;
      const pageUrl = buildProductLabelPrintPageUrl(printInfo.productId, copies, mp);
      const helperUrl = resolvePrintHelperUrl(printHelperUrl);

      // Вкладка, открытая синхронно по жесту скана — только если Print Helper нет.
      if (printSlot && !printSlot.closed) {
        try {
          printSlot.location.href = pageUrl;
          printSlot.focus?.();
          return true;
        } catch {
          closePrintSlot(printSlot);
        }
      }

      if (canUsePrintHelper(helperUrl) && copies === 1) {
        // Без fallback во вкладку: иначе после await браузер показывает «разрешите всплывающие окна».
        const ok = await printProductLabel(printInfo.productId, {
          copies,
          marketplace: mp,
          allowBrowserFallback: false,
        });
        if (ok) return true;
        setErr(
          'Print Helper не ответил. Проверьте помощник печати или нажмите 🖨️ у строки.'
        );
        return false;
      }

      const opened = openProductLabelPrintTab(printInfo.productId, copies, mp);
      if (!opened) {
        setErr(
          'Не удалось открыть печать. Разрешите всплывающие окна или нажмите 🖨️ у строки.'
        );
      }
      return opened;
    },
    [marketplace, printHelperUrl, printProductLabel]
  );

  const applyScanResult = useCallback(
    async (data, printSlot = null) => {
      if (data?.state) setState(data.state);
      if (data?.action === 'kit_component_pending') {
        setLastMsg(
          data.message ||
            'Комплектующая принята. Отсканируйте вторую щётку, чтобы выбрать комплект.'
        );
        playEventSound(SOUND_EVENTS.scan_ok);
        closePrintSlot(printSlot);
        return;
      }
      if (data?.item?.id != null) {
        // Вверху только незавершённые (1/2); готовые (2/2) сразу отпускаем вниз.
        if (data.item.complete) {
          setLastScannedItemId(null);
        } else {
          setLastScannedItemId(Number(data.item.id));
        }
      }
      const collected = data?.item?.collected;
      const planned = data?.item?.planned;
      const sku = data?.item?.sku || data?.print?.title || '';
      const kitProg = data?.kitProgress;
      const scannedRow =
        data?.item?.id != null
          ? (data?.state?.items || []).find((it) => Number(it.id) === Number(data.item.id))
          : null;
      const attr = data?.item?.displayAttributeValue || scannedRow?.displayAttributeValue || '';
      let msg = data?.message || data?.warning || null;
      if (!msg) {
        if (data?.action === 'kit_progress' && kitProg) {
          msg = `Комплект ${sku}: комплектующие ${kitProg.scannedPieces}/${kitProg.needPieces} — этикетка после полного набора`;
        } else {
          msg = `Собрано ${collected} из ${planned}: ${sku}`;
        }
        if (attr) msg = `${msg} · ${attr}`;
      }
      setLastMsg(msg);
      playEventSound(SOUND_EVENTS.scan_ok);

      if (data?.print?.productId) {
        const ok = await sendToPrinter(data.print, printSlot);
        if (ok) {
          setLastMsg(`${msg} · этикетка отправлена на печать`);
        }
      } else {
        closePrintSlot(printSlot);
      }
    },
    [sendToPrinter]
  );

  const doScan = useCallback(
    async (barcode, { allowOverage = false } = {}) => {
      const code = String(barcode || '').trim();
      if (!code || !supplyId || scanLockRef.current) return;
      scanLockRef.current = true;
      setOpenCollectedIds(new Set());
      setScanning(true);
      setErr(null);
      setPrintHookError?.(null);

      // Синхронно по жесту скана открываем вкладку только без Print Helper.
      // Если helper есть — не трогаем window.open (иначе то диалог печати, то баннер про popup).
      const useHelper = canUsePrintHelper(resolvePrintHelperUrl(printHelperUrl));
      const printSlot = useHelper ? null : window.open('about:blank', '_blank');

      try {
        const data = await fboSuppliesApi.collectScan(supplyId, {
          barcode: code,
          allowOverage,
        });
        if (data?.supplyStatus != null || data?.lastCollectAt != null) {
          onSupplyStatusChange?.(data.supplyStatus, {
            lastCollectAt: data.lastCollectAt ?? null,
          });
        }
        await applyScanResult(data, printSlot);
      } catch (e) {
        closePrintSlot(printSlot);
        const codeErr = e.response?.data?.code;
        const msg = e.response?.data?.message || e.message || 'Ошибка скана';
        if (codeErr === 'COLLECT_OVERAGE' && !allowOverage) {
          playEventSound(SOUND_EVENTS.scan_error);
          setOveragePrompt({
            barcode: code,
            message: msg,
            sku: e.response?.data?.sku,
            planned: e.response?.data?.planned,
            collected: e.response?.data?.collected,
          });
        } else {
          playEventSound(SOUND_EVENTS.scan_error);
          setErr(msg);
        }
      } finally {
        setScanning(false);
        scanLockRef.current = false;
      }
    },
    [supplyId, applyScanResult, printHelperUrl, setPrintHookError, onSupplyStatusChange]
  );

  const confirmOverage = async () => {
    const code = overagePrompt?.barcode;
    setOveragePrompt(null);
    if (code) await doScan(code, { allowOverage: true });
  };

  const handleManualPrint = async (it) => {
    if (!it?.productId || manualPrintingId) return;
    setManualPrintingId(it.id);
    setErr(null);
    setPrintHookError?.(null);
    try {
      const ok = await sendToPrinter({
        productId: it.productId,
        copies: 1,
        marketplace: marketplace || undefined,
        title: it.sku || it.productName || it.name,
      });
      if (ok) {
        setLastMsg(`Этикетка: ${it.sku || it.productName || it.productId}`);
      }
    } finally {
      setManualPrintingId(null);
    }
  };

  useToastMessage(err || printHookError, 'error');

  if (loading && !state) {
    return <div className="fbo-collect-panel">Загрузка сбора…</div>;
  }

  const workers =
    (state?.activeUsers || []).length > 0
      ? state.activeUsers.map((u) => personShortName(u.userName)).join(', ')
      : '—';

  return (
    <div className="fbo-collect-panel">
      <div className="assembly-work fbo-collect-work">
      <div className="assembly-work__current">
      <div className="assembly-next" aria-live="polite">
        <div className="assembly-stage__current">
          <div className="assembly-hint-card assembly-hint-card--readable">
            <div className="assembly-next__label">
              <span>{nextItem ? 'Следующий' : 'Сборка'}</span>
              <div className="assembly-next__header-scan">
                <BarcodeScanField
                  id={`fbo-collect-scan-${supplyId}`}
                  placeholder="Отсканируйте штрихкод"
                  className="assembly-scan-input"
                  formClassName="fbo-collect-scan-form warehouse-ops-scan-form warehouse-ops-scan-form--no-btn"
                  disabled={scanning || printing}
                  loading={scanning || printing}
                  onScan={(code) => doScan(code)}
                  enableGlobalCapture
                />
              </div>
            </div>

            {nextItem ? (
              <CollectItemDetails
                item={nextItem}
                addresses={addresses}
                onPrint={handleManualPrint}
                printingId={manualPrintingId}
                printing={printing}
              />
            ) : (
              <>
                <div className="assembly-next__skus assembly-next__skus--done">
                  {filteredItems.length > 0
                    ? filteredItems.some((it) => !it.complete)
                      ? 'На складе больше нечего собирать — остались позиции без остатка'
                      : 'Всё собрано по текущему фильтру'
                    : 'Нет позиций по текущему фильтру'}
                </div>
              </>
            )}

            {state?.myPendingComponent?.sku || state?.myPendingComponent?.productId ? (
              <div className="fbo-collect-flash fbo-collect-flash--ok" role="status">
                Ожидаем вторую щётку к{' '}
                {state.myPendingComponent.sku || `#${state.myPendingComponent.productId}`} —
                от неё зависит комплект (550+400 или 650+400)
              </div>
            ) : null}
            {lastMsg && !err && !printHookError ? (
              <div className="fbo-collect-flash fbo-collect-flash--ok" role="status">
                {lastMsg}
              </div>
            ) : null}
          </div>
        </div>
      </div>
      {collectedItems.length > 0 ? (
        <div className="assembly-collected">
          <h2 className="assembly-section-title">
            {`Собранные (${collectedItems.length}${searchActive || categoryFilter ? ', с фильтром' : ''})`}
          </h2>
          <div className="assembly-feed" ref={collectedFeedRef} aria-label="Собранные товары">
            {collectedItems.map((it) => {
              const open = openCollectedIds.has(it.id);
              return (
                <article
                  key={it.id}
                  className={`assembly-feed__item${open ? ' assembly-feed__item--open' : ''}`}
                >
                  <div
                    className="assembly-feed__summary"
                    role="button"
                    tabIndex={0}
                    aria-expanded={open}
                    title={open ? 'Свернуть товар' : 'Раскрыть товар'}
                    onClick={() =>
                      setOpenCollectedIds((prev) => {
                        const next = new Set(prev);
                        if (next.has(it.id)) next.delete(it.id);
                        else next.add(it.id);
                        return next;
                      })
                    }
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter' && e.key !== ' ') return;
                      e.preventDefault();
                      setOpenCollectedIds((prev) => {
                        const next = new Set(prev);
                        if (next.has(it.id)) next.delete(it.id);
                        else next.add(it.id);
                        return next;
                      });
                    }}
                  >
                    <time className="assembly-feed__time" dateTime={it.lastCollectedAt || undefined}>
                      {formatFeedTime(it.lastCollectedAt)}
                    </time>
                    <div className="assembly-feed__head">
                      <span className="assembly-feed__line">{it.sku || it.productName || '—'}</span>
                    </div>
                    <span className="assembly-feed__sticker">{it.barcode || '—'}</span>
                    {it.productId ? (
                      <button
                        type="button"
                        className="assembly-label-link"
                        title="Печать этикетки"
                        aria-label="Печать этикетки"
                        disabled={manualPrintingId === it.id || printing}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleManualPrint(it);
                        }}
                      >
                        {manualPrintingId === it.id ? '…' : <OrderLabelIcon size={20} />}
                      </button>
                    ) : (
                      <span className="assembly-feed__print-spacer" aria-hidden="true" />
                    )}
                  </div>
                  {open ? (
                    <div className="assembly-stage__current assembly-feed__card">
                      <div className="assembly-hint-card assembly-hint-card--readable">
                        <div className="assembly-next__label">
                          <span>{formatFeedTime(it.lastCollectedAt)}</span>
                        </div>
                        <CollectItemDetails
                          item={it}
                          addresses={addresses}
                          onPrint={handleManualPrint}
                          printingId={manualPrintingId}
                          printing={printing}
                          showCollector
                        />
                      </div>
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>
        </div>
      ) : null}
      </div>

      <div className="assembly-work__queue">
      <div className="fbo-collect-toolbar">
        <div className="fbo-collect-filters">
          <label className="fbo-collect-category-filter">
            <span className="muted-hint">Категория</span>
            <select
              className="form-select form-select-sm"
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
            >
              <option value="">Все категории</option>
              {categoryOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>
          <label className="fbo-collect-search-filter">
            <span className="muted-hint">Поиск</span>
            <input
              type="search"
              className="form-control form-control-sm"
              value={itemSearchQuery}
              onChange={(e) => onItemSearchQueryChange?.(e.target.value)}
              placeholder="Артикул, название или штрихкод"
              autoComplete="off"
              spellCheck={false}
              aria-label="Поиск в списке сбора этикеток"
            />
          </label>
        </div>
        <dl className="fbo-collect-supply-stats">
          <div>
            <dt className="muted-hint">Штук</dt>
            <dd>
              {state?.collectedTotal ?? 0} из {state?.plannedTotal ?? 0}
            </dd>
          </div>
          <div>
            <dt className="muted-hint">Позиций</dt>
            <dd>
              {state?.completeCount ?? 0} из {state?.itemCount ?? 0}
            </dd>
          </div>
          <div>
            <dt className="muted-hint">Работают</dt>
            <dd>{workers}</dd>
          </div>
        </dl>
      </div>
      <div className="table-responsive fbo-collect-table-wrap">
        <table className="table table-sm fbo-items-table">
          <thead>
            <tr>
              <th>Артикул</th>
              {addresses.enabled ? <th>Адрес</th> : null}
              <th>Товар</th>
              <th>Комплектующие</th>
              <th className="text-center">Собрано / нужно</th>
              <th>Собрал</th>
              <th className="text-center" style={{ width: 52 }}>
                Печать
              </th>
            </tr>
          </thead>
          <tbody>
            {queueItems.length === 0 ? (
              <tr>
                <td colSpan={addresses.enabled ? 7 : 6} className="text-muted">
                  {collectedItems.length > 0
                    ? 'Все позиции собраны'
                    : searchActive || categoryFilter
                      ? 'Ничего не найдено'
                      : 'Нет позиций'}
                </td>
              </tr>
            ) : (
              queueItems.map((it) => {
                const cls = packedCellClass(it.collected, it.planned);
                const comps = it.kitComponents || [];
                const isNext = nextItem && it.id === nextItem.id;
                const outOfStock = !it.complete && it.inStock === false;
                return (
                  <tr
                    key={it.id}
                    className={[
                      it.complete ? 'fbo-item-row--complete' : '',
                      it.collected > 0 && !it.complete ? 'fbo-item-row--partial' : '',
                      outOfStock ? 'fbo-collect-row--out-of-stock' : '',
                      isNext ? 'fbo-collect-row--next' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    title={outOfStock ? 'Нет на складе — пока не собирать' : undefined}
                  >
                    <td>
                      <code>{it.sku || '—'}</code>
                    </td>
                    {addresses.enabled ? (
                      <td>
                        {!it.isKit && it.productId ? (
                          <AddressBadge address={addresses.addressFor(it.productId)} />
                        ) : null}
                      </td>
                    ) : null}
                    <td>
                      <div className="fbo-collect-item-name">
                        {it.productName || it.name || '—'}
                        {outOfStock ? (
                          <span className="fbo-collect-out-of-stock-badge">нет на складе</span>
                        ) : null}
                      </div>
                    </td>
                    <td>
                      {it.isKit && comps.length > 0 ? (
                        <ul className="fbo-collect-kit-comps">
                          {comps.map((c) => (
                            <li key={c.productId}>
                              <code>{c.sku || `#${c.productId}`}</code>
                              <span className="muted-hint">
                                {' '}
                                ×{c.need}
                                {c.got > 0 ? ` (${c.got}/${c.need})` : ''}
                              </span>{' '}
                              <AddressBadge address={addresses.addressFor(c.productId)} />
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <span className="text-muted">—</span>
                      )}
                    </td>
                    <td className="text-center">
                      <span className={`fbo-packed-cell fbo-packed-cell--${cls}`}>
                        {it.collected} / {it.planned}
                      </span>
                    </td>
                    <td className="fbo-collect-collector">
                      {it.lastCollectorName ? personShortName(it.lastCollectorName) : '—'}
                    </td>
                    <td className="text-center">
                      <button
                        type="button"
                        className="assembly-label-link fbo-collect-print-btn"
                        title="Печать 1 этикетки"
                        disabled={!it.productId || manualPrintingId === it.id || printing}
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          handleManualPrint(it);
                        }}
                      >
                        {manualPrintingId === it.id ? '…' : <OrderLabelIcon size={18} />}
                      </button>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {recentFeed.length > 0 ? (
        <>
          <h2 className="assembly-section-title">Последние сканы ({recentFeed.length})</h2>
          <p className="assembly-section-hint">Свежие внизу.</p>
          <div className="assembly-feed fbo-collect-feed" ref={recentFeedRef} aria-label="Последние сканы">
            {recentFeed.map((s) => (
              <article key={s.id} className="assembly-feed__item">
                <time className="assembly-feed__time" dateTime={s.createdAt || undefined}>
                  {fmtTime(s.createdAt)}
                </time>
                <div className="assembly-feed__body">
                  <div className="assembly-feed__head">
                    <span className="assembly-feed__who">{personShortName(s.userName || 'Сотрудник')}</span>
                    <span className="assembly-feed__line">{s.itemSku || s.barcode || '—'}</span>
                  </div>
                </div>
              </article>
            ))}
          </div>
        </>
      ) : null}
      </div>
      </div>

      <Modal
        isOpen={Boolean(overagePrompt)}
        onClose={() => setOveragePrompt(null)}
        title="План уже выполнен"
        size="small"
      >
        <p style={{ marginTop: 0 }}>{overagePrompt?.message}</p>
        <p className="text-muted">Добавить сверх плана и всё равно напечатать этикетку?</p>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <Button type="button" variant="secondary" onClick={() => setOveragePrompt(null)}>
            Не добавлять
          </Button>
          <Button type="button" variant="primary" onClick={confirmOverage}>
            Добавить сверх плана
          </Button>
        </div>
      </Modal>
    </div>
  );
}
