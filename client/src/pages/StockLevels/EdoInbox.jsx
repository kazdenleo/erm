import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../../components/common/Button/Button';
import { edoApi } from '../../services/edo.api';
import { suppliersApi } from '../../services/suppliers.api';
import { warehousesApi } from '../../services/warehouses.api';
import { useAuth } from '../../context/AuthContext.jsx';
import { getApiErrorMessage } from '../../utils/apiErrorMessage.js';
import { useChestnyZnakEnabled } from '../../hooks/useChestnyZnakEnabled.js';
import './EdoInbox.css';

const OPERATORS = {
  diadoc: 'Диадок',
  sbis: 'СБИС',
  taxcom: 'Такском',
  astral: 'Астрал',
};

const TYPES = {
  upd: 'УПД',
  ukd: 'УКД',
  invoice: 'Счёт',
  act: 'Акт',
  other: 'Документ',
};

const STATUSES = {
  new: 'Новый',
  viewed: 'Просмотрен',
  linked: 'Привязан',
};

function money(value) {
  if (value == null || value === '') return '—';
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function dateRu(value) {
  if (!value) return '—';
  const s = String(value).slice(0, 10);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return s;
  return `${m[3]}.${m[2]}.${m[1]}`;
}

export function EdoInbox() {
  const { selectedOrganizationId } = useAuth();
  const { enabled: chestnyEnabled } = useChestnyZnakEnabled();
  const [items, setItems] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [doc, setDoc] = useState(null);
  const [suppliers, setSuppliers] = useState([]);
  const [warehouses, setWarehouses] = useState([]);
  const [purchases, setPurchases] = useState([]);
  const [supplierId, setSupplierId] = useState('');
  const [purchaseId, setPurchaseId] = useState('');
  const [warehouseId, setWarehouseId] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);

  const loadList = useCallback(async () => {
    if (!selectedOrganizationId) {
      setItems([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const data = await edoApi.listDocuments();
      setItems(data?.items || []);
    } catch (err) {
      setError(getApiErrorMessage(err, 'Не удалось загрузить входящие'));
    } finally {
      setLoading(false);
    }
  }, [selectedOrganizationId]);

  const loadDoc = useCallback(async (id) => {
    if (!id) {
      setDoc(null);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const data = await edoApi.getDocument(id);
      setDoc(data);
      setSupplierId(data?.supplierId ? String(data.supplierId) : '');
      setPurchaseId(data?.purchaseId ? String(data.purchaseId) : '');
    } catch (err) {
      setError(getApiErrorMessage(err, 'Не удалось открыть документ'));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    loadList();
    setSelectedId(null);
    setDoc(null);
  }, [loadList]);

  useEffect(() => {
    if (!selectedOrganizationId) return undefined;
    suppliersApi.getAll().then((r) => setSuppliers(r?.data || [])).catch(() => setSuppliers([]));
    warehousesApi.getAll({ organizationId: selectedOrganizationId })
      .then((r) => {
        const list = r?.data || r || [];
        setWarehouses(Array.isArray(list) ? list : []);
      })
      .catch(() => setWarehouses([]));
    return undefined;
  }, [selectedOrganizationId]);

  useEffect(() => {
    if (!doc?.supplierId) {
      setPurchases([]);
      return undefined;
    }
    edoApi.openPurchases(doc.supplierId)
      .then((data) => setPurchases(data?.items || []))
      .catch(() => setPurchases([]));
    return undefined;
  }, [doc?.supplierId]);

  const open = (id) => {
    setSelectedId(id);
    setNotice(null);
    loadDoc(id);
  };

  const download = async (kind) => {
    if (!doc) return;
    setError(null);
    try {
      const blob = await edoApi.downloadFile(doc.id, kind);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${doc.operator}-${doc.docNumber || doc.id}.${kind}`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(getApiErrorMessage(err, 'Не удалось скачать файл'));
    }
  };

  const run = async (action) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await action();
      if (result?.warning) setNotice(result.warning);
      else if (result?.inserted != null) setNotice(`Кодов записано: ${result.inserted} из ${result.total}`);
      else setNotice('Сохранено');
      await loadList();
      if (doc) await loadDoc(doc.id);
    } catch (err) {
      setError(getApiErrorMessage(err, 'Не удалось выполнить действие'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <p className="text-muted">
        Документы из Диадок, СБИС, Такском и Астрал. Остатки сами не меняются.
        {' '}
        <Link to="/integrations?tab=other">Подключение в интеграциях</Link>
      </p>
      {!selectedOrganizationId && <div className="error">Выберите организацию в шапке.</div>}
      {error && <div className="error mb-2">{error}</div>}
      {notice && <div className="text-success mb-2">{notice}</div>}
      <div className="edo-inbox">
        <div className="edo-inbox__list">
          <div className="d-flex justify-content-between align-items-center mb-2">
            <strong>Входящие</strong>
            <Button type="button" size="small" variant="secondary" onClick={loadList} disabled={loading}>
              {loading ? '...' : 'Обновить'}
            </Button>
          </div>
          {!items.length && <div className="text-muted">Пока нет документов.</div>}
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`edo-inbox__item${selectedId === item.id ? ' is-active' : ''}`}
              onClick={() => open(item.id)}
            >
              <div>
                {OPERATORS[item.operator] || item.operator}
                {' · '}
                {TYPES[item.docType] || item.docType}
                {' '}
                {item.docNumber || 'без номера'}
              </div>
              <div className="edo-inbox__meta">
                {item.counterpartyName || item.counterpartyInn || 'Контрагент не указан'}
                {' · '}
                {dateRu(item.docDate)}
                {' · '}
                {money(item.totalSum)}
                {' · '}
                {STATUSES[item.status] || item.status}
              </div>
            </button>
          ))}
        </div>

        <div className="edo-inbox__detail">
          {!doc && <div className="text-muted">Выберите документ.</div>}
          {doc && (
            <>
              <h3 className="h5">
                {TYPES[doc.docType] || 'Документ'} {doc.docNumber || ''} от {dateRu(doc.docDate)}
              </h3>
              <p>
                {OPERATORS[doc.operator] || doc.operator}
                {' · '}
                {doc.counterpartyName || 'Без названия'}
                {doc.counterpartyInn ? ` · ИНН ${doc.counterpartyInn}` : ''}
                {doc.counterpartyKpp ? ` · КПП ${doc.counterpartyKpp}` : ''}
              </p>
              <p>Сумма: {money(doc.totalSum)} · {STATUSES[doc.status] || doc.status}</p>
              <div className="d-flex flex-wrap gap-2 mb-3">
                {doc.hasXml && (
                  <Button type="button" size="small" variant="secondary" onClick={() => download('xml')}>XML</Button>
                )}
                {doc.hasPdf && (
                  <Button type="button" size="small" variant="secondary" onClick={() => download('pdf')}>PDF</Button>
                )}
                {doc.purchaseId && (
                  <Link to={`/stock-levels/purchases/${doc.purchaseId}`}>Закупка №{doc.purchaseId}</Link>
                )}
              </div>

              <table className="edo-inbox__lines">
                <thead>
                  <tr>
                    <th>Товар</th>
                    <th>Артикул / GTIN</th>
                    <th>Кол-во</th>
                    <th>Цена</th>
                    <th>В карточках</th>
                  </tr>
                </thead>
                <tbody>
                  {(doc.lines || []).map((line) => (
                    <tr key={line.id}>
                      <td>{line.name || '—'}</td>
                      <td>{[line.article, line.gtin].filter(Boolean).join(' · ') || '—'}</td>
                      <td>{line.quantity ?? '—'}</td>
                      <td>{money(line.price)}</td>
                      <td>{line.productId ? (line.productSku || line.productName || line.productId) : 'не найден'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>

              <div className="row g-2 mt-3">
                <div className="col-md-6">
                  <label className="form-label">Поставщик</label>
                  <select
                    className="form-select form-select-sm"
                    value={supplierId}
                    onChange={(e) => setSupplierId(e.target.value)}
                  >
                    <option value="">— Выберите —</option>
                    {suppliers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}{s.inn ? ` · ${s.inn}` : ''}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="col-md-6 d-flex align-items-end gap-2">
                  <Button
                    type="button"
                    size="small"
                    disabled={busy || !supplierId}
                    onClick={() => run(() => edoApi.linkSupplier(doc.id, { supplierId: Number(supplierId) }))}
                  >
                    Привязать
                  </Button>
                  <Button
                    type="button"
                    size="small"
                    variant="secondary"
                    disabled={busy}
                    onClick={() => run(() => edoApi.linkSupplier(doc.id, {
                      create: true,
                      name: doc.counterpartyName,
                      inn: doc.counterpartyInn,
                      kpp: doc.counterpartyKpp,
                    }))}
                  >
                    Создать по ИНН
                  </Button>
                </div>
                <div className="col-md-6">
                  <label className="form-label">Открытая закупка</label>
                  <select
                    className="form-select form-select-sm"
                    value={purchaseId}
                    onChange={(e) => setPurchaseId(e.target.value)}
                  >
                    <option value="">— Нет —</option>
                    {purchases.map((p) => (
                      <option key={p.id} value={p.id}>№{p.id}{p.note ? ` · ${String(p.note).slice(0, 60)}` : ''}</option>
                    ))}
                  </select>
                </div>
                <div className="col-md-6 d-flex align-items-end">
                  <Button
                    type="button"
                    size="small"
                    variant="secondary"
                    disabled={busy || !purchaseId}
                    onClick={() => run(() => edoApi.linkPurchase(doc.id, Number(purchaseId)))}
                  >
                    Привязать закупку
                  </Button>
                </div>
                <div className="col-md-6">
                  <label className="form-label">Склад для черновика</label>
                  <select
                    className="form-select form-select-sm"
                    value={warehouseId}
                    onChange={(e) => setWarehouseId(e.target.value)}
                  >
                    <option value="">— Склад —</option>
                    {warehouses.map((w) => (
                      <option key={w.id} value={w.id}>{w.name}</option>
                    ))}
                  </select>
                </div>
                <div className="col-md-6 d-flex align-items-end">
                  <Button
                    type="button"
                    size="small"
                    disabled={busy || !warehouseId || doc.purchaseId}
                    onClick={() => run(async () => {
                      const data = await edoApi.draftPurchase(doc.id, Number(warehouseId));
                      return data;
                    })}
                  >
                    Черновик закупки
                  </Button>
                </div>
              </div>
              <p className="text-muted mt-2 mb-0">
                Черновик записывает строки закупки и не меняет остаток и «в пути». Приёмку по нему не запускайте.
              </p>
              {chestnyEnabled && (doc.cisCodes || []).length > 0 && (
                <div className="mt-3">
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={busy}
                    onClick={() => run(() => edoApi.importCis(doc.id))}
                  >
                    Записать коды в Честный знак ({doc.cisCodes.length})
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
