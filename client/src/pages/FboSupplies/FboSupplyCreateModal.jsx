/**
 * Создание поставки FBO на маркетплейсе из MySell.
 * Ozon — заявка. Wildberries — черновик в кабинете.
 */

import React, { useEffect, useRef, useState } from 'react';
import { Modal } from '../../components/common/Modal/Modal';
import { Button } from '../../components/common/Button/Button';
import { ProductSearchInput } from '../../components/common/ProductSearchInput/ProductSearchInput';
import { fboSuppliesApi } from '../../services/fboSupplies.api';
import { useAuth } from '../../context/AuthContext';

function apiMessage(error, fallback) {
  return error?.response?.data?.message || error?.message || fallback;
}

function slotDateKey(slot) {
  if (slot?.dateKey) return slot.dateKey;
  const match = String(slot?.from || '').match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : '';
}

function slotDateLabel(slot) {
  return slot?.dateLabel || slotDateKey(slot) || 'Дата';
}

function slotTimeLabel(slot) {
  return slot?.timeLabel || slot?.label || '';
}

export function FboSupplyCreateModal({
  open,
  onClose,
  onCreated,
  initialMarketplace = null,
  initialLines = null,
  lockMarketplace = false,
}) {
  const { selectedOrganizationId } = useAuth();
  const [marketplace, setMarketplace] = useState('ozon');
  const [query, setQuery] = useState('');
  const [lines, setLines] = useState([]);
  const seedKeyRef = useRef('');
  const [clusters, setClusters] = useState([]);
  const [clusterId, setClusterId] = useState('');
  const [draft, setDraft] = useState(null);
  const [warehouseId, setWarehouseId] = useState('');
  const [timeslots, setTimeslots] = useState([]);
  const [timeslotKey, setTimeslotKey] = useState('');
  const [slotDayKey, setSlotDayKey] = useState('');
  const [clustersLoading, setClustersLoading] = useState(false);
  const [busy, setBusy] = useState(null);
  const [err, setErr] = useState(null);
  const activeMarketplace =
    lockMarketplace && (initialMarketplace === 'ozon' || initialMarketplace === 'wb')
      ? initialMarketplace
      : marketplace;

  const resetPlan = () => {
    setDraft(null);
    setWarehouseId('');
    setTimeslots([]);
    setTimeslotKey('');
    setSlotDayKey('');
  };

  useEffect(() => {
    if (!open) {
      seedKeyRef.current = '';
      return;
    }
    if (!Array.isArray(initialLines) || initialLines.length === 0) return;
    const seedKey = `${initialMarketplace || ''}|${initialLines
      .map((line) => `${line.productId}:${line.quantity}`)
      .join(',')}`;
    if (seedKeyRef.current === seedKey) return;
    seedKeyRef.current = seedKey;
    setMarketplace(initialMarketplace === 'wb' ? 'wb' : 'ozon');
    setLines(
      initialLines.map((line) => ({
        productId: line.productId,
        sku: line.sku || '',
        name: line.name || '',
        quantity: Math.max(1, parseInt(line.quantity, 10) || 1),
      }))
    );
    setDraft(null);
    setWarehouseId('');
    setTimeslots([]);
    setTimeslotKey('');
    setSlotDayKey('');
    setQuery('');
    setErr(null);
  }, [open, initialMarketplace, initialLines]);

  useEffect(() => {
    if (!open) return undefined;
    setErr(null);
    if (activeMarketplace !== 'ozon') return undefined;
    let cancelled = false;
    setClustersLoading(true);
    fboSuppliesApi
      .listOzonCreateClusters()
      .then((list) => {
        if (cancelled) return;
        const rows = Array.isArray(list) ? list : [];
        setClusters(rows);
        setClusterId((prev) => prev || (rows[0] ? String(rows[0].id) : ''));
      })
      .catch((error) => {
        if (!cancelled) setErr(apiMessage(error, 'Не удалось получить кластеры Ozon'));
      })
      .finally(() => {
        if (!cancelled) setClustersLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, activeMarketplace]);

  const payloadLines = lines.map((line) => ({ productId: line.productId, quantity: line.quantity }));

  const addProduct = (product) => {
    if (!product?.id) return;
    resetPlan();
    setLines((prev) => {
      const existing = prev.find((line) => line.productId === product.id);
      if (existing) {
        return prev.map((line) =>
          line.productId === product.id ? { ...line, quantity: line.quantity + 1 } : line
        );
      }
      return [
        ...prev,
        {
          productId: product.id,
          sku: product.sku || '',
          name: product.name || '',
          quantity: 1,
        },
      ];
    });
    setQuery('');
  };

  const showWarehouses = async () => {
    setBusy('draft');
    setErr(null);
    resetPlan();
    try {
      const data = await fboSuppliesApi.prepareOzonCreateDraft({
        clusterId: Number(clusterId),
        lines: payloadLines,
      });
      setDraft(data);
      const first = (data?.warehouses || []).find((row) => row.open) || data?.warehouses?.[0];
      if (first) {
        setWarehouseId(String(first.warehouseId));
        await loadTimeslots(data.draftId, first.warehouseId);
      }
    } catch (error) {
      setErr(apiMessage(error, 'Ozon не рассчитал склады'));
    } finally {
      setBusy(null);
    }
  };

  const loadTimeslots = async (draftId, nextWarehouseId) => {
    setBusy('slots');
    setErr(null);
    setTimeslots([]);
    setTimeslotKey('');
    try {
      const rows = await fboSuppliesApi.listOzonCreateTimeslots({
        draftId,
        clusterId: Number(clusterId),
        warehouseId: Number(nextWarehouseId),
      });
      const list = Array.isArray(rows) ? rows : [];
      setTimeslots(list);
      if (list[0]) setTimeslotKey('0');
    } catch (error) {
      setErr(apiMessage(error, 'Не удалось получить окна поставки'));
    } finally {
      setBusy(null);
    }
  };

  const slotDays = [];
  const slotDayIndex = new Map();
  timeslots.forEach((slot, index) => {
    const key = slotDateKey(slot) || `slot-${index}`;
    if (!slotDayIndex.has(key)) {
      slotDayIndex.set(key, slotDays.length);
      slotDays.push({ key, label: slotDateLabel(slot), slots: [] });
    }
    slotDays[slotDayIndex.get(key)].slots.push({ slot, index });
  });
  const activeDay =
    slotDays.find((day) => day.key === slotDayKey) || slotDays[0] || null;
  const activeTimeKey = activeDay?.slots.some((row) => String(row.index) === timeslotKey)
    ? timeslotKey
    : activeDay?.slots[0]
      ? String(activeDay.slots[0].index)
      : '';

  const submitOzon = async () => {
    const warehouse = (draft?.warehouses || []).find((row) => String(row.warehouseId) === warehouseId);
    const slot = timeslots[Number(activeTimeKey)];
    const cluster = clusters.find((row) => String(row.id) === String(clusterId));
    if (!draft?.draftId || !warehouse || !slot) {
      setErr('Выберите склад и окно поставки');
      return;
    }
    setBusy('create');
    setErr(null);
    try {
      const data = await fboSuppliesApi.createOzonSupply({
        draftId: draft.draftId,
        clusterId: Number(clusterId),
        clusterName: cluster?.name || warehouse.clusterName || null,
        warehouseId: warehouse.warehouseId,
        warehouseName: warehouse.name,
        timeslot: { from: slot.from, to: slot.to },
        lines: payloadLines,
      });
      onCreated?.(data?.supply || data);
    } catch (error) {
      setErr(apiMessage(error, 'Не удалось создать поставку на Ozon'));
    } finally {
      setBusy(null);
    }
  };

  const submitWb = async () => {
    setBusy('create');
    setErr(null);
    try {
      const data = await fboSuppliesApi.createWbDraftSupply({ lines: payloadLines });
      onCreated?.(data?.supply || data);
    } catch (error) {
      setErr(apiMessage(error, 'Не удалось создать черновик Wildberries'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal isOpen={open} title="Поставка на маркетплейс" onClose={onClose} size="large">
      <div className="fbo-create">
        <label className="fbo-create__field">
          Площадка
          <select
            value={activeMarketplace}
            onChange={(event) => {
              setMarketplace(event.target.value);
              resetPlan();
              setErr(null);
            }}
            disabled={!!busy || lockMarketplace}
          >
            <option value="ozon">Ozon</option>
            <option value="wb">Wildberries</option>
          </select>
        </label>
        <p className="fbo-create__hint">
          {activeMarketplace === 'ozon'
            ? 'Ozon: прямая поставка в выбранный кластер. Заявка сразу появится в кабинете и в списке поставок.'
            : 'Wildberries: в кабинете появится черновик. Склад, тип упаковки и дату там ещё нужно выбрать вручную. Яндекс Маркет заявку через API не создаёт.'}
        </p>

        <ProductSearchInput
          value={query}
          onChange={setQuery}
          onSelect={addProduct}
          organizationId={selectedOrganizationId}
          placeholder="Артикул, штрихкод или название"
          disabled={!!busy}
        />

        {lines.length > 0 ? (
          <table className="fbo-import-table fbo-create__table">
            <thead>
              <tr>
                <th>Артикул</th>
                <th>Товар</th>
                <th>Количество</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {lines.map((line) => (
                <tr key={line.productId}>
                  <td>{line.sku || '—'}</td>
                  <td>{line.name || '—'}</td>
                  <td>
                    <input
                      className="fbo-create__qty"
                      type="number"
                      min="1"
                      value={line.quantity}
                      disabled={!!busy}
                      onChange={(event) => {
                        const quantity = Math.max(1, parseInt(event.target.value, 10) || 1);
                        resetPlan();
                        setLines((prev) =>
                          prev.map((row) => (row.productId === line.productId ? { ...row, quantity } : row))
                        );
                      }}
                    />
                  </td>
                  <td>
                    <button
                      type="button"
                      className="fbo-create__remove"
                      disabled={!!busy}
                      onClick={() => {
                        resetPlan();
                        setLines((prev) => prev.filter((row) => row.productId !== line.productId));
                      }}
                    >
                      Убрать
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="fbo-create__hint">Добавьте товары, которые поедут на склад.</p>
        )}

        {activeMarketplace === 'ozon' ? (
          <label className="fbo-create__field">
            Кластер
            <select
              value={clusterId}
              disabled={!!busy || clustersLoading || !clusters.length}
              onChange={(event) => {
                setClusterId(event.target.value);
                resetPlan();
              }}
            >
              {clustersLoading ? <option value="">Получаем кластеры Ozon…</option> : null}
              {!clustersLoading && !clusters.length ? (
                <option value="">{err ? 'Кластеры не получены' : 'Нет кластеров'}</option>
              ) : null}
              {clusters.map((cluster) => (
                <option key={cluster.id} value={cluster.id}>
                  {cluster.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}

        {draft?.warehouses?.length ? (
          <label className="fbo-create__field">
            Склад
            <select
              value={warehouseId}
              disabled={!!busy}
              onChange={(event) => {
                const next = event.target.value;
                setWarehouseId(next);
                if (draft?.draftId && next) loadTimeslots(draft.draftId, next);
              }}
            >
              {draft.warehouses.map((warehouse) => (
                <option key={warehouse.warehouseId} value={warehouse.warehouseId}>
                  {warehouse.name}
                  {warehouse.address ? ` — ${warehouse.address}` : ''}
                  {warehouse.open ? '' : ' (ограничен)'}
                </option>
              ))}
            </select>
          </label>
        ) : null}

        {activeDay ? (
          <>
            <label className="fbo-create__field">
              Дата
              <select
                value={activeDay.key}
                disabled={!!busy}
                onChange={(event) => {
                  const next = event.target.value;
                  setSlotDayKey(next);
                  const day = slotDays.find((row) => row.key === next);
                  if (day?.slots[0]) setTimeslotKey(String(day.slots[0].index));
                }}
              >
                {slotDays.map((day) => (
                  <option key={day.key} value={day.key}>
                    {day.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="fbo-create__field">
              Время
              <select
                value={activeTimeKey}
                disabled={!!busy}
                onChange={(event) => setTimeslotKey(event.target.value)}
              >
                {activeDay.slots.map(({ slot, index }) => (
                  <option key={`${slot.from}-${slot.to}`} value={String(index)}>
                    {slotTimeLabel(slot)}
                  </option>
                ))}
              </select>
            </label>
          </>
        ) : null}

        {draft?.warning ? <p className="fbo-create__hint">{draft.warning}</p> : null}
        {err ? <div className="alert alert-danger">{err}</div> : null}

        <div className="fbo-create__actions">
          <Button variant="secondary" onClick={onClose} disabled={!!busy}>
            Закрыть
          </Button>
          {activeMarketplace === 'ozon' && !draft ? (
            <Button
              variant="primary"
              onClick={showWarehouses}
              disabled={!!busy || !lines.length || !clusterId}
            >
              {busy === 'draft' ? 'Считаем склады…' : 'Показать склады'}
            </Button>
          ) : null}
          {activeMarketplace === 'ozon' && draft ? (
            <Button
              variant="primary"
              onClick={submitOzon}
              disabled={!!busy || activeTimeKey === '' || !warehouseId}
            >
              {busy === 'create' ? 'Создаём…' : 'Создать поставку на Ozon'}
            </Button>
          ) : null}
          {activeMarketplace === 'wb' ? (
            <Button variant="primary" onClick={submitWb} disabled={!!busy || !lines.length}>
              {busy === 'create' ? 'Создаём…' : 'Создать черновик в Wildberries'}
            </Button>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}
