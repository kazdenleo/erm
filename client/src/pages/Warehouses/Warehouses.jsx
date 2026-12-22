/**
 * Warehouses Page
 * Страница управления складами
 */

import React, { useState, useEffect } from 'react';
import { useWarehouses } from '../../hooks/useWarehouses';
import { useSuppliers } from '../../hooks/useSuppliers';
import { useOrganizations } from '../../hooks/useOrganizations';
import { formatWeekendDaysLabel } from '../../utils/warehouseWeekendDays.js';
import { Button } from '../../components/common/Button/Button';
import { Modal } from '../../components/common/Modal/Modal';
import { WarehouseForm } from '../../components/forms/WarehouseForm/WarehouseForm';
import { warehouseMappingsApi } from '../../services/warehouseMappings.api';
import { integrationsApi } from '../../services/integrations.api';
import {
  extractMarketplaceWarehouseBindId,
  formatMarketplaceWarehouseStoredLabel,
  marketplaceWarehouseOptionSelected,
  normalizeWarehouseMappingMarketplace,
  warehouseMappingMarketplaceHint,
  warehouseMappingMarketplaceLabel,
  WAREHOUSE_MAPPING_MARKETPLACES,
} from '../../utils/warehouseMappingMarketplaces';
import {
  buildYandexWarehouseMapping,
  formatYandexWarehouseMappingLabel,
  parseYandexWarehouseMapping,
} from '../../utils/yandexWarehouseMapping';
import { warehouseDisplayLabel } from '../../utils/stockDestinationDefaults';
import { supplierWarehouseMainIds } from '../../utils/supplierWarehouseLinks.js';

import { appConfirm, appNotify } from '../../utils/uiFeedback.js';
import { PageHeading } from '../../components/layout/PageHeading/PageHeading.jsx';

