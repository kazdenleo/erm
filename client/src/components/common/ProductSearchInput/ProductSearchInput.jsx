/**
 * Поиск товара по штрихкоду, артикулу и названию — единый выпадающий список.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { barcodeStringsFromProduct } from '../../../utils/productBarcodes.js';
import {
  formatProductOptionLabel,
  isCompleteScannerCode,
  isLikelyBarcodeScan,
  normalizeProductSearchQuery,
  searchProductsCombined,
} from '../../../utils/productSearch';
import './ProductSearchInput.css';

function findExactMatch(results, query) {
  const ql = String(query || '').trim().toLowerCase();
  if (!ql) return null;
  return (
    results.find((p) => {
      const sku = String(p?.sku || '').trim().toLowerCase();
      if (sku === ql) return true;
      return barcodeStringsFromProduct(p?.barcodes).some(
        (b) => String(b || '').trim().toLowerCase() === ql
      );
    }) || null
  );
}

function defaultRenderOption(product) {
  return (
    <>
      <div className="product-search-input__sku">{product.sku || '—'}</div>
      <div className="product-search-input__name">{product.name || formatProductOptionLabel(product)}</div>
    </>
  );
}

export function ProductSearchInput({
  value,
  onChange,
  onSelect,
  products = [],
  organizationId = null,
  warehouseId = null,
  placeholder = 'Штрихкод, артикул или название',
  id,
  className = 'warehouse-ops-scan-input',
  disabled = false,
  autoFocus = false,
  inputRef = null,
  minQueryLength = 1,
  autoSelectSingleScan = false,
  /** Enter / автоскан, если поиск ничего не нашёл (ШК, КИ). */
  onNoMatch = null,
  renderOption = null,
  leadingOption = null,
  onEscape = null,
}) {
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const lastAutoSelectKeyRef = useRef('');
  const onNoMatchRef = useRef(onNoMatch);
  onNoMatchRef.current = onNoMatch;

  const q = normalizeProductSearchQuery(value);
  const showQuery = q.length >= minQueryLength;

  const pickProduct = useCallback(
    (product) => {
      if (!product?.id) return;
      onSelect?.(product);
      setOpen(false);
      setActiveIndex(-1);
    },
    [onSelect]
  );

  useEffect(() => {
    if (!showQuery) {
      setResults([]);
      setLoading(false);
      setOpen(false);
      setActiveIndex(-1);
      lastAutoSelectKeyRef.current = '';
      return undefined;
    }
    let cancelled = false;
    setOpen(true);
    const directScan = autoSelectSingleScan && isCompleteScannerCode(q);
    const timer = setTimeout(async () => {
      if (directScan) {
        if (cancelled) return;
        lastAutoSelectKeyRef.current = q;
        setResults([]);
        setOpen(false);
        setLoading(false);
        if (typeof onNoMatchRef.current === 'function') onNoMatchRef.current(q);
        return;
      }
      setLoading(true);
      try {
        const merged = await searchProductsCombined(q, {
          products,
          organizationId,
          warehouseId,
          limit: 40,
        });
        if (cancelled) return;
        setResults(merged);
        setActiveIndex(merged.length > 0 ? 0 : -1);
        if (autoSelectSingleScan && lastAutoSelectKeyRef.current !== q) {
          if (merged.length === 1 && isLikelyBarcodeScan(q)) {
            lastAutoSelectKeyRef.current = q;
            pickProduct(merged[0]);
          } else if (
            merged.length === 0 &&
            isLikelyBarcodeScan(q) &&
            typeof onNoMatchRef.current === 'function'
          ) {
            lastAutoSelectKeyRef.current = q;
            onNoMatchRef.current(q);
          }
        }
      } catch {
        if (!cancelled) {
          setResults([]);
          setActiveIndex(-1);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, directScan ? 50 : 220);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [q, showQuery, products, organizationId, warehouseId, autoSelectSingleScan, pickProduct]);

  const panelTitle = useMemo(() => {
    if (loading) return 'Поиск…';
    if (results.length > 1) return 'Выберите товар';
    if (results.length === 1) return 'Найден 1 товар';
    return '';
  }, [loading, results.length]);

  const showLeading = leadingOption && !showQuery;
  const showPanel =
    open && (showLeading || (showQuery && (loading || results.length > 0 || !loading)));
  const showEmpty = showPanel && showQuery && !loading && results.length === 0;

  const renderItem = typeof renderOption === 'function' ? renderOption : defaultRenderOption;

  const handleKeyDown = (e) => {
    if (e.key === 'ArrowDown') {
      if (!results.length) return;
      e.preventDefault();
      setOpen(true);
      setActiveIndex((i) => (i + 1) % results.length);
      return;
    }
    if (e.key === 'ArrowUp') {
      if (!results.length) return;
      e.preventDefault();
      setOpen(true);
      setActiveIndex((i) => (i <= 0 ? results.length - 1 : i - 1));
      return;
    }
    if (e.key === 'Escape') {
      setOpen(false);
      setActiveIndex(-1);
      onEscape?.();
      return;
    }
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (results.length === 1) {
      pickProduct(results[0]);
      return;
    }
    if (results.length > 1) {
      if (activeIndex >= 0 && activeIndex < results.length) {
        pickProduct(results[activeIndex]);
        return;
      }
      const exact = findExactMatch(results, q);
      if (exact) {
        pickProduct(exact);
        return;
      }
    }
    if (results.length === 0 && q && typeof onNoMatchRef.current === 'function') {
      onNoMatchRef.current(q);
    }
  };

  return (
    <div className="product-search-input">
      <input
        id={id}
        ref={inputRef}
        type="text"
        className={className}
        value={value}
        disabled={disabled}
        autoComplete="off"
        autoFocus={autoFocus}
        placeholder={placeholder}
        onChange={(e) => {
          lastAutoSelectKeyRef.current = '';
          onChange(e.target.value);
          setOpen(true);
        }}
        onFocus={() => {
          setOpen(true);
        }}
        onBlur={() => {
          setTimeout(() => setOpen(false), 150);
        }}
        onKeyDown={handleKeyDown}
      />
      {showPanel && !showEmpty ? (
        <div className="product-search-input__panel">
          {panelTitle ? <div className="product-search-input__title">{panelTitle}</div> : null}
          <div className="product-search-input__list">
            {showLeading ? (
              <button
                type="button"
                className="product-search-input__item product-search-input__item--active"
                onMouseDown={(ev) => ev.preventDefault()}
                onClick={() => {
                  leadingOption.onSelect?.();
                  setOpen(false);
                  setActiveIndex(-1);
                }}
              >
                <div className="product-search-input__sku">{leadingOption.label}</div>
                {leadingOption.sublabel ? (
                  <div className="product-search-input__name">{leadingOption.sublabel}</div>
                ) : null}
              </button>
            ) : null}
            {results.map((p, idx) => (
              <button
                key={p.id}
                type="button"
                className={`product-search-input__item${idx === activeIndex ? ' product-search-input__item--active' : ''}`}
                onMouseDown={(ev) => ev.preventDefault()}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => pickProduct(p)}
              >
                {renderItem(p)}
              </button>
            ))}
          </div>
        </div>
      ) : null}
      {showEmpty ? (
        <div className="product-search-input__panel product-search-input__panel--empty">
          <div className="product-search-input__title">Ничего не найдено</div>
        </div>
      ) : null}
    </div>
  );
}
