/**
 * Список поставок FBO
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { fboSuppliesApi } from '../../services/fboSupplies.api';
import { ToastOnly } from '../../context/UiFeedbackContext.jsx';

import { useWarehouses } from '../../hooks/useWarehouses';
import { filterDeductionWarehouses } from '../../utils/deductionWarehouses';
import { warehouseDisplayLabel } from '../../utils/stockDestinationDefaults';
import { Button } from '../../components/common/Button/Button';
import { Modal } from '../../components/common/Modal/Modal';
import { FboSupplyImportModal } from './FboSupplyImportModal';
import { FboSupplyCreateModal } from './FboSupplyCreateModal';
import {
  FBO_SUPPLY_STATUS_ORDER,
  getFboSupplyStatusFilterLabel,
  getMarketplaceLabel,
} from '../../constants/fboSupplyStatuses';
import { FboSupplyStatusSelect } from '../../components/fbo/FboSupplyStatusSelect';
import { formatFboReserveHoverTitle } from './fboSupplyItemReserve.js';
import { FboSupplyReserveBreakdown } from './FboSupplyReserveBreakdown.jsx';
import { FboSupplyProgress } from './FboSupplyProgress.jsx';
import { FboSuppliesSubNav } from './FboSuppliesSubNav.jsx';
import { FboSupplyDeleteConfirmModal } from './FboSupplyDeleteConfirmModal.jsx';
import '../../styles/erp-filter-bar.css';
import './FboSupplies.css';

const FBO_LIST_STATUS_FILTER_OPTIONS = FBO_SUPPLY_STATUS_ORDER.filter((s) => s !== 'return');
const FBO_LIST_DEFAULT_STATUSES = [
  'new',
  'collecting',
  'packing',
  'ready_for_supply',
];

function fmtDt(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

function fmtDate(v) {
  if (!v) return '—';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  return d.toLocaleDateString('ru-RU');
}

export function FboSupplies() {
  const navigate = useNavigate();
  const [list, setList] = useState([]);
  const [loading, setLoading] = useState(true);
  const [reserveLoading, setReserveLoading] = useState(false);
  const [err, setErr] = useState(null);
  const [importMode, setImportMode] = useState(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [templateLoading, setTemplateLoading] = useState(false);
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [calcLoading, setCalcLoading] = useState(false);
  const [calcMenuOpen, setCalcMenuOpen] = useState(false);
  const [calcSessions, setCalcSessions] = useState([]);
  const [calcSessionsLoading, setCalcSessionsLoading] = useState(false);
  const [calcWarehouseOpen, setCalcWarehouseOpen] = useState(false);
  const calcMenuRef = useRef(null);
  const [stockWarehouseId, setStockWarehouseId] = useState('');
  const { warehouses } = useWarehouses();
  const stockWarehouses = useMemo(
    () => filterDeductionWarehouses(warehouses),
    [warehouses]
  );
  const [deletingId, setDeletingId] = useState(null);
  const [deleteConfirm, setDeleteConfirm] = useState(null);
  const [statusUpdatingId, setStatusUpdatingId] = useState(null);
  const [statusFilter, setStatusFilter] = useState(() => new Set(FBO_LIST_DEFAULT_STATUSES));
  const [progressNorms, setProgressNorms] = useState(null);
  /** Тик, чтобы «Собирается»/«Упаковывается» сходили через 5 мин без перезагрузки. */
  const [, setActivityTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setActivityTick((n) => n + 1), 30000);
    return () => clearInterval(t);
  }, []);

  const statusFilterList = useMemo(
    () => FBO_LIST_STATUS_FILTER_OPTIONS.filter((s) => statusFilter.has(s)),
    [statusFilter]
  );

  const load = useCallback(async () => {
    setLoading(true);
    setReserveLoading(false);
    setErr(null);
    const listParams = {
      statuses: statusFilterList.length ? statusFilterList.join(',') : undefined,
    };
    try {
      const data = await fboSuppliesApi.list(listParams, { skipReserve: true });
      setList(Array.isArray(data) ? data : []);
    } catch (e) {
      setErr(e.response?.data?.message || e.message || 'Не удалось загрузить список');
      setList([]);
      return;
    } finally {
      setLoading(false);
    }
    setReserveLoading(true);
    try {
      const withReserve = await fboSuppliesApi.list(listParams);
      setList(Array.isArray(withReserve) ? withReserve : []);
    } catch {
      /* список без резерва уже показан */
    } finally {
      setReserveLoading(false);
    }
  }, [statusFilterList]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    let cancelled = false;
    fboSuppliesApi
      .getProgressNorms()
      .then((data) => {
        if (!cancelled) setProgressNorms(data && typeof data === 'object' ? data : null);
      })
      .catch(() => {
        if (!cancelled) setProgressNorms(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    setSelectedIds(new Set());
  }, [statusFilterList.join(',')]);

  const loadCalcSessions = useCallback(async () => {
    setCalcSessionsLoading(true);
    try {
      const data = await fboSuppliesApi.listPurchaseCalcSessions();
      setCalcSessions(Array.isArray(data) ? data : []);
    } catch {
      setCalcSessions([]);
    } finally {
      setCalcSessionsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!calcMenuOpen) return undefined;
    void loadCalcSessions();
    const onPointer = (event) => {
      if (!calcMenuRef.current?.contains(event.target)) setCalcMenuOpen(false);
    };
    const onKey = (event) => {
      if (event.key === 'Escape') setCalcMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [calcMenuOpen, loadCalcSessions]);

  const toggleStatusFilter = (status) => {
    setStatusFilter((prev) => {
      const next = new Set(prev);
      if (next.has(status)) {
        if (next.size <= 1) return prev;
        next.delete(status);
      } else {
        next.add(status);
      }
      return next;
    });
  };

  const handleStatusChange = async (row, newStatus) => {
    if (!row?.id || newStatus === row.status) return;
    setStatusUpdatingId(row.id);
    setErr(null);
    try {
      const updated = await fboSuppliesApi.update(row.id, { status: newStatus });
      const nextStatus = updated?.status ?? newStatus;
      setList((prev) =>
        prev.map((r) => (r.id === row.id ? { ...r, status: nextStatus } : r))
      );
    } catch (ex) {
      setErr(ex.response?.data?.message || ex.message || 'Не удалось сменить статус');
    } finally {
      setStatusUpdatingId(null);
    }
  };

  const openDeleteConfirm = (row, e) => {
    e?.stopPropagation?.();
    if (!row?.id) return;
    const num =
      row.externalShipmentNumber ||
      row.external_shipment_number ||
      row.name ||
      `#${row.id}`;
    setDeleteConfirm({ id: row.id, label: String(num) });
  };

  const handleDeleteSupply = async () => {
    const supplyId = deleteConfirm?.id;
    if (!supplyId) return;
    setDeletingId(supplyId);
    setErr(null);
    try {
      await fboSuppliesApi.delete(supplyId);
      setDeleteConfirm(null);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(String(supplyId));
        return next;
      });
      await load();
    } catch (ex) {
      setErr(ex.response?.data?.message || ex.message || 'Не удалось удалить поставку');
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="fbo-supplies-page" data-tour="page-fbo">
      <div className="fbo-supplies-page-head">
      <FboSuppliesSubNav />

      <div className="fbo-supplies-toolbar">
        <Button
          variant="secondary"
          disabled={templateLoading}
          onClick={async () => {
            setTemplateLoading(true);
            setErr(null);
            try {
              const { buffer, filename } = await fboSuppliesApi.downloadImportTemplate();
              const blob = new Blob([buffer], {
                type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              });
              const url = URL.createObjectURL(blob);
              const a = document.createElement('a');
              a.href = url;
              a.download =
                filename?.includes('artikul') ? filename : `fbo_postavka_artikul_kolichestvo_${new Date().toISOString().slice(0, 10)}.xlsx`;
              document.body.appendChild(a);
              a.click();
              a.remove();
              URL.revokeObjectURL(url);
            } catch (e) {
              let msg = e.response?.data?.message || e.message || 'Не удалось скачать шаблон';
              if (e.response?.data instanceof ArrayBuffer) {
                try {
                  const txt = new TextDecoder().decode(e.response.data);
                  const j = JSON.parse(txt);
                  msg = j.message || j.error || msg;
                } catch {
                  /* ignore */
                }
              }
              setErr(msg);
            } finally {
              setTemplateLoading(false);
            }
          }}
        >
          {templateLoading ? 'Скачивание…' : 'Шаблон Excel'}
        </Button>
        <Button variant="secondary" onClick={() => setImportMode('excel')}>
          Загрузить Excel
        </Button>
        <Button variant="primary" onClick={() => setCreateOpen(true)}>
          Создать на маркетплейсе
        </Button>
        <Button variant="secondary" onClick={() => setImportMode('api')}>
          Загрузить с маркетплейса
        </Button>
        <div className="fbo-cargo-menu" ref={calcMenuRef}>
          <Button
            type="button"
            variant="secondary"
            disabled={calcLoading}
            aria-haspopup="menu"
            aria-expanded={calcMenuOpen}
            className="fbo-cargo-menu__toggle"
            onClick={() => setCalcMenuOpen((open) => !open)}
          >
            {calcLoading ? '…' : `Рассчитать закупку${selectedIds.size ? ` (${selectedIds.size})` : ''}`}
            <span className="fbo-cargo-menu__caret" aria-hidden="true" />
          </Button>
          {calcMenuOpen ? (
            <div className="fbo-cargo-menu__panel fbo-calc-menu__panel" role="menu">
              <div className="fbo-calc-menu__label">Готовые расчёты</div>
              {calcSessionsLoading ? (
                <div className="fbo-calc-menu__empty">Загрузка…</div>
              ) : calcSessions.length ? (
                calcSessions.map((s) => {
                  const supplyCount = Array.isArray(s.supplyIds) ? s.supplyIds.length : 0;
                  const purchased = Number(s.purchasedQty) || 0;
                  const extra =
                    s.pendingPositions != null
                      ? `, осталось ${s.pendingPositions} поз.`
                      : purchased > 0
                        ? `, закуплено ${purchased} шт.`
                        : s.hasPurchaseProgress
                          ? ', в работе'
                          : '';
                  return (
                    <button
                      key={s.id}
                      type="button"
                      className="fbo-cargo-menu__item"
                      role="menuitem"
                      onClick={() => {
                        setCalcMenuOpen(false);
                        navigate(`/stock-levels/fbo-supplies/purchase-calc?session=${s.id}`);
                      }}
                    >
                      Расчёт №{s.id} ({supplyCount} поставок{extra})
                    </button>
                  );
                })
              ) : (
                <div className="fbo-calc-menu__empty">Нет незавершённых расчётов</div>
              )}
              <div className="fbo-cargo-menu__sep" />
              <button
                type="button"
                className="fbo-cargo-menu__item"
                role="menuitem"
                disabled={!selectedIds.size || calcLoading}
                title={selectedIds.size ? 'Создать расчёт по выбранным поставкам' : 'Сначала выберите поставки в списке'}
                onClick={() => {
                  if (!selectedIds.size) return;
                  setCalcMenuOpen(false);
                  setStockWarehouseId('');
                  setErr(null);
                  setCalcWarehouseOpen(true);
                }}
              >
                Новый расчёт
              </button>
            </div>
          ) : null}
        </div>
      </div>
      </div>

      <div className="erp-filter-bar fbo-supplies-status-filter" role="group" aria-label="Фильтр по статусу">
        <span className="fbo-supplies-status-filter__label">Статус:</span>
        {FBO_LIST_STATUS_FILTER_OPTIONS.map((status) => {
          const active = statusFilter.has(status);
          return (
            <button
              key={status}
              type="button"
              className={`erp-filter-btn${active ? ' erp-filter-btn--active' : ''}`}
              onClick={() => toggleStatusFilter(status)}
              title={active && statusFilter.size <= 1 ? 'Должен быть выбран хотя бы один статус' : undefined}
            >
              <span className="erp-filter-btn__label">{getFboSupplyStatusFilterLabel(status)}</span>
            </button>
          );
        })}
      </div>

      <ToastOnly message={err} />

      {loading ? (
        <p>Загрузка…</p>
      ) : (
        <div className="table-responsive">
          <table className="table table-sm table-hover">
            <thead>
              <tr>
                <th style={{ width: 36 }}>
                  <input
                    type="checkbox"
                    checked={list.length > 0 && list.every((r) => selectedIds.has(String(r.id)))}
                    onChange={(e) => {
                      if (e.target.checked) {
                        setSelectedIds(new Set(list.map((r) => String(r.id))));
                      } else {
                        setSelectedIds(new Set());
                      }
                    }}
                    title="Выбрать все"
                  />
                </th>
                <th>Номер отгрузки</th>
                <th>Маркетплейс</th>
                <th>Дата готовности</th>
                <th>Склад МП</th>
                <th>Кластер размещения</th>
                <th>Комментарий</th>
                <th>Организация</th>
                <th>Кол-во, шт.</th>
                <th>Прогресс</th>
                <th className="fbo-supply-status-col">Статус</th>
                <th>Создана</th>
                <th style={{ width: 90 }} />
              </tr>
            </thead>
            <tbody>
              {!list.length && (
                <tr>
                  <td colSpan={13} className="text-center muted">
                    Нет поставок. Загрузите из Excel или с маркетплейса.
                  </td>
                </tr>
              )}
              {list.map((row) => {
                const sid = String(row.id);
                const checked = selectedIds.has(sid);
                return (
                <tr
                  key={row.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() => navigate(`/stock-levels/fbo-supplies/${row.id}`)}
                >
                  <td onClick={(e) => e.stopPropagation()}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => {
                        setSelectedIds((prev) => {
                          const next = new Set(prev);
                          if (next.has(sid)) next.delete(sid);
                          else next.add(sid);
                          return next;
                        });
                      }}
                    />
                  </td>
                  <td>{row.externalShipmentNumber || `№ ${row.id}`}</td>
                  <td>{getMarketplaceLabel(row.marketplace)}</td>
                  <td>{fmtDate(row.readyAt)}</td>
                  <td>{row.marketplaceWarehouseName || '—'}</td>
                  <td>{row.placementCluster || '—'}</td>
                  <td className="fbo-supply-note-cell" title={row.note || ''}>
                    {row.note
                      ? row.note.length > 48
                        ? `${row.note.slice(0, 48)}…`
                        : row.note
                      : '—'}
                  </td>
                  <td>{row.organizationName || '—'}</td>
                  <td>
                    {(() => {
                      const qty = Number(row.itemCount) || 0;
                      const stock =
                        Number(row.reservedFromStockTotal ?? row.reserved_from_stock_total) || 0;
                      const path =
                        Number(
                          row.reservedFromIncomingTotal ?? row.reserved_from_incoming_total
                        ) || 0;
                      const reserveOn = row.deductStock !== false;
                      const unreserved = reserveOn ? Math.max(0, qty - stock - path) : qty;
                      const covered =
                        reserveOn && !reserveLoading && qty > 0 && stock + path >= qty;
                      const qtyHoverTitle = formatFboReserveHoverTitle({
                        stock: reserveOn ? stock : 0,
                        incoming: reserveOn ? path : 0,
                        unreserved,
                        planned: qty,
                        reserveDisabled: !reserveOn,
                      });
                      return (
                        <div className="fbo-supply-qty-with-reserve fbo-supply-qty-with-reserve--side">
                          <span
                            className={[
                              'fbo-supply-qty-with-reserve__qty',
                              covered ? 'fbo-supply-qty-with-reserve__qty--covered' : '',
                            ]
                              .filter(Boolean)
                              .join(' ')}
                            title={
                              reserveLoading && reserveOn
                                ? 'Считаем резерв…'
                                : covered
                                  ? `${qtyHoverTitle}\n\nВсе позиции покрыты наличием или закупками в пути`
                                  : qtyHoverTitle
                            }
                          >
                            {row.itemCount ?? '—'}
                          </span>
                          {reserveLoading && reserveOn ? (
                            <span className="muted" style={{ fontSize: 11 }}>
                              резерв…
                            </span>
                          ) : (
                            <FboSupplyReserveBreakdown
                              showEmpty={qty > 0}
                              reserveDisabled={!reserveOn}
                              reservedFromStock={stock}
                              reservedFromIncoming={path}
                              unreserved={unreserved}
                              planned={qty}
                            />
                          )}
                        </div>
                      );
                    })()}
                  </td>
                  <td>
                    <FboSupplyProgress
                      row={row}
                      norms={progressNorms}
                      reserveLoading={reserveLoading}
                      part="stages"
                    />
                  </td>
                  <td className="fbo-supply-status-col" onClick={(e) => e.stopPropagation()}>
                    <div className="fbo-supply-status-stack">
                    <FboSupplyProgress
                      row={row}
                      norms={progressNorms}
                      reserveLoading={reserveLoading}
                      part="overall"
                    />
                    <FboSupplyStatusSelect
                      status={row.status}
                      lastCollectAt={row.lastCollectAt ?? row.last_collect_at}
                      lastPackAt={row.lastPackAt ?? row.last_pack_at}
                      disabled={statusUpdatingId === row.id}
                      onChange={(next) => handleStatusChange(row, next)}
                    />
                    </div>
                  </td>
                  <td>{fmtDt(row.createdAt)}</td>
                  <td onClick={(e) => e.stopPropagation()}>
                    <Button
                      type="button"
                      variant="secondary"
                      size="small"
                      disabled={deletingId === row.id}
                      onClick={(e) => openDeleteConfirm(row, e)}
                    >
                      {deletingId === row.id ? '…' : 'Удалить'}
                    </Button>
                  </td>
                </tr>
              );
              })}
            </tbody>
          </table>
        </div>
      )}

      <Modal
        isOpen={calcWarehouseOpen}
        onClose={() => {
          if (calcLoading) return;
          setCalcWarehouseOpen(false);
        }}
        title="Склад списания остатков"
        size="small"
      >
        <p className="text-muted" style={{ marginTop: 0 }}>
          Перед расчётом выберите, с какого склада списывать остатки. Остатки и закупки в пути
          считаются по нему.
        </p>
        <label className="fbo-forecast-settings-bar__field" style={{ minWidth: 240, marginBottom: 16 }}>
          <span className="fbo-forecast-settings-bar__label">Склад</span>
          <select
            className="form-select"
            value={stockWarehouseId}
            disabled={calcLoading}
            onChange={(event) => setStockWarehouseId(event.target.value)}
          >
            <option value="">Выберите склад</option>
            {stockWarehouses.map((warehouse) => (
              <option key={warehouse.id} value={warehouse.id}>
                {warehouseDisplayLabel(warehouse)}
              </option>
            ))}
          </select>
        </label>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Button
            type="button"
            variant="secondary"
            disabled={calcLoading}
            onClick={() => setCalcWarehouseOpen(false)}
          >
            Отмена
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={!stockWarehouseId || calcLoading}
            onClick={async () => {
              if (!stockWarehouseId) return;
              setCalcLoading(true);
              setErr(null);
              try {
                const ids = [...selectedIds].map((id) => Number(id)).filter((n) => n > 0);
                const payload = await fboSuppliesApi.openPurchaseCalcSession(ids, stockWarehouseId);
                const sid = payload?.session?.id ?? payload?.id;
                if (!sid) throw new Error('Не удалось открыть расчёт закупки');
                setCalcWarehouseOpen(false);
                navigate(`/stock-levels/fbo-supplies/purchase-calc?session=${sid}`, {
                  state: { supplyIds: ids },
                });
              } catch (e) {
                setErr(e.response?.data?.message || e.message || 'Не удалось открыть расчёт закупки');
                setCalcWarehouseOpen(false);
              } finally {
                setCalcLoading(false);
              }
            }}
          >
            {calcLoading ? '…' : 'Рассчитать'}
          </Button>
        </div>
      </Modal>

      <FboSupplyDeleteConfirmModal
        open={!!deleteConfirm}
        supplyLabel={deleteConfirm?.label}
        deleting={deletingId != null && deletingId === deleteConfirm?.id}
        onCancel={() => {
          if (deletingId) return;
          setDeleteConfirm(null);
        }}
        onConfirm={handleDeleteSupply}
      />

      <FboSupplyCreateModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(supply) => {
          setCreateOpen(false);
          load();
          if (supply?.id) navigate(`/stock-levels/fbo-supplies/${supply.id}`);
        }}
      />

      <FboSupplyImportModal
        open={!!importMode}
        mode={importMode}
        onClose={() => setImportMode(null)}
        onImported={(result) => {
          load();
          const created = result?.created;
          if (importMode === 'excel' && created?.length === 1 && created[0]?.id) {
            navigate(`/stock-levels/fbo-supplies/${created[0].id}`);
          }
        }}
      />
    </div>
  );
}
