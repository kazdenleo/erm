/**
 * Выбор, какие новости МП показывать пользователю.
 */

import React from 'react';
import { Button } from '../../components/common/Button/Button';
import {
  MARKETPLACE_NEWS_SOURCE_OPTIONS,
  parseMarketplaceNewsSettings,
} from '../../utils/marketplaceNewsSettings.js';

export function MarketplaceNewsSettingsForm({
  value,
  onChange,
  onSave,
  saving = false,
  savedMessage = '',
  error = '',
}) {
  const settings = parseMarketplaceNewsSettings(value);

  const setEnabled = (enabled) => {
    onChange({ ...settings, enabled });
  };

  const setSource = (key, on) => {
    onChange({
      ...settings,
      sources: { ...settings.sources, [key]: on },
    });
  };

  return (
    <div className="marketplace-news-settings">
      {error ? <p className="text-danger" style={{ marginBottom: 12 }}>{error}</p> : null}
      {savedMessage ? <p className="text-success small" style={{ marginBottom: 12 }}>{savedMessage}</p> : null}

      <label className="settings-account-toggle" style={{ marginBottom: 14 }}>
        <input
          type="checkbox"
          checked={settings.enabled !== false}
          onChange={(e) => setEnabled(e.target.checked)}
        />
        <span>
          <strong>Показывать новости маркетплейсов</strong>
          <span className="text-muted small" style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}>
            Тарифы, условия работы, логистика и важные изменения на МП.
          </span>
        </span>
      </label>

      <div style={{ marginBottom: 8, opacity: settings.enabled === false ? 0.55 : 1 }}>
        <div style={{ marginBottom: 8, fontWeight: 600 }}>От каких маркетплейсов</div>
        {MARKETPLACE_NEWS_SOURCE_OPTIONS.map((opt) => (
          <label
            key={opt.key}
            className="settings-account-toggle"
            style={{ marginBottom: 8, display: 'flex' }}
          >
            <input
              type="checkbox"
              checked={settings.sources?.[opt.key] !== false}
              disabled={settings.enabled === false}
              onChange={(e) => setSource(opt.key, e.target.checked)}
            />
            <span>{opt.label}</span>
          </label>
        ))}
      </div>

      {onSave ? (
        <div style={{ marginTop: 12 }}>
          <Button type="button" variant="primary" onClick={onSave} disabled={saving}>
            {saving ? 'Сохранение…' : 'Сохранить'}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
