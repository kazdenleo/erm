import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../../components/common/Button/Button';
import { edoApi } from '../../services/edo.api';
import { getApiErrorMessage } from '../../utils/apiErrorMessage.js';

const FIELDS = {
  edo_diadoc: [
    { key: 'client_secret', label: 'Client Secret', secret: true, setKey: 'client_secret_set' },
    { key: 'api_client_id', label: 'Client ID', secret: true, setKey: 'api_client_id_set', placeholder: 'kkk_…' },
    { key: 'login', label: 'Логин Диадока (почта)' },
    { key: 'password', label: 'Пароль Диадока', secret: true, setKey: 'password_set' },
    { key: 'box_id', label: 'BoxId (необязательно, подставится при проверке)' },
    { key: 'api_url', label: 'Адрес API', placeholder: 'https://diadoc-api.kontur.ru' },
  ],
  edo_sbis: [
    { key: 'login', label: 'Логин' },
    { key: 'password', label: 'Пароль', secret: true, setKey: 'password_set' },
    { key: 'app_client_id', label: 'Идентификатор приложения (если просит кабинет)', secret: true, setKey: 'app_client_id_set' },
    { key: 'api_url', label: 'Адрес API', placeholder: 'https://online.sbis.ru' },
  ],
  edo_taxcom: [
    { key: 'integrator_id', label: 'Идентификатор интегратора', secret: true, setKey: 'integrator_id_set' },
    { key: 'login', label: 'Логин кабинета' },
    { key: 'password', label: 'Пароль', secret: true, setKey: 'password_set' },
    { key: 'api_url', label: 'Адрес API', placeholder: 'https://api-invoice.taxcom.ru' },
  ],
  edo_astral: [
    { key: 'api_url', label: 'Адрес API из кабинета', placeholder: 'https://api.astral.ru' },
    { key: 'api_key', label: 'API-ключ (вместо логина)', secret: true, setKey: 'api_key_set' },
    { key: 'login', label: 'Логин' },
    { key: 'password', label: 'Пароль', secret: true, setKey: 'password_set' },
  ],
};

const HINTS = {
  edo_diadoc: 'Диадок принимает Client Secret, не Client ID (kkk_…). Вставьте секрет из кабинета Контура. Если окно уже закрыли, откройте ту же интеграцию и перевыпустите Client Secret. Логин и пароль — почта и пароль входа в Диадок без сертификата.',
  edo_sbis: 'Логин и пароль online.sbis.ru. Если кабинет требует приложение — укажите его идентификатор.',
  edo_taxcom: 'Идентификатор интегратора и логин кабинета. Кабинет только по сертификату покажет ошибку проверки.',
  edo_astral: 'Адрес API из кабинета Астрал.ЭДО и ключ либо логин с паролем.',
};

function emptyForm(code) {
  return Object.fromEntries((FIELDS[code] || []).map((field) => [field.key, '']));
}

