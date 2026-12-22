/**
 * Integrations Page
 * Страница настроек интеграций (маркетплейсы по организациям + поставщики)
 */

import React, { useState, useEffect, useCallback } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { integrationsApi } from '../../services/integrations.api';
import { organizationsApi } from '../../services/organizations.api';
import { marketplaceCabinetsApi } from '../../services/marketplaceCabinets.api';
import { Button } from '../../components/common/Button/Button';
import { Modal } from '../../components/common/Modal/Modal';
import { useAuth } from '../../context/AuthContext';
import { FboPackingLimitFields } from '../../components/integrations/FboPackingLimitFields.jsx';
import { OzonAutoPromotionsFields } from '../../components/integrations/OzonAutoPromotionsFields.jsx';
import { MarketplaceFieldLimitsPanel } from '../../components/integrations/MarketplaceFieldLimitsPanel.jsx';
import { pricesApi } from '../../services/prices.api';
import { getApiErrorMessage } from '../../utils/apiErrorMessage.js';
import { INTEGRATION_CATALOG, INTEGRATION_TABS, findIntegration } from './integrationCatalog';
import { IntegrationLogo } from './IntegrationLogo';
import { ChestnyZnakTab } from './ChestnyZnakTab';
import { EdoOperatorTab } from './EdoOperatorTab';
import { GigaChatTab } from './GigaChatTab';
import './Integrations.css';

import { appConfirm, appNotify } from '../../utils/uiFeedback.js';
import { PageHeading } from '../../components/layout/PageHeading/PageHeading.jsx';

const TOKEN_EXPIRES_HINT =
  'При указанной дате за 10 дней до окончания придёт уведомление. Ozon: новые ключи Seller API действуют 3 месяца — срок подтягивается из /v1/roles при «Проверить токен». Wildberries: срок можно взять из JWT. Если дату не указать, напоминаний о сроке не будет.';

function tokenExpiryStatusHint(type, tokenStatus) {
  if (!tokenStatus) return null;
  if (tokenStatus.expires_at) {
    return `expires_at: ${String(tokenStatus.expires_at).slice(0, 10)}${
      tokenStatus.days_left != null ? ` (дней: ${tokenStatus.days_left})` : ''
    }`;
  }
  if (tokenStatus.detected_expires_at) {
    const ymd = String(tokenStatus.detected_expires_at).slice(0, 10);
    if (type === 'ozon') {
      return `В /v1/roles найден срок: ${ymd} — укажите его в поле выше, чтобы получать уведомления (новые ключи Ozon — 3 месяца)`;
    }
    return `В токене найден срок: ${ymd} — можно указать вручную в поле выше`;
  }
  if (type === 'ozon') {
    return 'Срок не задан — нажмите «Проверить токен», чтобы подтянуть expires_at из /v1/roles (бессрочных ключей Ozon больше нет)';
  }
  return 'Срок не задан — уведомлений о сроке не будет';
}

/** Совпадает с server secretsCrypto MASK_PREFIX — после сохранения API отдаёт маску, не полный ключ. */
const SECRET_MASK_PREFIX = '••••••••';

function isMaskedSecret(value) {
  const s = String(value ?? '');
  return s.startsWith(SECRET_MASK_PREFIX) || s.startsWith('***MASKED***');
}

function hasSavedValue(value) {
  return String(value ?? '').trim() !== '';
}

function marketplaceConfigReady(type, cfg) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  if (type === 'ozon') {
    return hasSavedValue(c.client_id || c.clientId) && hasSavedValue(c.api_key || c.apiKey);
  }
  if (type === 'wildberries') return hasSavedValue(c.api_key || c.apiKey);
  if (type === 'yandex') {
    return hasSavedValue(c.api_key || c.apiKey) && hasSavedValue(c.campaign_id || c.campaignId);
  }
  return false;
}

function marketplaceConnected(type, cabinets, config) {
  const fromCabinet = (cabinets || []).some((cab) => {
    if (cab?.marketplace_type !== type) return false;
    if (cab.is_active === false) return false;
    return marketplaceConfigReady(type, cab.config);
  });
  return fromCabinet || marketplaceConfigReady(type, config);
}

function supplierConnected(type, cfg) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  if (type === 'mikado') return hasSavedValue(c.user_id) && hasSavedValue(c.password);
  if (type === 'moskvorechie') {
    const portal = c.portalApiKey || c.portal_api_key || c.password;
    const orders = c.apiKey || c.v1ApiKey || c.api_key;
    return hasSavedValue(c.user_id) && (hasSavedValue(portal) || hasSavedValue(orders));
  }
  return false;
}

function maskedSecretTail(value) {
  if (!isMaskedSecret(value)) return '';
  const s = String(value);
  if (s.startsWith(SECRET_MASK_PREFIX)) return s.slice(SECRET_MASK_PREFIX.length).slice(-8);
  if (s.startsWith('***MASKED***')) return s.slice('***MASKED***'.length).slice(-8);
  return '';
}

/**
 * Поле секрета: после сохранения сервер возвращает маску (•••• + хвост) — это не обрезка ключа.
 * По фокусу маска очищается, чтобы вставить новый токен; пустое при сохранении = оставить прежний.
 */
function SecretKeyInput({
  id,
  label,
  value,
  onChange,
  placeholder = 'Вставьте ключ целиком',
  required = false,
  hint = null,
}) {
  const masked = isMaskedSecret(value);
  const [replacing, setReplacing] = useState(false);
  const [hadStored, setHadStored] = useState(() => isMaskedSecret(value));
  const showMask = masked && !replacing;
  const tail = maskedSecretTail(value);

  useEffect(() => {
    setReplacing(false);
    if (isMaskedSecret(value)) setHadStored(true);
  }, [value]);

  return (
    <div className="field">
      <label className="label" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        type={showMask ? 'text' : 'password'}
        className="input"
        value={value || ''}
        onChange={(e) => onChange(e.target.value)}
        onFocus={() => {
          if (masked && !replacing) {
            setReplacing(true);
            onChange('');
          }
        }}
        placeholder={
          showMask
            ? undefined
            : hadStored && replacing
              ? 'Вставьте новый ключ целиком или оставьте пустым, чтобы не менять'
              : placeholder
        }
        required={required && !hadStored}
        autoComplete="off"
        spellCheck={false}
        readOnly={showMask}
        style={showMask ? { letterSpacing: '0.04em', cursor: 'text' } : undefined}
      />
      <div style={{ fontSize: '11px', color: 'var(--muted)', marginTop: '4px' }}>
        {showMask
          ? `Ключ сохранён${tail ? ` (…${tail})` : ''}. В поле — маска, полный токен лежит в базе. Нажмите на поле и вставьте новый целиком, чтобы заменить.`
          : hint ||
            'После сохранения в поле останется короткая маска (••••) — так и должно быть. Полный ключ в интерфейс больше не возвращается.'}
      </div>
    </div>
  );
}

/** Дата окончания из JWT payload.exp → YYYY-MM-DD (для токенов WB). */
function extractJwtExpiryYmd(token) {
  try {
    const normalized = String(token || '').replace(/\s+/g, '').replace(/\uFEFF/g, '');
    const parts = normalized.split('.');
    if (parts.length < 2) return null;
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = '='.repeat((4 - (b64.length % 4)) % 4);
    const json = atob(b64 + pad);
    const obj = JSON.parse(json);
    const exp = Number(obj?.exp);
    if (!Number.isFinite(exp) || exp <= 0) return null;
    return new Date(exp * 1000).toISOString().slice(0, 10);
  } catch {
    return null;
  }
}

