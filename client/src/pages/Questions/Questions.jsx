/**
 * Вопросы покупателей с маркетплейсов (Ozon, Wildberries, Яндекс Маркет)
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '../../components/common/Button/Button';
import { Modal } from '../../components/common/Modal/Modal';
import { questionsApi } from '../../services/questions.api';
import { MARKETPLACE_TABLE_BADGES } from '../../constants/marketplaceUi';
import { normalizeMarketplaceForUI } from '../../utils/orderListGroupKey';
import {
  formatProductTheme,
  getQuestionArticle,
  extractBuyerName,
  formatProductArticleWithName,
  formatQuestionProductForReply,
  questionModalProductLine,
  questionNeedsReply,
} from './questionsDisplay';
import { applyQuestionTemplate } from './questionTemplateText';
import { QuestionTemplatesModal } from './QuestionTemplatesModal';
import { QuestionTextInsertToolbar } from './QuestionTextInsertToolbar';
import { questionAnswerTemplatesApi } from '../../services/questionAnswerTemplates.api';
import { getApiErrorMessage } from '../../utils/apiErrorMessage';
import { useAuth } from '../../context/AuthContext.jsx';
import { useOrganizations } from '../../hooks/useOrganizations';
import './Questions.css';
import { PageHeading } from '../../components/layout/PageHeading/PageHeading.jsx';

function bumpQuestionsStats() {
  window.dispatchEvent(new Event('questions-stats-refresh'));
}

function formatDt(iso) {
  if (iso == null || iso === '') return '—';
  try {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
  } catch {
    return '—';
  }
}

function questionBuyerLabel(q) {
  return extractBuyerName(q);
}

function QuestionThreadModalTitle({ q }) {
  if (!q) return 'Переписка';
  const mpNorm = normalizeMarketplaceForUI(q.marketplace);
  const mpMeta = MARKETPLACE_TABLE_BADGES.find((m) => m.code === mpNorm);
  const productLine = questionModalProductLine(q);
  return (
    <span className="questions-modal-title">
      {mpMeta?.badgeClass && mpMeta.shortLabel ? (
        <span
          className={`mp-badge questions-modal-title__mp ${mpMeta.badgeClass}`}
          title={mpMeta.name}
          aria-label={mpMeta.name}
        >
          {mpMeta.shortLabel}
        </span>
      ) : null}
      <span className="questions-modal-title__text">{productLine}</span>
    </span>
  );
}

const AUTO_SYNC_MS = 10 * 60 * 1000;

/** @typedef {'date' | 'article'} QuestionsSortField */
/** @typedef {'asc' | 'desc'} QuestionsSortDir */

function compareArticles(a, b) {
  const aa = getQuestionArticle(a);
  const bb = getQuestionArticle(b);
  if (!aa && !bb) return 0;
  if (!aa) return 1;
  if (!bb) return -1;
  return aa.localeCompare(bb, 'ru', { numeric: true, sensitivity: 'base' });
}

function sortQuestions(items, field, dir) {
  const sorted = [...items];
  if (field === 'article') {
    sorted.sort((a, b) => (dir === 'asc' ? compareArticles(a, b) : compareArticles(b, a)));
    return sorted;
  }
  sorted.sort((a, b) => {
    const ta = a?.sourceCreatedAt ? new Date(a.sourceCreatedAt).getTime() : 0;
    const tb = b?.sourceCreatedAt ? new Date(b.sourceCreatedAt).getTime() : 0;
    return dir === 'asc' ? ta - tb : tb - ta;
  });
  return sorted;
}

