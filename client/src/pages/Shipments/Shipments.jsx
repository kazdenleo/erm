/**
 * Shipments Page (FBS)
 * Ozon, Яндекс — локальные поставки. WB — создание на маркетплейсе и добавление заказов.
 */

import React, { useState, useEffect, useCallback } from 'react';
import api from '../../services/api';
import { shipmentsApi, getQrStickerPrintUrl, getQrStickerUrl } from '../../services/shipments.api';
import { Button } from '../../components/common/Button/Button';
import { Modal } from '../../components/common/Modal/Modal';
import { getApiErrorMessage } from '../../utils/apiErrorMessage.js';
import { canReachPrintHelper, printViaPrintHelper } from '../../utils/printHelperClient.js';
import './Shipments.css';

import { appConfirm, appNotify } from '../../utils/uiFeedback.js';
import { getMarketplaceTableBadge } from '../../constants/marketplaceUi';
import { PageHeading } from '../../components/layout/PageHeading/PageHeading.jsx';
import { TransportTripLink } from '../Transport/TransportTripLink.jsx';

export function Shipments() {
  const [data, setData] = useState({ marketplaces: [], list: {} });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createMarketplace, setCreateMarketplace] = useState('wildberries');
  const [createName, setCreateName] = useState('');
  const [createLoading, setCreateLoading] = useState(false);
  const [createError, setCreateError] = useState(null);
  const [closeLoadingId, setCloseLoadingId] = useState(null);
  const [openShipmentDetail, setOpenShipmentDetail] = useState(null);
  const [openDetailError, setOpenDetailError] = useState(null);
  const [openDetailMessage, setOpenDetailMessage] = useState(null);
  const [removingOrderId, setRemovingOrderId] = useState(null);
  const [closeConfirm, setCloseConfirm] = useState(null);
  const [closeNotAssembledAction, setCloseNotAssembledAction] = useState('');
  const [closeCancelledAction, setCloseCancelledAction] = useState('');
  const [reapplyStockLoading, setReapplyStockLoading] = useState(false);
  const [printHelperUrl, setPrintHelperUrl] = useState('');
  const [printingStickerId, setPrintingStickerId] = useState(null);
  const [stickerPrintMessage, setStickerPrintMessage] = useState(null);

  const loadShipments = async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await shipmentsApi.getAll();
      setData(result);
    } catch (e) {
      setError(e.message || 'Ошибка загрузки отгрузок');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadShipments();
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await api.get('/config');
        const url = (res?.data?.data?.printHelperUrl ?? res?.data?.printHelperUrl ?? '').trim();
        if (!cancelled) setPrintHelperUrl(url);
      } catch {
        if (!cancelled) setPrintHelperUrl('http://127.0.0.1:9100');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const openStickerPrintPage = (shipmentId) => {
    let url = getQrStickerPrintUrl(shipmentId);
    try {
      const token = localStorage.getItem('token') || '';
      if (token) {
        const u = new URL(url, window.location.origin);
        u.searchParams.set('access_token', token);
        url = u.toString();
      }
    } catch {
      /* ignore */
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  const printShipmentSticker = useCallback(
    async (shipment) => {
      const id = shipment?.id;
      if (!id) return;
      const helperUrl = String(printHelperUrl || '').trim();
      if (!canReachPrintHelper(helperUrl)) {
        openStickerPrintPage(id);
        return;
      }
      setPrintingStickerId(id);
      setStickerPrintMessage(null);
      let labelUrl = getQrStickerUrl(id);
      try {
        labelUrl = new URL(labelUrl, window.location.origin).toString();
      } catch {
        /* relative is enough for same-origin fallback */
      }
      try {
        const token = localStorage.getItem('token') || '';
        if (token) {
          const u = new URL(labelUrl);
          u.searchParams.set('access_token', token);
          labelUrl = u.toString();
        }
      } catch {
        /* ignore */
      }
      const printed = await printViaPrintHelper({
        printHelperUrl: helperUrl,
        kind: 'shipment',
        labelUrl,
        orderId: id,
        timeoutMs: 60000,
      });
      setPrintingStickerId(null);
      if (printed.ok) {
        setStickerPrintMessage({ kind: 'ok', text: 'Стикер отправлен на принтер' });
        return;
      }
      setStickerPrintMessage({
        kind: 'warn',
        text: `${printed.message || 'Print Helper не ответил'}. Открыта страница печати.`,
      });
      openStickerPrintPage(id);
    },
    [printHelperUrl]
  );

  const handleCreate = async () => {
    setCreateLoading(true);
    setCreateError(null);
    try {
      await shipmentsApi.create(createMarketplace, createName || undefined);
      setCreateOpen(false);
      setCreateName('');
      await loadShipments();
    } catch (e) {
      setCreateError(e.response?.data?.message || e.message || 'Ошибка создания');
    } finally {
      setCreateLoading(false);
    }
  };

  const canClose = (shipment) => {
    return shipment.id && String(shipment.id).startsWith('ship-') && !shipment.closed;
  };

  const isLocalShipment = (shipment) => {
    return shipment.id && String(shipment.id).startsWith('ship-');
  };

  const canPrintShipmentSticker = (item) => {
    if (!item?.closed || !isLocalShipment(item)) return false;
    if (item.marketplace === 'wildberries') {
      return (item.orderIds?.length ?? item.productsCount ?? 0) > 0 || !!item.externalId || !!item.qrStickerPath;
    }
    return !!item.qrStickerPath;
  };

  const openShipmentDetailModal = (shipment) => {
    setOpenDetailError(null);
    setOpenDetailMessage(null);
    setOpenShipmentDetail(shipment);
  };

  const handleReapplyStock = async (shipment) => {
    if (!shipment?.id || !shipment.closed) return;
    if (
      !await appConfirm(
        'Повторно списать остатки по заказам этой отгрузки? Используйте, если при закрытии списание не прошло.'
      )
    ) {
      return;
    }
    setReapplyStockLoading(true);
    setOpenDetailError(null);
    try {
      const result = await shipmentsApi.reapplyStock(shipment.id);
      const processed = Number(result?.processed) || 0;
      const skipped = Number(result?.skipped) || 0;
      appNotify(
        `Готово: списано по ${processed} заказам, пропущено ${skipped}.` +
          (result?.errors?.length ? ` Ошибок: ${result.errors.length}` : '')
      );
      await loadShipments();
      const fresh = await shipmentsApi.getById(shipment.id);
      setOpenShipmentDetail(fresh);
    } catch (e) {
      setOpenDetailError(getApiErrorMessage(e, 'Не удалось списать остатки'));
    } finally {
      setReapplyStockLoading(false);
    }
  };

  const isWbShipment = (shipment) => shipment?.marketplace === 'wildberries';

  const handleRemoveOrderFromShipment = async (orderId) => {
    if (!openShipmentDetail || openShipmentDetail.closed) return;
    setRemovingOrderId(orderId);
    setOpenDetailMessage(null);
    try {
      const updated = await shipmentsApi.removeOrders(openShipmentDetail.id, [orderId]);
      const { relocatedShipment, ...shipment } = updated || {};
      setOpenShipmentDetail(shipment);
      if (relocatedShipment) {
        const label = relocatedShipment.name || relocatedShipment.id || 'новая отгрузка';
        setOpenDetailMessage(
          openShipmentDetail.marketplace === 'wildberries'
            ? `Заказ перенесён в новую поставку WB: ${label}`
            : `Заказ перенесён в отгрузку: ${label}`
        );
      }
      await loadShipments();
    } catch (e) {
      setOpenDetailError(
        getApiErrorMessage(
          e,
          isWbShipment(openShipmentDetail)
            ? 'Ошибка переноса заказа в другую поставку'
            : 'Ошибка удаления заказа из отгрузки'
        )
      );
    } finally {
      setRemovingOrderId(null);
    }
  };

  const finishCloseShipment = async (shipment, options = {}) => {
    const updated = await shipmentsApi.close(shipment.id, options);
    if (updated?.qrStickerPath) {
      await printShipmentSticker(updated?.id ? updated : shipment);
    }
    const relocated = updated?.relocatedShipment;
    setCloseConfirm(null);
    setCloseNotAssembledAction('');
    setCloseCancelledAction('');
    setOpenDetailError(null);
    if (relocated) {
      const label =
        relocated.externalId ||
        relocated.name ||
        relocated.id ||
        'новая отгрузка';
      setOpenDetailMessage(
        isWbShipment(shipment)
          ? `Несобранные заказы перенесены в поставку на WB и в MySell: ${label}. Новые заказы на сборку будут добавляться в неё.`
          : `Несобранные заказы перенесены в отгрузку: ${label}`
      );
      setOpenShipmentDetail(relocated);
    } else if (openShipmentDetail?.id === shipment.id) {
      setOpenShipmentDetail(updated);
      setOpenDetailMessage(null);
    }
    await loadShipments();
  };

  const handleCloseShipment = async (shipment) => {
    if (!canClose(shipment)) return;
    setCloseLoadingId(shipment.id);
    setOpenDetailError(null);
    try {
      const preview = await shipmentsApi.getClosePreview(shipment.id);
      const hasNotAssembled = (preview?.notAssembled?.length ?? 0) > 0;
      const hasCancelled = (preview?.cancelled?.length ?? 0) > 0;
      if (hasNotAssembled || hasCancelled) {
        setCloseNotAssembledAction(hasNotAssembled ? '' : 'remove');
        setCloseCancelledAction(hasCancelled ? 'remove' : 'keep');
        setOpenDetailError(null);
        setCloseConfirm({ shipment, preview });
        return;
      }
      await finishCloseShipment(shipment);
    } catch (e) {
      const details = e.response?.data?.details;
      if (e.response?.status === 409 && details?.code === 'SHIPMENT_CLOSE_CONFIRM_REQUIRED') {
        setCloseNotAssembledAction('');
        setCloseCancelledAction('');
        setOpenDetailError(null);
        setCloseConfirm({
          shipment,
          preview: {
            notAssembled: details.notAssembled || [],
            cancelled: details.cancelled || []
          }
        });
        return;
      }
      setOpenDetailError(getApiErrorMessage(e, 'Ошибка закрытия'));
    } finally {
      setCloseLoadingId(null);
    }
  };

  const handleConfirmCloseShipment = async () => {
    if (!closeConfirm?.shipment) return;
    const { shipment, preview } = closeConfirm;
    const hasNotAssembled = (preview?.notAssembled?.length ?? 0) > 0;
    const hasCancelled = (preview?.cancelled?.length ?? 0) > 0;
    if (hasNotAssembled && closeNotAssembledAction !== 'assemble' && closeNotAssembledAction !== 'remove') {
      return;
    }
    if (hasCancelled && closeCancelledAction !== 'remove' && closeCancelledAction !== 'keep') {
      return;
    }
    setCloseLoadingId(shipment.id);
    setOpenDetailError(null);
    try {
      const options = {};
      if (hasNotAssembled) options.notAssembled = closeNotAssembledAction;
      if (hasCancelled) options.cancelled = closeCancelledAction;
      await finishCloseShipment(shipment, options);
    } catch (e) {
      const msg = getApiErrorMessage(e, 'Ошибка закрытия');
      setOpenDetailError(msg);
      if (e.response?.status === 409 && e.response?.data?.details?.code === 'SHIPMENT_CLOSE_CONFIRM_REQUIRED') {
        setCloseConfirm({
          shipment,
          preview: {
            notAssembled: e.response.data.details.notAssembled || preview?.notAssembled || [],
            cancelled: e.response.data.details.cancelled || preview?.cancelled || []
          }
        });
      }
    } finally {
      setCloseLoadingId(null);
    }
  };

  if (loading) {
    return (
      <div className="card shipments-page">
        <div className="loading">Загрузка отгрузок...</div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="card shipments-page">
        <div className="error">{error}</div>
      </div>
    );
  }

  const { marketplaces, list } = data;
  const listByCode = list || { ozon: [], wildberries: [], yandex: [], manual: [] };

  return (
    <div className="card shipments-page">
      <div className="shipments-page-header">
        <div>
          <PageHeading iconClass="pe-7s-note2">Отгрузки</PageHeading>
          <p className="subtitle">
            Ozon, Яндекс и ручные заказы — локальные отгрузки. WB — при закрытии отгрузка передаётся на маркетплейс; этикетка — по кнопке «Печать этикетки».
          </p>
          {stickerPrintMessage ? (
            <p className={stickerPrintMessage.kind === 'ok' ? 'text-muted' : 'error'} style={{ marginTop: 8 }}>
              {stickerPrintMessage.text}
            </p>
          ) : null}
        </div>
        <Button variant="primary" onClick={() => setCreateOpen(true)}>
          + Создать отгрузку
        </Button>
      </div>

      <div className="shipments-sections">
        {marketplaces.map(mp => {
          const items = listByCode[mp.code] ?? [];
          const badge = getMarketplaceTableBadge(mp.code);
          return (
            <section key={mp.code} className="shipments-section">
              <h2 className="shipments-section-title">
                {badge ? (
                  <span className={`mp-badge ${badge.badgeClass}`} title={badge.name} aria-label={badge.name}>
                    {badge.shortLabel}
                  </span>
                ) : null}
                {mp.name}
                <span className="shipments-section-count">({items.length})</span>
              </h2>
              {items.length === 0 ? (
                <div className="empty-state">
                  <p>Нет отгрузок</p>
                  <p className="empty-state__hint">Создайте отгрузку, чтобы собрать заказы к отправке.</p>
                  <div className="empty-state__actions">
                    <Button variant="primary" onClick={() => setCreateOpen(true)}>
                      Создать отгрузку
                    </Button>
                  </div>
                </div>
              ) : (
                <table className="shipments-table table">
                  <thead>
                    <tr>
                      <th>ID / Название</th>
                      <th>Статус</th>
                      <th>Дата создания</th>
                      <th>Заказов</th>
                      <th>Действия</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item, idx) => (
                      <tr key={item.id ?? item.externalId ?? idx}>
                        <td>
                          <button
                            type="button"
                            className="shipments-name-link"
                            onClick={() => openShipmentDetailModal(item)}
                          >
                            {item.name ?? item.id ?? '—'}
                          </button>
                        </td>
                        <td>{item.closed ? 'Закрыта' : (item.status ?? '—')}</td>
                        <td>{item.createdAt ? formatDate(item.createdAt) : '—'}</td>
                        <td>{item.productsCount ?? (item.orderIds?.length ?? 0)}</td>
                        <td>
                          <div className="shipments-row-actions">
                            {item.id ? (
                              <TransportTripLink sourceType="shipment" sourceId={item.id} />
                            ) : null}
                            {canClose(item) && (
                              <Button
                                variant="secondary"
                                size="small"
                                onClick={() => handleCloseShipment(item)}
                                disabled={closeLoadingId === item.id}
                              >
                                {closeLoadingId === item.id ? 'Закрытие...' : 'Закрыть отгрузку'}
                              </Button>
                            )}
                            {canPrintShipmentSticker(item) && (
                              <button
                                type="button"
                                className="shipments-qr-link"
                                disabled={printingStickerId === item.id}
                                onClick={() => printShipmentSticker(item)}
                                title={
                                  item.wbLastSyncError
                                    ? `${item.wbLastSyncError}. При печати запросим этикетку у WB.`
                                    : 'Тихая печать через Print Helper. Принтер — «Стикер отгрузки» в настройках этикеток.'
                                }
                              >
                                {printingStickerId === item.id ? 'Печать…' : '🖨️ Печать этикетки'}
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>
          );
        })}
      </div>

      <Modal
        isOpen={createOpen}
        onClose={() => { setCreateOpen(false); setCreateError(null); }}
        title="Создать отгрузку"
      >
        <div className="shipments-modal-form">
          {createError && <div className="error" style={{ marginBottom: 12 }}>{createError}</div>}
          <label>
            Маркетплейс
            <select
              value={createMarketplace}
              onChange={e => setCreateMarketplace(e.target.value)}
              className="shipments-select"
            >
              <option value="ozon">Ozon</option>
              <option value="wildberries">Wildberries</option>
              <option value="yandex">Яндекс.Маркет</option>
            </select>
          </label>
          <label>
            Название (необязательно)
            <input
              type="text"
              value={createName}
              onChange={e => setCreateName(e.target.value)}
              placeholder="Отгрузка №1"
              className="shipments-input"
            />
          </label>
          <div className="shipments-modal-actions">
            <Button variant="secondary" onClick={() => setCreateOpen(false)}>Отмена</Button>
            <Button variant="primary" onClick={handleCreate} disabled={createLoading}>
              {createLoading ? 'Создание...' : 'Создать'}
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={!!closeConfirm}
        onClose={() => {
          if (closeLoadingId) return;
          setCloseConfirm(null);
          setCloseNotAssembledAction('');
          setCloseCancelledAction('');
        }}
        title="Закрытие отгрузки"
        size="large"
        closeOnBackdropClick={!closeLoadingId}
        closeOnEscape={!closeLoadingId}
      >
        {closeConfirm && (
          <div className="shipments-close-confirm">
            {(closeConfirm.preview?.staleInShipment?.length ?? 0) > 0 && (
              <section className="shipments-close-section">
                <h3 className="shipments-close-section-title">Заказы вне сборки</h3>
                <p className="shipments-close-hint">
                  Эти заказы уже в пути, в закупке или отгружены — при закрытии будут автоматически убраны из отгрузки:
                </p>
                <ul className="shipments-close-order-list">
                  {closeConfirm.preview.staleInShipment.map((o) => (
                    <li key={o.orderId}>
                      <span className="shipments-detail-order-id">{o.orderId}</span>
                      {o.productName ? <span className="shipments-close-product"> — {o.productName}</span> : null}
                      <span className="shipments-close-status"> ({o.statusLabel || o.status})</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {(closeConfirm.preview?.notAssembled?.length ?? 0) > 0 && (
              <section className="shipments-close-section">
                <h3 className="shipments-close-section-title">Несобранные заказы</h3>
                <p className="shipments-close-hint">
                  {isWbShipment(closeConfirm.shipment)
                    ? 'В отгрузке есть заказы, которые ещё не в статусе «Собран». На Wildberries заказ после отправки в сборку должен оставаться в поставке — при снятии заказы будут перенесены в новую (или уже открытую) поставку на WB и в MySell.'
                    : 'В отгрузке есть заказы, которые ещё не в статусе «Собран». Выберите действие:'}
                </p>
                <ul className="shipments-close-order-list">
                  {closeConfirm.preview.notAssembled.map((o) => (
                    <li key={o.orderId}>
                      <span className="shipments-detail-order-id">{o.orderId}</span>
                      {o.productName ? <span className="shipments-close-product"> — {o.productName}</span> : null}
                      <span className="shipments-close-status"> ({o.statusLabel || o.status})</span>
                    </li>
                  ))}
                </ul>
                <div className="shipments-close-radios">
                  <label>
                    <input
                      type="radio"
                      name="notAssembledAction"
                      value="assemble"
                      checked={closeNotAssembledAction === 'assemble'}
                      onChange={() => setCloseNotAssembledAction('assemble')}
                    />
                    Отметить собранными и закрыть отгрузку
                  </label>
                  <label>
                    <input
                      type="radio"
                      name="notAssembledAction"
                      value="remove"
                      checked={closeNotAssembledAction === 'remove'}
                      onChange={() => setCloseNotAssembledAction('remove')}
                    />
                    {isWbShipment(closeConfirm.shipment)
                      ? 'Перенести в новую поставку на WB и закрыть'
                      : 'Удалить из отгрузки'}
                  </label>
                </div>
              </section>
            )}

            {(closeConfirm.preview?.cancelled?.length ?? 0) > 0 && (
              <section className="shipments-close-section">
                <h3 className="shipments-close-section-title">Отменённые заказы</h3>
                <p className="shipments-close-hint">
                  В отгрузке есть отменённые заказы. Выберите действие:
                </p>
                <ul className="shipments-close-order-list">
                  {closeConfirm.preview.cancelled.map((o) => (
                    <li key={o.orderId}>
                      <span className="shipments-detail-order-id">{o.orderId}</span>
                      {o.productName ? <span className="shipments-close-product"> — {o.productName}</span> : null}
                    </li>
                  ))}
                </ul>
                <div className="shipments-close-radios">
                  <label>
                    <input
                      type="radio"
                      name="cancelledAction"
                      value="remove"
                      checked={closeCancelledAction === 'remove'}
                      onChange={() => setCloseCancelledAction('remove')}
                    />
                    Удалить из поставки
                  </label>
                  <label>
                    <input
                      type="radio"
                      name="cancelledAction"
                      value="keep"
                      checked={closeCancelledAction === 'keep'}
                      onChange={() => setCloseCancelledAction('keep')}
                    />
                    Оставить
                  </label>
                </div>
              </section>
            )}

            {openDetailError && (
              <div className="error" style={{ marginTop: 12 }}>{openDetailError}</div>
            )}

            <div className="shipments-modal-actions" style={{ marginTop: 16 }}>
              <Button
                variant="secondary"
                onClick={() => {
                  setCloseConfirm(null);
                  setCloseNotAssembledAction('');
                  setCloseCancelledAction('');
                  setOpenDetailError(null);
                }}
                disabled={!!closeLoadingId}
              >
                Отмена
              </Button>
              <Button
                variant="primary"
                onClick={handleConfirmCloseShipment}
                disabled={
                  !!closeLoadingId ||
                  ((closeConfirm.preview?.notAssembled?.length ?? 0) > 0 &&
                    closeNotAssembledAction !== 'assemble' &&
                    closeNotAssembledAction !== 'remove') ||
                  ((closeConfirm.preview?.cancelled?.length ?? 0) > 0 &&
                    closeCancelledAction !== 'remove' &&
                    closeCancelledAction !== 'keep')
                }
              >
                {closeLoadingId ? 'Закрытие…' : 'Закрыть отгрузку'}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        isOpen={!!openShipmentDetail}
        onClose={() => { setOpenShipmentDetail(null); setOpenDetailError(null); setOpenDetailMessage(null); }}
        title={openShipmentDetail ? `Отгрузка: ${openShipmentDetail.name ?? openShipmentDetail.id}` : 'Отгрузка'}
        size="large"
      >
        <div className="shipments-detail">
          {openDetailError && <div className="error" style={{ marginBottom: 12 }}>{openDetailError}</div>}
          {openDetailMessage && (
            <div className="shipments-detail-info" style={{ marginBottom: 12 }}>{openDetailMessage}</div>
          )}
          {openShipmentDetail && (
            <>
              <p className="shipments-detail-meta">
                Статус: {openShipmentDetail.closed ? 'Закрыта' : (openShipmentDetail.status ?? '—')}
                {' · '}
                Заказов: {openShipmentDetail.orderIds?.length ?? 0}
              </p>
              {!openShipmentDetail.orderIds?.length ? (
                <p className="shipments-empty">В отгрузке нет заказов.</p>
              ) : (
                <div className="shipments-orders-in-shipment">
                  <p>
                    {isWbShipment(openShipmentDetail)
                      ? 'Заказы в поставке (можно перенести в другую поставку):'
                      : 'Заказы в отгрузке (можно удалить из отгрузки):'}
                  </p>
                  <ul className="shipments-detail-orders-list">
                    {openShipmentDetail.orderIds.map(orderId => (
                      <li key={orderId} className="shipments-detail-order-row">
                        <span className="shipments-detail-order-id">{orderId}</span>
                        {!openShipmentDetail.closed && isLocalShipment(openShipmentDetail) && (
                          <Button
                            variant="secondary"
                            size="small"
                            onClick={() => handleRemoveOrderFromShipment(orderId)}
                            disabled={removingOrderId === orderId}
                          >
                            {removingOrderId === orderId
                              ? isWbShipment(openShipmentDetail)
                                ? 'Перенос…'
                                : 'Удаление…'
                              : isWbShipment(openShipmentDetail)
                                ? 'Перенести в другую поставку'
                                : 'Удалить из отгрузки'}
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="shipments-modal-actions" style={{ marginTop: 16, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {openShipmentDetail.closed && isLocalShipment(openShipmentDetail) && (
                  <Button
                    variant="secondary"
                    size="small"
                    disabled={reapplyStockLoading}
                    onClick={() => handleReapplyStock(openShipmentDetail)}
                  >
                    {reapplyStockLoading ? 'Списание…' : 'Списать остатки повторно'}
                  </Button>
                )}
                <Button variant="secondary" onClick={() => setOpenShipmentDetail(null)}>Закрыть</Button>
              </div>
            </>
          )}
        </div>
      </Modal>
    </div>
  );
}

function formatDate(v) {
  if (!v) return '—';
  try {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString('ru-RU');
  } catch {
    return String(v);
  }
}
