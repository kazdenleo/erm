/**
 * WarehouseForm Component
 * Форма создания/редактирования склада
 */

import React, { useState, useEffect, useCallback } from 'react';
import { Button } from '../../common/Button/Button';
import { Modal } from '../../common/Modal/Modal';
import { integrationsApi } from '../../../services/integrations.api';
import { warehouseMappingsApi } from '../../../services/warehouseMappings.api';
import { warehousesApi } from '../../../services/warehouses.api';
import { searchProductsRemote } from '../../../utils/productSearch';
import {
  buildYandexWarehouseMapping,
  formatYandexWarehouseMappingLabel,
  parseYandexWarehouseMapping,
} from '../../../utils/yandexWarehouseMapping';
import {
  extractMarketplaceWarehouseBindId,
  formatMarketplaceWarehouseStoredLabel,
  marketplaceWarehouseOptionSelected,
  warehouseMappingMarketplaceHint,
} from '../../../utils/warehouseMappingMarketplaces';
import {
  WEEKDAY_OPTIONS,
  ALL_WEEKDAYS,
  weekendDaysToWorkDays,
  workDaysToWeekendDays,
  normalizeWeekendDays,
} from '../../../utils/warehouseWeekendDays.js';
import { warehouseDisplayLabel } from '../../../utils/stockDestinationDefaults';
import { appConfirm, appNotify } from '../../../utils/uiFeedback.js';

function hmOr(value, fallback) {
  const m = /(\d{2}):(\d{2})/.exec(String(value || ''));
  return m ? `${m[1]}:${m[2]}` : fallback;
}

const MP_STOCK_CHANNELS = [
  { key: 'pushStockOzon', marketplace: 'ozon', label: 'OZ', badgeClass: 'ozon', title: 'Ozon' },
  { key: 'pushStockWb', marketplace: 'wb', label: 'WB', badgeClass: 'wb', title: 'Wildberries' },
  { key: 'pushStockYm', marketplace: 'ym', label: 'YM', badgeClass: 'ym', title: 'Яндекс.Маркет' },
];

const MAPPING_MARKETPLACES = [
  { key: 'wb', label: 'WB' },
  { key: 'ozon', label: 'Ozon' },
  { key: 'ym', label: 'Яндекс.Маркет' },
];
const mappingMarketplaceOrder = Object.fromEntries(MAPPING_MARKETPLACES.map((mp, i) => [mp.key, i]));

/** Явный false/true; иначе default (по умолчанию передаём остатки). */
function coerceStockPushFlag(value, defaultTrue = true) {
  if (value === undefined || value === null || value === '') return defaultTrue;
  if (value === false || value === 'false' || value === 0 || value === '0') return false;
  if (value === true || value === 'true' || value === 1 || value === '1') return true;
  return defaultTrue;
}

function readMainWarehouseIds(warehouse = {}) {
  const list = Array.isArray(warehouse.mainWarehouseIds) ? warehouse.mainWarehouseIds : [];
  const ids = list.map((v) => String(v)).filter(Boolean);
  const single = warehouse.mainWarehouseId ?? warehouse.main_warehouse_id;
  if (ids.length === 0 && single != null && single !== '') ids.push(String(single));
  return [...new Set(ids)];
}

function readWarehouseStockPushFlags(warehouse = {}) {
  return {
    pushMarketplaceStock: coerceStockPushFlag(
      warehouse.pushMarketplaceStock ?? warehouse.push_marketplace_stock,
      true
    ),
    pushStockOzon: coerceStockPushFlag(warehouse.pushStockOzon ?? warehouse.push_stock_ozon, true),
    pushStockWb: coerceStockPushFlag(warehouse.pushStockWb ?? warehouse.push_stock_wb, true),
    pushStockYm: coerceStockPushFlag(warehouse.pushStockYm ?? warehouse.push_stock_ym, true),
  };
}

const EMPTY_WAREHOUSE_FORM = {
  type: '',
  name: '',
  address: '',
  organizationId: '',
  supplierId: '',
  mainWarehouseIds: [],
  wbWarehouseName: '',
  isFboStock: false,
  pushMarketplaceStock: true,
  pushStockOzon: true,
  pushStockWb: true,
  pushStockYm: true,
  workDays: [...ALL_WEEKDAYS],
  shiftStart: '09:00',
  shiftEnd: '18:00',
};