export function Questions() {
  const { selectedOrganizationId: contextOrganizationId, setSelectedOrganizationId } = useAuth();
  const { organizations } = useOrganizations();

  const [fetching, setFetching] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [items, setItems] = useState([]);
  const [error, setError] = useState('');
  const [marketplaceFilter, setMarketplaceFilter] = useState('all');
  const [sortField, setSortField] = useState('date');
  const [sortDir, setSortDir] = useState('desc');
  const [mpCounts, setMpCounts] = useState({ ozon: 0, wildberries: 0, yandex: 0 });
  const [threadModalId, setThreadModalId] = useState(null);
  const [threadDetail, setThreadDetail] = useState(null);
  const [threadRefreshing, setThreadRefreshing] = useState(false);
  const [threadError, setThreadError] = useState('');
  const [threadDraft, setThreadDraft] = useState('');
  const [threadSending, setThreadSending] = useState(false);
  const [answerTemplates, setAnswerTemplates] = useState([]);
  const [templatesModalOpen, setTemplatesModalOpen] = useState(false);
  const replyTextareaRef = useRef(null);

  const loadCounts = useCallback(async () => {
    try {
      const params = {};
      if (marketplaceFilter !== 'all') params.marketplace = marketplaceFilter;
      const { countsByMarketplace } = await questionsApi.getStats(params);
      setMpCounts(countsByMarketplace);
    } catch {
      setMpCounts({ ozon: 0, wildberries: 0, yandex: 0 });
    }
  }, [marketplaceFilter]);

  const load = useCallback(async ({ silent = false } = {}) => {
    try {
      if (!silent) {
        setFetching(true);
        setError('');
      }
      const params = {};
      if (marketplaceFilter !== 'all') params.marketplace = marketplaceFilter;
      const data = await questionsApi.getAll(params);
      setItems(Array.isArray(data) ? data : []);
      bumpQuestionsStats();
    } catch (e) {
      if (!silent) {
        setError(e?.response?.data?.message || e?.message || 'Не удалось загрузить вопросы');
        setItems([]);
      }
    } finally {
      if (!silent) setFetching(false);
      loadCounts();
    }
  }, [marketplaceFilter, loadCounts]);

  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    if (contextOrganizationId) return;
    const first = (organizations || [])[0];
    if (first?.id != null) {
      setSelectedOrganizationId(String(first.id));
    }
  }, [contextOrganizationId, organizations, setSelectedOrganizationId]);

  useEffect(() => {
    load();
  }, [load]);

  const loadAnswerTemplates = useCallback(async () => {
    try {
      const data = await questionAnswerTemplatesApi.getAll();
      setAnswerTemplates(Array.isArray(data) ? data : []);
    } catch {
      setAnswerTemplates([]);
    }
  }, []);

  useEffect(() => {
    void loadAnswerTemplates();
  }, [loadAnswerTemplates]);

  useEffect(() => {
    if (!templatesModalOpen) {
      void loadAnswerTemplates();
    }
  }, [templatesModalOpen, loadAnswerTemplates]);

  const syncFromMarketplaces = useCallback(async ({ showError = false } = {}) => {
    try {
      setSyncing(true);
      await questionsApi.sync({});
      await loadRef.current({ silent: true });
    } catch (e) {
      // Авто-синк не должен затирать список ошибкой таймаута nginx/axios.
      if (showError) {
        setError(getApiErrorMessage(e, 'Ошибка синхронизации с маркетплейсами'));
      }
    } finally {
      setSyncing(false);
    }
  }, []);

  useEffect(() => {
    if (!contextOrganizationId) return undefined;
    let cancelled = false;
    const runSync = () => {
      if (!cancelled) void syncFromMarketplaces({ showError: false });
    };
    const delayId = setTimeout(runSync, 3000);
    const id = setInterval(() => syncFromMarketplaces({ showError: false }), AUTO_SYNC_MS);
    return () => {
      cancelled = true;
      clearTimeout(delayId);
      clearInterval(id);
    };
  }, [syncFromMarketplaces, contextOrganizationId]);

  const mpTotalNew = mpCounts.ozon + mpCounts.wildberries + mpCounts.yandex;

  const displayedItems = useMemo(
    () => sortQuestions(items, sortField, sortDir),
    [items, sortField, sortDir]
  );

  const toggleArticleSort = useCallback(() => {
    if (sortField !== 'article') {
      setSortField('article');
      setSortDir('asc');
      return;
    }
    setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
  }, [sortField]);

  const toggleDateSort = useCallback(() => {
    if (sortField !== 'date') {
      setSortField('date');
      setSortDir('desc');
      return;
    }
    setSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'));
  }, [sortField]);

  const openThread = useCallback((q) => {
    if (!q?.id) return;
    setThreadModalId(String(q.id));
    setThreadDetail(q);
    setThreadError('');
    setThreadDraft('');
    setThreadRefreshing(false);
  }, []);

  const onQuestionRowKeyDown = useCallback(
    (e, q) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openThread(q);
      }
    },
    [openThread]
  );

  const closeThread = useCallback(() => {
    setThreadModalId(null);
    setThreadDetail(null);
    setThreadRefreshing(false);
    setThreadError('');
    setThreadDraft('');
    setThreadSending(false);
  }, []);

  useEffect(() => {
    if (!threadModalId) return undefined;
    let cancelled = false;
    (async () => {
      setThreadRefreshing(true);
      setThreadError('');
      try {
        const data = await questionsApi.getOne(threadModalId, { refresh: false });
        if (!cancelled) {
          if (!data) {
            setThreadError('Вопрос не найден.');
          } else {
            setThreadDetail(data);
          }
        }
      } catch (e) {
        if (!cancelled) {
          setThreadError(getApiErrorMessage(e, 'Не удалось загрузить ветку'));
        }
      } finally {
        // Не блокируем поле ответа, пока тянем свежие данные с МП.
        if (!cancelled) setThreadRefreshing(false);
      }
      if (cancelled) return;
      try {
        const fresh = await questionsApi.getOne(threadModalId, { refresh: true });
        if (!cancelled && fresh) setThreadDetail(fresh);
      } catch {
        /* свежие данные с МП — по возможности */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [threadModalId]);

  const sendThreadAnswer = async () => {
    const text = String(threadDraft ?? '').trim();
    if (!threadModalId || !text) {
      setThreadError('Введите текст ответа');
      return;
    }
    const answeredId = String(threadModalId);
    try {
      setThreadSending(true);
      setThreadError('');
      setError('');
      await questionsApi.answer(answeredId, text);
      // Сразу убираем из списка — без полной перерисовки «с нуля», чтобы не прыгать наверх.
      setItems((prev) => prev.filter((q) => String(q?.id) !== answeredId));
      bumpQuestionsStats();
      closeThread();
      void loadCounts();
      // Фоном подтянуть актуальные данные, не сбрасывая скролл страницы.
      void loadRef.current({ silent: true });
    } catch (e) {
      setThreadError(getApiErrorMessage(e, 'Не удалось отправить ответ'));
    } finally {
      setThreadSending(false);
    }
  };

  const applyTemplateToDraft = (template) => {
    if (!template || !threadDetail) return;
    setThreadDraft(
      applyQuestionTemplate(template.body, {
        buyerName: questionBuyerLabel(threadDetail),
      })
    );
    setThreadError('');
  };

  const threadNeedsReply = threadDetail ? questionNeedsReply(threadDetail) : false;

  const emptyMessage =
    'Новых вопросов нет. Они появятся после синхронизации, если на маркетплейсе есть неотвеченные обращения.';

  const articleSortLabel =
    sortField === 'article' ? (sortDir === 'asc' ? ' ↑' : ' ↓') : '';
  const dateSortLabel = sortField === 'date' ? (sortDir === 'asc' ? ' ↑' : ' ↓') : '';

  return (
    <div className="card questions-page" data-tour="page-questions">
      <PageHeading iconClass="pe-7s-comment">Вопросы</PageHeading>
      <p className="subtitle">
        Только неотвеченные вопросы с маркетплейсов. Нажмите на строку, чтобы открыть переписку и ответить. После
        ответа вопрос убирается из списка.
      </p>

      <div className="questions-toolbar">
        <div className="questions-toolbar-row">
          <div className="erp-filter-row" role="group" aria-label="Фильтр по маркетплейсу">
            <button
              type="button"
              className={`erp-filter-btn${marketplaceFilter === 'all' ? ' erp-filter-btn--active' : ''}`}
              onClick={() => setMarketplaceFilter('all')}
              disabled={fetching}
            >
              Все МП
              <span className="erp-filter-btn__count">{mpTotalNew}</span>
            </button>
            {MARKETPLACE_TABLE_BADGES.map((mp) => (
              <button
                key={mp.code}
                type="button"
                className={`erp-filter-btn${marketplaceFilter === mp.code ? ' erp-filter-btn--active' : ''}`}
                onClick={() => setMarketplaceFilter(mp.code)}
                disabled={fetching}
                title={mp.name}
                aria-label={`${mp.name}, ${mpCounts[mp.code] ?? 0} новых вопросов`}
              >
                <span className={`mp-badge ${mp.badgeClass}`}>{mp.shortLabel}</span>
                <span className="erp-filter-btn__count">{mpCounts[mp.code] ?? 0}</span>
              </button>
            ))}
          </div>
          <Button
            type="button"
            variant="secondary"
            size="small"
            onClick={() => setTemplatesModalOpen(true)}
          >
            Шаблоны ответов
          </Button>
        </div>
        {syncing ? (
          <p className="text-muted small questions-sync-hint" aria-live="polite">
            Синхронизация с маркетплейсами…
          </p>
        ) : null}
        {fetching && items.length > 0 ? (
          <p className="text-muted small questions-sync-hint" aria-live="polite">
            Обновление списка…
          </p>
        ) : null}
      </div>

      {error && <div className="error questions-error">{error}</div>}

      {fetching && items.length === 0 ? (
        <div className="loading">Загрузка…</div>
      ) : items.length === 0 ? (
        <p className="text-muted questions-empty">{emptyMessage}</p>
      ) : (
        <div className="table-responsive questions-table-wrap">
          <table className="table questions-table">
            <colgroup>
              <col className="questions-col-date" />
              <col className="questions-col-mp" />
              <col className="questions-col-theme" />
              <col className="questions-col-question" />
            </colgroup>
            <thead>
              <tr>
                <th className="questions-col-date">
                  <button
                    type="button"
                    className={`questions-sort-btn${sortField === 'date' ? ' questions-sort-btn--active' : ''}`}
                    onClick={toggleDateSort}
                    aria-label={`Сортировка по дате${sortField === 'date' ? (sortDir === 'asc' ? ', по возрастанию' : ', по убыванию') : ''}`}
                  >
                    Дата{dateSortLabel}
                  </button>
                </th>
                <th className="questions-col-mp">МП</th>
                <th className="questions-col-theme">
                  <button
                    type="button"
                    className={`questions-sort-btn${sortField === 'article' ? ' questions-sort-btn--active' : ''}`}
                    onClick={toggleArticleSort}
                    aria-label={`Сортировка по артикулу${sortField === 'article' ? (sortDir === 'asc' ? ', по возрастанию' : ', по убыванию') : ''}`}
                  >
                    Артикул{articleSortLabel}
                  </button>
                </th>
                <th className="questions-col-question">Вопрос</th>
              </tr>
            </thead>
            <tbody>
              {displayedItems.map((q) => {
                const mpNorm = normalizeMarketplaceForUI(q.marketplace);
                const mpMeta = MARKETPLACE_TABLE_BADGES.find((m) => m.code === mpNorm);
                const mpLabel = mpMeta?.name ?? String(q.marketplace ?? '—');
                const buyerLabel = questionBuyerLabel(q);
                return (
                  <tr
                    key={q.id}
                    className="questions-row--clickable"
                    onClick={() => openThread(q)}
                    onKeyDown={(e) => onQuestionRowKeyDown(e, q)}
                    tabIndex={0}
                    role="button"
                    aria-label={`Вопрос: ${formatProductTheme(q, 80)}. ${buyerLabel ? `Покупатель ${buyerLabel}.` : ''} ${q.body ?? ''}`}
                  >
                    <td className="questions-col-date">
                      {formatDt(q.sourceCreatedAt)}
                    </td>
                    <td className="questions-col-mp">
                      {mpMeta?.badgeClass && mpMeta.shortLabel ? (
                        <span
                          className={`mp-badge ${mpMeta.badgeClass}`}
                          title={mpLabel}
                          aria-label={mpLabel}
                        >
                          {mpMeta.shortLabel}
                        </span>
                      ) : (
                        <span className="mp-badge mp-unknown" title={mpLabel} aria-label={mpLabel}>
                          ?
                        </span>
                      )}
                    </td>
                    <td className="questions-col-theme" title={formatProductArticleWithName(q)}>
                      <span className="questions-article-cell">{getQuestionArticle(q) || '—'}</span>
                    </td>
                    <td className="questions-col-question">
                      <div className="questions-question-cell">
                        {buyerLabel ? (
                          <span className="questions-question-author" title={buyerLabel}>
                            {buyerLabel}
                          </span>
                        ) : null}
                        <span className="questions-question-body">{q.body}</span>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <Modal
        isOpen={Boolean(threadModalId)}
        onClose={closeThread}
        title={<QuestionThreadModalTitle q={threadDetail} />}
        size="large"
      >
        {threadError && <div className="error">{threadError}</div>}
        {threadDetail && (
          <div className="questions-thread-modal">
            {threadRefreshing ? (
              <p className="text-muted small questions-thread-refresh-hint" aria-live="polite">
                Обновление переписки с маркетплейса…
              </p>
            ) : null}
            <div className="questions-thread-list" role="log" aria-label="Переписка">
              {(threadDetail.threadMessages || []).map((m, i) => (
                <div
                  key={`${m.at}-${i}-${m.role}`}
                  className={`questions-thread-msg questions-thread-msg--${m.role === 'seller' ? 'seller' : 'buyer'}`}
                >
                  <div className="questions-thread-msg__head">
                    <strong>
                      {m.role === 'seller'
                        ? 'Продавец'
                        : questionBuyerLabel(threadDetail) || ''}
                    </strong>
                    {m.at ? <span className="text-muted small">{formatDt(m.at)}</span> : null}
                  </div>
                  <div className="questions-thread-msg__body">{m.text}</div>
                </div>
              ))}
            </div>
            {threadNeedsReply ? (
              <div className="questions-thread-reply">
                {threadRefreshing ? (
                  <p className="text-muted small questions-thread-refresh-hint">
                    Дождитесь обновления переписки с маркетплейса перед отправкой ответа.
                  </p>
                ) : null}
                {answerTemplates.length > 0 ? (
                  <div className="questions-template-pick">
                    <span className="questions-template-pick__label">Быстрый ответ:</span>
                    <div className="questions-template-pick__list" role="list">
                      {answerTemplates.map((tpl) => (
                        <button
                          key={tpl.id}
                          type="button"
                          className="questions-template-pick__btn"
                          title={tpl.body}
                          onClick={() => applyTemplateToDraft(tpl)}
                          disabled={threadSending || threadRefreshing}
                        >
                          {tpl.title}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}
                <label className="label" htmlFor="questions-thread-reply-input">
                  Ваш ответ
                </label>
                <QuestionTextInsertToolbar
                  textareaRef={replyTextareaRef}
                  value={threadDraft}
                  onChange={setThreadDraft}
                  disabled={threadSending || threadRefreshing}
                  mode="reply"
                  showProduct
                  organizationId={contextOrganizationId}
                  buyerNameLabel={questionBuyerLabel(threadDetail)}
                  questionMarketplace={threadDetail.marketplace}
                  questionSkuOrOffer={threadDetail.skuOrOffer ?? threadDetail.sku_or_offer}
                  questionProductLabel={formatQuestionProductForReply(threadDetail)}
                />
                <textarea
                  ref={replyTextareaRef}
                  id="questions-thread-reply-input"
                  className="form-control"
                  rows={4}
                  placeholder="Текст ответа покупателю…"
                  value={threadDraft}
                  onChange={(e) => setThreadDraft(e.target.value)}
                  disabled={threadSending || threadRefreshing}
                />
                <div className="questions-thread-reply-actions">
                  <Button
                    type="button"
                    variant="primary"
                    onClick={() => void sendThreadAnswer()}
                    disabled={threadSending || threadRefreshing || !String(threadDraft).trim()}
                  >
                    {threadSending ? 'Отправка…' : 'Отправить на маркетплейс'}
                  </Button>
                </div>
              </div>
            ) : (
              <p className="text-muted small questions-thread-done">
                На этот вопрос уже ответили. Обновите список.
              </p>
            )}
          </div>
        )}
      </Modal>

      <QuestionTemplatesModal
        isOpen={templatesModalOpen}
        onClose={() => setTemplatesModalOpen(false)}
        prefetchedItems={answerTemplates}
        onTemplatesChange={loadAnswerTemplates}
      />
    </div>
  );
}
