import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '../common/Button/Button';
import { Modal } from '../common/Modal/Modal';
import { aiApi } from '../../services/ai.api';
import { getApiErrorMessage } from '../../utils/apiErrorMessage.js';
import { useAiEnabled } from '../../hooks/useAiEnabled.js';
import { instructionAllowsOverwrite, MAX_BULK_AI_CARDS } from '../../utils/aiProductCardFields.js';
import {
  buildAiContextFieldDefs,
  buildAiOutputFieldDefs,
  pickContextByKeys,
  stringifyAiContextValue,
} from '../../utils/aiContextAttributes.js';
import { AiContextFieldsSelect } from './AiContextFieldsSelect.jsx';
import './ProductDescriptionAiChat.css';
import './ProductAiEditor.css';

const DEFAULT_OUTPUT_KEYS = ['name', 'description'];
const DEFAULT_CONTEXT_KEYS = ['name', 'sku', 'brand', 'description', 'category_name'];

function newTemplateId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return `t_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function ProductAiEditor({
  productId = null,
  getDraft,
  onApply,
  bulkItems = [],
  bulkScope = 'page',
  resolveBulkItems = null,
  onApplyBulk,
  attributes = [],
}) {
  const { enabled: aiReady, loading: configLoading } = useAiEnabled();
  const isBulk = typeof onApplyBulk === 'function';
  const [open, setOpen] = useState(false);
  const [templates, setTemplates] = useState([]);
  const [templateId, setTemplateId] = useState('');
  const [templateName, setTemplateName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [outputKeys, setOutputKeys] = useState(() => [...DEFAULT_OUTPUT_KEYS]);
  const [contextKeys, setContextKeys] = useState(() => [...DEFAULT_CONTEXT_KEYS]);
  const [fillEmptyOnly, setFillEmptyOnly] = useState(true);
  const [savingTpl, setSavingTpl] = useState(false);
  const [tplMessage, setTplMessage] = useState('');
  const [statusText, setStatusText] = useState('');
  const [sending, setSending] = useState(false);
  const [progressText, setProgressText] = useState('');
  const [error, setError] = useState(null);
  const [lastResult, setLastResult] = useState(null);
  const [skipIds, setSkipIds] = useState(() => new Set());

  const contextDefs = useMemo(() => buildAiContextFieldDefs(attributes), [attributes]);
  const outputDefs = useMemo(() => buildAiOutputFieldDefs(attributes), [attributes]);

  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    aiApi
      .getEditorTemplates()
      .then((data) => {
        if (cancelled) return;
        setTemplates(Array.isArray(data) ? data : []);
      })
      .catch(() => {
        if (!cancelled) setTemplates([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const applyTemplate = (tpl) => {
    if (!tpl) {
      setTemplateId('');
      setTemplateName('');
      setPrompt('');
      setOutputKeys([...DEFAULT_OUTPUT_KEYS]);
      setContextKeys([...DEFAULT_CONTEXT_KEYS]);
      setFillEmptyOnly(true);
      return;
    }
    setTemplateId(tpl.id);
    setTemplateName(tpl.name || '');
    setPrompt(tpl.prompt || '');
    setOutputKeys(tpl.outputKeys?.length ? [...tpl.outputKeys] : [...DEFAULT_OUTPUT_KEYS]);
    setContextKeys(tpl.contextKeys?.length ? [...tpl.contextKeys] : [...DEFAULT_CONTEXT_KEYS]);
    setFillEmptyOnly(tpl.fillEmptyOnly !== false);
  };

  const persistTemplates = async (nextList, okText) => {
    setSavingTpl(true);
    setTplMessage('');
    try {
      const saved = await aiApi.saveEditorTemplates(nextList);
      const list = Array.isArray(saved) ? saved : nextList;
      setTemplates(list);
      setTplMessage(okText);
      return list;
    } catch (err) {
      setTplMessage(getApiErrorMessage(err, 'Не удалось сохранить шаблоны'));
      return null;
    } finally {
      setSavingTpl(false);
    }
  };

  const saveCurrentTemplate = async () => {
    const name = String(templateName || '').trim() || 'Шаблон';
    const payload = {
      id: templateId || newTemplateId(),
      name,
      prompt,
      outputKeys,
      contextKeys,
      fillEmptyOnly,
    };
    const exists = templates.some((t) => t.id === payload.id);
    const next = exists
      ? templates.map((t) => (t.id === payload.id ? payload : t))
      : [...templates, payload];
    const list = await persistTemplates(next, exists ? 'Шаблон обновлён' : 'Шаблон сохранён');
    if (list) {
      setTemplateId(payload.id);
      setTemplateName(payload.name);
    }
  };

  const deleteCurrentTemplate = async () => {
    if (!templateId) return;
    const next = templates.filter((t) => t.id !== templateId);
    const list = await persistTemplates(next, 'Шаблон удалён');
    if (list) applyTemplate(null);
  };

  const selectedOutputs = outputDefs.filter((f) => outputKeys.includes(f.key));

  const send = async () => {
    const instruction = String(prompt || '').trim();
    if (!instruction || sending || !aiReady) return;
    if (!selectedOutputs.length) {
      setError('Выберите хотя бы одно поле для заполнения.');
      return;
    }
    const fillEmpty = fillEmptyOnly && !instructionAllowsOverwrite(instruction);
    setSending(true);
    setError(null);
    setStatusText('');
    setLastResult(null);
    try {
      const buildContext = (draft) => {
        const src = draft && typeof draft === 'object' ? draft : {};
        const keys = [
          ...new Set([
            ...(contextKeys || []),
            ...selectedOutputs.map((f) => f.key),
          ]),
        ];
        // И подпись (для модели), и машинный ключ (для сервера / подстановки с карточки)
        const context = pickContextByKeys(src, keys, contextDefs);
        for (const key of keys) {
          const def =
            contextDefs.find((d) => d.key === key) ||
            selectedOutputs.find((d) => d.key === key);
          const label = def?.label || key;
          const val = stringifyAiContextValue(src[key]);
          context[key] = val;
          if (label && context[label] == null) context[label] = val;
          else if (label && !String(context[label] || '').trim() && val) {
            context[label] = val;
          }
        }
        return context;
      };
      if (isBulk) {
        let items = bulkItems.filter((it) => it?.productId);
        if (typeof resolveBulkItems === 'function') {
          const resolved = await resolveBulkItems();
          if (Array.isArray(resolved)) items = resolved.filter((it) => it?.productId);
        }
        if (!items.length) throw new Error('Нет сохранённых товаров для генерации');
        const allItems = [];
        for (let i = 0; i < items.length; i += MAX_BULK_AI_CARDS) {
          setProgressText(
            `Карточка ${Math.min(i + MAX_BULK_AI_CARDS, items.length)} из ${items.length}…`
          );
          const chunk = items.slice(i, i + MAX_BULK_AI_CARDS).map((it) => ({
            productId: it.productId,
            sku: it.sku || '',
            context: buildContext(it.draft || it.context),
          }));
          const data = await aiApi.proposeAttributeEditorBulk({
            items: chunk,
            instruction,
            outputFields: selectedOutputs,
            fillEmptyOnly: fillEmpty,
          });
          allItems.push(...(data?.items || []));
        }
        const changed = allItems.filter((it) => it?.changes?.length);
        const fillBlocked = fillEmpty || allItems.some((it) => it?.fillEmptyOnlyApplied);
        const reply = changed.length
          ? `Готово: изменения по ${changed.length} из ${items.length} товаров. Ниже превью — снимите галочку, если товар не подставлять.`
          : fillBlocked
            ? 'Изменения не приняты: выбранные поля уже заполнены, а включено «Только пустые». Снимите галочку или явно попросите переписать/удалить/заменить.'
            : 'Модель не предложила изменений. Уточните промпт или проверьте «Учитывать при генерации».';
        setSkipIds(new Set());
        setLastResult({ bulk: true, items: allItems, total: items.length });
        setStatusText(reply);
      } else {
        const ctx = typeof getDraft === 'function' ? getDraft() : {};
        const data = await aiApi.proposeAttributeEditor({
          productId,
          instruction,
          context: buildContext(ctx),
          outputFields: selectedOutputs,
          fillEmptyOnly: fillEmpty,
        });
        const warn = Array.isArray(data?.warnings) && data.warnings.length
          ? `\n${data.warnings.join('\n')}`
          : '';
        const ctxPrev =
          data?.contextPreview && typeof data.contextPreview === 'object'
            ? `\nВ запрос: ${Object.entries(data.contextPreview)
                .map(([k, v]) => `${k}=${v}`)
                .join('; ')}`
            : '';
        const reply = data?.changes?.length
          ? `${data.comment || 'Готово. Проверьте результат ниже и нажмите «Подставить».'}${warn}${ctxPrev}`
          : data?.fillEmptyOnlyApplied || fillEmpty
            ? `Изменения не приняты: выбранные поля уже заполнены, а включено «Только пустые». Снимите галочку или явно попросите переписать/удалить/заменить.${warn}${ctxPrev}`
            : `Модель не предложила изменений. Уточните промпт или проверьте «Учитывать при генерации».${warn}${ctxPrev}`;
        setLastResult({ bulk: false, data });
        setStatusText(reply);
      }
    } catch (err) {
      setError(getApiErrorMessage(err, 'Не удалось получить ответ GigaChat'));
    } finally {
      setSending(false);
      setProgressText('');
    }
  };

  const clearResult = () => {
    setLastResult(null);
    setStatusText('');
    setError(null);
    setSkipIds(new Set());
    setProgressText('');
  };

  const applyLast = () => {
    if (!lastResult) return;
    if (lastResult.bulk) {
      const items = (lastResult.items || []).filter(
        (it) => it?.changes?.length && !skipIds.has(String(it.productId))
      );
      if (items.length) onApplyBulk?.(items);
    } else if (lastResult.data?.proposed && Object.keys(lastResult.data.proposed).length) {
      onApply?.(lastResult.data.proposed);
    }
    // После подстановки ответ ИИ в окне больше не нужен
    clearResult();
  };

  const bulkChangedItems = lastResult?.bulk
    ? (lastResult.items || []).filter((it) => it?.changes?.length)
    : [];
  const singleChanges = !lastResult?.bulk && lastResult?.data?.changes?.length
    ? lastResult.data.changes
    : [];
  const bulkApplyCount = bulkChangedItems.filter((it) => !skipIds.has(String(it.productId))).length;

  const canApply = lastResult?.bulk
    ? bulkApplyCount > 0
    : !!(lastResult?.data?.changes?.length);

  const toggleSkip = (pid) => {
    const id = String(pid);
    setSkipIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  if (configLoading || !aiReady) return null;
  if (typeof document === 'undefined') return null;

  return createPortal(
    <>
      {open ? null : (
        <button type="button" className="product-ai-fab" onClick={() => setOpen(true)} title="ИИ-редактор">
          ИИ
        </button>
      )}
      <Modal isOpen={open} onClose={() => setOpen(false)} title="ИИ-редактор" size="large" scrollable>
        <div className="product-ai-editor">
          <div className="product-ai-editor__templates">
            <label className="product-ai-editor__field">
              <span>Шаблон</span>
              <select
                className="form-select form-select-sm"
                value={templateId}
                onChange={(e) => {
                  const id = e.target.value;
                  applyTemplate(templates.find((t) => t.id === id) || null);
                }}
              >
                <option value="">Без шаблона — настроить сейчас</option>
                {templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="product-ai-editor__field product-ai-editor__field--grow">
              <span>Название шаблона</span>
              <input
                className="form-control form-control-sm"
                value={templateName}
                onChange={(e) => setTemplateName(e.target.value)}
                placeholder="Например: Продающие названия"
                maxLength={80}
              />
            </label>
            <div className="product-ai-editor__tpl-actions">
              <Button type="button" variant="secondary" size="small" onClick={saveCurrentTemplate} disabled={savingTpl}>
                {savingTpl ? 'Сохранение…' : templateId ? 'Сохранить шаблон' : 'Создать шаблон'}
              </Button>
              {templateId ? (
                <Button type="button" variant="secondary" size="small" onClick={deleteCurrentTemplate} disabled={savingTpl}>
                  Удалить
                </Button>
              ) : null}
            </div>
            {tplMessage ? <span className="product-ai-editor__meta">{tplMessage}</span> : null}
          </div>

          {isBulk ? (
            <p className="product-ai-editor__meta mb-0">
              {bulkItems.length
                ? bulkScope === 'selected'
                  ? `По выделенным: ${bulkItems.length}. У каждого товара модель читает его карточку и меняет выбранные поля.`
                  : `Галочек нет — для всех отфильтрованных (сейчас в таблице ${bulkItems.length}; при генерации подгрузим остальные страницы фильтра). У каждого читается своя карточка.`
                : 'Нет сохранённых товаров. Выберите категорию или отметьте строки.'}
            </p>
          ) : null}

          <div className="product-ai-editor__section">
            <p className="product-ai-editor__label">Заполнить поля</p>
            <AiContextFieldsSelect
              options={outputDefs}
              value={outputKeys}
              onChange={setOutputKeys}
              disabled={sending}
              placeholder="Выберите поля для генерации"
            />
          </div>
          <div className="product-ai-editor__section">
            <p className="product-ai-editor__label">Учитывать при генерации</p>
            <AiContextFieldsSelect
              options={contextDefs}
              value={contextKeys}
              onChange={setContextKeys}
              disabled={sending}
              placeholder="Выберите поля-источники"
            />
          </div>
          <label className="product-desc-ai-chat__check">
            <input
              type="checkbox"
              checked={fillEmptyOnly}
              onChange={(e) => setFillEmptyOnly(e.target.checked)}
              disabled={sending}
            />
            Только пустые — не переписывать уже заполненное
          </label>
          {fillEmptyOnly ? (
            <p className="product-ai-editor__hint">
              Чтобы менять уже заполненные поля (OEM, описание и т.п.), снимите галочку
              или напишите «перепиши / удали / замени…».
            </p>
          ) : null}

          <div className="product-ai-editor__section">
            <p className="product-ai-editor__label">Промпт</p>
            <textarea
              className="product-desc-ai-chat__input"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Как заполнить выбранные поля…"
              disabled={sending}
              rows={4}
            />
          </div>

          <div className="product-desc-ai-chat__actions">
            <Button
              type="button"
              variant="primary"
              size="small"
              disabled={sending || !prompt.trim()}
              onClick={() => send()}
            >
              {sending ? progressText || 'Генерация…' : 'Сгенерировать'}
            </Button>
            {canApply ? (
              <Button type="button" variant="secondary" size="small" onClick={applyLast} disabled={sending}>
                {lastResult?.bulk
                  ? `Подставить в таблицу (${bulkApplyCount})`
                  : 'Подставить результат'}
              </Button>
            ) : null}
            {lastResult || statusText || error ? (
              <Button type="button" variant="secondary" size="small" onClick={clearResult} disabled={sending}>
                Очистить результат
              </Button>
            ) : null}
          </div>

          {error ? <div className="product-desc-ai-chat__error">{error}</div> : null}
          {statusText && !error ? (
            <p className={`product-ai-editor__status${canApply ? ' is-ok' : ''}`}>{statusText}</p>
          ) : null}

          {singleChanges.length ? (
            <div className="product-ai-editor__results">
              <p className="product-ai-editor__label">Результат</p>
              <div className="product-ai-editor__results-list">
                {singleChanges.map((c) => (
                  <div key={c.field} className="product-ai-editor__result-field">
                    <span>{c.label || c.field}</span>
                    <pre>{String(c.to || '')}</pre>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {bulkChangedItems.length ? (
            <div className="product-ai-editor__results">
              <p className="product-ai-editor__label">
                Результат по товарам ({bulkApplyCount} к подстановке
                {lastResult?.total ? ` из ${lastResult.total}` : ''})
              </p>
              <div className="product-ai-editor__results-list">
                {bulkChangedItems.map((it) => {
                  const id = String(it.productId);
                  const skipped = skipIds.has(id);
                  return (
                    <article
                      key={id}
                      className={`product-ai-editor__result${skipped ? ' is-skipped' : ''}`}
                    >
                      <label className="product-ai-editor__result-head">
                        <input
                          type="checkbox"
                          checked={!skipped}
                          onChange={() => toggleSkip(it.productId)}
                        />
                        <strong>{it.sku || `Товар #${it.productId}`}</strong>
                      </label>
                      {(it.changes || []).map((c) => (
                        <div key={c.field} className="product-ai-editor__result-field">
                          <span>{c.label || c.field}</span>
                          <pre>{String(c.to || '')}</pre>
                        </div>
                      ))}
                    </article>
                  );
                })}
              </div>
            </div>
          ) : null}

          <p className="product-desc-ai-chat__apply-hint">
            {isBulk
              ? 'Превью по каждому товару — в списке выше. «Подставить» пишет в ячейки таблицы. В MySell и на МП — только после «Сохранить».'
              : 'В MySell и на МП ничего не уходит, пока не нажмёте «Сохранить» в карточке или таблице.'}
          </p>
        </div>
      </Modal>
    </>,
    document.body
  );
}

export default ProductAiEditor;