export function EdoOperatorTab({
  operatorCode,
  name,
  organizations = [],
  selectedOrgId,
  onSelectOrg,
  onConfigChange,
}) {
  const [form, setForm] = useState(() => emptyForm(operatorCode));
  const [active, setActive] = useState(true);
  const [meta, setMeta] = useState(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  const load = useCallback(async () => {
    if (!selectedOrgId) {
      setMeta(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const data = await edoApi.getConnection(operatorCode);
      setMeta(data);
      setActive(data?.is_active !== false);
      setForm({
        ...emptyForm(operatorCode),
        login: data?.login || '',
        api_url: data?.api_url || '',
        box_id: data?.box_id || '',
      });
    } catch (err) {
      setError(getApiErrorMessage(err, 'Не удалось загрузить подключение'));
    } finally {
      setLoading(false);
    }
  }, [operatorCode, selectedOrgId]);

  useEffect(() => {
    setForm(emptyForm(operatorCode));
    setNotice(null);
    load();
  }, [load, operatorCode]);

  const setField = (key, value) => setForm((prev) => ({ ...prev, [key]: value }));

  const payload = () => {
    const body = { is_active: active };
    for (const field of FIELDS[operatorCode] || []) {
      const value = String(form[field.key] || '').trim();
      if (!value) continue;
      body[field.key] = value;
    }
    return body;
  };

  const handleSave = async (e) => {
    e.preventDefault();
    if (!selectedOrgId) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const data = await edoApi.saveConnection(operatorCode, payload());
      setMeta(data);
      setNotice('Настройки сохранены');
      if (onConfigChange) onConfigChange();
    } catch (err) {
      setError(getApiErrorMessage(err, 'Не удалось сохранить'));
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    if (!selectedOrgId) return;
    setTesting(true);
    setError(null);
    setNotice(null);
    try {
      await edoApi.saveConnection(operatorCode, payload());
      const data = await edoApi.testConnection(operatorCode);
      setNotice(data?.message || 'Подключение установлено');
      await load();
      if (onConfigChange) onConfigChange();
    } catch (err) {
      setError(getApiErrorMessage(err, 'Проверка не прошла'));
    } finally {
      setTesting(false);
    }
  };

  const handleSync = async () => {
    if (!selectedOrgId) return;
    setSyncing(true);
    setError(null);
    setNotice(null);
    try {
      await edoApi.saveConnection(operatorCode, payload());
      const data = await edoApi.sync(operatorCode);
      const row = (data?.results || []).find((item) => operatorCode.endsWith(item.operator)) || data?.results?.[0];
      if (row?.error) setError(row.error);
      else setNotice(`Забрано новых документов: ${row?.inserted ?? 0}`);
      await load();
    } catch (err) {
      setError(getApiErrorMessage(err, 'Не удалось забрать документы'));
    } finally {
      setSyncing(false);
    }
  };

  const fields = FIELDS[operatorCode] || [];

  return (
    <form onSubmit={handleSave} className="edo-operator">
      <p className="text-muted">{HINTS[operatorCode]}</p>
      <div className="row g-3">
        <div className="col-md-6">
          <label className="form-label">Организация</label>
          <select
            className="form-select form-select-sm"
            value={selectedOrgId || ''}
            onChange={(e) => onSelectOrg(e.target.value ? String(e.target.value) : null)}
          >
            <option value="">— Выберите организацию —</option>
            {(organizations || []).map((org) => (
              <option key={org.id} value={org.id}>
                {org.name}{org.inn ? ` · ${org.inn}` : ''}
              </option>
            ))}
          </select>
        </div>
        <div className="col-md-6 d-flex align-items-end">
          <label className="form-check">
            <input
              type="checkbox"
              className="form-check-input"
              checked={active}
              onChange={(e) => setActive(e.target.checked)}
            />
            <span className="form-check-label">Забирать входящие каждые 10 минут</span>
          </label>
        </div>
        {fields.map((field) => (
          <div className="col-md-6" key={field.key}>
            <label className="form-label" htmlFor={`${operatorCode}-${field.key}`}>{field.label}</label>
            <input
              id={`${operatorCode}-${field.key}`}
              type={field.secret ? 'password' : 'text'}
              className="form-control form-control-sm"
              autoComplete="off"
              placeholder={field.secret && meta?.[field.setKey] ? 'Сохранено, введите новое чтобы заменить' : (field.placeholder || '')}
              value={form[field.key] || ''}
              onChange={(e) => setField(field.key, e.target.value)}
            />
          </div>
        ))}
      </div>

      {meta?.last_sync_at && (
        <p className="text-muted mt-3 mb-1">
          Последний обмен: {new Date(meta.last_sync_at).toLocaleString('ru-RU')}
          {meta.last_error ? ` · ${meta.last_error}` : ''}
        </p>
      )}
      {meta?.last_test_message && !notice && (
        <p className="text-muted mb-1">Проверка: {meta.last_test_message}</p>
      )}
      {error && <div className="error mt-3">{error}</div>}
      {notice && <div className="text-success mt-3">{notice}</div>}

      <div className="d-flex flex-wrap gap-2 mt-3">
        <Button type="submit" disabled={!selectedOrgId || saving || loading}>
          {saving ? 'Сохранение...' : 'Сохранить'}
        </Button>
        <Button type="button" variant="secondary" disabled={!selectedOrgId || testing} onClick={handleTest}>
          {testing ? 'Проверка...' : 'Проверить'}
        </Button>
        <Button type="button" variant="secondary" disabled={!selectedOrgId || syncing} onClick={handleSync}>
          {syncing ? 'Загрузка...' : 'Забрать документы'}
        </Button>
        <Link to="/stock-levels/edo" className="btn btn-secondary">
          Входящие {name}
        </Link>
      </div>
    </form>
  );
}
