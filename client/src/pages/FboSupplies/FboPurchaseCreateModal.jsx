/**
 * Предпросмотр позиций перед созданием закупки из расчёта FBO
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Modal } from '../../components/common/Modal/Modal';
import { ToastOnly } from '../../context/UiFeedbackContext.jsx';
import { Button } from '../../components/common/Button/Button';
import {
  copyTextToClipboard,
  getPurchaseRowDisplayName,
  reservedForPurchaseSupplies,
  rowMatchesPurchaseSearch,
} from './fboPurchaseCalcUtils';

function fmtMoney(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return v.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function parseDraftQty(raw) {
  if (raw === '' || raw == null) return 0;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(99999, n);
}

function previewQtyMismatch(suggested, qty) {
  return (Number(suggested) || 0) !== (Number(qty) || 0);
}

export function FboPurchaseCreateModal({
  isOpen,
  saving,
  rows = [],
  qtyByKey = {},
  productOverrideByKey = {},
  onQtyChange,
  onReplaceProduct,
  suppliers = [],
  organizations = [],
  warehouses = [],
  supplierId,
  organizationId,
  warehouseId,
  onSupplierChange,
  onOrganizationChange,
  onWarehouseChange,
  orderSend = false,
  maxWaitDays = '',
  onMaxWaitDaysChange,
  error,
  onClose,
  onConfirm,
}) {
  const [search, setSearch] = useState('');
  const [copiedSkuKey, setCopiedSkuKey] = useState(null);
  const [pendingMode, setPendingMode] = useState(null);
  const copiedSkuTimerRef = useRef(null);

  useEffect(() => {
    if (isOpen) {
      setSearch('');
      setCopiedSkuKey(null);
      setPendingMode(null);
    }
  }, [isOpen]);

  useEffect(() => {
    if (!saving) setPendingMode(null);
  }, [saving]);

  useEffect(
    () => () => {
      if (copiedSkuTimerRef.current) clearTimeout(copiedSkuTimerRef.current);
    },
    []
  );

  const totals = useMemo(() => {
    return rows.reduce(
      (acc, row) => {
        const qty = parseDraftQty(qtyByKey[row.key]);
        const override = productOverrideByKey[row.key];
        const cost = Number(override?.cost ?? row.cost) || 0;
        acc.onHand += Number(row.onHand) || 0;
        acc.reserved += reservedForPurchaseSupplies(row);
        acc.need += Number(row.supplyQtyTotal) || 0;
        acc.incoming += Number(row.incoming) || 0;
        const suggested = Number(row.remainingToPurchase ?? row.toPurchase) || 0;
        acc.toPurchase += suggested;
        acc.purchased += qty;
        acc.costSum += Math.round(qty * cost * 100) / 100;
        if (qty > 0) acc.lines += 1;
        if (suggested > qty) acc.shortfall += suggested - qty;
        return acc;
      },
      {
        onHand: 0,
        reserved: 0,
        need: 0,
        incoming: 0,
        toPurchase: 0,
        purchased: 0,
        costSum: 0,
        lines: 0,
        shortfall: 0,
      }
    );
  }, [rows, qtyByKey, productOverrideByKey]);

  const visibleRows = useMemo(() => {
    const q = String(search || '').trim();
    if (!q) return rows;
    return rows.filter((row) => rowMatchesPurchaseSearch(row, q, productOverrideByKey[row.key]));
  }, [rows, search, productOverrideByKey]);

  const destWarehouses = (warehouses || []).filter((w) => w.type === 'warehouse' && !w.supplierId);
  const searchActive = Boolean(String(search || '').trim());

  return (
    <Modal
      isOpen={isOpen}
      onClose={() => !saving && onClose()}
      title="Предпросмотр закупки"
      size="xl"
    >
      <p className="text-muted small" style={{ marginTop: 0 }}>
        «К закупке» — сколько нужно по расчёту. «Закуплено» сначала 0: укажите, сколько купили.
        Стрелка подставляет в «Закуплено» число из «К закупке». Строки, где эти количества
        различаются, отмечены. Одинаковые товары схлопнуты в одну строку; позиции с 0 к закупке —
        внизу. В документ попадут только строки с «Закуплено» больше нуля. Если купили меньше
        расчёта, после сохранения в предварительном расчёте будут отмечены поставки, которые
        нужно поправить.
        {orderSend
          ? ' «Создать закупку» не отправляет заказ поставщику. «Отправить поставщику» создаёт закупку и сразу передаёт её в API.'
          : ''}
      </p>

      <ToastOnly message={error} />

      <div className="fbo-pc-preview-toolbar">
        <input
          type="search"
          className="form-control form-control-sm fbo-pc-preview-search"
          placeholder="Поиск: артикул, название или штрихкод"
          value={search}
          disabled={saving || rows.length === 0}
          onChange={(e) => setSearch(e.target.value)}
          aria-label="Поиск по артикулу, названию или штрихкоду"
        />
        {searchActive ? (
          <span className="text-muted small">
            Найдено: {visibleRows.length} из {rows.length}
          </span>
        ) : null}
      </div>

      <div className="fbo-pc-preview-table-wrap">
        <table className="table table-sm table-bordered fbo-pc-preview-table">
          <thead>
            <tr>
              <th>Товар</th>
              <th>Артикул</th>
              <th
                className="text-end"
                title="Свободный остаток на складе FBO (наличие минус весь резерв)"
              >
                Доступно
              </th>
              <th
                className="text-end"
                title="Резерв по поставкам этой строки, не весь резерв артикула. В «Доступно» не входит."
              >
                Резерв
              </th>
              <th className="text-end" title="Сумма по выбранным поставкам FBO">
                Нужно для поставок
              </th>
              <th className="text-end" title="Открытые закупки на склад FBO (в пути)">
                В пути
              </th>
              <th className="text-end" title="Сколько нужно купить по расчёту">
                К закупке
              </th>
              <th className="text-end fbo-pc-preview-bought" title="Сколько реально купили у поставщика">
                Закуплено
              </th>
              <th style={{ width: 44 }} />
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={9} className="text-center text-muted">
                  Нет выбранных позиций
                </td>
              </tr>
            ) : visibleRows.length === 0 ? (
              <tr>
                <td colSpan={9} className="text-center text-muted">
                  Ничего не найдено
                </td>
              </tr>
            ) : (
              visibleRows.map((row) => {
                const qtyRaw = qtyByKey[row.key] ?? '';
                const qty = parseDraftQty(qtyRaw);
                const purchased = Number(row.purchasedQty) || 0;
                const suggested = Number(row.remainingToPurchase ?? row.toPurchase) || 0;
                const override = productOverrideByKey[row.key];
                const displayName = override?.name || getPurchaseRowDisplayName(row);
                const displaySku = override?.sku || row.sku || '—';
                const lineCost = Number(override?.cost ?? row.cost) || 0;
                const mismatch = previewQtyMismatch(suggested, qty);
                return (
                  <tr
                    key={row.key}
                    className={mismatch ? 'fbo-pc-preview-row-mismatch' : undefined}
                  >
                    <td className="fbo-pc-preview-name">
                      <div className={row.rowType === 'component' ? 'fbo-pc-kit-component-name' : 'fbo-pc-plain-name'}>
                        {row.rowType === 'component' ? (
                          <span className="fbo-pc-kit-component-marker" aria-hidden>
                            ↳
                          </span>
                        ) : null}
                        <span className="fbo-pc-name" title={displayName}>
                          {displayName}
                        </span>
                      </div>
                      {override ? (
                        <div className="text-muted small">
                          Было: {getPurchaseRowDisplayName(row)}
                          {row.sku ? ` (${row.sku})` : ''}
                        </div>
                      ) : null}
                      {purchased > 0 ? (
                        <div className="text-muted small">Уже оформлено: {purchased} шт.</div>
                      ) : null}
                    </td>
                    <td>
                      {displaySku && displaySku !== '—' ? (
                        <button
                          type="button"
                          className={[
                            'fbo-pc-sku-copy',
                            copiedSkuKey === row.key ? 'fbo-pc-sku-copy--done' : '',
                          ]
                            .filter(Boolean)
                            .join(' ')}
                          title={
                            copiedSkuKey === row.key
                              ? 'Скопировано'
                              : 'Нажмите, чтобы скопировать артикул'
                          }
                          aria-label={`Скопировать артикул ${displaySku}`}
                          onClick={async () => {
                            const ok = await copyTextToClipboard(displaySku);
                            if (!ok) return;
                            if (copiedSkuTimerRef.current) clearTimeout(copiedSkuTimerRef.current);
                            setCopiedSkuKey(row.key);
                            copiedSkuTimerRef.current = setTimeout(() => {
                              setCopiedSkuKey(null);
                              copiedSkuTimerRef.current = null;
                            }, 1200);
                          }}
                        >
                          {copiedSkuKey === row.key ? 'Скопировано' : displaySku}
                        </button>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="text-end">{row.onHand ?? 0}</td>
                    <td className="text-end">{reservedForPurchaseSupplies(row)}</td>
                    <td className="text-end">{row.supplyQtyTotal ?? 0}</td>
                    <td className="text-end">{row.incoming ?? 0}</td>
                    <td className="text-end">
                      <div className="fbo-pc-preview-need">
                        <strong>{suggested}</strong>
                        <button
                          type="button"
                          className="fbo-pc-preview-fill"
                          disabled={saving || !mismatch}
                          title={`Подставить ${suggested} в «Закуплено»`}
                          aria-label={`Подставить ${suggested} в закуплено для ${displaySku || displayName}`}
                          onClick={() => onQtyChange(row.key, String(suggested))}
                        >
                          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                            <path
                              d="M3 8h8.2M8.2 4.5 12.5 8 8.2 11.5"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.8"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          </svg>
                        </button>
                      </div>
                    </td>
                    <td className="text-end fbo-pc-preview-bought">
                      <input
                        type="number"
                        min={0}
                        max={99999}
                        step={1}
                        className={[
                          'form-control form-control-sm fbo-pc-preview-qty',
                          mismatch ? 'is-mismatch' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        value={qtyRaw}
                        disabled={saving}
                        aria-label={`Закуплено ${displaySku || displayName}`}
                        title={
                          mismatch
                            ? `Не совпадает с расчётом: к закупке ${suggested} шт.`
                            : suggested > 0
                              ? `По расчёту: ${suggested} шт.`
                              : undefined
                        }
                        onChange={(e) => {
                          const v = e.target.value;
                          if (v === '') {
                            onQtyChange(row.key, '');
                            return;
                          }
                          const n = parseInt(v, 10);
                          if (!Number.isFinite(n) || n < 0) return;
                          onQtyChange(row.key, String(Math.min(99999, n)));
                        }}
                      />
                      {qty > 0 && lineCost > 0 ? (
                        <div className="text-muted small">{fmtMoney(qty * lineCost)}</div>
                      ) : null}
                      {suggested > qty ? (
                        <div className="fbo-pc-preview-mismatch-note">
                          не хватает {suggested - qty}
                        </div>
                      ) : null}
                      {qty > suggested ? (
                        <div className="fbo-pc-preview-mismatch-note">
                          больше на {qty - suggested}
                        </div>
                      ) : null}
                    </td>
                    <td className="text-center">
                      {typeof onReplaceProduct === 'function' ? (
                        <Button
                          type="button"
                          variant="secondary"
                          size="small"
                          className="btn-icon btn-icon-only"
                          disabled={saving}
                          title="Заменить товар (количество сохранится)"
                          aria-label="Заменить товар"
                          onClick={() => onReplaceProduct(row)}
                        >
                          ⇄
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
          <tfoot>
            <tr>
              <th colSpan={2} className="text-end">
                Итого
              </th>
              <th className="text-end">{totals.onHand}</th>
              <th className="text-end">{totals.reserved}</th>
              <th className="text-end">{totals.need}</th>
              <th className="text-end">{totals.incoming}</th>
              <th className="text-end">{totals.toPurchase}</th>
              <th className="text-end fbo-pc-preview-bought">
                <strong>{totals.purchased}</strong>
                <div className="text-muted small fw-normal">{fmtMoney(totals.costSum)}</div>
              </th>
              <th />
            </tr>
          </tfoot>
        </table>
      </div>

      <div className="fbo-pc-preview-fields">
        <div>
          <label className="form-label">Поставщик</label>
          <select
            className="form-select form-select-sm"
            value={supplierId}
            disabled={saving}
            onChange={(e) => onSupplierChange(e.target.value)}
          >
            <option value="">— выберите —</option>
            {(suppliers || []).map((s) => (
              <option key={s.id} value={s.id}>
                {s.name || s.code || `#${s.id}`}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="form-label">Организация</label>
          <select
            className="form-select form-select-sm"
            value={organizationId}
            disabled={saving}
            onChange={(e) => onOrganizationChange(e.target.value)}
          >
            <option value="">—</option>
            {(organizations || []).map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="form-label">Склад назначения</label>
          <select
            className="form-select form-select-sm"
            value={warehouseId}
            disabled={saving}
            onChange={(e) => onWarehouseChange(e.target.value)}
          >
            <option value="">—</option>
            {destWarehouses.map((w) => (
              <option key={w.id} value={w.id}>
                {w.address || w.name || `#${w.id}`}
                {w.isFboStock ? ' (FBO)' : ''}
              </option>
            ))}
          </select>
        </div>
        {orderSend ? (
          <div>
            <label className="form-label">Готовы ждать, дней</label>
            <input
              type="number"
              min={0}
              max={60}
              step={1}
              className="form-control form-control-sm"
              value={maxWaitDays}
              disabled={saving}
              placeholder="например, 2"
              aria-label="Сколько дней готовы ждать товар"
              onChange={(e) => onMaxWaitDaysChange?.(e.target.value)}
            />
            <div className="text-muted small">
              Только для отправки поставщику. 0 — только сегодня. Берём любые склады, сначала самые быстрые.
            </div>
          </div>
        ) : null}
      </div>

      <div className="d-flex justify-content-between align-items-center gap-2 flex-wrap">
        <div className="text-muted small">
          Позиций: {totals.lines} · Закуплено: <strong>{totals.purchased}</strong> шт.
          {totals.costSum > 0 ? <> · {fmtMoney(totals.costSum)}</> : null}
          {totals.shortfall > 0 ? <> · не закроется в поставках: {totals.shortfall} шт.</> : null}
        </div>
        <div className="d-flex gap-2 flex-wrap">
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            Отмена
          </Button>
          {totals.lines === 0 ? (
            <Button
              variant="secondary"
              onClick={() => {
                setPendingMode('create');
                onConfirm('create');
              }}
              disabled={saving || rows.length === 0}
            >
              {saving && pendingMode === 'create' ? 'Сохранение…' : 'Отметить, что не купили'}
            </Button>
          ) : null}
          <Button
            variant={orderSend ? 'secondary' : 'primary'}
            onClick={() => {
              setPendingMode('create');
              onConfirm('create');
            }}
            disabled={saving || totals.lines === 0}
          >
            {saving && pendingMode === 'create'
              ? 'Создание…'
              : `Создать закупку (${totals.purchased} шт.)`}
          </Button>
          {orderSend ? (
            <Button
              variant="primary"
              onClick={() => {
                setPendingMode('send');
                onConfirm('send');
              }}
              disabled={saving || totals.lines === 0}
            >
              {saving && pendingMode === 'send'
                ? 'Отправка…'
                : `Отправить поставщику (${totals.purchased} шт.)`}
            </Button>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}

export { parseDraftQty };
