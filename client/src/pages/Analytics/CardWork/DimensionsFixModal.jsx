/**
 * Сверка габаритов упаковки: «Основное», карточка маркетплейса и замер склада.
 * Сохранение меняет только MySell. На площадку размеры отсюда не отправляются.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Modal } from '../../../components/common/Modal/Modal';
import { Button } from '../../../components/common/Button/Button';
import { productsApi } from '../../../services/products.api';
import { salesAnalyticsApi } from '../../../services/salesAnalytics.api';
import { productCardPath } from '../../../utils/productCardPath.js';

const FIELDS = [
  { key: 'length', label: 'Длина, мм', unit: 'мм' },
  { key: 'width', label: 'Ширина, мм', unit: 'мм' },
  { key: 'height', label: 'Высота, мм', unit: 'мм' },
  { key: 'weight', label: 'Вес, г', unit: 'г' },
];

const MP_LABEL = { ozon: 'Ozon', wb: 'Wildberries', ym: 'Яндекс.Маркет' };

function numStr(v) {
  if (v == null || v === '') return '';
  const n = Number(v);
  return Number.isFinite(n) ? String(n) : '';
}

function parsePositive(raw) {
  const s = String(raw ?? '').trim().replace(',', '.');
  if (s === '') return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return NaN;
  return n;
}

function updatesFromDims(dims) {
  const updates = {};
  for (const f of FIELDS) {
    const n = Number(dims?.[f.key]);
    if (Number.isFinite(n) && n > 0) updates[f.key] = n;
  }
  return updates;
}

function cellText(dims, field) {
  const n = Number(dims?.[field.key]);
  if (!Number.isFinite(n) || n <= 0) return '—';
  return `${Math.round(n)} ${field.unit}`;
}

function axisHot(review, source, key) {
  const list = review?.diffAxes?.[source];
  return Array.isArray(list) && list.includes(key);
}

function formFromErp(erp) {
  return {
    length: numStr(erp?.length),
    width: numStr(erp?.width),
    height: numStr(erp?.height),
    weight: numStr(erp?.weight),
  };
}

export function DimensionsFixModal({ isOpen, onClose, productId, marketplace, onSaved }) {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [review, setReview] = useState(null);
  const [form, setForm] = useState({ length: '', width: '', height: '', weight: '' });

  const mp = String(marketplace || '').toLowerCase();
  const mpLabel = MP_LABEL[mp] || 'маркетплейс';

  const load = useCallback(async () => {
    if (!productId || !mp) return;
    setLoading(true);
    setError(null);
    try {
      const res = await salesAnalyticsApi.getCardWorkDimensions({ productId, marketplace: mp });
      const data = res?.data ?? res;
      if (!data?.productId) throw new Error('Карточка не найдена');
      setReview(data);
      setForm(formFromErp(data.erp));
    } catch (e) {
      setError(e?.response?.data?.message || e?.message || 'Не удалось загрузить размеры');
      setReview(null);
    } finally {
      setLoading(false);
    }
  }, [productId, mp]);

  useEffect(() => {
    if (!isOpen) return undefined;
    load();
    return undefined;
  }, [isOpen, load]);

  const title = useMemo(() => {
    const sku = review?.sku || '';
    return sku ? `Размеры: ${sku}` : 'Размеры упаковки';
  }, [review]);

  const saveUpdates = async (updates) => {
    if (!review?.productId) return;
    if (!Object.keys(updates).length) {
      setError('Нет чисел, которые можно записать в «Основное»');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await productsApi.update(review.productId, updates);
      if (typeof onSaved === 'function') await onSaved();
      onClose();
    } catch (e) {
      setError(e?.response?.data?.message || e?.message || 'Не удалось сохранить');
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async () => {
    const updates = {};
    for (const f of FIELDS) {
      const n = parsePositive(form[f.key]);
      if (Number.isNaN(n)) {
        setError(`${f.label}: укажите число ≥ 0`);
        return;
      }
      updates[f.key] = n;
    }
    await saveUpdates(updates);
  };

  const handleDismiss = async () => {
    if (!review?.productId) return;
    setSaving(true);
    setError(null);
    try {
      await salesAnalyticsApi.dismissCardWorkDimensions({
        productId: review.productId,
        marketplace: mp,
      });
      if (typeof onSaved === 'function') await onSaved();
      onClose();
    } catch (e) {
      setError(e?.response?.data?.message || e?.message || 'Не удалось скрыть');
    } finally {
      setSaving(false);
    }
  };

  const photos = Array.isArray(review?.photoUrls) ? review.photoUrls : [];

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={title} size="large" scrollable>
      <div className="card-work-fix-modal">
        {review ? (
          <p className="card-work-fix-modal__lead">
            {review.name || 'Без названия'}{' '}
            <Link
              className="card-work__link"
              to={productCardPath(review.productId)}
              target="_blank"
              rel="noreferrer"
            >
              открыть карточку
            </Link>
          </p>
        ) : null}

        {review?.difference ? (
          <div className="card-work-dim-callout">
            <p>
              <strong>Разница.</strong> {review.difference}
            </p>
            <p>
              <strong>Что поменять.</strong> {review.action}
            </p>
          </div>
        ) : (
          <p className="card-work-fix-modal__lead">
            Сохранение меняет только «Основное» в MySell. На {mpLabel} размеры отсюда не уходят.
          </p>
        )}

        {error ? <div className="sales-analytics__error">{error}</div> : null}
        {loading ? <p className="sales-analytics__empty">Загрузка…</p> : null}

        {!loading && review ? (
          <>
          <table className="card-work-dim-table">
            <thead>
              <tr>
                <th />
                {FIELDS.map((f) => (
                  <th key={f.key}>{f.label.replace(', мм', '').replace(', г', '')}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              <tr>
                <th>Основное</th>
                {FIELDS.map((f) => (
                  <td key={f.key}>{cellText(review.erp, f)}</td>
                ))}
              </tr>
              <tr>
                <th>Карточка</th>
                {FIELDS.map((f) => (
                  <td key={f.key} className={axisHot(review, 'card', f.key) ? 'is-diff' : undefined}>
                    {cellText(review.card, f)}
                  </td>
                ))}
              </tr>
              <tr>
                <th>Замер склада</th>
                {FIELDS.map((f) => (
                  <td
                    key={f.key}
                    className={axisHot(review, 'measurement', f.key) ? 'is-diff' : undefined}
                  >
                    {cellText(review.measurement, f)}
                  </td>
                ))}
              </tr>
            </tbody>
          </table>
          <div className="card-work-dims">
            <section className="card-work-dims__col">
              <h3>Основное</h3>
              <div className="card-work-fix-modal__fields card-work-fix-modal__fields--grid">
                {FIELDS.map((f) => (
                  <label key={f.key} className="card-work-fix-modal__field">
                    <span>{f.label}</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={form[f.key]}
                      onChange={(e) => setForm((prev) => ({ ...prev, [f.key]: e.target.value }))}
                      disabled={saving}
                    />
                  </label>
                ))}
              </div>
            </section>

            <section className="card-work-dims__col">
              <h3>Карточка {mpLabel}</h3>
              <Button
                variant="secondary"
                size="small"
                disabled={saving || !review.card}
                onClick={() => saveUpdates(updatesFromDims(review.card))}
              >
                Принять карточку в Основное
              </Button>
            </section>

            <section className="card-work-dims__col">
              <h3>Замер склада</h3>
              {review.measurement ? (
                <>
                  {photos.length ? (
                    <div className="card-work-dims__photos">
                      {photos.map((url) => (
                        <a key={url} href={url} target="_blank" rel="noreferrer">
                          <img src={url} alt="Замер склада" />
                        </a>
                      ))}
                    </div>
                  ) : null}
                  <Button
                    variant="secondary"
                    size="small"
                    disabled={saving}
                    onClick={() => saveUpdates(updatesFromDims(review.measurement))}
                  >
                    Принять замер в Основное
                  </Button>
                </>
              ) : (
                <p className="card-work-fix-modal__hint">
                  {mp === 'wb'
                    ? 'Отчёт WB ещё не загружен. Он подтягивается ночью, если у токена есть категория «Аналитика».'
                    : 'Отдельного замера нет — смотрите карточку.'}
                </p>
              )}
            </section>
          </div>
          </>
        ) : null}

        <div className="card-work-fix-modal__actions">
          <Button variant="secondary" size="small" onClick={onClose} disabled={saving}>
            Отмена
          </Button>
          <Button
            variant="secondary"
            size="small"
            onClick={handleDismiss}
            disabled={saving || loading || !review?.active}
          >
            Скрыть, пока не изменится
          </Button>
          <Button
            variant="primary"
            size="small"
            onClick={handleSave}
            disabled={saving || loading || !review}
          >
            {saving ? 'Сохранение…' : 'Сохранить Основное'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
