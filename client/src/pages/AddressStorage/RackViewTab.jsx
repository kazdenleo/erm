/**
 * Вид стеллажей: сетка «полки × ячейки», раскраска по метрике и подсветка ячеек выбранного товара.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../../services/api';
import { addressStorageApi } from '../../services/addressStorage.api';
import { AssignProductModal } from './AssignProductModal';
import { ProductPicker } from './ProductPicker';
import { HeatControls } from './HeatLegend';
import { useHeatmap } from './useHeatmap';
import { getLabelPrinter } from '../../utils/labelPrinterSettings.js';
import {
  canReachPrintHelper,
  normalizePrintHelperBase,
  printViaPrintHelper,
} from '../../utils/printHelperClient.js';
import {
  cachePrintHelperUrl,
  resolvePrintHelperUrl,
} from '../../hooks/useProductLabelPrint.js';
import {
  LOCATION_TYPE_LABELS,
  assignedCellProducts,
  downloadBlob,
  groupRacks,
  heatColor,
  locationTooltip,
  splitAddress,
} from './addressStorageUtils';

export function RackViewTab({ warehouseId, settings, locations, reloadLocations, setParam, searchParams }) {
  const [metric, setMetric] = useState('fill');
  const [days, setDays] = useState(30);
  const [selectedId, setSelectedId] = useState(null);
  const [assignOpen, setAssignOpen] = useState(false);
  const [highlightProduct, setHighlightProduct] = useState(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [printHelperUrl, setPrintHelperUrl] = useState('');
  const firstHitRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await api.get('/config');
        const url = (res?.data?.data?.printHelperUrl ?? res?.data?.printHelperUrl ?? '').trim();
        if (!cancelled) {
          const next = url || 'http://127.0.0.1:9100';
          setPrintHelperUrl(next);
          cachePrintHelperUrl(next);
        }
      } catch {
        if (!cancelled) setPrintHelperUrl('http://127.0.0.1:9100');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const rackParam = searchParams.get('rack');
  const productParam = Number(searchParams.get('product')) || null;
  const { statsById, maxima } = useHeatmap(warehouseId, days, `${reloadKey}-${locations.length}`);
  const racks = useMemo(
    () => groupRacks(locations, settings.separator, settings.levels),
    [locations, settings.separator, settings.levels]
  );
  const visibleRacks = rackParam != null ? racks.filter((r) => r.key === rackParam) : racks;

  useEffect(() => {
    if (!productParam) {
      setHighlightProduct(null);
      return;
    }
    if (highlightProduct?.id === productParam) return;
    const fromCells = locations.flatMap((l) => l.products).find((p) => p.productId === productParam);
    setHighlightProduct(
      fromCells ? { id: productParam, sku: fromCells.sku, name: fromCells.name } : { id: productParam, sku: `#${productParam}` }
    );
  }, [productParam, locations, highlightProduct?.id]);

  const hitIds = useMemo(() => {
    if (!highlightProduct) return new Set();
    return new Set(
      locations
        .filter((l) => l.isActive !== false && l.products.some((p) => p.productId === highlightProduct.id))
        .map((l) => l.id)
    );
  }, [highlightProduct, locations]);

  const hitRacks = useMemo(() => {
    const set = new Set();
    for (const l of locations) if (hitIds.has(l.id)) set.add(splitAddress(l.parts, settings.separator, settings.levels).rackKey);
    return set;
  }, [hitIds, locations, settings.separator, settings.levels]);

  useEffect(() => {
    if (hitIds.size && firstHitRef.current) {
      firstHitRef.current.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }, [hitIds, rackParam]);

  const selected = locations.find((l) => l.id === selectedId) || null;
  const selectedStat = selected ? statsById.get(selected.id) : null;
  let firstHitAssigned = false;

  if (!locations.length) {
    return <p className="text-muted">Ячеек пока нет — создайте их на вкладке «Ячейки».</p>;
  }

  return (
    <div className="address-racks">
      <div className="address-toolbar">
        <div className="address-toolbar__picker">
          <ProductPicker
            warehouseId={warehouseId}
            placeholder="Показать товар на стеллажах"
            onPick={(p) => {
              setHighlightProduct({ id: p.id, sku: p.sku, name: p.name });
              setParam({ product: p.id, rack: null });
            }}
          />
        </div>
        {highlightProduct ? (
          <span className="address-highlight-info">
            <strong>{highlightProduct.sku}</strong> {highlightProduct.name || ''}:{' '}
            {hitIds.size
              ? `ячейки ${locations.filter((l) => hitIds.has(l.id)).map((l) => l.code).join(', ')}`
              : 'не размещён на этом складе'}
            <button
              type="button"
              className="btn btn-link btn-sm"
              onClick={() => {
                setHighlightProduct(null);
                setParam({ product: null });
              }}
            >
              сбросить
            </button>
          </span>
        ) : null}
      </div>

      <HeatControls metric={metric} onMetric={setMetric} days={days} onDays={setDays} />

      <div className="address-rack-chips">
        <button
          type="button"
          className={`address-rack-chip${rackParam == null ? ' address-rack-chip--active' : ''}`}
          onClick={() => setParam({ rack: null })}
        >
          Все ({racks.length})
        </button>
        {racks.map((r) => (
          <button
            key={r.key}
            type="button"
            className={`address-rack-chip${rackParam === r.key ? ' address-rack-chip--active' : ''}${
              hitRacks.has(r.key) ? ' address-rack-chip--hit' : ''
            }`}
            onClick={() => setParam({ rack: r.key })}
          >
            {r.key || 'Ячейки'}
          </button>
        ))}
      </div>

      <div className="address-racks__body">
        <div className="address-racks__grid">
          {visibleRacks.map((rack) => (
            <section
              key={rack.key}
              className={`address-rack${hitRacks.has(rack.key) ? ' address-rack--hit' : ''}${
                rackParam != null ? ' address-rack--open' : ''
              }`}
            >
              <header className="address-rack__title">
                {rack.key ? `Стеллаж ${rack.key}` : 'Ячейки'}
                <span className="muted-hint"> · {rack.locations.length} яч.</span>
              </header>
              <div className="address-rack__shelves">
                {rack.shelves.map((shelf) => (
                  <div key={shelf.shelf} className="address-rack__shelf">
                    {shelf.shelf ? <div className="address-rack__shelf-label">{shelf.shelf}</div> : null}
                    <div className="address-rack__cells">
                      {shelf.cells.map((loc) => {
                        const stat = statsById.get(loc.id);
                        const hit = hitIds.has(loc.id);
                        const refProps = hit && !firstHitAssigned ? { ref: firstHitRef } : {};
                        if (hit) firstHitAssigned = true;
                        const assigned = assignedCellProducts(loc);
                        const main = assigned[0];
                        return (
                          <button
                            key={loc.id}
                            type="button"
                            {...refProps}
                            className={`address-cell${hit ? ' address-cell--hit' : ''}${
                              selectedId === loc.id ? ' address-cell--selected' : ''
                            }${loc.isActive ? '' : ' address-cell--inactive'}`}
                            style={{ background: heatColor(metric, loc, stat, maxima) }}
                            title={locationTooltip(loc, stat)}
                            onClick={() => setSelectedId(loc.id)}
                          >
                            <span className="address-cell__code">
                              {splitAddress(loc.parts, settings.separator, settings.levels).cell || loc.code}
                            </span>
                            {main ? (
                              <span className="address-cell__sku">
                                📌 {main.sku}
                                {assigned.length > 1 ? ` +${assigned.length - 1}` : ''}
                              </span>
                            ) : null}
                            {settings.trackQuantities && stat?.quantity ? (
                              <span className="address-cell__qty">{stat.quantity}</span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>

        {selected ? (
          <aside className="address-cell-panel">
            <div className="address-cell-panel__head">
              <code className="address-code address-code--lg">{selected.code}</code>
              <button type="button" className="btn btn-link btn-sm" onClick={() => setSelectedId(null)} aria-label="Закрыть">
                ✕
              </button>
            </div>
            <dl className="address-cell-panel__meta">
              <dt>Тип</dt>
              <dd>{LOCATION_TYPE_LABELS[selected.type]}</dd>
              <dt>Вместимость</dt>
              <dd>{selected.capacity ?? 'не ограничена'}</dd>
              {settings.trackQuantities ? (
                <>
                  <dt>В ячейке</dt>
                  <dd>{selectedStat?.quantity ?? 0} шт</dd>
                </>
              ) : null}
              <dt>Отгружено за {days} дн.</dt>
              <dd>{selectedStat?.shipped ?? 0} шт</dd>
              <dt>Без движения</dt>
              <dd>{selectedStat?.idleDays != null ? `${selectedStat.idleDays} дн.` : '—'}</dd>
            </dl>
            <h5 className="address-modal__subtitle">Товары</h5>
            {assignedCellProducts(selected).length === 0 ? <p className="muted-hint">Нет закреплённых товаров</p> : null}
            <ul className="address-modal__list">
              {assignedCellProducts(selected).map((p) => (
                <li key={p.productId}>
                  📌{' '}
                  <Link to={`/products/${p.productId}`}>
                    <code>{p.sku}</code>
                  </Link>{' '}
                  {p.name}
                </li>
              ))}
            </ul>
            <div className="address-cell-panel__actions">
              <button type="button" className="btn btn-sm btn-primary" onClick={() => setAssignOpen(true)}>
                📌 Закрепить товар
              </button>
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                onClick={async () => {
                  try {
                    const blob = await addressStorageApi.labelsPdf(warehouseId, [selected.id]);
                    const base = normalizePrintHelperBase(resolvePrintHelperUrl(printHelperUrl));
                    const printer = getLabelPrinter('cell');
                    if (base && canReachPrintHelper(base) && blob instanceof Blob && blob.size > 0) {
                      const printed = await printViaPrintHelper({
                        printHelperUrl: base,
                        kind: 'cell',
                        pdfBuffer: blob,
                        orderId: `cell-${selected.code || selected.id}-${Date.now()}`,
                        printer,
                        timeoutMs: 60000,
                      });
                      if (printed.ok) return;
                    }
                    downloadBlob(blob, `cell-${selected.code}.pdf`);
                  } catch {
                    /* ignore */
                  }
                }}
              >
                🖨 Этикетка
              </button>
            </div>
          </aside>
        ) : null}
      </div>

      {assignOpen && selected ? (
        <AssignProductModal
          warehouseId={warehouseId}
          location={selected}
          onClose={() => setAssignOpen(false)}
          onChanged={async () => {
            await reloadLocations();
            setReloadKey((k) => k + 1);
          }}
        />
      ) : null}
    </div>
  );
}