export function Integrations() {
  const { selectedOrganizationId, setSelectedOrganizationId, profile, isAdmin } = useAuth();
  const [searchParams] = useSearchParams();
  const supplierSyncEnabled = profile?.supplier_sync_enabled !== false;
  const planAi =
    isAdmin ||
    (profile?.subscription?.writeAllowed !== false &&
      profile?.subscription?.features?.ai === true);
  const [activeTab, setActiveTab] = useState('marketplaces');
  const [selectedIntegrationId, setSelectedIntegrationId] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [configs, setConfigs] = useState({
    marketplaces: { ozon: {}, wildberries: {}, yandex: {} },
    suppliers: { mikado: {}, moskvorechie: {} },
    other: {}
  });
  const [organizations, setOrganizations] = useState([]);
  const selectedOrgId = selectedOrganizationId ? Number(selectedOrganizationId) : null;
  const [cabinets, setCabinets] = useState([]);
  const [cabinetsLoading, setCabinetsLoading] = useState(false);

  const visibleTabs = INTEGRATION_TABS.filter(
    (tab) => !tab.requiresSupplierSync || supplierSyncEnabled
  );
  const catalogItems = (INTEGRATION_CATALOG[activeTab] || []).filter(
    (item) => item.id !== 'gigachat' || planAi
  );
  const selectedIntegration = selectedIntegrationId
    ? findIntegration(activeTab, selectedIntegrationId)
    : null;

  useEffect(() => {
    const tab = searchParams.get('tab');
    const id = searchParams.get('id');
    if (tab && INTEGRATION_TABS.some((t) => t.id === tab)) {
      setActiveTab(tab);
    }
    if (id) setSelectedIntegrationId(id);
  }, [searchParams]);

  const loadConfigs = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const response = await integrationsApi.getAll();
      setConfigs((prev) => response.data || prev);
    } catch (err) {
      console.error('Ошибка загрузки настроек интеграций:', err);
      setError(getApiErrorMessage(err, 'Ошибка загрузки настроек'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    organizationsApi
      .getAll()
      .then((r) => setOrganizations(r?.data || []))
      .catch(() => setOrganizations([]));
  }, []);

  // Интеграции теперь привязаны к организации — грузим/обновляем при смене организации.
  useEffect(() => {
    if (!selectedOrgId) return;
    loadConfigs();
  }, [selectedOrgId, loadConfigs]);

  useEffect(() => {
    if (!supplierSyncEnabled && activeTab === 'suppliers') {
      setActiveTab('marketplaces');
      setSelectedIntegrationId(null);
    }
  }, [supplierSyncEnabled, activeTab]);

  // Если организация ещё не выбрана — выберем первую доступную (иначе заголовок X-Organization-Id не уйдёт).
  useEffect(() => {
    if (selectedOrgId) return;
    const first = (organizations || [])[0];
    if (first?.id != null) {
      setSelectedOrganizationId(String(first.id));
    }
  }, [organizations, selectedOrgId, setSelectedOrganizationId]);

  useEffect(() => {
    if (!selectedOrgId) {
      setCabinets([]);
      return;
    }
    setCabinetsLoading(true);
    marketplaceCabinetsApi.list(selectedOrgId)
      .then((r) => setCabinets(r?.data || []))
      .catch(() => setCabinets([]))
      .finally(() => setCabinetsLoading(false));
  }, [selectedOrgId]);

  const loadCabinets = () => {
    if (!selectedOrgId) return;
    setCabinetsLoading(true);
    marketplaceCabinetsApi.list(selectedOrgId)
      .then((r) => setCabinets(r?.data || []))
      .catch(() => setCabinets([]))
      .finally(() => setCabinetsLoading(false));
  };

  const handleSaveMarketplace = async (type, formData) => {
    try {
      setError(null);
      await integrationsApi.saveMarketplace(type, formData);
      await loadConfigs();
      appNotify(`${type === 'ozon' ? 'Ozon' : type === 'wildberries' ? 'Wildberries' : 'Yandex Market'} настроен успешно!`);
    } catch (err) {
      console.error(`Ошибка сохранения настроек ${type}:`, err);
      setError(getApiErrorMessage(err, `Ошибка сохранения настроек ${type}`));
    }
  };

  const handleSaveSupplier = async (type, formData) => {
    try {
      setError(null);
      await integrationsApi.saveSupplier(type, formData);
      await loadConfigs();
      appNotify(`${type === 'mikado' ? 'Mikado' : 'Moskvorechie'} настроен успешно!`);
    } catch (err) {
      console.error(`Ошибка сохранения настроек ${type}:`, err);
      setError(getApiErrorMessage(err, `Ошибка сохранения настроек ${type}`));
    }
  };

  const handleTest = async (type, category) => {
    if (category !== 'suppliers') {
      appNotify(`Проверка подключения ${type} (в разработке)`);
      return;
    }
    try {
      setError(null);
      const res = await integrationsApi.testSupplier(type);
      const data = res?.data || res;
      const msg = data?.message || (data?.ok ? 'OK' : 'Ошибка');
      appNotify(msg);
    } catch (err) {
      const data = err?.response?.data?.data;
      const msg = data?.message || getApiErrorMessage(err, 'Ошибка проверки подключения');
      setError(msg);
      appNotify(msg);
    }
  };

  if (loading && selectedIntegration?.ready) {
    return <div className="loading">Загрузка настроек интеграций...</div>;
  }

  const handleSelectTab = (tabId) => {
    setActiveTab(tabId);
    setSelectedIntegrationId(null);
  };

  const renderIntegrationDetail = () => {
    if (!selectedIntegration) return null;

    if (!selectedIntegration.ready) {
      return <IntegrationComingSoon name={selectedIntegration.name} />;
    }

    if (activeTab === 'marketplaces') {
      return (
        <MarketplacesTab
          marketplaceType={selectedIntegration.id}
          organizations={organizations}
          selectedOrgId={selectedOrgId}
          onSelectOrg={(id) => setSelectedOrganizationId(id != null && id !== '' ? String(id) : null)}
          cabinets={cabinets}
          cabinetsLoading={cabinetsLoading}
          onSaveCabinet={async (cabinetId, type, formData) => {
            if (!selectedOrgId) return;
            if (cabinetId) {
              await marketplaceCabinetsApi.update(selectedOrgId, cabinetId, { config: formData });
            } else {
              await marketplaceCabinetsApi.create(selectedOrgId, {
                marketplace_type: type,
                name: type === 'ozon' ? 'Ozon' : type === 'yandex' ? 'Яндекс.Маркет' : 'Wildberries',
                config: formData
              });
            }
            loadCabinets();
          }}
          onDeleteCabinet={async (id) => {
            if (!selectedOrgId || !await appConfirm('Удалить кабинет?')) return;
            await marketplaceCabinetsApi.delete(selectedOrgId, id);
            loadCabinets();
          }}
          onReloadCabinets={loadCabinets}
          onTest={handleTest}
          onSaveLegacy={handleSaveMarketplace}
        />
      );
    }

    if (activeTab === 'suppliers') {
      return (
        <SuppliersTab
          supplierType={selectedIntegration.id}
          configs={configs.suppliers}
          onSave={handleSaveSupplier}
          onTest={handleTest}
        />
      );
    }

    if (activeTab === 'other' && String(selectedIntegration.id || '').startsWith('edo_')) {
      return (
        <EdoOperatorTab
          operatorCode={selectedIntegration.id}
          name={selectedIntegration.name}
          organizations={organizations}
          selectedOrgId={selectedOrgId}
          onSelectOrg={(id) => setSelectedOrganizationId(id != null && id !== '' ? String(id) : null)}
          onConfigChange={loadConfigs}
        />
      );
    }

    if (activeTab === 'other' && selectedIntegration.id === 'chestny_znak') {
      return (
        <ChestnyZnakTab
          organizations={organizations}
          selectedOrgId={selectedOrgId}
          onSelectOrg={(id) => setSelectedOrganizationId(id != null && id !== '' ? String(id) : null)}
          onConfigChange={loadConfigs}
        />
      );
    }

    if (activeTab === 'other' && selectedIntegration.id === 'gigachat') {
      return <GigaChatTab onConfigChange={loadConfigs} />;
    }

    return <IntegrationComingSoon name={selectedIntegration.name} />;
  };

  return (
    <div className="card" data-tour="page-integrations">
      <PageHeading iconClass="pe-7s-plug">Интеграции</PageHeading>
      <p className="subtitle mb-3">
        Подключения к маркетплейсам
        {supplierSyncEnabled ? ', поставщикам' : ''}
        {' и сервисам'}
        {' · '}
        <a
          href="/api/help/marketplace-product-identifiers"
          target="_blank"
          rel="noopener noreferrer"
        >
          справочник идентификаторов МП
        </a>
      </p>

      {error && (
        <div className="error" style={{ marginBottom: '16px' }}>
          {error}
        </div>
      )}

      <div className="tabs">
        {visibleTabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            className={`tab-btn ${activeTab === tab.id ? 'active' : ''}`}
            onClick={() => handleSelectTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {selectedIntegration ? (
        <div className="integration-detail">
          <div className="integration-detail__header">
            <button
              type="button"
              className="integration-back-btn"
              onClick={() => setSelectedIntegrationId(null)}
            >
              ← Назад к списку
            </button>
            <div className="integration-detail__title">
              <IntegrationLogo type={selectedIntegration.id} size={40} />
              <h2>{selectedIntegration.name}</h2>
              {!selectedIntegration.ready && (
                <span className="integration-badge integration-badge--soon">В разработке</span>
              )}
            </div>
          </div>
          {renderIntegrationDetail()}
        </div>
      ) : (
        <div className="integration-cards">
          {catalogItems.map((item) => (
            <button
              key={item.id}
              type="button"
              className="integration-card"
              onClick={() => setSelectedIntegrationId(item.id)}
            >
              <IntegrationLogo type={item.id} size={56} />
              <span className="integration-card__name">{item.name}</span>
              {!item.ready && (
                <span className="integration-badge integration-badge--soon">В разработке</span>
              )}
              {item.ready && activeTab === 'marketplaces' && marketplaceConnected(item.id, cabinets, configs.marketplaces?.[item.id]) && (
                <span className="integration-badge integration-badge--ok">Подключено</span>
              )}
              {item.ready && activeTab === 'suppliers' && supplierConnected(item.id, configs.suppliers?.[item.id]) && (
                <span className="integration-badge integration-badge--ok">Подключено</span>
              )}
              {item.ready && String(item.id).startsWith('edo_') && configs.other?.[item.id]?.configured && (
                <span className="integration-badge integration-badge--ok">Подключено</span>
              )}
              {item.ready && item.id === 'chestny_znak' && configs.other?.chestny_znak?.configured && (
                <span className="integration-badge integration-badge--ok">Подключено</span>
              )}
              {item.ready && item.id === 'gigachat' && configs.other?.gigachat?.connected && (
                <span className="integration-badge integration-badge--ok">Подключено</span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function IntegrationComingSoon({ name }) {
  return (
    <div className="integration-coming-soon">
      <p>Интеграция «{name}» в разработке. Настройка станет доступна позже.</p>
    </div>
  );
}

// Компонент для вкладки маркетплейсов (по организациям: Озон/Яндекс — несколько кабинетов, ВБ — один)
function MarketplacesTab({
  marketplaceType = 'ozon',
  organizations,
  selectedOrgId,
  onSelectOrg,
  cabinets,
  cabinetsLoading,
  onSaveCabinet,
  onDeleteCabinet,
  onReloadCabinets,
  onTest,
  onSaveLegacy
}) {
  const [addingCabinetType, setAddingCabinetType] = useState(null);
  const onSave = onSaveLegacy || (() => {});
  const activeMarketplace = marketplaceType;

  const MarketplaceForm = ({ type, config, onSave: onSaveForm, onTest: onTestForm, cabinetId, onDelete }) => {
    const [formData, setFormData] = useState(config || {});
    const [saving, setSaving] = useState(false);
    const [tokenStatus, setTokenStatus] = useState(null);
    const [tokenCheckLoading, setTokenCheckLoading] = useState(false);
    const [isTariffsModalOpen, setIsTariffsModalOpen] = useState(false);
    const [tariffsData, setTariffsData] = useState(null);
    const [tariffsLoading, setTariffsLoading] = useState(false);
    const [tariffsError, setTariffsError] = useState(null);
    const [commissionsData, setCommissionsData] = useState(null);
    const [commissionsLoading, setCommissionsLoading] = useState(false);
    const [commissionsError, setCommissionsError] = useState(null);
    const [activeTab, setActiveTab] = useState('logistics');
    const [commissionSearch, setCommissionSearch] = useState('');
    const [expandedParents, setExpandedParents] = useState(new Set());
    const [isOzonCategoriesModalOpen, setIsOzonCategoriesModalOpen] = useState(false);
    const [ozonCategoriesData, setOzonCategoriesData] = useState(null);
    const [ozonCategoriesLoading, setOzonCategoriesLoading] = useState(false);
    const [ozonCategoriesError, setOzonCategoriesError] = useState(null);
    const [ozonCategorySearch, setOzonCategorySearch] = useState('');
    const [isYmCategoriesModalOpen, setIsYmCategoriesModalOpen] = useState(false);
    const [ymCategoriesData, setYmCategoriesData] = useState(null);
    const [ymCategoriesLoading, setYmCategoriesLoading] = useState(false);
    const [ymCategoriesError, setYmCategoriesError] = useState(null);
    const [ymCategorySearch, setYmCategorySearch] = useState('');

    useEffect(() => {
      setFormData(config || {});
      setTokenStatus(null);
    }, [config]);

    const handleSubmit = async (e) => {
      e.preventDefault();
      setSaving(true);
      try {
        const { field_limits: _fieldLimits, ...credentialConfig } = formData || {};
        if (onSaveForm) await onSaveForm(type, credentialConfig);
        else await onSave(type, credentialConfig);
        // Полный ключ в ответ API не возвращается — только маска. Иначе кажется, что токен «обрезался».
        if (!credentialConfig?.api_key || !isMaskedSecret(credentialConfig.api_key)) {
          // eslint-disable-next-line no-alert
          appNotify(
            'Сохранено. В поле ключа теперь короткая маска (••••…) — так и должно быть: полный токен хранится в базе и в интерфейс не показывается. Проверьте кнопкой «Проверить токен».'
          );
        }

        const blockAutoPromotions =
          type === 'ozon' &&
          (formData.block_ozon_auto_promotions === true ||
            formData.block_ozon_auto_promotions === 'true' ||
            formData.block_ozon_auto_promotions === '1');
        if (blockAutoPromotions) {
          try {
            const result = await pricesApi.enforceOzonBlockAutoPromotions();
            if (result?.ok) {
              appNotify(
                `Настройка сохранена. Удалено из акций (авто): ${result.deactivated ?? 0}, отключено автоучастие: ${result.flagsDisabled ?? 0} товаров.`
              );
            } else {
              appNotify(result?.error || 'Настройка сохранена, но применить запрет авто-акций не удалось.');
            }
          } catch (enforceErr) {
            console.error('enforceOzonBlockAutoPromotions:', enforceErr);
            appNotify(
              enforceErr?.response?.data?.error ||
                enforceErr?.message ||
                'Настройка сохранена, но применить запрет авто-акций не удалось.'
            );
          }
        }
      } finally {
        setSaving(false);
      }
    };

    const handleChange = (field, value) => {
      if (field === 'api_key' && type === 'wildberries') {
        const jwtYmd = extractJwtExpiryYmd(value);
        const curExpiry = String(formData.token_expires_at || '').trim();
        // Автодата только если поле пустое — очищенную дату не перезаписываем.
        if (jwtYmd && !curExpiry) {
          setFormData({ ...formData, api_key: value, token_expires_at: jwtYmd });
          return;
        }
      }
      setFormData({ ...formData, [field]: value });
    };

    const handleCheckToken = async () => {
      setTokenCheckLoading(true);
      try {
        const s = await integrationsApi.getMarketplaceTokenStatus(type);
        setTokenStatus(s);
        const detected = String(s?.detected_expires_at || s?.expires_at || '').slice(0, 10);
        const curExpiry = String(formData.token_expires_at || '').trim();
        if (detected && !curExpiry && /^\d{4}-\d{2}-\d{2}$/.test(detected)) {
          setFormData((prev) => ({ ...prev, token_expires_at: detected }));
        }
      } catch (e) {
        setTokenStatus({ marketplace: type, valid: false, message: e?.message || 'Ошибка проверки токена' });
      } finally {
        setTokenCheckLoading(false);
      }
    };

    const handleLoadTariffs = async () => {
      if (!formData.api_key) {
        appNotify('Сначала укажите API ключ');
        return;
      }
      
      setTariffsLoading(true);
      setCommissionsLoading(true);
      setTariffsError(null);
      setCommissionsError(null);
      setActiveTab('logistics');
      
      try {
        // Загружаем данные последовательно, чтобы не превысить лимит API (1 запрос в минуту)
        // Сначала тарифы
        try {
          const tariffsResponse = await integrationsApi.getWildberriesTariffs();
          setTariffsData(tariffsResponse.data);
        } catch (err) {
          console.error('Ошибка загрузки тарифов:', err);
          const errorMessage = err.response?.status === 429 
            ? 'Превышен лимит запросов к API Wildberries. Попробуйте позже.'
            : (err.message || 'Ошибка загрузки тарифов');
          setTariffsError(errorMessage);
        } finally {
          setTariffsLoading(false);
        }
        
        // Открываем модальное окно сразу после загрузки тарифов
        setIsTariffsModalOpen(true);
        
        // Загружаем комиссии из БД (без задержки, так как данные уже в БД)
        try {
          const commissionsResponse = await integrationsApi.getWildberriesCommissions();
          setCommissionsData(commissionsResponse.data);
        } catch (err) {
          console.error('Ошибка загрузки комиссий:', err);
          setCommissionsError(err.message || 'Ошибка загрузки комиссий');
        } finally {
          setCommissionsLoading(false);
        }
      } catch (err) {
        console.error('Ошибка загрузки данных:', err);
        setTariffsError(err.message || 'Ошибка загрузки данных');
        appNotify(err.message || 'Ошибка загрузки данных');
        setTariffsLoading(false);
        setCommissionsLoading(false);
      }
    };

    const handleLoadOzonCategories = async () => {
      if (!formData.client_id || !formData.api_key) {
        appNotify('Сначала укажите Client ID и API Key');
        return;
      }
      
      setOzonCategoriesLoading(true);
      setOzonCategoriesError(null);
      
      try {
        const categoriesResponse = await integrationsApi.getOzonCategories({ forceRefresh: true });
        const categories = categoriesResponse?.data || [];
        
        if (categories.length === 0) {
          setOzonCategoriesError('Категории не найдены. Возможно, не настроена интеграция Ozon или API не вернул данные.');
          setIsOzonCategoriesModalOpen(true);
        } else {
          setOzonCategoriesData(categories);
          setIsOzonCategoriesModalOpen(true);
        }
      } catch (err) {
        console.error('Ошибка загрузки категорий Ozon:', err);
        console.error('Response data:', err.response?.data);
        console.error('Response status:', err.response?.status);
        
        // Извлекаем понятное сообщение об ошибке
        let errorMessage = 'Ошибка загрузки категорий Ozon';
        
        if (err.response?.data?.error) {
          errorMessage = err.response.data.error;
        } else if (err.response?.data?.message) {
          errorMessage = err.response.data.message;
        } else if (err.response?.data?.details) {
          errorMessage = err.response.data.details;
        } else if (err.message) {
          errorMessage = err.message;
        }
        
        // Если это ошибка 404 от API Ozon, добавляем подсказку
        if (errorMessage.includes('404') || errorMessage.includes('не найден')) {
          errorMessage = 'API Ozon вернул ошибку 404. Проверьте правильность Client ID и API Key в настройках интеграции. Убедитесь, что используете актуальные учетные данные из личного кабинета Ozon Seller.';
        }
        
        setOzonCategoriesError(errorMessage);
        
        // Показываем модальное окно с ошибкой
        setIsOzonCategoriesModalOpen(true);
      } finally {
        setOzonCategoriesLoading(false);
      }
    };

    const handleLoadYmCategories = async () => {
      if (!formData.api_key) {
        appNotify('Сначала укажите API Key');
        return;
      }
      setYmCategoriesLoading(true);
      setYmCategoriesError(null);
      try {
        await integrationsApi.updateYandexCategories();
        const categoriesResponse = await integrationsApi.getYandexCategories({ forceRefresh: true });
        const categories = categoriesResponse?.data || [];
        if (categories.length === 0) {
          setYmCategoriesError('Категории не найдены. Проверьте API Key и настройки интеграции.');
        } else {
          setYmCategoriesData(categories);
          setYmCategoriesError(null);
        }
      } catch (err) {
        setYmCategoriesError(err.response?.data?.error || err.message || 'Ошибка загрузки категорий');
      } finally {
        setYmCategoriesLoading(false);
      }
      setIsYmCategoriesModalOpen(true);
    };

    if (type === 'ozon') {
      return (
        <form onSubmit={handleSubmit} className="integration-form">
          <div className="field">
            <label className="label">Client ID</label>
            <input
              type="text"
              className="input"
              value={formData.client_id || ''}
              onChange={(e) => handleChange('client_id', e.target.value)}
              placeholder="Ваш Client ID"
              required
            />
          </div>
          <SecretKeyInput
            id="ozon-api-key"
            label="API Key"
            value={formData.api_key || ''}
            onChange={(v) => handleChange('api_key', v)}
            placeholder="Ваш API ключ"
            required
          />
          <div className="field">
            <label className="label">Performance Client ID (реклама)</label>
            <input
              type="text"
              className="input"
              value={formData.performance_client_id || ''}
              onChange={(e) => handleChange('performance_client_id', e.target.value)}
              placeholder="Client ID из рекламного кабинета Ozon"
            />
            <div style={{ fontSize: '11px', color: 'var(--muted)', marginTop: '4px' }}>
              Для автозагрузки ДРР в расчёт мин. цены. Отдельные ключи Performance API (не Seller API).
            </div>
          </div>
          <SecretKeyInput
            id="ozon-performance-secret"
            label="Performance Client Secret (реклама)"
            value={formData.performance_client_secret || ''}
            onChange={(v) => handleChange('performance_client_secret', v)}
            placeholder="Client Secret из рекламного кабинета"
          />
          <div className="field">
            <label className="label">ДРР по умолчанию, % (если нет статистики)</label>
            <input
              type="number"
              className="input"
              min="0"
              max="100"
              step="0.1"
              value={formData.ozon_ads_percent ?? ''}
              onChange={(e) => handleChange('ozon_ads_percent', e.target.value)}
              placeholder="например 8"
            />
            <div style={{ fontSize: '11px', color: 'var(--muted)', marginTop: '4px' }}>
              Используется, пока нет данных Performance по SKU. Продвижение бренда подтягивается из API цен / настроек бренда.
            </div>
          </div>
          <div className="field">
            <label className="label">% Эквайринга (необязательно)</label>
            <input
              type="number"
              className="input"
              value={formData.acquiring_percent || ''}
              onChange={(e) => handleChange('acquiring_percent', e.target.value)}
              placeholder="оставьте пустым — из API"
              min="0"
              max="100"
              step="0.01"
            />
            <div style={{ fontSize: '11px', color: 'var(--muted)', marginTop: '4px' }}>
              По умолчанию % считается из ответа Ozon при пересчёте цен. Заполняйте только если нужно принудительно заменить значение API.
            </div>
          </div>
          <div className="field">
            <label className="label">Дата окончания токена (опционально)</label>
            <input
              type="date"
              className="input"
              value={(formData.token_expires_at || '').slice(0, 10)}
              onChange={(e) => handleChange('token_expires_at', e.target.value)}
            />
            <div style={{ fontSize: '11px', color: 'var(--muted)', marginTop: '4px' }}>
              {TOKEN_EXPIRES_HINT}
            </div>
          </div>
          {tokenStatus && (
            <div style={{ marginBottom: '10px', padding: '8px 12px', borderRadius: '8px', fontSize: '12px', background: tokenStatus.valid ? 'rgba(34, 197, 94, 0.1)' : 'rgba(239, 68, 68, 0.1)' }}>
              <strong>{tokenStatus.valid ? 'Токен валиден' : 'Токен не проходит проверку'}</strong>
              <div style={{ marginTop: '4px', color: 'var(--muted)' }}>{tokenStatus.message}</div>
              {Array.isArray(tokenStatus.checks) && tokenStatus.checks.length > 0 && (
                <div style={{ marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  {tokenStatus.checks.map((c, idx) => (
                    <div key={`${c.scope || 'scope'}_${idx}`} style={{ display: 'flex', gap: '8px', alignItems: 'baseline' }}>
                      <span style={{ fontWeight: 600, minWidth: '90px' }}>{String(c.scope)}:</span>
                      <span style={{ color: c.valid ? 'var(--success, #22c55e)' : 'var(--error, #ef4444)' }}>
                        {c.valid ? 'OK' : 'FAIL'}
                      </span>
                      <span style={{ color: 'var(--muted)' }}>{c.message}</span>
                    </div>
                  ))}
                </div>
              )}
              {(() => {
                const expiryHint = tokenExpiryStatusHint(type, tokenStatus);
                return expiryHint ? (
                  <div style={{ marginTop: '4px', color: 'var(--muted)' }}>{expiryHint}</div>
                ) : null;
              })()}
            </div>
          )}
          <FboPackingLimitFields formData={formData} onChange={handleChange} />
          <OzonAutoPromotionsFields formData={formData} onChange={handleChange} />
          <div className="field">
            <label className="label">СПП по умолчанию, %</label>
            <input
              type="number"
              className="input"
              value={formData.spp_percent ?? ''}
              onChange={(e) => handleChange('spp_percent', e.target.value)}
              placeholder="0"
              min="0"
              max="99.99"
              step="0.01"
            />
            <small style={{color: 'var(--muted)', fontSize: '12px', marginTop: '4px', display: 'block'}}>
              Скидка МП для расчёта: цена продажи = мин. цена × (100% − СПП). НДС и налог считаются от цены продажи. Пусто = 0.
            </small>
          </div>
          <div className="form-actions">
            <Button
              type="button"
              variant="secondary"
              onClick={() => onTest(type, 'marketplaces')}
            >
              Проверить подключение
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={handleCheckToken}
              disabled={tokenCheckLoading || !formData.client_id || !formData.api_key}
            >
              {tokenCheckLoading ? 'Проверка…' : 'Проверить токен'}
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={handleLoadOzonCategories}
              disabled={ozonCategoriesLoading || !formData.client_id || !formData.api_key}
            >
              {ozonCategoriesLoading ? 'Загрузка...' : '📁 Категории'}
            </Button>
            <Button type="submit" variant="primary" disabled={saving}>
              {saving ? 'Сохранение...' : 'Сохранить'}
            </Button>
          </div>
          <Modal
            isOpen={isOzonCategoriesModalOpen}
            onClose={() => {
              setIsOzonCategoriesModalOpen(false);
              setOzonCategoriesData(null);
              setOzonCategoriesError(null);
              setOzonCategorySearch('');
            }}
            title="Категории Ozon"
            size="large"
          >
            <div>
              {ozonCategoriesError ? (
                <div style={{color: 'var(--error)', padding: '16px', background: 'var(--accent-50)', borderRadius: '8px', border: '1px solid var(--accent-100)'}}>
                  <div style={{fontWeight: 600, marginBottom: '8px'}}>Ошибка загрузки категорий</div>
                  <div style={{fontSize: '14px'}}>{ozonCategoriesError}</div>
                  {ozonCategoriesError.includes('Client ID') || ozonCategoriesError.includes('API Key') ? (
                    <div style={{marginTop: '12px', fontSize: '13px', color: 'var(--muted)'}}>
                      Пожалуйста, настройте интеграцию Ozon: укажите Client ID и API Key в форме выше и нажмите "Сохранить".
                    </div>
                  ) : null}
                </div>
              ) : ozonCategoriesLoading ? (
                <div style={{padding: '16px', textAlign: 'center'}}>
                  Загрузка данных...
                </div>
              ) : ozonCategoriesData && ozonCategoriesData.length > 0 ? (
                <div>
                  <div style={{marginBottom: '16px', padding: '12px', background: 'var(--bg-secondary)', borderRadius: '8px'}}>
                    <div><strong>Всего категорий:</strong> {ozonCategoriesData.length}</div>
                  </div>
                  {/* Поиск по категории */}
                  <div style={{marginBottom: '16px'}}>
                    <input
                      type="text"
                      placeholder="Поиск по названию категории..."
                      value={ozonCategorySearch}
                      onChange={(e) => setOzonCategorySearch(e.target.value)}
                      style={{
                        width: '100%',
                        padding: '8px 12px',
                        border: '1px solid var(--border)',
                        borderRadius: '4px',
                        fontSize: '14px',
                        background: 'var(--bg)',
                        color: 'var(--text)'
                      }}
                    />
                  </div>
                  
                  {/* Список категорий */}
                  <div style={{maxHeight: '500px', overflowY: 'auto'}}>
                    <table style={{width: '100%', borderCollapse: 'collapse', fontSize: '13px'}}>
                      <thead>
                        <tr style={{background: 'var(--bg-secondary)'}}>
                          <th style={{padding: '8px 6px', textAlign: 'left', borderBottom: '2px solid var(--border)', whiteSpace: 'nowrap'}}>ID</th>
                          <th style={{padding: '8px 6px', textAlign: 'left', borderBottom: '2px solid var(--border)'}}>Название</th>
                          <th style={{padding: '8px 6px', textAlign: 'left', borderBottom: '2px solid var(--border)'}}>Путь</th>
                        </tr>
                      </thead>
                      <tbody>
                        {ozonCategoriesData
                          .filter(cat => {
                            if (!ozonCategorySearch.trim()) return true;
                            const searchLower = ozonCategorySearch.toLowerCase();
                            return (cat.name || '').toLowerCase().includes(searchLower) ||
                                   (cat.path || '').toLowerCase().includes(searchLower);
                          })
                          .map((category, index) => {
                            // Гарантируем уникальный ключ - используем комбинацию id и index
                            const uniqueKey = category.id && category.id !== 'undefined' && category.id !== 'null' 
                              ? `ozon_cat_${category.id}` 
                              : `ozon_cat_index_${index}`;
                            return (
                            <tr key={uniqueKey} style={{borderBottom: '1px solid var(--border)'}}>
                              <td style={{padding: '8px 6px', whiteSpace: 'nowrap', fontFamily: 'monospace', fontSize: '12px', color: 'var(--muted)'}}>
                                {category.id || '—'}
                              </td>
                              <td style={{padding: '8px 6px', whiteSpace: 'nowrap'}}>{category.name || '—'}</td>
                              <td style={{padding: '8px 6px', color: 'var(--muted)', fontSize: '12px'}}>{category.path || '—'}</td>
                            </tr>
                          );
                          })}
                      </tbody>
                    </table>
                    {ozonCategorySearch && ozonCategoriesData.filter(cat => {
                      const searchLower = ozonCategorySearch.toLowerCase();
                      return (cat.name || '').toLowerCase().includes(searchLower) ||
                             (cat.path || '').toLowerCase().includes(searchLower);
                    }).length === 0 && (
                      <div style={{padding: '16px', textAlign: 'center', color: 'var(--muted)'}}>
                        Ничего не найдено
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <div style={{padding: '16px', textAlign: 'center', color: 'var(--muted)'}}>
                  Нет данных о категориях
                </div>
              )}
            </div>
          </Modal>
        </form>
      );
    }

    if (type === 'wildberries') {
      return (
        <form onSubmit={handleSubmit} className="integration-form">
          <SecretKeyInput
            id="wb-api-key"
            label="API Key"
            value={formData.api_key || ''}
            onChange={(v) => handleChange('api_key', v)}
            placeholder="Вставьте полный JWT-токен WB целиком"
            required
          />
          <SecretKeyInput
            id="wb-advert-api-key"
            label="Advert API Key (реклама, опционально)"
            value={formData.advert_api_key || ''}
            onChange={(v) => handleChange('advert_api_key', v)}
            placeholder="Токен с правом «Продвижение»"
            hint="Если пусто — для рекламы используется основной API Key (нужна категория «Продвижение»). После сохранения тоже маскируется."
          />
          <div className="field">
            <label className="label">ДРР по умолчанию, % (если нет статистики)</label>
            <input
              type="number"
              className="input"
              min="0"
              max="100"
              step="0.1"
              value={formData.wb_ads_percent ?? ''}
              onChange={(e) => handleChange('wb_ads_percent', e.target.value)}
              placeholder="например 8"
            />
          </div>
          <div className="field">
            <label className="label">Дата окончания токена (опционально)</label>
            <input
              type="date"
              className="input"
              value={(formData.token_expires_at || '').slice(0, 10)}
              onChange={(e) => handleChange('token_expires_at', e.target.value)}
            />
            <div style={{ fontSize: '11px', color: 'var(--muted)', marginTop: '4px' }}>
              {TOKEN_EXPIRES_HINT}
            </div>
          </div>
          {tokenStatus && (
            <div style={{ marginBottom: '10px', padding: '8px 12px', borderRadius: '8px', fontSize: '12px', background: tokenStatus.valid ? 'rgba(34, 197, 94, 0.1)' : 'rgba(239, 68, 68, 0.1)' }}>
              <strong>{tokenStatus.valid ? 'Токен валиден' : 'Токен не проходит проверку'}</strong>
              <div style={{ marginTop: '4px', color: 'var(--muted)' }}>{tokenStatus.message}</div>
              {Array.isArray(tokenStatus.checks) && tokenStatus.checks.length > 0 && (
                <div style={{ marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  {tokenStatus.checks.map((c, idx) => (
                    <div key={`wb_${c.scope}_${idx}`} style={{ display: 'flex', gap: '8px', alignItems: 'baseline', flexWrap: 'wrap' }}>
                      <span style={{ fontWeight: 600, minWidth: '100px' }}>{String(c.scope)}:</span>
                      <span style={{ color: c.valid ? 'var(--success, #22c55e)' : 'var(--error, #ef4444)' }}>{c.valid ? 'OK' : 'FAIL'}</span>
                      <span style={{ color: 'var(--muted)', wordBreak: 'break-word' }}>{c.message}</span>
                    </div>
                  ))}
                </div>
              )}
              {(() => {
                const expiryHint = tokenExpiryStatusHint(type, tokenStatus);
                return expiryHint ? (
                  <div style={{ marginTop: '4px', color: 'var(--muted)' }}>{expiryHint}</div>
                ) : null;
              })()}
            </div>
          )}
          <div className="field">
            <label className="label">% Эквайринга</label>
            <input
              type="number"
              className="input"
              value={formData.acquiring_percent || ''}
              onChange={(e) => handleChange('acquiring_percent', e.target.value)}
              placeholder="Процент эквайринга для расчета цены продажи"
              min="0"
              max="100"
              step="0.01"
            />
            <small style={{color: 'var(--muted)', fontSize: '12px', marginTop: '4px', display: 'block'}}>
              Процент эквайринга используется для расчета цены продажи товаров на Wildberries (например, 2.5)
            </small>
          </div>
          <div className="field">
            <label className="label">% Услуги Джем</label>
            <input
              type="number"
              className="input"
              value={formData.gem_services_percent || ''}
              onChange={(e) => handleChange('gem_services_percent', e.target.value)}
              placeholder="Процент услуг Джем для расчета цены продажи"
              min="0"
              max="100"
              step="0.01"
            />
            <small style={{color: 'var(--muted)', fontSize: '12px', marginTop: '4px', display: 'block'}}>
              Процент услуг Джем вычисляется от суммы товара и добавляется к расчету минимальной цены (например, 1.5)
            </small>
          </div>
          <div className="field">
            <label className="label">Индекс локализации</label>
            <input
              type="number"
              className="input"
              value={1}
              disabled
              readOnly
            />
            <small style={{color: 'var(--muted)', fontSize: '12px', marginTop: '4px', display: 'block'}}>
              С 16 ноября 2026 у Wildberries индекс равен 1,00 для всех поставок. В мин. цене логистика больше не умножается.
            </small>
          </div>
          <div className="field">
            <label className="label">СПП по умолчанию, %</label>
            <input
              type="number"
              className="input"
              value={formData.spp_percent ?? ''}
              onChange={(e) => handleChange('spp_percent', e.target.value)}
              placeholder="0"
              min="0"
              max="99.99"
              step="0.01"
            />
            <small style={{color: 'var(--muted)', fontSize: '12px', marginTop: '4px', display: 'block'}}>
              Скидка WB (СПП) для расчёта: цена продажи = мин. цена × (100% − СПП). НДС и налог считаются от цены продажи. Пусто = 0.
            </small>
          </div>
          <FboPackingLimitFields formData={formData} onChange={handleChange} />
          <div className="form-actions">
            <Button
              type="button"
              variant="secondary"
              onClick={() => onTest(type, 'marketplaces')}
            >
              Проверить подключение
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={handleCheckToken}
              disabled={tokenCheckLoading || !formData.api_key}
            >
              {tokenCheckLoading ? 'Проверка…' : 'Проверить токен'}
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={handleLoadTariffs}
              disabled={tariffsLoading || !formData.api_key}
            >
              {tariffsLoading ? 'Загрузка...' : 'Тарифы'}
            </Button>
            <Button type="submit" variant="primary" disabled={saving}>
              {saving ? 'Сохранение...' : 'Сохранить'}
            </Button>
          </div>
          <Modal
            isOpen={isTariffsModalOpen}
            onClose={() => {
              setIsTariffsModalOpen(false);
              setTariffsData(null);
              setTariffsError(null);
              setCommissionsData(null);
              setCommissionsError(null);
              setActiveTab('logistics');
            }}
            title="Тарифы Wildberries"
            size="large"
          >
            <div>
              {/* Вкладки */}
              <div style={{display: 'flex', gap: '8px', marginBottom: '16px', borderBottom: '2px solid var(--border)'}}>
                <button
                  type="button"
                  onClick={() => setActiveTab('logistics')}
                  style={{
                    padding: '10px 16px',
                    border: 'none',
                    background: 'transparent',
                    cursor: 'pointer',
                    borderBottom: activeTab === 'logistics' ? '2px solid var(--primary)' : '2px solid transparent',
                    color: activeTab === 'logistics' ? 'var(--primary)' : 'var(--text)',
                    fontWeight: activeTab === 'logistics' ? 600 : 400,
                    transition: 'all 0.2s'
                  }}
                >
                  Логистика
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('commission')}
                  style={{
                    padding: '10px 16px',
                    border: 'none',
                    background: 'transparent',
                    cursor: 'pointer',
                    borderBottom: activeTab === 'commission' ? '2px solid var(--primary)' : '2px solid transparent',
                    color: activeTab === 'commission' ? 'var(--primary)' : 'var(--text)',
                    fontWeight: activeTab === 'commission' ? 600 : 400,
                    transition: 'all 0.2s'
                  }}
                >
                  Комиссия
                </button>
              </div>

              {/* Вкладка Логистика */}
              {activeTab === 'logistics' && (
                <>
                  {tariffsError ? (
                    <div style={{color: 'var(--error)', padding: '16px'}}>
                      Ошибка: {tariffsError}
                    </div>
                  ) : tariffsLoading ? (
                    <div style={{padding: '16px', textAlign: 'center'}}>
                      Загрузка данных...
                    </div>
                  ) : tariffsData?.response?.data ? (
                    <div>
                      <div style={{marginBottom: '16px', padding: '12px', background: 'var(--bg-secondary)', borderRadius: '8px'}}>
                        <div><strong>Дата следующего обновления:</strong> {tariffsData.response.data.dtNextBox || '—'}</div>
                        <div><strong>Действует до:</strong> {tariffsData.response.data.dtTillMax || '—'}</div>
                      </div>
                      {tariffsData.response.data.warehouseList && tariffsData.response.data.warehouseList.length > 0 ? (
                        <div style={{overflowX: 'auto'}}>
                          <table style={{width: '100%', borderCollapse: 'collapse', fontSize: '13px'}}>
                            <thead>
                              <tr style={{background: 'var(--bg-secondary)'}}>
                                <th style={{padding: '8px 6px', textAlign: 'left', borderBottom: '2px solid var(--border)', whiteSpace: 'nowrap'}}>Склад</th>
                                <th style={{padding: '8px 6px', textAlign: 'left', borderBottom: '2px solid var(--border)', whiteSpace: 'nowrap'}}>Регион</th>
                                <th style={{padding: '8px 6px', textAlign: 'left', borderBottom: '2px solid var(--border)', whiteSpace: 'nowrap'}}>FBS 1л, ₽</th>
                                <th style={{padding: '8px 6px', textAlign: 'left', borderBottom: '2px solid var(--border)', whiteSpace: 'nowrap'}}>FBS коэф, %</th>
                                <th style={{padding: '8px 6px', textAlign: 'left', borderBottom: '2px solid var(--border)', whiteSpace: 'nowrap'}}>FBS доп.л, ₽</th>
                                <th style={{padding: '8px 6px', textAlign: 'left', borderBottom: '2px solid var(--border)', whiteSpace: 'nowrap'}}>Лог. 1л, ₽</th>
                                <th style={{padding: '8px 6px', textAlign: 'left', borderBottom: '2px solid var(--border)', whiteSpace: 'nowrap'}}>Лог. коэф, %</th>
                                <th style={{padding: '8px 6px', textAlign: 'left', borderBottom: '2px solid var(--border)', whiteSpace: 'nowrap'}}>Лог. доп.л, ₽</th>
                                <th style={{padding: '8px 6px', textAlign: 'left', borderBottom: '2px solid var(--border)', whiteSpace: 'nowrap'}}>Хран. 1л, ₽</th>
                                <th style={{padding: '8px 6px', textAlign: 'left', borderBottom: '2px solid var(--border)', whiteSpace: 'nowrap'}}>Хран. коэф, %</th>
                                <th style={{padding: '8px 6px', textAlign: 'left', borderBottom: '2px solid var(--border)', whiteSpace: 'nowrap'}}>Хран. доп.л, ₽</th>
                              </tr>
                            </thead>
                            <tbody>
                              {tariffsData.response.data.warehouseList.map((warehouse, index) => (
                                <tr key={index} style={{borderBottom: '1px solid var(--border)'}}>
                                  <td style={{padding: '8px 6px', whiteSpace: 'nowrap'}}>{warehouse.warehouseName || '—'}</td>
                                  <td style={{padding: '8px 6px', whiteSpace: 'nowrap'}}>{warehouse.geoName || '—'}</td>
                                  <td style={{padding: '8px 6px', whiteSpace: 'nowrap'}}>{warehouse.boxDeliveryMarketplaceBase || '—'}</td>
                                  <td style={{padding: '8px 6px', whiteSpace: 'nowrap'}}>{warehouse.boxDeliveryMarketplaceCoefExpr || '—'}</td>
                                  <td style={{padding: '8px 6px', whiteSpace: 'nowrap'}}>{warehouse.boxDeliveryMarketplaceLiter || '—'}</td>
                                  <td style={{padding: '8px 6px', whiteSpace: 'nowrap'}}>{warehouse.boxDeliveryBase || '—'}</td>
                                  <td style={{padding: '8px 6px', whiteSpace: 'nowrap'}}>{warehouse.boxDeliveryCoefExpr || '—'}</td>
                                  <td style={{padding: '8px 6px', whiteSpace: 'nowrap'}}>{warehouse.boxDeliveryLiter || '—'}</td>
                                  <td style={{padding: '8px 6px', whiteSpace: 'nowrap'}}>{warehouse.boxStorageBase || '—'}</td>
                                  <td style={{padding: '8px 6px', whiteSpace: 'nowrap'}}>{warehouse.boxStorageCoefExpr || '—'}</td>
                                  <td style={{padding: '8px 6px', whiteSpace: 'nowrap'}}>{warehouse.boxStorageLiter || '—'}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      ) : (
                        <div style={{padding: '16px', textAlign: 'center', color: 'var(--muted)'}}>
                          Нет данных о тарифах
                        </div>
                      )}
                    </div>
                  ) : (
                    <div style={{padding: '16px', textAlign: 'center', color: 'var(--muted)'}}>
                      Нет данных о тарифах
                    </div>
                  )}
                </>
              )}

              {/* Вкладка Комиссия */}
              {activeTab === 'commission' && (
                <>
                  {commissionsError ? (
                    <div style={{color: 'var(--error)', padding: '16px'}}>
                      Ошибка: {commissionsError}
                      <div style={{marginTop: '12px'}}>
                        <Button
                          type="button"
                          variant="secondary"
                          onClick={async () => {
                            setCommissionsLoading(true);
                            setCommissionsError(null);
                            try {
                              await integrationsApi.updateWildberriesCommissions();
                              const commissionsResponse = await integrationsApi.getWildberriesCommissions();
                              setCommissionsData(commissionsResponse.data);
                            } catch (err) {
                              console.error('Ошибка обновления комиссий:', err);
                              setCommissionsError(err.message || 'Ошибка обновления комиссий');
                            } finally {
                              setCommissionsLoading(false);
                            }
                          }}
                        >
                          Обновить комиссии из API
                        </Button>
                      </div>
                    </div>
                  ) : commissionsLoading ? (
                    <div style={{padding: '16px', textAlign: 'center'}}>
                      Загрузка данных...
                    </div>
                  ) : commissionsData?.report && Array.isArray(commissionsData.report) && commissionsData.report.length > 0 ? (
                    <div>
                      {/* Кнопка обновления и поиск по категории */}
                      <div style={{marginBottom: '16px', display: 'flex', gap: '12px', alignItems: 'center'}}>
                        <input
                          type="text"
                          placeholder="Поиск по названию категории..."
                          value={commissionSearch}
                          onChange={(e) => {
                            setCommissionSearch(e.target.value);
                            // При очистке поиска сворачиваем все категории
                            if (!e.target.value.trim()) {
                              setExpandedParents(new Set());
                            }
                          }}
                          style={{
                            flex: 1,
                            padding: '8px 12px',
                            border: '1px solid var(--border)',
                            borderRadius: '4px',
                            fontSize: '14px',
                            background: 'var(--bg)',
                            color: 'var(--text)'
                          }}
                        />
                        <Button
                          type="button"
                          variant="secondary"
                          disabled={commissionsLoading}
                          onClick={async () => {
                            setCommissionsLoading(true);
                            setCommissionsError(null);
                            try {
                              await integrationsApi.updateWildberriesCommissions();
                              const commissionsResponse = await integrationsApi.getWildberriesCommissions();
                              setCommissionsData(commissionsResponse.data);
                              appNotify('Комиссии успешно обновлены!');
                            } catch (err) {
                              console.error('Ошибка обновления комиссий:', err);
                              setCommissionsError(err.message || 'Ошибка обновления комиссий');
                              appNotify('Ошибка обновления комиссий: ' + (err.message || 'Неизвестная ошибка'));
                            } finally {
                              setCommissionsLoading(false);
                            }
                          }}
                          style={{whiteSpace: 'nowrap'}}
                        >
                          Обновить
                        </Button>
                      </div>
                      
                      {/* Таблица комиссий с группировкой */}
                      <div style={{overflowX: 'auto'}}>
                        {(() => {
                          // Группируем комиссии по родительским категориям
                          const groupedByParent = {};
                          commissionsData.report.forEach(item => {
                            const parentName = item.parentName || 'Без категории';
                            if (!groupedByParent[parentName]) {
                              groupedByParent[parentName] = [];
                            }
                            groupedByParent[parentName].push(item);
                          });
                          
                          // Фильтруем по поисковому запросу
                          const searchLower = commissionSearch.toLowerCase();
                          const filteredGroups = Object.entries(groupedByParent).map(([parentName, items]) => {
                            const filteredItems = items.filter(item => {
                              if (!searchLower) return true;
                              const categoryName = (item.subjectName || '').toLowerCase();
                              const parentNameLower = (item.parentName || '').toLowerCase();
                              return categoryName.includes(searchLower) || parentNameLower.includes(searchLower);
                            });
                            return { parentName, items: filteredItems, allItems: items };
                          }).filter(group => group.items.length > 0);
                          
                          const toggleParent = (parentName) => {
                            setExpandedParents(prev => {
                              const newExpanded = new Set(prev);
                              if (newExpanded.has(parentName)) {
                                newExpanded.delete(parentName);
                              } else {
                                newExpanded.add(parentName);
                              }
                              return newExpanded;
                            });
                          };
                          
                          return (
                            <>
                              {filteredGroups.length === 0 ? (
                                <div style={{padding: '16px', textAlign: 'center', color: 'var(--muted)'}}>
                                  Ничего не найдено
                                </div>
                              ) : (
                                <>
                                  <div style={{marginBottom: '8px', fontSize: '12px', color: 'var(--muted)'}}>
                                    Родительских категорий: {filteredGroups.length} | Всего категорий: {commissionsData.report.length}
                                  </div>
                                  <table style={{width: '100%', borderCollapse: 'collapse', fontSize: '13px'}}>
                                    <thead>
                                      <tr style={{background: 'var(--bg-secondary)'}}>
                                        <th style={{padding: '8px 6px', textAlign: 'left', borderBottom: '2px solid var(--border)', whiteSpace: 'nowrap', width: '30%'}}>Родительская категория</th>
                                        <th style={{padding: '8px 6px', textAlign: 'left', borderBottom: '2px solid var(--border)', whiteSpace: 'nowrap'}}>Бронирование, %</th>
                                        <th style={{padding: '8px 6px', textAlign: 'left', borderBottom: '2px solid var(--border)', whiteSpace: 'nowrap'}}>Маркетплейс (FBS), %</th>
                                        <th style={{padding: '8px 6px', textAlign: 'left', borderBottom: '2px solid var(--border)', whiteSpace: 'nowrap'}}>Самовывоз (C&C), %</th>
                                        <th style={{padding: '8px 6px', textAlign: 'left', borderBottom: '2px solid var(--border)', whiteSpace: 'nowrap'}}>Витрина/Курьер WB (DBS/DBW), %</th>
                                        <th style={{padding: '8px 6px', textAlign: 'left', borderBottom: '2px solid var(--border)', whiteSpace: 'nowrap'}}>Витрина экспресс (EDBS), %</th>
                                        <th style={{padding: '8px 6px', textAlign: 'left', borderBottom: '2px solid var(--border)', whiteSpace: 'nowrap'}}>Склад WB (FBW), %</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {filteredGroups.map((group, groupIndex) => {
                                        const isExpanded = expandedParents.has(group.parentName) || (searchLower && group.items.length > 0);
                                        
                                        return (
                                          <React.Fragment key={groupIndex}>
                                            {/* Родительская категория */}
                                            <tr 
                                              style={{
                                                background: 'var(--bg-secondary)',
                                                cursor: 'pointer',
                                                borderBottom: '2px solid var(--border)'
                                              }}
                                              onClick={() => toggleParent(group.parentName)}
                                            >
                                              <td style={{padding: '8px 6px', fontWeight: 600}}>
                                                <span style={{marginRight: '8px'}}>
                                                  {isExpanded ? '▼' : '▶'}
                                                </span>
                                                {group.parentName} ({group.items.length})
                                              </td>
                                              <td colSpan="6" style={{padding: '8px 6px', color: 'var(--muted)', fontSize: '12px'}}>
                                                Нажмите, чтобы {isExpanded ? 'свернуть' : 'развернуть'}
                                              </td>
                                            </tr>
                                            {/* Дочерние категории */}
                                            {isExpanded && group.items.map((item, itemIndex) => (
                                              <tr key={`${groupIndex}-${itemIndex}`} style={{borderBottom: '1px solid var(--border)'}}>
                                                <td style={{padding: '8px 6px 8px 32px', whiteSpace: 'nowrap', color: 'var(--muted)', fontSize: '12px'}}>
                                                  {item.subjectName || '—'}
                                                </td>
                                                <td style={{padding: '8px 6px', whiteSpace: 'nowrap'}}>{item.kgvpBooking !== undefined && item.kgvpBooking !== null ? `${item.kgvpBooking}%` : '—'}</td>
                                                <td style={{padding: '8px 6px', whiteSpace: 'nowrap'}}>{item.kgvpMarketplace !== undefined && item.kgvpMarketplace !== null ? `${item.kgvpMarketplace}%` : '—'}</td>
                                                <td style={{padding: '8px 6px', whiteSpace: 'nowrap'}}>{item.kgvpPickup !== undefined && item.kgvpPickup !== null ? `${item.kgvpPickup}%` : '—'}</td>
                                                <td style={{padding: '8px 6px', whiteSpace: 'nowrap'}}>{item.kgvpSupplier !== undefined && item.kgvpSupplier !== null ? `${item.kgvpSupplier}%` : '—'}</td>
                                                <td style={{padding: '8px 6px', whiteSpace: 'nowrap'}}>{item.kgvpSupplierExpress !== undefined && item.kgvpSupplierExpress !== null ? `${item.kgvpSupplierExpress}%` : '—'}</td>
                                                <td style={{padding: '8px 6px', whiteSpace: 'nowrap'}}>{item.paidStorageKgvp !== undefined && item.paidStorageKgvp !== null ? `${item.paidStorageKgvp}%` : '—'}</td>
                                              </tr>
                                            ))}
                                          </React.Fragment>
                                        );
                                      })}
                                    </tbody>
                                  </table>
                                </>
                              )}
                            </>
                          );
                        })()}
                      </div>
                    </div>
                  ) : (
                    <div style={{padding: '16px', textAlign: 'center', color: 'var(--muted)'}}>
                      <p style={{marginBottom: '16px'}}>Нет данных о комиссиях</p>
                      <p style={{fontSize: '12px', marginBottom: '16px'}}>
                        Комиссии WB загружаются автоматически каждый день в 1:00 или вручную по кнопке ниже.
                      </p>
                      <Button
                        type="button"
                        variant="primary"
                        disabled={commissionsLoading}
                        onClick={async () => {
                          setCommissionsLoading(true);
                          setCommissionsError(null);
                          try {
                            await integrationsApi.updateWildberriesCommissions();
                            const commissionsResponse = await integrationsApi.getWildberriesCommissions();
                            setCommissionsData(commissionsResponse.data);
                            appNotify('Комиссии успешно загружены!');
                          } catch (err) {
                            console.error('Ошибка загрузки комиссий:', err);
                            setCommissionsError(err.message || 'Ошибка загрузки комиссий');
                            appNotify('Ошибка загрузки комиссий: ' + (err.message || 'Неизвестная ошибка'));
                          } finally {
                            setCommissionsLoading(false);
                          }
                        }}
                      >
                        {commissionsLoading ? 'Загрузка...' : 'Загрузить комиссии из API'}
                      </Button>
                    </div>
                  )}
                </>
              )}
            </div>
          </Modal>
        </form>
      );
    }

    if (type === 'yandex') {
      return (
        <form onSubmit={handleSubmit} className="integration-form">
          <SecretKeyInput
            id="ym-api-key"
            label="Yandex API Key"
            value={formData.api_key || ''}
            onChange={(v) => handleChange('api_key', v)}
            placeholder="Ключ API от Яндекс.Маркета"
            required
          />
          <div className="field">
            <label className="label">Дата окончания токена (опционально)</label>
            <input
              type="date"
              className="input"
              value={(formData.token_expires_at || '').slice(0, 10)}
              onChange={(e) => handleChange('token_expires_at', e.target.value)}
            />
            <div style={{ fontSize: '11px', color: 'var(--muted)', marginTop: '4px' }}>
              {TOKEN_EXPIRES_HINT}
            </div>
          </div>
          {tokenStatus && (
            <div style={{ marginBottom: '10px', padding: '8px 12px', borderRadius: '8px', fontSize: '12px', background: tokenStatus.valid ? 'rgba(34, 197, 94, 0.1)' : 'rgba(239, 68, 68, 0.1)' }}>
              <strong>{tokenStatus.valid ? 'Токен валиден' : 'Токен не проходит проверку'}</strong>
              <div style={{ marginTop: '4px', color: 'var(--muted)' }}>{tokenStatus.message}</div>
              {(() => {
                const expiryHint = tokenExpiryStatusHint(type, tokenStatus);
                return expiryHint ? (
                  <div style={{ marginTop: '4px', color: 'var(--muted)' }}>{expiryHint}</div>
                ) : null;
              })()}
            </div>
          )}
          <div className="field">
            <label className="label">Campaign ID</label>
            <input
              type="text"
              className="input"
              value={formData.campaign_id || ''}
              onChange={(e) => handleChange('campaign_id', e.target.value)}
              placeholder="ID кампании"
              required
            />
          </div>
          <div className="field">
            <label className="label">Business ID (кабинет)</label>
            <input
              type="text"
              className="input"
              value={formData.business_id || ''}
              onChange={(e) => handleChange('business_id', e.target.value)}
              placeholder="Нужен для заказов. Настройки → API в ЛК Маркета"
            />
          </div>
          <SecretKeyInput
            id="ym-ads-token"
            label="Ads Token (реклама, опционально)"
            value={formData.ads_token || ''}
            onChange={(v) => handleChange('ads_token', v)}
            placeholder="Отдельный токен рекламного кабинета"
            hint="Если пусто — для попытки синка рекламы используется основной API Key. После сохранения в поле останется короткая маска."
          />
          <div className="field">
            <label className="label">Ads Campaign IDs (через запятую)</label>
            <input
              type="text"
              className="input"
              value={formData.ads_campaign_ids || ''}
              onChange={(e) => handleChange('ads_campaign_ids', e.target.value)}
              placeholder="Доп. ID кампаний для статистики рекламы"
            />
          </div>
          <div className="field">
            <label className="label">ДРР по умолчанию, % (если нет статистики)</label>
            <input
              type="number"
              className="input"
              min="0"
              max="100"
              step="0.1"
              value={formData.ym_ads_percent ?? ''}
              onChange={(e) => handleChange('ym_ads_percent', e.target.value)}
              placeholder="например 8"
            />
          </div>
          <div className="field">
            <label className="label">Перевод платежа покупателя, %</label>
            <input
              type="number"
              className="input"
              value={formData.payment_transfer_percent ?? ''}
              onChange={(e) => handleChange('payment_transfer_percent', e.target.value)}
              placeholder="например 1.6"
              min="0"
              max="100"
              step="0.1"
            />
            <div style={{ fontSize: '11px', color: 'var(--muted)', marginTop: '4px' }}>
              % за перевод денег продавцу (график выплат в кабинете Маркета: 1,6% / 2,3% / 2,8% / 3,3%).
              Приём платежа 0,12 ₽ берётся из API. Если пусто — в расчёте останется тариф из API (сейчас часто 3,3% за DAILY).
            </div>
          </div>
          <div className="field">
            <label className="label">Скидка за раннюю отгрузку, п.п.</label>
            <input
              type="number"
              className="input"
              value={formData.early_shipment_discount_pp ?? ''}
              onChange={(e) => handleChange('early_shipment_discount_pp', e.target.value)}
              placeholder="например 4 или 7"
              min="0"
              max="50"
              step="1"
            />
            <div style={{ fontSize: '11px', color: 'var(--muted)', marginTop: '4px' }}>
              Снижение ставки размещения в процентных пунктах (не % от комиссии): обычно 4 п.п. (до 36 ч) или 7 п.п. (до 28 ч).
              Пример: ставка 20% − 7 п.п. = 13%. Если пусто — скидка не учитывается.
            </div>
          </div>
          <div className="field">
            <label className="label">СПП по умолчанию, %</label>
            <input
              type="number"
              className="input"
              value={formData.spp_percent ?? ''}
              onChange={(e) => handleChange('spp_percent', e.target.value)}
              placeholder="0"
              min="0"
              max="99.99"
              step="0.01"
            />
            <small style={{color: 'var(--muted)', fontSize: '12px', marginTop: '4px', display: 'block'}}>
              Скидка МП для расчёта: цена продажи = мин. цена × (100% − СПП). НДС и налог считаются от цены продажи. Пусто = 0.
            </small>
          </div>
          <FboPackingLimitFields formData={formData} onChange={handleChange} />
          <div className="form-actions">
            <Button
              type="button"
              variant="secondary"
              onClick={() => onTest(type, 'marketplaces')}
            >
              Проверить подключение
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={handleCheckToken}
              disabled={tokenCheckLoading || !formData.api_key}
            >
              {tokenCheckLoading ? 'Проверка…' : 'Проверить токен'}
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={handleLoadYmCategories}
              disabled={ymCategoriesLoading || !formData.api_key}
            >
              {ymCategoriesLoading ? 'Загрузка...' : '📁 Категории'}
            </Button>
            <Button type="submit" variant="primary" disabled={saving}>
              {saving ? 'Сохранение...' : 'Сохранить'}
            </Button>
          </div>
          <Modal
            isOpen={isYmCategoriesModalOpen}
            onClose={() => {
              setIsYmCategoriesModalOpen(false);
              setYmCategoriesData(null);
              setYmCategoriesError(null);
              setYmCategorySearch('');
            }}
            title="Категории Яндекс.Маркета"
            size="large"
          >
            <div>
              {ymCategoriesError ? (
                <div style={{color: 'var(--error)', padding: '16px', background: 'var(--accent-50)', borderRadius: '8px'}}>
                  {ymCategoriesError}
                </div>
              ) : ymCategoriesLoading ? (
                <div style={{padding: '16px', textAlign: 'center'}}>Загрузка...</div>
              ) : ymCategoriesData && ymCategoriesData.length > 0 ? (
                <div>
                  <div style={{marginBottom: '16px'}}><strong>Всего категорий:</strong> {ymCategoriesData.length}</div>
                  <input
                    type="text"
                    placeholder="Поиск..."
                    value={ymCategorySearch}
                    onChange={(e) => setYmCategorySearch(e.target.value)}
                    style={{width: '100%', padding: '8px 12px', marginBottom: '12px', border: '1px solid var(--border)', borderRadius: '4px'}}
                  />
                  <div style={{maxHeight: '400px', overflowY: 'auto'}}>
                    {ymCategoriesData
                      .filter(c => !ymCategorySearch.trim() || (c.name || '').toLowerCase().includes(ymCategorySearch.toLowerCase()))
                      .slice(0, 200)
                      .map(cat => (
                        <div key={cat.id} style={{padding: '6px 0', borderBottom: '1px solid var(--border)', fontSize: '13px'}}>
                          <span style={{color: 'var(--muted)', marginRight: '8px'}}>{cat.id}</span>
                          {cat.name}
                        </div>
                      ))}
                    {(ymCategoriesData.filter(c => !ymCategorySearch.trim() || (c.name || '').toLowerCase().includes(ymCategorySearch.toLowerCase())).length > 200) && (
                      <div style={{padding: '8px', color: 'var(--muted)', fontSize: '12px'}}>Показаны первые 200 из {ymCategoriesData.length}</div>
                    )}
                  </div>
                </div>
              ) : (
                <div style={{padding: '16px', color: 'var(--muted)'}}>Нет данных. Обновите категории кнопкой выше.</div>
              )}
            </div>
          </Modal>
        </form>
      );
    }

    return null;
  };

  const ozonCabinets = (cabinets || []).filter((c) => c.marketplace_type === 'ozon');
  const wbCabinets = (cabinets || []).filter((c) => c.marketplace_type === 'wildberries');
  const ymCabinets = (cabinets || []).filter((c) => c.marketplace_type === 'yandex');
  const hasWb = wbCabinets.length > 0;

  return (
    <div className="marketplaces-tab">
      <div className="field" style={{ marginBottom: '16px' }}>
        <label className="label">Организация</label>
        <select
          className="input"
          value={selectedOrgId || ''}
          onChange={(e) => onSelectOrg(e.target.value ? String(e.target.value) : null)}
        >
          <option value="">— Выберите организацию —</option>
          {(organizations || []).map((org) => (
            <option key={org.id} value={org.id}>{org.name}</option>
          ))}
        </select>
        <p style={{ fontSize: '12px', color: 'var(--muted)', marginTop: '4px' }}>
          Для Озон и Яндекс.Маркет можно добавить несколько кабинетов, для Wildberries — один на организацию.
        </p>
      </div>

      {!selectedOrgId ? (
        <div className="empty-state" style={{ padding: '28px 16px' }}>
          <p>Выберите организацию</p>
          <p className="empty-state__hint">
            Кабинеты Ozon / WB / Яндекс настраиваются в контексте организации.
          </p>
          <div className="empty-state__actions">
            <Link className="btn btn-sm btn-outline-primary" to="/organizations">
              К организациям
            </Link>
          </div>
        </div>
      ) : cabinetsLoading ? (
        <div style={{ padding: '24px', textAlign: 'center' }}>Загрузка кабинетов...</div>
      ) : (
        <div className="marketplace-layout">
        <div className="marketplace-layout__main">
        <div className="marketplace-content">
            {activeMarketplace === 'ozon' && (
              <div className="cabinets-section">
                {ozonCabinets.length === 0 && addingCabinetType !== 'ozon' ? (
                  <p className="text-muted small mb-2">
                    Подключите кабинет Ozon, чтобы импортировать заказы, остатки и карточки.
                  </p>
                ) : null}
                {ozonCabinets.map((cab) => (
                  <div key={cab.id} className="cabinet-card" style={{ marginBottom: '16px', padding: '16px', border: '1px solid var(--border)', borderRadius: '8px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                      <strong>{cab.name}</strong>
                      <Button type="button" variant="secondary" size="small" onClick={() => onDeleteCabinet && onDeleteCabinet(cab.id)} style={{ color: '#dc2626' }}>Удалить</Button>
                    </div>
                    <MarketplaceForm
                      type="ozon"
                      config={cab.config || {}}
                      onSave={onSaveCabinet ? (type, formData) => onSaveCabinet(cab.id, type, formData) : undefined}
                      onTest={onTest}
                    />
                  </div>
                ))}
                {addingCabinetType === 'ozon' && (
                  <div className="cabinet-card" style={{ marginBottom: '16px', padding: '16px', border: '1px dashed var(--border)', borderRadius: '8px' }}>
                    <strong style={{ marginBottom: '12px', display: 'block' }}>Новый кабинет Ozon</strong>
                    <MarketplaceForm
                      type="ozon"
                      config={{}}
                      onSave={async (type, formData) => {
                        if (onSaveCabinet) await onSaveCabinet(null, type, formData);
                        setAddingCabinetType(null);
                      }}
                      onTest={onTest}
                    />
                    <Button type="button" variant="secondary" onClick={() => setAddingCabinetType(null)} style={{ marginTop: '8px' }}>Отмена</Button>
                  </div>
                )}
                <Button type="button" variant="secondary" onClick={() => setAddingCabinetType('ozon')} disabled={addingCabinetType !== null}>+ Добавить кабинет Ozon</Button>
              </div>
            )}
            {activeMarketplace === 'wildberries' && (
              <div className="cabinets-section">
                {!hasWb && addingCabinetType !== 'wildberries' ? (
                  <p className="text-muted small mb-2">
                    Подключите кабинет Wildberries, чтобы импортировать заказы, остатки и карточки.
                  </p>
                ) : null}
                {wbCabinets.map((cab) => (
                  <div key={cab.id} className="cabinet-card" style={{ marginBottom: '16px', padding: '16px', border: '1px solid var(--border)', borderRadius: '8px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                      <strong>{cab.name}</strong>
                      <Button type="button" variant="secondary" size="small" onClick={() => onDeleteCabinet && onDeleteCabinet(cab.id)} style={{ color: '#dc2626' }}>Удалить</Button>
                    </div>
                    <MarketplaceForm
                      type="wildberries"
                      config={cab.config || {}}
                      onSave={onSaveCabinet ? (type, formData) => onSaveCabinet(cab.id, type, formData) : undefined}
                      onTest={onTest}
                    />
                  </div>
                ))}
                {!hasWb && addingCabinetType === 'wildberries' ? (
                  <div className="cabinet-card" style={{ marginBottom: '16px', padding: '16px', border: '1px dashed var(--border)', borderRadius: '8px' }}>
                    <strong style={{ marginBottom: '12px', display: 'block' }}>Кабинет Wildberries (один на организацию)</strong>
                    <MarketplaceForm
                      type="wildberries"
                      config={{}}
                      onSave={async (type, formData) => {
                        if (onSaveCabinet) await onSaveCabinet(null, type, formData);
                        setAddingCabinetType(null);
                      }}
                      onTest={onTest}
                    />
                    <Button type="button" variant="secondary" onClick={() => setAddingCabinetType(null)} style={{ marginTop: '8px' }}>Отмена</Button>
                  </div>
                ) : !hasWb ? (
                  <Button type="button" variant="secondary" onClick={() => setAddingCabinetType('wildberries')}>+ Добавить кабинет Wildberries</Button>
                ) : null}
              </div>
            )}
            {activeMarketplace === 'yandex' && (
              <div className="cabinets-section">
                {ymCabinets.length === 0 && addingCabinetType !== 'yandex' ? (
                  <p className="text-muted small mb-2">
                    Подключите кабинет Яндекс.Маркет, чтобы импортировать заказы, остатки и карточки.
                  </p>
                ) : null}
                {ymCabinets.map((cab) => (
                  <div key={cab.id} className="cabinet-card" style={{ marginBottom: '16px', padding: '16px', border: '1px solid var(--border)', borderRadius: '8px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                      <strong>{cab.name}</strong>
                      <Button type="button" variant="secondary" size="small" onClick={() => onDeleteCabinet && onDeleteCabinet(cab.id)} style={{ color: '#dc2626' }}>Удалить</Button>
                    </div>
                    <MarketplaceForm
                      type="yandex"
                      config={cab.config || {}}
                      onSave={onSaveCabinet ? (type, formData) => onSaveCabinet(cab.id, type, formData) : undefined}
                      onTest={onTest}
                    />
                  </div>
                ))}
                {addingCabinetType === 'yandex' && (
                  <div className="cabinet-card" style={{ marginBottom: '16px', padding: '16px', border: '1px dashed var(--border)', borderRadius: '8px' }}>
                    <strong style={{ marginBottom: '12px', display: 'block' }}>Новый кабинет Яндекс.Маркет</strong>
                    <MarketplaceForm
                      type="yandex"
                      config={{}}
                      onSave={async (type, formData) => {
                        if (onSaveCabinet) await onSaveCabinet(null, type, formData);
                        setAddingCabinetType(null);
                      }}
                      onTest={onTest}
                    />
                    <Button type="button" variant="secondary" onClick={() => setAddingCabinetType(null)} style={{ marginTop: '8px' }}>Отмена</Button>
                  </div>
                )}
                <Button type="button" variant="secondary" onClick={() => setAddingCabinetType('yandex')} disabled={addingCabinetType !== null} style={{ marginTop: '8px' }}>+ Добавить кабинет Яндекс.Маркет</Button>
              </div>
            )}
        </div>
        </div>
        <MarketplaceFieldLimitsPanel
          marketplaceType={activeMarketplace}
          organizationId={selectedOrgId}
          cabinets={cabinets}
          onSaved={onReloadCabinets}
        />
        </div>
      )}
    </div>
  );
}

// Компонент для вкладки поставщиков
function SuppliersTab({ supplierType = 'mikado', configs, onSave, onTest }) {
  const activeSupplier = supplierType;

  const SupplierForm = ({ type, config, onSave, onTest }) => {
    const [formData, setFormData] = useState(config || {});
    const [saving, setSaving] = useState(false);

    useEffect(() => {
      setFormData(config || {});
    }, [config]);

    const handleSubmit = async (e) => {
      e.preventDefault();
      setSaving(true);
      try {
        await onSave(type, formData);
      } finally {
        setSaving(false);
      }
    };

    const handleChange = (field, value) => {
      setFormData({ ...formData, [field]: value });
    };

    if (type === 'mikado') {
      return (
        <form onSubmit={handleSubmit} className="integration-form">
          <div className="field">
            <label className="label">User ID</label>
            <input
              type="text"
              className="input"
              value={formData.user_id || ''}
              onChange={(e) => handleChange('user_id', e.target.value)}
              placeholder="Ваш User ID"
              required
            />
          </div>
          <div className="field">
            <label className="label">Password</label>
            <input
              type="password"
              className="input"
              value={formData.password || ''}
              onChange={(e) => handleChange('password', e.target.value)}
              placeholder="Ваш пароль"
              required
            />
          </div>
          <div className="form-actions">
            <Button
              type="button"
              variant="secondary"
              onClick={() => onTest(type, 'suppliers')}
            >
              Проверить подключение
            </Button>
            <Button type="submit" variant="primary" disabled={saving}>
              {saving ? 'Сохранение...' : 'Сохранить'}
            </Button>
          </div>
        </form>
      );
    }

    if (type === 'moskvorechie') {
      return (
        <form onSubmit={handleSubmit} className="integration-form">
          <div className="field">
            <label className="label">User ID</label>
            <input
              type="text"
              className="input"
              value={formData.user_id || ''}
              onChange={(e) => handleChange('user_id', e.target.value)}
              placeholder="Логин portal.moskvorechie.ru"
              required
            />
          </div>
          <div className="field">
            <label className="label">Portal API Key</label>
            <input
              type="password"
              className="input"
              value={formData.portalApiKey || formData.password || ''}
              onChange={(e) => {
                const v = e.target.value;
                setFormData({ ...formData, portalApiKey: v, password: v });
              }}
              placeholder="Ключ «Доступ к API Портала» — остатки и цены"
            />
            <small style={{ color: 'var(--muted)', fontSize: '12px', marginTop: '4px', display: 'block' }}>
              portal.api — синхронизация остатков (price_by_nr_firm)
            </small>
          </div>
          <div className="field">
            <label className="label">API Key — Клиентский API (v1)</label>
            <input
              type="password"
              className="input"
              value={formData.apiKey || formData.v1ApiKey || ''}
              onChange={(e) => {
                const v = e.target.value;
                setFormData({ ...formData, apiKey: v, v1ApiKey: v });
              }}
              placeholder="Ключ из «Доступы API» (формат prefix:secret)"
            />
            <small style={{ color: 'var(--muted)', fontSize: '12px', marginTop: '4px', display: 'block' }}>
              api.moskvorechie.ru/v1 — заказы (POST /cart/add, POST /orders). Agreement и Filial подтянутся из GET /profile.
            </small>
          </div>
          <div className="form-actions">
            <Button
              type="button"
              variant="secondary"
              onClick={() => onTest(type, 'suppliers')}
            >
              Проверить подключение
            </Button>
            <Button type="submit" variant="primary" disabled={saving}>
              {saving ? 'Сохранение...' : 'Сохранить'}
            </Button>
          </div>
        </form>
      );
    }

    return null;
  };

  return (
    <div className="suppliers-tab">
      <div className="supplier-content">
        {activeSupplier === 'mikado' && (
          <SupplierForm
            type="mikado"
            config={configs.mikado}
            onSave={onSave}
            onTest={onTest}
          />
        )}
        {activeSupplier === 'moskvorechie' && (
          <SupplierForm
            type="moskvorechie"
            config={configs.moskvorechie}
            onSave={onSave}
            onTest={onTest}
          />
        )}
      </div>
    </div>
  );
}