export function WarehouseForm({
  warehouse,
  suppliers = [],
  warehouses = [],
  organizations = [],
  onSubmit,
  onSaved,
  onCancel
}) {
  const [formData, setFormData] = useState(() => ({
    ...EMPTY_WAREHOUSE_FORM,
    workDays: [...ALL_WEEKDAYS],
  }));  
  const [errors, setErrors] = useState({});
  const [exclusionCount, setExclusionCount] = useState(0);
  const [exclusionsOpen, setExclusionsOpen] = useState(false);
  const [exclusions, setExclusions] = useState([]);
  const [exclusionsLoading, setExclusionsLoading] = useState(false);
  const [exclusionSearch, setExclusionSearch] = useState('');
  const [exclusionSuggestions, setExclusionSuggestions] = useState([]);
  const [exclusionMp, setExclusionMp] = useState('ozon');
  const [exclusionBusy, setExclusionBusy] = useState(false);
  const [exclusionError, setExclusionError] = useState(null);
  const [wbWarehouses, setWbWarehouses] = useState([]);
  const [loadingWbWarehouses, setLoadingWbWarehouses] = useState(false);
  const [wbOffices, setWbOffices] = useState([]);
  const [loadingWbOffices, setLoadingWbOffices] = useState(false);
  const [wbOfficesError, setWbOfficesError] = useState(null);
  const [ozonWarehouses, setOzonWarehouses] = useState([]);
  const [loadingOzonWarehouses, setLoadingOzonWarehouses] = useState(false);
  const [ozonWarehousesError, setOzonWarehousesError] = useState(null);
  const [ymCampaigns, setYmCampaigns] = useState([]);
  const [ymWarehouses, setYmWarehouses] = useState([]);
  const [loadingYmCampaigns, setLoadingYmCampaigns] = useState(false);
  const [ymCampaignsError, setYmCampaignsError] = useState(null);
  const [mappingEditor, setMappingEditor] = useState(null);
  const [mappingBusy, setMappingBusy] = useState(false);
  const [existingMappings, setExistingMappings] = useState([]);
  const [mappingsLoading, setMappingsLoading] = useState(false);
  const [mappingsError, setMappingsError] = useState(null);

  const integrationOrganizationId =
    formData.organizationId ||
    (warehouse?.organizationId != null
      ? String(warehouse.organizationId)
      : warehouse?.organization_id != null
        ? String(warehouse.organization_id)
        : '');

  const loadMappings = async (warehouseId) => {
    const wid = warehouseId != null ? String(warehouseId) : '';
    if (!wid) return;
    setMappingsLoading(true);
    setMappingsError(null);
    try {
      const list = await warehouseMappingsApi.list({ warehouseId: wid });
      setExistingMappings(Array.isArray(list) ? list : []);
    } catch (e) {
      setExistingMappings([]);
      setMappingsError(e.response?.data?.message || e.message || 'Не удалось загрузить привязки');
    } finally {
      setMappingsLoading(false);
    }
  };

  // Загрузка списка складов Wildberries из тарифов (ключи — по организации)
  useEffect(() => {
    const orgId = String(integrationOrganizationId || '').trim();
    if (!orgId) {
      setWbWarehouses([]);
      setLoadingWbWarehouses(false);
      return;
    }
    const loadWBWarehouses = async () => {
      setLoadingWbWarehouses(true);
      try {
        const response = await integrationsApi.getWildberriesTariffs(null, { organizationId: orgId });
        console.log('[WarehouseForm] WB tariffs response:', response);
        if (response?.data?.response?.data?.warehouseList) {
          const warehousesList = response.data.response.data.warehouseList;
          console.log('[WarehouseForm] Raw warehouses list:', warehousesList);
          console.log('[WarehouseForm] First warehouse sample:', warehousesList[0]);
          // Сортируем склады по названию для удобства
          const sortedWarehouses = [...warehousesList].sort((a, b) => {
            const nameA = (a.warehouseName || '').toLowerCase();
            const nameB = (b.warehouseName || '').toLowerCase();
            return nameA.localeCompare(nameB);
          });
          console.log('[WarehouseForm] Sorted warehouses:', sortedWarehouses);
          setWbWarehouses(sortedWarehouses);
          console.log('[WarehouseForm] Loaded WB warehouses:', sortedWarehouses.length);
        } else {
          console.warn('[WarehouseForm] No WB warehouses found in tariffs. Response structure:', {
            hasData: !!response?.data,
            hasResponse: !!response?.data?.response,
            hasDataResponse: !!response?.data?.response?.data,
            hasWarehouseList: !!response?.data?.response?.data?.warehouseList,
            fullResponse: response
          });
          setWbWarehouses([]);
        }
      } catch (err) {
        console.error('[WarehouseForm] Error loading WB warehouses:', err);
        setWbWarehouses([]);
      } finally {
        setLoadingWbWarehouses(false);
      }
    };
    
    loadWBWarehouses();
  }, [integrationOrganizationId]);

  // Загрузка складов продавца WB (FBS)
  useEffect(() => {
    const orgId = String(integrationOrganizationId || '').trim();
    if (!orgId) {
      setWbOffices([]);
      setWbOfficesError(null);
      setLoadingWbOffices(false);
      return;
    }
    const loadOffices = async () => {
      setLoadingWbOffices(true);
      setWbOfficesError(null);
      try {
        const response = await integrationsApi.getWildberriesSellerWarehouses({ organizationId: orgId });
        const payload = response?.data ?? response;
        const list = payload?.warehouses ?? payload?.data ?? payload ?? [];
        const arr = Array.isArray(list) ? list : [];
        const normalized = arr
          .map((o) => {
            const id = o.id ?? o.warehouseId ?? null;
            const name = o.name ?? o.warehouseName ?? '';
            const idStr = id != null && String(id).trim() !== '' ? String(id).trim() : '';
            const nameStr = String(name || '').trim();
            return {
              id: idStr || null,
              name: idStr && nameStr ? `${idStr} — ${nameStr}` : (nameStr || idStr),
              bindValue: idStr,
              address: o.address ?? '',
            };
          })
          .filter((x) => String(x.bindValue || '').trim() !== '');
        normalized.sort((a, b) => String(a.name).localeCompare(String(b.name), 'ru', { sensitivity: 'base' }));
        setWbOffices(normalized);
      } catch (err) {
        console.error('[WarehouseForm] Error loading WB offices:', err);
        setWbOffices([]);
        setWbOfficesError(err.response?.data?.message || err.message || 'Не удалось загрузить склады WB');
      } finally {
        setLoadingWbOffices(false);
      }
    };
    loadOffices();
  }, [integrationOrganizationId]);

  // Загрузка кампаний и FBS-складов Яндекс.Маркета
  useEffect(() => {
    const orgId = String(integrationOrganizationId || '').trim();
    if (!orgId) {
      setYmCampaigns([]);
      setYmWarehouses([]);
      setYmCampaignsError(null);
      setLoadingYmCampaigns(false);
      return;
    }
    const loadYm = async () => {
      setLoadingYmCampaigns(true);
      setYmCampaignsError(null);
      try {
        const [campRes, whRes] = await Promise.all([
          integrationsApi.getYandexCampaigns({ organizationId: orgId }),
          integrationsApi.getYandexWarehouses({ organizationId: orgId }).catch(() => null),
        ]);
        const payload = campRes?.data ?? campRes;
        const list = payload?.campaigns ?? payload?.result?.campaigns ?? payload?.data ?? [];
        const arr = Array.isArray(list) ? list : [];
        const normalized = arr
          .map((c) => ({
            id: c.id ?? c.campaignId ?? null,
            name: c.domain ?? c.clientId ?? c.name ?? c.business?.name ?? '',
          }))
          .filter((x) => x.id != null);
        setYmCampaigns(normalized);

        const whPayload = whRes?.data ?? whRes;
        const whList = whPayload?.warehouses ?? [];
        setYmWarehouses(
          (Array.isArray(whList) ? whList : [])
            .map((w) => ({
              id: w.id != null ? String(w.id) : '',
              name: String(w.name || '').trim(),
              campaignId: w.campaignId != null ? String(w.campaignId) : '',
            }))
            .filter((w) => w.id)
        );
      } catch (err) {
        console.error('[WarehouseForm] Error loading YM campaigns:', err);
        setYmCampaigns([]);
        setYmWarehouses([]);
        setYmCampaignsError(err.response?.data?.message || err.message || 'Не удалось загрузить кампании ЯМ');
      } finally {
        setLoadingYmCampaigns(false);
      }
    };
    loadYm();
  }, [integrationOrganizationId]);

  // Загрузка списка складов Ozon из API
  useEffect(() => {
    const orgId = String(integrationOrganizationId || '').trim();
    if (!orgId) {
      setOzonWarehouses([]);
      setOzonWarehousesError(null);
      setLoadingOzonWarehouses(false);
      return;
    }
    const loadOzonWarehouses = async () => {
      setLoadingOzonWarehouses(true);
      setOzonWarehousesError(null);
      try {
        const response = await integrationsApi.getOzonWarehouses({ organizationId: orgId });
        const payload = response?.data ?? response;
        const list = payload?.result ?? payload?.warehouses ?? payload?.data ?? [];
        const arr = Array.isArray(list) ? list : [];
        const normalized = arr
          .map((x) => {
            const id = x.warehouse_id ?? x.warehouseId ?? x.id ?? null;
            const name = x.name ?? x.warehouse_name ?? x.title ?? '';
            const idStr = id != null && String(id).trim() !== '' ? String(id).trim() : '';
            const nameStr = String(name || '').trim();
            return {
              id: idStr || null,
              name: idStr && nameStr ? `${idStr} — ${nameStr}` : (nameStr || idStr),
              bindValue: idStr
            };
          })
          .filter((x) => String(x.bindValue || '').trim() !== '');
        normalized.sort((a, b) => String(a.name).localeCompare(String(b.name), 'ru', { sensitivity: 'base' }));
        setOzonWarehouses(normalized);
      } catch (err) {
        console.error('[WarehouseForm] Error loading Ozon warehouses:', err);
        setOzonWarehouses([]);
        setOzonWarehousesError(err.response?.data?.message || err.message || 'Не удалось загрузить склады Ozon');
      } finally {
        setLoadingOzonWarehouses(false);
      }
    };
    loadOzonWarehouses();
  }, [integrationOrganizationId]);

  useEffect(() => {
    if (warehouse) {
      const stockFlags = readWarehouseStockPushFlags(warehouse);
      setFormData({
        type: warehouse.type || '',
        name: warehouse.name || '',
        address: warehouse.address || '',
        organizationId: warehouse.organizationId != null ? String(warehouse.organizationId) : (warehouse.organization_id != null ? String(warehouse.organization_id) : ''),
        supplierId: warehouse.supplierId ? String(warehouse.supplierId) : '',
        mainWarehouseIds: readMainWarehouseIds(warehouse),
        wbWarehouseName: warehouse.wbWarehouseName || '',
        isFboStock: warehouse.isFboStock === true || warehouse.is_fbo_stock === true,
        ...stockFlags,
        workDays: weekendDaysToWorkDays(warehouse.weekendDays ?? warehouse.weekend_days),
        shiftStart: hmOr(warehouse.shiftStart ?? warehouse.shift_start, '09:00'),
        shiftEnd: hmOr(warehouse.shiftEnd ?? warehouse.shift_end, '18:00'),
      });
      setExclusionCount(Number(warehouse.stockSyncExclusionCount) || 0);
      setMappingEditor(null);
      loadMappings(warehouse.id);
    } else {
      setFormData({
        ...EMPTY_WAREHOUSE_FORM,
        workDays: [...ALL_WEEKDAYS],
      });
      setExclusionCount(0);
      setMappingEditor(null);
      setExistingMappings([]);
      setMappingsError(null);
    }
  }, [warehouse]);

  const isCreate = !warehouse?.id;
  const canManageMappings = Boolean(warehouse?.id);
  const showAdvancedInline = !isCreate;

  const normalizeMp = (mp) => {
    const m = String(mp || '').toLowerCase();
    if (m === 'wildberries') return 'wb';
    if (m === 'yandex' || m === 'yandexmarket') return 'ym';
    return m;
  };

  const saveMarketplaceMapping = async (warehouseId, editor, marketplaceWarehouseId) => {
    const payload = {
      warehouseId,
      marketplace: normalizeMp(editor.marketplace),
      marketplaceWarehouseId,
    };
    if (editor.id) {
      await warehouseMappingsApi.update(editor.id, payload);
    } else {
      await warehouseMappingsApi.create(payload);
    }
  };

  const mappingEditorValue = (editor) => {
    if (!editor) return '';
    if (editor.marketplace === 'ym') {
      return buildYandexWarehouseMapping({
        campaignId: editor.ymCampaignId,
        warehouseId: editor.ymWarehouseId,
      });
    }
    return extractMarketplaceWarehouseBindId(editor.marketplaceWarehouseId);
  };

  const openEditMapping = (m) => {
    const mp = normalizeMp(m.marketplace);
    const raw = String(m.marketplace_warehouse_id ?? m.marketplaceWarehouseId ?? '');
    const ym = mp === 'ym' ? parseYandexWarehouseMapping(raw) : { campaignId: '', warehouseId: '' };
    setMappingEditor({
      id: m.id,
      marketplace: mp,
      marketplaceWarehouseId: mp === 'ym' ? raw : (extractMarketplaceWarehouseBindId(raw) || raw),
      ymCampaignId: ym.campaignId || '',
      ymWarehouseId: ym.warehouseId || '',
    });
  };

  const openCreateMapping = (marketplace) => {
    setMappingEditor({
      id: null,
      marketplace: normalizeMp(marketplace),
      marketplaceWarehouseId: '',
      ymCampaignId: '',
      ymWarehouseId: '',
    });
  };

  const saveMappingEditor = async () => {
    if (!canManageMappings || !mappingEditor) return;
    const mw = mappingEditorValue(mappingEditor);
    if (!mw) {
      appNotify(
        mappingEditor.marketplace === 'ym'
          ? 'Укажите campaignId и/или ID склада Яндекс.Маркет'
          : 'Выберите склад маркетплейса по ID из списка'
      );
      return;
    }
    setMappingBusy(true);
    try {
      await saveMarketplaceMapping(warehouse.id, mappingEditor, mw);
      setMappingEditor(null);
      await loadMappings(warehouse.id);
    } catch (e) {
      appNotify('Ошибка сохранения привязки: ' + (e.response?.data?.message || e.message));
    } finally {
      setMappingBusy(false);
    }
  };

  const deleteMapping = async (id) => {
    if (!canManageMappings) return;
    if (!await appConfirm('Удалить привязку?')) return;
    setMappingBusy(true);
    try {
      await warehouseMappingsApi.delete(id);
      setMappingEditor(null);
      await loadMappings(warehouse.id);
    } catch (e) {
      appNotify('Ошибка удаления привязки: ' + (e.response?.data?.message || e.message));
    } finally {
      setMappingBusy(false);
    }
  };

  const sortedMappings = [...existingMappings].sort((a, b) => {
    const oa = mappingMarketplaceOrder[normalizeMp(a.marketplace)] ?? 99;
    const ob = mappingMarketplaceOrder[normalizeMp(b.marketplace)] ?? 99;
    return oa !== ob ? oa - ob : Number(a.id) - Number(b.id);
  });

  /** ID складов МП, уже привязанных к этому складу (кроме редактируемой привязки). */
  const boundMarketplaceWarehouseIds = new Set(
    existingMappings
      .filter(
        (m) =>
          mappingEditor &&
          normalizeMp(m.marketplace) === mappingEditor.marketplace &&
          String(m.id) !== String(mappingEditor.id ?? '')
      )
      .map((m) =>
        extractMarketplaceWarehouseBindId(m.marketplace_warehouse_id ?? m.marketplaceWarehouseId)
      )
      .filter(Boolean)
  );

  useEffect(() => {
    console.log('[WarehouseForm] Suppliers:', suppliers);
    console.log('[WarehouseForm] Current formData:', formData);
  }, [suppliers, formData]);

  const handleChange = (field, value) => {
    setFormData((prev) => {
      const newData = { ...prev, [field]: value };
      // Мастер выкл. — каналы оставляем как были (при включении снова), но в payload уйдёт master=false.
      return newData;
    });
    if (errors[field]) {
      setErrors((prev) => {
        const newErrors = { ...prev };
        delete newErrors[field];
        return newErrors;
      });
    }
  };

  const validate = () => {
    const newErrors = {};
    
    if (!formData.type) {
      newErrors.type = 'Выберите тип склада';
    }
    if (!String(formData.name || '').trim()) {
      newErrors.name = 'Укажите название склада';
    }
    if (formData.type === 'supplier') {
      if (!formData.supplierId) {
        newErrors.supplierId = 'Выберите поставщика';
      }
    }
    
    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const toggleWorkDay = (dayValue) => {
    setFormData((prev) => {
      const set = new Set(normalizeWeekendDays(prev.workDays));
      if (set.has(dayValue)) set.delete(dayValue);
      else set.add(dayValue);
      return { ...prev, workDays: [...set].sort((a, b) => a - b) };
    });
  };

  const reloadExclusions = useCallback(async (warehouseId) => {
    const wid = warehouseId ?? warehouse?.id;
    if (!wid) {
      setExclusions([]);
      setExclusionCount(0);
      return;
    }
    setExclusionsLoading(true);
    setExclusionError(null);
    try {
      const data = await warehousesApi.listStockSyncExclusions(wid);
      const items = Array.isArray(data?.items) ? data.items : [];
      setExclusions(items);
      setExclusionCount(Number(data?.count) || items.length);
    } catch (e) {
      setExclusions([]);
      setExclusionError(e?.response?.data?.message || e?.message || 'Не удалось загрузить исключения');
    } finally {
      setExclusionsLoading(false);
    }
  }, [warehouse?.id]);

  const openExclusionsModal = async () => {
    if (!warehouse?.id) return;
    setExclusionsOpen(true);
    setExclusionSearch('');
    setExclusionSuggestions([]);
    await reloadExclusions(warehouse.id);
  };

  useEffect(() => {
    if (!exclusionsOpen) return undefined;
    const q = exclusionSearch.trim();
    if (q.length < 2) {
      setExclusionSuggestions([]);
      return undefined;
    }
    let cancelled = false;
    const t = setTimeout(async () => {
      try {
        const list = await searchProductsRemote(q, { limit: 20 });
        if (!cancelled) setExclusionSuggestions(Array.isArray(list) ? list : []);
      } catch {
        if (!cancelled) setExclusionSuggestions([]);
      }
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [exclusionSearch, exclusionsOpen]);

  const handleAddExclusion = async (product) => {
    if (!warehouse?.id || !product?.id || exclusionBusy) return;
    setExclusionBusy(true);
    setExclusionError(null);
    try {
      await warehousesApi.addStockSyncExclusion(warehouse.id, {
        productId: product.id,
        marketplace: exclusionMp,
      });
      setExclusionSearch('');
      setExclusionSuggestions([]);
      await reloadExclusions(warehouse.id);
    } catch (e) {
      setExclusionError(e?.response?.data?.message || e?.message || 'Не удалось добавить');
    } finally {
      setExclusionBusy(false);
    }
  };

  const handleRemoveExclusion = async (exclusionId) => {
    if (!warehouse?.id || !exclusionId || exclusionBusy) return;
    setExclusionBusy(true);
    setExclusionError(null);
    try {
      await warehousesApi.removeStockSyncExclusion(warehouse.id, exclusionId);
      await reloadExclusions(warehouse.id);
    } catch (e) {
      setExclusionError(e?.response?.data?.message || e?.message || 'Не удалось удалить');
    } finally {
      setExclusionBusy(false);
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();

    if (!validate()) {
      return;
    }

    const payload = {
      type: formData.type,
      name: formData.name.trim(),
      address: formData.address.trim() || null,
      organizationId: formData.organizationId && formData.organizationId.trim() !== '' ? formData.organizationId : null,
      supplierId: formData.type === 'supplier' ? (formData.supplierId || null) : null,
      mainWarehouseIds: formData.type === 'supplier' ? formData.mainWarehouseIds : [],
      mainWarehouseId:
        formData.type === 'supplier' && formData.mainWarehouseIds.length > 0
          ? formData.mainWarehouseIds[0]
          : null,
      orderAcceptanceTime: null,
      wbWarehouseName:
        formData.type === 'warehouse'
          ? formData.wbWarehouseName && formData.wbWarehouseName.trim() !== ''
            ? formData.wbWarehouseName.trim()
            : null
          : null,
      pushMarketplaceStock:
        formData.type === 'warehouse' ? coerceStockPushFlag(formData.pushMarketplaceStock, true) : true,
      pushStockOzon:
        formData.type === 'warehouse' ? coerceStockPushFlag(formData.pushStockOzon, true) : true,
      pushStockWb:
        formData.type === 'warehouse' ? coerceStockPushFlag(formData.pushStockWb, true) : true,
      pushStockYm:
        formData.type === 'warehouse' ? coerceStockPushFlag(formData.pushStockYm, true) : true,
      weekendDays:
        formData.type === 'warehouse'
          ? workDaysToWeekendDays(formData.workDays)
          : [],
      shiftStart: formData.type === 'warehouse' ? (formData.shiftStart || null) : null,
      shiftEnd: formData.type === 'warehouse' ? (formData.shiftEnd || null) : null,
    };

    setMappingBusy(true);
    try {
      const saved = await onSubmit(payload);
      if (typeof onSaved === 'function') {
        await onSaved(saved);
      }
    } catch (error) {
      const msg = error.response?.data?.message || error.message || 'Не удалось сохранить склад';
      appNotify('Ошибка сохранения: ' + msg);
    } finally {
      setMappingBusy(false);
    }
  };

  return (
    <form className="warehouse-form" onSubmit={handleSubmit}>
      <div className="row g-3">
      <div className="col-md-4">
        <label className="form-label" htmlFor="stockType">
          Тип склада <span style={{ color: 'var(--error, #e11d48)' }}>*</span>
        </label>
        <select
          id="stockType"
          className="form-select form-select-sm"
          value={formData.type}
          onChange={(e) => handleChange('type', e.target.value)}
          required
        >
          <option value="">-- Выберите тип --</option>
          <option value="supplier">Склад поставщика</option>
          <option value="warehouse">Склад</option>
        </select>
        <div className="form-text">
          «Склад» — ваш остаток; «Склад поставщика» — для закупок.
        </div>
        {errors.type && <div className="error">{errors.type}</div>}
      </div>

      <div className="col-md-8">
        <label className="form-label" htmlFor="stockName">
          Название склада <span style={{ color: 'var(--error, #e11d48)' }}>*</span>
        </label>
        <input
          id="stockName"
          type="text"
          className="form-control form-control-sm"
          maxLength={200}
          placeholder="Например: Москва, Киров"
          value={formData.name}
          onChange={(e) => handleChange('name', e.target.value)}
          required
        />
        {errors.name && <div className="error">{errors.name}</div>}
      </div>

      <div className="col-12">
        <label className="form-label" htmlFor="stockAddress">Адрес</label>
        <textarea
          id="stockAddress"
          className="form-control form-control-sm"
          rows="3"
          placeholder="Например: г. Москва, ул. Ленина, д. 1"
          value={formData.address}
          onChange={(e) => handleChange('address', e.target.value)}
        />
      </div>

      <div className="col-md-6">
        <label className="form-label" htmlFor="warehouseOrganization">Организация</label>
        <select
          id="warehouseOrganization"
          className="form-select form-select-sm"
          value={formData.organizationId}
          onChange={(e) => handleChange('organizationId', e.target.value)}
        >
          <option value="">-- Без организации --</option>
          {organizations.map(org => (
            <option key={org.id} value={org.id}>{org.name}</option>
          ))}
        </select>
        {!integrationOrganizationId && showAdvancedInline ? (
          <div className="text-muted small mt-1">
            Выберите организацию — списки складов МП подгрузятся из ключей кабинетов.
          </div>
        ) : null}
      </div>
      </div>

      {formData.type === 'supplier' && (
        <div className="mt-3">
          <label className="form-label" htmlFor="stockSupplier">
            Поставщик <span style={{color: '#ef4444'}}>*</span>
          </label>
          {suppliers.length === 0 ? (
            <div className="alert alert-warning py-2">
              Нет доступных поставщиков. Сначала создайте поставщика в разделе "Поставщики".
            </div>
          ) : (
            <select
              id="stockSupplier"
              className="form-select form-select-sm"
              value={formData.supplierId}
              onChange={(e) => handleChange('supplierId', e.target.value)}
              required={formData.type === 'supplier'}
            >
              <option value="">-- Выберите поставщика --</option>
              {suppliers.map(supplier => (
                <option key={supplier.id} value={String(supplier.id)}>
                  {supplier.name || `Поставщик #${supplier.id}`}
                </option>
              ))}
            </select>
          )}
          {errors.supplierId && <div className="error">{errors.supplierId}</div>}
        </div>
      )}

      {(formData.type === 'warehouse' || formData.type === 'supplier') && (
        showAdvancedInline ? (
          <>
            {formData.type === 'warehouse' && (
              <>
                <div className="col-12 mt-2">
                  <label className="form-label d-block">Рабочие дни склада</label>
                  <div className="text-muted small mb-2">
                    Отметьте рабочие дни. Снятая галочка = выходной.
                  </div>
                  <div className="d-flex flex-wrap gap-3">
                    {WEEKDAY_OPTIONS.map((opt) => (
                      <label key={opt.value} className="form-check mb-0">
                        <input
                          className="form-check-input"
                          type="checkbox"
                          checked={formData.workDays.includes(opt.value)}
                          onChange={() => toggleWorkDay(opt.value)}
                        />
                        <span className="form-check-label">{opt.label}</span>
                      </label>
                    ))}
                  </div>
                </div>

                <div className="col-12 mt-2">
                  <label className="form-label d-block">Смена</label>
                  <div className="text-muted small mb-2">
                    Эти часы идут в расчёт зарплаты сотрудников, привязанных к складу.
                  </div>
                  <div className="d-flex flex-wrap align-items-center gap-2">
                    <input
                      type="time"
                      className="form-control form-control-sm"
                      style={{ width: 130 }}
                      value={formData.shiftStart || '09:00'}
                      onChange={(e) => handleChange('shiftStart', e.target.value)}
                    />
                    <span>—</span>
                    <input
                      type="time"
                      className="form-control form-control-sm"
                      style={{ width: 130 }}
                      value={formData.shiftEnd || '18:00'}
                      onChange={(e) => handleChange('shiftEnd', e.target.value)}
                    />
                  </div>
                </div>

                <div className="col-12 mt-3 p-3 border rounded bg-light">
                  <div className="d-flex flex-wrap align-items-center gap-3">
                    <div className="form-check form-switch mb-0">
                      <input
                        className="form-check-input"
                        type="checkbox"
                        role="switch"
                        id="whPushMpStock"
                        checked={!!formData.pushMarketplaceStock}
                        onChange={(e) => handleChange('pushMarketplaceStock', e.target.checked)}
                      />
                      <label className="form-check-label" htmlFor="whPushMpStock">
                        Передавать остатки на маркетплейс
                      </label>
                    </div>
                    <div className="d-flex align-items-center gap-2">
                      {MP_STOCK_CHANNELS.map((ch) => {
                        const on = !!formData.pushMarketplaceStock && !!formData[ch.key];
                        return (
                          <button
                            key={ch.key}
                            type="button"
                            className={`mp-badge ${ch.badgeClass}`}
                            title={
                              on
                                ? `${ch.title}: остатки передаются`
                                : `${ch.title}: остатки обнуляются и не передаются`
                            }
                            disabled={!formData.pushMarketplaceStock}
                            onClick={() => handleChange(ch.key, !formData[ch.key])}
                            style={{
                              opacity: on ? 1 : 0.35,
                              border: 'none',
                              cursor: formData.pushMarketplaceStock ? 'pointer' : 'not-allowed',
                              filter: on ? 'none' : 'grayscale(1)',
                            }}
                          >
                            {ch.label}
                          </button>
                        );
                      })}
                    </div>
                    <Button
                      type="button"
                      variant="secondary"
                      size="small"
                      disabled={!warehouse?.id}
                      onClick={openExclusionsModal}
                    >
                      Исключения
                      {exclusionCount > 0 ? (
                        <span className="badge bg-primary ms-2">{exclusionCount}</span>
                      ) : null}
                    </Button>
                  </div>
                  <p className="text-muted small mt-2 mb-0">
                    Активный бейдж — остатки уходят на МП; потухший — уходит 0.
                    {!warehouse?.id ? ' Сохраните склад, чтобы настроить исключения.' : ''}
                  </p>
                </div>

                {!integrationOrganizationId && (
                  <div className="alert alert-info py-2 mt-3">
                    Укажите организацию, чтобы загрузить склады маркетплейсов.
                  </div>
                )}

                <div className="mt-3">
                  <label className="form-label" htmlFor="wbWarehouseSelect">Wildberries: склад для расчёта логистики</label>
                  <div className="text-muted small mb-2">
                    Склад из тарифов WB — для логистики. Привязки FBS — в таблице ниже.
                  </div>
                  {loadingWbWarehouses ? (
                    <div className="alert alert-secondary py-2">Загрузка складов Wildberries...</div>
                  ) : wbWarehouses.length === 0 ? (
                    <div className="alert alert-warning py-2">
                      Склады WB не загружены. Проверьте API-ключ и тарифы в интеграциях.
                    </div>
                  ) : (
                    <select
                      id="wbWarehouseSelect"
                      className="form-select form-select-sm"
                      value={formData.wbWarehouseName}
                      onChange={(e) => handleChange('wbWarehouseName', e.target.value)}
                    >
                      <option value="">-- Выберите склад Wildberries --</option>
                      {wbWarehouses.map((wbWarehouse, index) => {
                        const warehouseName = wbWarehouse.warehouseName || '';
                        return (
                          <option key={index} value={warehouseName}>
                            {warehouseName} {wbWarehouse.geoName ? `(${wbWarehouse.geoName})` : ''}
                          </option>
                        );
                      })}
                    </select>
                  )}
                </div>

                <div className="mt-3">
                  <label className="form-label">Привязки маркетплейсов</label>
                  <div className="text-muted small mb-2">
                    Можно привязать несколько складов каждого МП: заказы попадут сюда, остатки уйдут в каждый.
                  </div>
                  {!canManageMappings ? (
                    <div className="alert alert-secondary py-2">
                      Сначала сохраните склад, затем можно добавить привязки.
                    </div>
                  ) : (
                    <>
                      {mappingsError && <div className="alert alert-warning py-2">{mappingsError}</div>}
                      {mappingsLoading ? (
                        <div className="alert alert-secondary py-2">Загрузка привязок…</div>
                      ) : existingMappings.length === 0 ? (
                        <div className="alert alert-secondary py-2">Привязок пока нет.</div>
                      ) : (
                        <div className="table-responsive">
                          <table className="table table-sm" style={{ fontSize: 13 }}>
                            <thead>
                              <tr>
                                <th>ID</th>
                                <th>MP</th>
                                <th>MP склад</th>
                                <th />
                              </tr>
                            </thead>
                            <tbody>
                              {sortedMappings.map((m) => (
                                <tr key={m.id}>
                                  <td>{m.id}</td>
                                  <td>{String(m.marketplace || '').toUpperCase()}</td>
                                  <td>
                                    {normalizeMp(m.marketplace) === 'ym'
                                      ? formatYandexWarehouseMappingLabel(
                                          m.marketplace_warehouse_id ?? m.marketplaceWarehouseId
                                        )
                                      : formatMarketplaceWarehouseStoredLabel(
                                          m.marketplace_warehouse_id ?? m.marketplaceWarehouseId
                                        )}
                                  </td>
                                  <td style={{ textAlign: 'right' }}>
                                    <Button
                                      type="button"
                                      variant="secondary"
                                      size="small"
                                      disabled={mappingBusy}
                                      onClick={() => openEditMapping(m)}
                                    >
                                      Изменить
                                    </Button>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                      <div className="d-flex flex-wrap gap-2 align-items-center mt-2">
                        <span className="text-muted small">Добавить:</span>
                        {MAPPING_MARKETPLACES.map((mp) => (
                          <Button
                            key={mp.key}
                            type="button"
                            variant="secondary"
                            size="small"
                            disabled={mappingBusy}
                            onClick={() => openCreateMapping(mp.key)}
                          >
                            {mp.label}
                          </Button>
                        ))}
                      </div>
                      <div className="mt-2">
                        <Button
                          type="button"
                          variant="secondary"
                          size="small"
                          disabled={mappingsLoading || mappingBusy}
                          onClick={() => loadMappings(warehouse.id)}
                        >
                          Обновить привязки
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              </>
            )}

            {formData.type === 'supplier' && (
              <>
                <div className="mt-3">
                  <div className="form-label">Наши склады</div>
                  <div className="text-muted small mb-2">
                    Склады, к которым относится этот склад поставщика — для «Доступно» и закупок.
                  </div>
                  {warehouses.filter((w) => w.type === 'warehouse').length === 0 ? (
                    <div className="text-muted small">Нет наших складов — сначала создайте склад.</div>
                  ) : (
                    <div className="d-flex flex-column gap-1">
                      {warehouses
                        .filter((w) => w.type === 'warehouse')
                        .map((w) => {
                          const wid = String(w.id);
                          const checked = formData.mainWarehouseIds.includes(wid);
                          return (
                            <label key={wid} className="form-check mb-0" htmlFor={`mainWarehouse-${wid}`}>
                              <input
                                id={`mainWarehouse-${wid}`}
                                type="checkbox"
                                className="form-check-input"
                                checked={checked}
                                onChange={() =>
                                  handleChange(
                                    'mainWarehouseIds',
                                    checked
                                      ? formData.mainWarehouseIds.filter((x) => x !== wid)
                                      : [...formData.mainWarehouseIds, wid]
                                  )
                                }
                              />
                              <span className="form-check-label">{warehouseDisplayLabel(w)}</span>
                            </label>
                          );
                        })}
                    </div>
                  )}
                </div>
                <p className="text-muted small mt-2 mb-0">
                  Время приёма заказов настраивается в разделе «Поставщики».
                </p>
              </>
            )}
          </>
        ) : (
          <details className="mt-3">
            <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Дополнительно</summary>
            <div className="mt-2">
              {formData.type === 'warehouse' && (
                <>
                  <div className="col-12 mt-2">
                    <label className="form-label d-block">Рабочие дни склада</label>
                    <div className="text-muted small mb-2">
                      Отметьте рабочие дни. Снятая галочка = выходной.
                    </div>
                    <div className="d-flex flex-wrap gap-3">
                      {WEEKDAY_OPTIONS.map((opt) => (
                        <label key={opt.value} className="form-check mb-0">
                          <input
                            className="form-check-input"
                            type="checkbox"
                            checked={formData.workDays.includes(opt.value)}
                            onChange={() => toggleWorkDay(opt.value)}
                          />
                          <span className="form-check-label">{opt.label}</span>
                        </label>
                      ))}
                    </div>
                  </div>

                  <div className="col-12 mt-2">
                    <label className="form-label d-block">Смена</label>
                    <div className="text-muted small mb-2">
                      Эти часы идут в расчёт зарплаты сотрудников, привязанных к складу.
                    </div>
                    <div className="d-flex flex-wrap align-items-center gap-2">
                      <input
                        type="time"
                        className="form-control form-control-sm"
                        style={{ width: 130 }}
                        value={formData.shiftStart || '09:00'}
                        onChange={(e) => handleChange('shiftStart', e.target.value)}
                      />
                      <span>—</span>
                      <input
                        type="time"
                        className="form-control form-control-sm"
                        style={{ width: 130 }}
                        value={formData.shiftEnd || '18:00'}
                        onChange={(e) => handleChange('shiftEnd', e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="col-12 mt-3 p-3 border rounded bg-light">
                    <div className="d-flex flex-wrap align-items-center gap-3">
                      <div className="form-check form-switch mb-0">
                        <input
                          className="form-check-input"
                          type="checkbox"
                          role="switch"
                          id="whPushMpStockCreate"
                          checked={!!formData.pushMarketplaceStock}
                          onChange={(e) => handleChange('pushMarketplaceStock', e.target.checked)}
                        />
                        <label className="form-check-label" htmlFor="whPushMpStockCreate">
                          Передавать остатки на маркетплейс
                        </label>
                      </div>
                      <div className="d-flex align-items-center gap-2">
                        {MP_STOCK_CHANNELS.map((ch) => {
                          const on = !!formData.pushMarketplaceStock && !!formData[ch.key];
                          return (
                            <button
                              key={ch.key}
                              type="button"
                              className={`mp-badge ${ch.badgeClass}`}
                              title={
                                on
                                  ? `${ch.title}: остатки передаются`
                                  : `${ch.title}: остатки обнуляются и не передаются`
                              }
                              disabled={!formData.pushMarketplaceStock}
                              onClick={() => handleChange(ch.key, !formData[ch.key])}
                              style={{
                                opacity: on ? 1 : 0.35,
                                border: 'none',
                                cursor: formData.pushMarketplaceStock ? 'pointer' : 'not-allowed',
                                filter: on ? 'none' : 'grayscale(1)',
                              }}
                            >
                              {ch.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                    <p className="text-muted small mt-2 mb-0">
                      Активный бейдж — остатки уходят на МП; потухший — уходит 0.
                      Привязки и исключения — после сохранения склада.
                    </p>
                  </div>

                  <div className="mt-3">
                    <label className="form-label" htmlFor="wbWarehouseSelectCreate">
                      Wildberries: склад для расчёта логистики
                    </label>
                    <div className="text-muted small mb-2">
                      Склад из тарифов WB — для логистики. Привязки FBS — после сохранения.
                    </div>
                    {loadingWbWarehouses ? (
                      <div className="alert alert-secondary py-2">Загрузка складов Wildberries...</div>
                    ) : wbWarehouses.length === 0 ? (
                      <div className="alert alert-warning py-2">
                        Склады WB не загружены. Проверьте API-ключ и тарифы в интеграциях.
                      </div>
                    ) : (
                      <select
                        id="wbWarehouseSelectCreate"
                        className="form-select form-select-sm"
                        value={formData.wbWarehouseName}
                        onChange={(e) => handleChange('wbWarehouseName', e.target.value)}
                      >
                        <option value="">-- Выберите склад Wildberries --</option>
                        {wbWarehouses.map((wbWarehouse, index) => {
                          const warehouseName = wbWarehouse.warehouseName || '';
                          return (
                            <option key={index} value={warehouseName}>
                              {warehouseName} {wbWarehouse.geoName ? `(${wbWarehouse.geoName})` : ''}
                            </option>
                          );
                        })}
                      </select>
                    )}
                  </div>

                  <div className="alert alert-secondary py-2 mt-3 mb-0">
                    Привязки маркетплейсов появятся после сохранения склада.
                  </div>
                </>
              )}

              {formData.type === 'supplier' && (
                <>
                  <div className="mt-2">
                    <div className="form-label">Наши склады</div>
                    <div className="text-muted small mb-2">
                      Склады, к которым относится этот склад поставщика — для «Доступно» и закупок.
                    </div>
                    {warehouses.filter((w) => w.type === 'warehouse').length === 0 ? (
                      <div className="text-muted small">Нет наших складов — сначала создайте склад.</div>
                    ) : (
                      <div className="d-flex flex-column gap-1">
                        {warehouses
                          .filter((w) => w.type === 'warehouse')
                          .map((w) => {
                            const wid = String(w.id);
                            const checked = formData.mainWarehouseIds.includes(wid);
                            return (
                              <label
                                key={wid}
                                className="form-check mb-0"
                                htmlFor={`mainWarehouse-create-${wid}`}
                              >
                                <input
                                  id={`mainWarehouse-create-${wid}`}
                                  type="checkbox"
                                  className="form-check-input"
                                  checked={checked}
                                  onChange={() =>
                                    handleChange(
                                      'mainWarehouseIds',
                                      checked
                                        ? formData.mainWarehouseIds.filter((x) => x !== wid)
                                        : [...formData.mainWarehouseIds, wid]
                                    )
                                  }
                                />
                                <span className="form-check-label">{warehouseDisplayLabel(w)}</span>
                              </label>
                            );
                          })}
                      </div>
                    )}
                  </div>
                  <p className="text-muted small mt-2 mb-0">
                    Время приёма заказов настраивается в разделе «Поставщики».
                  </p>
                </>
              )}
            </div>
          </details>
        )
      )}

      {Object.keys(errors).length > 0 && (
        <div className="error" style={{marginTop: '12px'}}>
          {Object.values(errors)[0]}
        </div>
      )}

      <div className="d-flex justify-content-end gap-2 mt-4">
        <Button type="button" variant="secondary" onClick={onCancel}>Отмена</Button>
        <Button type="submit" variant="primary" disabled={mappingBusy}>
          {mappingBusy ? 'Сохранение…' : warehouse?.id ? 'Сохранить' : 'Создать'}
        </Button>
      </div>

      <Modal
        isOpen={Boolean(mappingEditor)}
        onClose={() => !mappingBusy && setMappingEditor(null)}
        title={
          mappingEditor?.id
            ? `Изменить привязку ${String(mappingEditor.marketplace || '').toUpperCase()}`
            : `Добавить привязку ${String(mappingEditor?.marketplace || '').toUpperCase()}`
        }
        size="medium"
        usePortal
      >
        {mappingEditor ? (
          <>
            <p className="text-muted small">
              Выберите склад маркетплейса по ID для этого фактического склада
              {mappingEditor.id ? ' или удалите связь.' : '.'}
            </p>
            <p className="text-muted small">
              {warehouseMappingMarketplaceHint(mappingEditor.marketplace)}
            </p>
            {mappingEditor.marketplace === 'wb' && (
              <>
                {wbOfficesError ? (
                  <div className="alert alert-warning py-2">Не удалось загрузить склады WB: {wbOfficesError}</div>
                ) : null}
                {loadingWbOffices ? (
                  <div className="text-muted small mb-2">Загрузка складов WB…</div>
                ) : null}
                {wbOffices.length > 0 ? (
                  <select
                    className="form-select form-select-sm mb-2"
                    value={
                      wbOffices.some((o) =>
                        marketplaceWarehouseOptionSelected(
                          mappingEditor.marketplaceWarehouseId,
                          o.bindValue ?? o.id
                        )
                      )
                        ? extractMarketplaceWarehouseBindId(mappingEditor.marketplaceWarehouseId) ||
                          mappingEditor.marketplaceWarehouseId
                        : mappingEditor.marketplaceWarehouseId
                    }
                    onChange={(e) =>
                      setMappingEditor((prev) =>
                        prev
                          ? {
                              ...prev,
                              marketplaceWarehouseId: extractMarketplaceWarehouseBindId(
                                e.target.value
                              ),
                            }
                          : prev
                      )
                    }
                  >
                    <option value="">-- Выберите склад WB по ID --</option>
                    {mappingEditor.marketplaceWarehouseId &&
                    !wbOffices.some((o) =>
                      marketplaceWarehouseOptionSelected(
                        mappingEditor.marketplaceWarehouseId,
                        o.bindValue ?? o.id
                      )
                    ) ? (
                      <option value={mappingEditor.marketplaceWarehouseId}>
                        {mappingEditor.marketplaceWarehouseId} (нет ID — выберите склад из списка)
                      </option>
                    ) : null}
                    {wbOffices.map((o) => {
                      const bound = boundMarketplaceWarehouseIds.has(String(o.bindValue ?? o.id));
                      return (
                        <option
                          key={String(o.id ?? o.bindValue ?? o.name)}
                          value={String(o.bindValue ?? o.id)}
                          disabled={bound}
                        >
                          {String(o.name)}{o.address ? ` · ${o.address}` : ''}{bound ? ' (уже привязан)' : ''}
                        </option>
                      );
                    })}
                  </select>
                ) : (
                  <input
                    className="form-control form-control-sm mb-2"
                    value={mappingEditor.marketplaceWarehouseId}
                    onChange={(e) =>
                      setMappingEditor((prev) =>
                        prev
                          ? {
                              ...prev,
                              marketplaceWarehouseId:
                                extractMarketplaceWarehouseBindId(e.target.value) ||
                                e.target.value,
                            }
                          : prev
                      )
                    }
                    placeholder="ID склада WB (FBS), например 991873"
                  />
                )}
              </>
            )}
            {mappingEditor.marketplace === 'ozon' && (
              <>
                {ozonWarehousesError ? (
                  <div className="alert alert-warning py-2">Не удалось загрузить склады Ozon: {ozonWarehousesError}</div>
                ) : null}
                {loadingOzonWarehouses ? (
                  <div className="text-muted small mb-2">Загрузка складов Ozon…</div>
                ) : null}
                {ozonWarehouses.length > 0 ? (
                  <select
                    className="form-select form-select-sm mb-2"
                    value={
                      ozonWarehouses.some((w) =>
                        marketplaceWarehouseOptionSelected(
                          mappingEditor.marketplaceWarehouseId,
                          w.bindValue ?? w.id
                        )
                      )
                        ? extractMarketplaceWarehouseBindId(mappingEditor.marketplaceWarehouseId) ||
                          mappingEditor.marketplaceWarehouseId
                        : mappingEditor.marketplaceWarehouseId
                    }
                    onChange={(e) =>
                      setMappingEditor((prev) =>
                        prev
                          ? {
                              ...prev,
                              marketplaceWarehouseId: extractMarketplaceWarehouseBindId(
                                e.target.value
                              ),
                            }
                          : prev
                      )
                    }
                  >
                    <option value="">-- Выберите склад Ozon по ID --</option>
                    {mappingEditor.marketplaceWarehouseId &&
                    !ozonWarehouses.some((w) =>
                      marketplaceWarehouseOptionSelected(
                        mappingEditor.marketplaceWarehouseId,
                        w.bindValue ?? w.id
                      )
                    ) ? (
                      <option value={mappingEditor.marketplaceWarehouseId}>
                        {mappingEditor.marketplaceWarehouseId} (нет ID — выберите склад из списка)
                      </option>
                    ) : null}
                    {ozonWarehouses.map((w, i) => {
                      const bound = boundMarketplaceWarehouseIds.has(String(w.bindValue ?? w.id));
                      return (
                        <option key={String(w.id ?? i)} value={String(w.bindValue ?? w.id)} disabled={bound}>
                          {String(w.name)}{bound ? ' (уже привязан)' : ''}
                        </option>
                      );
                    })}
                  </select>
                ) : (
                  <input
                    className="form-control form-control-sm mb-2"
                    value={mappingEditor.marketplaceWarehouseId}
                    onChange={(e) =>
                      setMappingEditor((prev) =>
                        prev
                          ? {
                              ...prev,
                              marketplaceWarehouseId:
                                extractMarketplaceWarehouseBindId(e.target.value) ||
                                e.target.value,
                            }
                          : prev
                      )
                    }
                    placeholder="ID склада Ozon"
                  />
                )}
              </>
            )}
            {mappingEditor.marketplace === 'ym' && (
              <>
                {ymCampaignsError ? (
                  <div className="alert alert-warning py-2">Не удалось загрузить кампании: {ymCampaignsError}</div>
                ) : null}
                {loadingYmCampaigns ? (
                  <div className="text-muted small mb-2">Загрузка данных Яндекс.Маркета…</div>
                ) : null}
                <div className="text-muted small mb-2">
                  У Яндекса <code>campaignId</code> из API ≠ «ID магазина» в кабинете.
                </div>
                {ymCampaigns.length > 0 ? (
                  <select
                    className="form-select form-select-sm mb-2"
                    value={mappingEditor.ymCampaignId}
                    onChange={(e) => {
                      const v = e.target.value;
                      const linked = ymWarehouses.find((w) => String(w.campaignId) === String(v));
                      setMappingEditor((prev) =>
                        prev
                          ? {
                              ...prev,
                              ymCampaignId: v,
                              ymWarehouseId: linked?.id || prev.ymWarehouseId,
                            }
                          : prev
                      );
                    }}
                  >
                    <option value="">-- campaignId (API) --</option>
                    {ymCampaigns.map((c) => (
                      <option key={String(c.id)} value={String(c.id)}>
                        {String(c.id)}{c.name ? ` · ${c.name}` : ''}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    className="form-control form-control-sm mb-2"
                    value={mappingEditor.ymCampaignId}
                    onChange={(e) =>
                      setMappingEditor((prev) =>
                        prev ? { ...prev, ymCampaignId: e.target.value } : prev
                      )
                    }
                    placeholder="campaignId (число)"
                  />
                )}
                {ymWarehouses.length > 0 ? (
                  <select
                    className="form-select form-select-sm mb-2"
                    value={mappingEditor.ymWarehouseId}
                    onChange={(e) => {
                      const v = e.target.value;
                      const linked = ymWarehouses.find((w) => String(w.id) === String(v));
                      setMappingEditor((prev) =>
                        prev
                          ? {
                              ...prev,
                              ymWarehouseId: v,
                              ymCampaignId: linked?.campaignId || prev.ymCampaignId,
                            }
                          : prev
                      );
                    }}
                  >
                    <option value="">-- ID склада (= кабинет) --</option>
                    {ymWarehouses.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.id}{w.name ? ` · ${w.name}` : ''}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    className="form-control form-control-sm mb-2"
                    value={mappingEditor.ymWarehouseId}
                    onChange={(e) =>
                      setMappingEditor((prev) =>
                        prev ? { ...prev, ymWarehouseId: e.target.value } : prev
                      )
                    }
                    placeholder="ID склада"
                  />
                )}
              </>
            )}
            <div className="d-flex justify-content-between gap-2 mt-3">
              {mappingEditor.id ? (
                <Button
                  type="button"
                  variant="secondary"
                  disabled={mappingBusy}
                  onClick={() => deleteMapping(mappingEditor.id)}
                >
                  Удалить
                </Button>
              ) : (
                <span />
              )}
              <div className="d-flex gap-2">
                <Button type="button" variant="secondary" disabled={mappingBusy} onClick={() => setMappingEditor(null)}>
                  Отмена
                </Button>
                <Button type="button" variant="primary" disabled={mappingBusy} onClick={saveMappingEditor}>
                  {mappingBusy ? 'Сохранение…' : 'Сохранить'}
                </Button>
              </div>
            </div>
          </>
        ) : null}
      </Modal>

      <Modal
        isOpen={exclusionsOpen}
        onClose={() => setExclusionsOpen(false)}
        title="Исключения передачи остатков"
        size="large"
        usePortal
      >
        <p className="text-muted small">
          Выберите товар (поиск по штрихкоду, артикулу или названию) и маркетплейс — на нём остаток
          будет обнулён и не будет передаваться.
        </p>
        <div className="d-flex flex-wrap gap-2 align-items-end mb-3">
          <div className="flex-grow-1" style={{ minWidth: 220 }}>
            <label className="form-label small mb-1">Товар</label>
            <input
              className="form-control form-control-sm"
              value={exclusionSearch}
              onChange={(e) => setExclusionSearch(e.target.value)}
              placeholder="ШК / артикул / название"
            />
          </div>
          <div style={{ minWidth: 140 }}>
            <label className="form-label small mb-1">Маркетплейс</label>
            <select
              className="form-select form-select-sm"
              value={exclusionMp}
              onChange={(e) => setExclusionMp(e.target.value)}
            >
              <option value="ozon">Ozon</option>
              <option value="wb">Wildberries</option>
              <option value="ym">Яндекс.Маркет</option>
            </select>
          </div>
        </div>
        {exclusionSuggestions.length > 0 && (
          <ul className="list-group mb-3" style={{ maxHeight: 200, overflow: 'auto' }}>
            {exclusionSuggestions.map((p) => (
              <li
                key={p.id}
                className="list-group-item list-group-item-action d-flex justify-content-between align-items-center py-2"
                style={{ cursor: exclusionBusy ? 'wait' : 'pointer' }}
                onClick={() => handleAddExclusion(p)}
              >
                <span>
                  <strong>{p.sku || '—'}</strong> · {p.name || 'Без названия'}
                </span>
                <span className="badge bg-secondary">Добавить</span>
              </li>
            ))}
          </ul>
        )}
        {exclusionError && <p className="text-danger small">{exclusionError}</p>}
        {exclusionsLoading ? (
          <p className="text-muted small">Загрузка…</p>
        ) : exclusions.length === 0 ? (
          <p className="text-muted small mb-0">Исключений пока нет.</p>
        ) : (
          <ul className="list-group">
            {exclusions.map((ex) => (
              <li
                key={ex.id}
                className="list-group-item d-flex justify-content-between align-items-center gap-2"
              >
                <span>
                  <span className={`mp-badge ${ex.marketplace === 'ozon' ? 'ozon' : ex.marketplace === 'wb' ? 'wb' : 'ym'} me-2`}>
                    {ex.marketplace === 'ozon' ? 'OZ' : ex.marketplace === 'wb' ? 'WB' : 'YM'}
                  </span>
                  <strong>{ex.sku || '—'}</strong> · {ex.name || 'Без названия'}
                </span>
                <Button
                  type="button"
                  variant="secondary"
                  size="small"
                  disabled={exclusionBusy}
                  onClick={() => handleRemoveExclusion(ex.id)}
                >
                  Удалить
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Modal>
    </form>
  );
}