export function Warehouses() {
  const { warehouses, loading, error, createWarehouse, updateWarehouse, deleteWarehouse, loadWarehouses } = useWarehouses();
  const { suppliers } = useSuppliers();
  const { organizations } = useOrganizations();
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingWarehouse, setEditingWarehouse] = useState(null);
  const [filterOrganizationId, setFilterOrganizationId] = useState('');

  const [mappings, setMappings] = useState([]);
  const [mappingsLoading, setMappingsLoading] = useState(false);
  const [mappingsError, setMappingsError] = useState(null);
  const [mappingModalOpen, setMappingModalOpen] = useState(false);
  const [editingMapping, setEditingMapping] = useState(null);
  const [mappingForm, setMappingForm] = useState({
    warehouseId: '',
    marketplace: 'ozon',
    marketplaceWarehouseId: '',
    ymCampaignId: '',
    ymWarehouseId: '',
  });
  const [mpSuggestions, setMpSuggestions] = useState([]);
  const [ymWarehouseSuggestions, setYmWarehouseSuggestions] = useState([]);
  const [mpSuggestionsLoading, setMpSuggestionsLoading] = useState(false);
  const [mpSuggestionsError, setMpSuggestionsError] = useState(null);

  // Логирование для отладки
  useEffect(() => {
    console.log('[Warehouses] Suppliers loaded:', suppliers);
    console.log('[Warehouses] Suppliers count:', suppliers.length);
  }, [suppliers]);

  const loadMappings = async () => {
    setMappingsLoading(true);
    setMappingsError(null);
    try {
      const list = await warehouseMappingsApi.list();
      setMappings(Array.isArray(list) ? list : []);
    } catch (e) {
      setMappings([]);
      setMappingsError(e.response?.data?.message || e.message || 'Не удалось загрузить привязки складов');
    } finally {
      setMappingsLoading(false);
    }
  };

  useEffect(() => {
    loadMappings();
  }, []);

  const selectedMappingWarehouse = warehouses.find(
    (w) => String(w.id) === String(mappingForm.warehouseId)
  );
  const mappingOrgId =
    selectedMappingWarehouse?.organizationId ??
    selectedMappingWarehouse?.organization_id ??
    '';

  useEffect(() => {
    if (!mappingModalOpen) return;
    const orgId = String(mappingOrgId || '').trim();
    const mp = normalizeWarehouseMappingMarketplace(mappingForm.marketplace);
    if (!orgId) {
      setMpSuggestions([]);
      setYmWarehouseSuggestions([]);
      setMpSuggestionsError(null);
      setMpSuggestionsLoading(false);
      return;
    }

    let cancelled = false;
    const load = async () => {
      setMpSuggestionsLoading(true);
      setMpSuggestionsError(null);
      try {
        let items = [];
        let ymWhItems = [];
        if (mp === 'ozon') {
          const response = await integrationsApi.getOzonWarehouses({ organizationId: orgId });
          const payload = response?.data ?? response;
          const list = payload?.result ?? payload?.warehouses ?? payload?.data ?? [];
          items = (Array.isArray(list) ? list : []).map((x) => {
            const id = x.warehouse_id ?? x.warehouseId ?? x.id ?? null;
            const name = x.name ?? x.warehouse_name ?? '';
            const idStr = id != null ? String(id).trim() : '';
            const nameStr = String(name || '').trim();
            if (!idStr) return null;
            return {
              value: idStr,
              label: nameStr ? `${idStr} — ${nameStr}` : idStr,
            };
          }).filter(Boolean);
        } else if (mp === 'wb') {
          const response = await integrationsApi.getWildberriesSellerWarehouses({
            organizationId: orgId,
          });
          const payload = response?.data ?? response;
          const list = payload?.warehouses ?? payload?.data ?? payload ?? [];
          items = (Array.isArray(list) ? list : []).map((o) => {
            const id = o.id ?? o.warehouseId ?? null;
            const name = o.name ?? o.warehouseName ?? '';
            const idStr = id != null ? String(id).trim() : '';
            const nameStr = String(name || '').trim();
            if (!idStr) return null;
            return {
              value: idStr,
              label: nameStr ? `${idStr} — ${nameStr}` : idStr,
            };
          }).filter(Boolean);
        } else if (mp === 'ym') {
          const [campRes, whRes] = await Promise.all([
            integrationsApi.getYandexCampaigns({ organizationId: orgId }),
            integrationsApi.getYandexWarehouses({ organizationId: orgId }).catch(() => null),
          ]);
          const campPayload = campRes?.data ?? campRes;
          const campList =
            campPayload?.campaigns ?? campPayload?.result?.campaigns ?? campPayload?.data ?? [];
          items = (Array.isArray(campList) ? campList : []).map((c) => {
            const id = c.id ?? c.campaignId ?? null;
            const name = c.domain ?? c.clientId ?? c.name ?? c.business?.name ?? '';
            const idStr = id != null ? String(id).trim() : '';
            return {
              value: idStr,
              label: idStr ? `${idStr}${name ? ` · ${name}` : ''} (campaignId API)` : '',
            };
          });
          const whPayload = whRes?.data ?? whRes;
          const whList = whPayload?.warehouses ?? [];
          ymWhItems = (Array.isArray(whList) ? whList : []).map((w) => {
            const idStr = w.id != null ? String(w.id).trim() : '';
            const nameStr = String(w.name || '').trim();
            const camp = w.campaignId != null ? String(w.campaignId).trim() : '';
            return {
              value: idStr,
              campaignId: camp,
              label: idStr
                ? `${idStr}${nameStr ? ` · ${nameStr}` : ''} (ID склада)`
                : '',
            };
          });
        }
        items = items.filter((x) => String(x.value || '').trim() !== '');
        items.sort((a, b) => String(a.label).localeCompare(String(b.label), 'ru'));
        ymWhItems = ymWhItems.filter((x) => String(x.value || '').trim() !== '');
        ymWhItems.sort((a, b) => String(a.label).localeCompare(String(b.label), 'ru'));
        if (!cancelled) {
          setMpSuggestions(items);
          setYmWarehouseSuggestions(ymWhItems);
        }
      } catch (e) {
        if (!cancelled) {
          setMpSuggestions([]);
          setYmWarehouseSuggestions([]);
          setMpSuggestionsError(
            e.response?.data?.message || e.message || 'Не удалось загрузить список'
          );
        }
      } finally {
        if (!cancelled) setMpSuggestionsLoading(false);
      }
    };
    load();
    return () => {
      cancelled = true;
    };
  }, [mappingModalOpen, mappingForm.marketplace, mappingOrgId]);

  const handleCreate = () => {
    setEditingWarehouse(null);
    setIsModalOpen(true);
  };

  const handleEdit = (warehouse) => {
    setEditingWarehouse(warehouse);
    setIsModalOpen(true);
  };

  const handleSubmit = async (warehouseData) => {
    if (editingWarehouse) {
      return await updateWarehouse(editingWarehouse.id, warehouseData);
    }
    return await createWarehouse(warehouseData);
  };

  const handleWarehouseSaved = async () => {
    await loadWarehouses(filterOrganizationId || undefined, { force: true, silent: true });
    await loadMappings();
    setIsModalOpen(false);
    setEditingWarehouse(null);
  };

  const handleDelete = async (id) => {
    if (await appConfirm('Вы уверены, что хотите удалить этот склад?')) {
      try {
        await deleteWarehouse(id);
        await loadWarehouses(filterOrganizationId || undefined, { force: true, silent: true });
      } catch (error) {
        console.error('Error deleting warehouse:', error);
        appNotify('Ошибка удаления склада: ' + error.message);
      }
    }
  };

  const openCreateMapping = () => {
    setEditingMapping(null);
    setMappingForm({
      warehouseId: '',
      marketplace: 'ozon',
      marketplaceWarehouseId: '',
      ymCampaignId: '',
      ymWarehouseId: '',
    });
    setMappingModalOpen(true);
  };

  const openEditMapping = (m) => {
    setEditingMapping(m);
    const mp = normalizeWarehouseMappingMarketplace(m.marketplace ?? 'ozon');
    const raw = String(m.marketplace_warehouse_id ?? m.marketplaceWarehouseId ?? '');
    const ym = mp === 'ym' ? parseYandexWarehouseMapping(raw) : { campaignId: '', warehouseId: '' };
    setMappingForm({
      warehouseId: String(m.warehouse_id ?? m.warehouseId ?? ''),
      marketplace: mp,
      marketplaceWarehouseId:
        mp === 'ym' ? raw : (extractMarketplaceWarehouseBindId(raw) || raw),
      ymCampaignId: ym.campaignId || '',
      ymWarehouseId: ym.warehouseId || '',
    });
    setMappingModalOpen(true);
  };

  const submitMapping = async (e) => {
    e.preventDefault();
    try {
      const mp = normalizeWarehouseMappingMarketplace(mappingForm.marketplace);
      const marketplaceWarehouseId =
        mp === 'ym'
          ? buildYandexWarehouseMapping({
              campaignId: mappingForm.ymCampaignId,
              warehouseId: mappingForm.ymWarehouseId,
            })
          : extractMarketplaceWarehouseBindId(mappingForm.marketplaceWarehouseId);
      if (!marketplaceWarehouseId) {
        appNotify(
          mp === 'ym'
            ? 'Укажите campaignId и/или ID склада Яндекс.Маркет'
            : 'Выберите склад маркетплейса по ID из списка'
        );
        return;
      }
      const payload = {
        warehouseId: mappingForm.warehouseId,
        marketplace: mp,
        marketplaceWarehouseId,
      };
      if (editingMapping?.id) {
        await warehouseMappingsApi.update(editingMapping.id, payload);
      } else {
        await warehouseMappingsApi.create(payload);
      }
      setMappingModalOpen(false);
      setEditingMapping(null);
      await loadMappings();
    } catch (err) {
      appNotify('Ошибка сохранения привязки: ' + (err.response?.data?.message || err.message));
    }
  };

  const deleteMapping = async (id) => {
    if (!await appConfirm('Удалить привязку склада?')) return;
    try {
      await warehouseMappingsApi.delete(id);
      await loadMappings();
    } catch (err) {
      appNotify('Ошибка удаления привязки: ' + (err.response?.data?.message || err.message));
    }
  };

  if (loading) {
    return <div className="loading">Загрузка складов...</div>;
  }

  if (error) {
    return <div className="error">Ошибка: {error}</div>;
  }

  const handleFilterOrganizationChange = (e) => {
    const v = e.target.value;
    setFilterOrganizationId(v);
    loadWarehouses(v || undefined);
  };

  const mappingSelectMatched = mpSuggestions.some((s) =>
    marketplaceWarehouseOptionSelected(mappingForm.marketplaceWarehouseId, s.value)
  );
  const mappingSelectValue = mappingSelectMatched
    ? extractMarketplaceWarehouseBindId(mappingForm.marketplaceWarehouseId) || mappingForm.marketplaceWarehouseId
    : mappingForm.marketplaceWarehouseId || '';

  return (
    <div className="card" data-tour="page-warehouses">
      <div className="page-header" style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 8 }}>
        <div>
          <PageHeading iconClass="pe-7s-home" style={{ marginBottom: 0 }}>Склады</PageHeading>
          <p className="subtitle" style={{ marginBottom: 0, marginTop: 8 }}>Остатки, сборка и привязки к маркетплейсам</p>
        </div>
        <Button variant="primary" onClick={handleCreate}>Добавить склад</Button>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '16px', flexWrap: 'wrap' }}>
        <label style={{ fontSize: '14px', color: 'var(--muted)' }}>Организация:</label>
        <select
          value={filterOrganizationId}
          onChange={handleFilterOrganizationChange}
          style={{ padding: '8px 12px', borderRadius: '6px', border: '1px solid var(--border)', minWidth: '200px' }}
        >
          <option value="">Все организации</option>
          {organizations.map(org => (
            <option key={org.id} value={org.id}>{org.name}</option>
          ))}
        </select>
      </div>

      <div className="warehouses-list" style={{marginTop: '16px', width: '100%'}}>
        {warehouses.length === 0 ? (
          <div className="empty-state">
            <p>Пока нет складов</p>
            <p className="empty-state__hint">
              Создайте склад, чтобы вести остатки, сборку и привязки к маркетплейсам.
            </p>
            <div className="empty-state__actions">
              <Button variant="primary" size="small" onClick={handleCreate}>
                Добавить склад
              </Button>
            </div>
          </div>
        ) : (
          <table className="warehouses-table table">
            <thead>
              <tr>
                <th>ID</th>
                <th>Тип</th>
                <th>Название</th>
                <th>Адрес</th>
                <th>Поставщик</th>
                <th>Наши склады</th>
                <th>Склад Wildberries</th>
                <th>Выходные</th>
                <th style={{textAlign: 'right'}}>Действия</th>
              </tr>
            </thead>
            <tbody>
              {warehouses.map(w => (
                <tr key={w.id}>
                  <td>{w.id}</td>
                  <td>{w.type === 'supplier' ? 'Склад поставщика' : 'Склад'}</td>
                  <td>{warehouseDisplayLabel(w)}</td>
                  <td>{w.address || '—'}</td>
                  <td>{w.supplierId ? suppliers.find(s => s.id === w.supplierId)?.name || w.supplierId : '—'}</td>
                  <td>
                    {(() => {
                      const ids = supplierWarehouseMainIds(w);
                      if (ids.length === 0) return '—';
                      return ids
                        .map((id) => {
                          const main = warehouses.find((x) => String(x.id) === id);
                          return main ? warehouseDisplayLabel(main) : `#${id}`;
                        })
                        .join(', ');
                    })()}
                  </td>
                  <td>{w.type === 'warehouse' && w.wbWarehouseName ? w.wbWarehouseName : '—'}</td>
                  <td>
                    {w.type === 'warehouse'
                      ? formatWeekendDaysLabel(w.weekendDays ?? w.weekend_days)
                      : '—'}
                  </td>
                  <td>
                    <div style={{display: 'flex', gap: '6px', justifyContent: 'flex-end'}}>
                      <Button
                        variant="secondary"
                        size="small"
                        onClick={() => handleEdit(w)}
                        title="Изменить"
                        aria-label="Изменить"
                        style={{padding: '6px 10px', fontSize: '14px'}}
                      >
                        Изменить
                      </Button>
                      <Button
                        variant="secondary"
                        size="small"
                        onClick={() => handleDelete(w.id)}
                        title="Удалить"
                        aria-label="Удалить"
                        style={{padding: '6px 10px', fontSize: '14px', color: '#fca5a5', borderColor: '#fca5a5'}}
                      >
                        Удалить
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <hr style={{ margin: '20px 0', border: 0, borderTop: '1px solid var(--border)' }} />

      <h2 className="title" style={{ fontSize: 18, marginTop: 0 }}>Привязка складов маркетплейсов</h2>
      <p className="subtitle" style={{ marginTop: 6 }}>
        Нужна, чтобы заказы с маркетплейса резервировали остаток именно с правильного фактического склада (например, Москва).
      </p>
      {mappingsError && <div className="error">{mappingsError}</div>}
      {mappingsLoading ? (
        <div className="loading">Загрузка привязок…</div>
      ) : (
        <table className="warehouses-table table" style={{ marginTop: 12 }}>
          <thead>
            <tr>
              <th>ID</th>
              <th>Фактический склад</th>
              <th>Маркетплейс</th>
              <th>Склад маркетплейса (ID)</th>
              <th style={{ textAlign: 'right' }}>Действия</th>
            </tr>
          </thead>
          <tbody>
            {mappings.length === 0 ? (
              <tr><td colSpan={5} className="muted">Привязок пока нет. Добавьте привязку ниже.</td></tr>
            ) : mappings.map(m => {
              const wid = m.warehouse_id ?? m.warehouseId;
              const wh = warehouses.find(x => String(x.id) === String(wid));
              return (
                <tr key={m.id}>
                  <td>{m.id}</td>
                  <td>{wh ? warehouseDisplayLabel(wh) : `Склад #${wid}`}</td>
                  <td>{warehouseMappingMarketplaceLabel(m.marketplace)}</td>
                  <td>
                    {normalizeWarehouseMappingMarketplace(m.marketplace) === 'ym'
                      ? formatYandexWarehouseMappingLabel(
                          m.marketplace_warehouse_id ?? m.marketplaceWarehouseId
                        )
                      : formatMarketplaceWarehouseStoredLabel(
                          m.marketplace_warehouse_id ?? m.marketplaceWarehouseId
                        )}
                  </td>
                  <td>
                    <div style={{display: 'flex', gap: '6px', justifyContent: 'flex-end'}}>
                      <Button variant="secondary" size="small" onClick={() => openEditMapping(m)} title="Изменить" aria-label="Изменить">Изменить</Button>
                      <Button variant="secondary" size="small" onClick={() => deleteMapping(m.id)} title="Удалить" aria-label="Удалить" style={{ color: '#fca5a5', borderColor: '#fca5a5' }}>Удалить</Button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <div className="actions" style={{marginTop: '12px'}}>
        <Button variant="secondary" onClick={openCreateMapping}>Добавить привязку</Button>
        <Button variant="secondary" onClick={loadMappings}>Обновить</Button>
      </div>

      <Modal
        isOpen={isModalOpen}
        onClose={() => {
          setIsModalOpen(false);
          setEditingWarehouse(null);
        }}
        title={editingWarehouse ? 'Редактировать склад' : 'Создать склад'}
        size="medium"
      >
        <WarehouseForm
          key={editingWarehouse?.id != null ? `wh-${editingWarehouse.id}` : 'wh-new'}
          warehouse={editingWarehouse}
          suppliers={suppliers}
          warehouses={warehouses}
          organizations={organizations}
          onSubmit={handleSubmit}
          onSaved={handleWarehouseSaved}
          onCancel={() => {
            setIsModalOpen(false);
            setEditingWarehouse(null);
          }}
        />
      </Modal>

      <Modal
        isOpen={mappingModalOpen}
        onClose={() => { setMappingModalOpen(false); setEditingMapping(null); }}
        title={editingMapping ? 'Редактировать привязку' : 'Добавить привязку'}
        size="large"
      >
        <form onSubmit={submitMapping} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="form-group">
            <label className="label">Фактический склад</label>
            <select
              className="form-control"
              value={mappingForm.warehouseId}
              onChange={(e) => setMappingForm((prev) => ({ ...prev, warehouseId: e.target.value }))}
              required
            >
              <option value="">Выберите склад</option>
              {warehouses.filter((w) => w.type === 'warehouse' && !w.supplierId).map((w) => (
                <option key={w.id} value={String(w.id)}>
                  {warehouseDisplayLabel(w)}
                </option>
              ))}
            </select>
            {!mappingOrgId && mappingForm.warehouseId ? (
              <div className="muted" style={{ marginTop: 6, fontSize: 12 }}>
                У склада не указана организация — список складов МП из API недоступен, введите значение вручную.
              </div>
            ) : null}
          </div>
          <div className="form-group">
            <label className="label">Маркетплейс</label>
            <select
              className="form-control"
              value={normalizeWarehouseMappingMarketplace(mappingForm.marketplace)}
              onChange={(e) =>
                setMappingForm((prev) => ({
                  ...prev,
                  marketplace: e.target.value,
                  marketplaceWarehouseId: '',
                  ymCampaignId: '',
                  ymWarehouseId: '',
                }))
              }
              required
            >
              {WAREHOUSE_MAPPING_MARKETPLACES.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <div className="muted" style={{ marginTop: 6, fontSize: 12 }}>
              На один фактический склад можно привязать по одной записи для Ozon, Wildberries и Яндекс.Маркет.
            </div>
          </div>
          <div className="form-group">
            <label className="label">
              {normalizeWarehouseMappingMarketplace(mappingForm.marketplace) === 'ym'
                ? 'Яндекс.Маркет: campaignId и ID склада'
                : 'Склад маркетплейса (по ID)'}
            </label>
            {mappingOrgId && mpSuggestionsLoading ? (
              <div className="alert alert-secondary py-2 mb-2">Загрузка списка из интеграции…</div>
            ) : null}
            {mappingOrgId && mpSuggestionsError ? (
              <div className="alert alert-warning py-2 mb-2">{mpSuggestionsError}</div>
            ) : null}
            {normalizeWarehouseMappingMarketplace(mappingForm.marketplace) === 'ym' ? (
              <>
                {mappingOrgId && mpSuggestions.length > 0 ? (
                  <select
                    className="form-control mb-2"
                    value=""
                    onChange={(e) => {
                      const v = e.target.value;
                      if (!v) return;
                      const linked = ymWarehouseSuggestions.find(
                        (w) => String(w.campaignId) === String(v)
                      );
                      setMappingForm((prev) => ({
                        ...prev,
                        ymCampaignId: v,
                        ymWarehouseId: linked?.value || prev.ymWarehouseId,
                      }));
                    }}
                  >
                    <option value="">— Выберите campaignId из API —</option>
                    {mpSuggestions.map((s) => (
                      <option key={s.value} value={s.value}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                ) : null}
                <input
                  className="form-control mb-2"
                  value={mappingForm.ymCampaignId}
                  onChange={(e) =>
                    setMappingForm((prev) => ({ ...prev, ymCampaignId: e.target.value }))
                  }
                  placeholder="campaignId API (не ID магазина из кабинета)"
                />
                {mappingOrgId && ymWarehouseSuggestions.length > 0 ? (
                  <select
                    className="form-control mb-2"
                    value=""
                    onChange={(e) => {
                      const v = e.target.value;
                      if (!v) return;
                      const linked = ymWarehouseSuggestions.find((w) => String(w.value) === String(v));
                      setMappingForm((prev) => ({
                        ...prev,
                        ymWarehouseId: v,
                        ymCampaignId: linked?.campaignId || prev.ymCampaignId,
                      }));
                    }}
                  >
                    <option value="">— Выберите ID склада из API (= кабинет) —</option>
                    {ymWarehouseSuggestions.map((s) => (
                      <option key={s.value} value={s.value}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                ) : null}
                <input
                  className="form-control"
                  value={mappingForm.ymWarehouseId}
                  onChange={(e) =>
                    setMappingForm((prev) => ({ ...prev, ymWarehouseId: e.target.value }))
                  }
                  placeholder="ID склада из кабинета, напр. 2384892"
                />
              </>
            ) : (
              <>
                {mappingOrgId && mpSuggestions.length > 0 ? (
                  <select
                    className="form-control mb-2"
                    value={mappingSelectValue}
                    onChange={(e) => {
                      const v = extractMarketplaceWarehouseBindId(e.target.value);
                      setMappingForm((prev) => ({ ...prev, marketplaceWarehouseId: v }));
                    }}
                    required={!mappingForm.marketplaceWarehouseId}
                  >
                    <option value="">— Выберите склад по ID —</option>
                    {!mappingSelectMatched && mappingForm.marketplaceWarehouseId ? (
                      <option value={mappingForm.marketplaceWarehouseId}>
                        {mappingForm.marketplaceWarehouseId} (нет ID — выберите склад из списка)
                      </option>
                    ) : null}
                    {mpSuggestions.map((s) => (
                      <option key={s.value} value={s.value}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    className="form-control"
                    value={mappingForm.marketplaceWarehouseId}
                    onChange={(e) =>
                      setMappingForm((prev) => ({
                        ...prev,
                        marketplaceWarehouseId:
                          extractMarketplaceWarehouseBindId(e.target.value) || e.target.value,
                      }))
                    }
                    placeholder={
                      normalizeWarehouseMappingMarketplace(mappingForm.marketplace) === 'wb'
                        ? 'ID склада FBS, напр. 991873'
                        : 'ID склада Ozon'
                    }
                    required
                  />
                )}
              </>
            )}
            <div className="muted" style={{ marginTop: 6, fontSize: 12 }}>
              {warehouseMappingMarketplaceHint(mappingForm.marketplace)}
            </div>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
            <Button type="button" variant="secondary" onClick={() => { setMappingModalOpen(false); setEditingMapping(null); }}>Отмена</Button>
            <Button type="submit" variant="primary">Сохранить</Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}


