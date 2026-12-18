/**
 * Отправка состава упакованных грузомест на маркетплейс (FBO).
 */

import { query } from '../config/database.js';
import integrationsService from './integrations.service.js';
import fboSuppliesService from './fboSupplies.service.js';
import fboSuppliesPackingService from './fboSuppliesPacking.service.js';
import fboSuppliesImportService from './fboSuppliesImport.service.js';
import {
  assertPackingReadyForMarketplaceSubmit,
  evaluateSupplyPacking,
} from '../utils/fboSupplyPackingCheck.js';
import logger from '../utils/logger.js';
import { ozonApiPostWithRetry } from '../utils/ozonSellerApi.js';
import { toOzonJsonId } from '../utils/ozonJsonId.js';
import { formatOzonCargoErrorReasons } from '../utils/ozonCargoErrors.js';

/** Кэш supplies/get: UI/wait часто дергают один supply подряд. */
const SUPPLIES_GET_CACHE_TTL_MS = Math.max(
  1000,
  parseInt(process.env.OZON_SUPPLIES_GET_CACHE_TTL_MS || '5000', 10) || 5000
);
/** @type {Map<string, { at: number, value: { cargoes: any[], transportCargoes: any[] } }>} */
const suppliesGetCache = new Map();
/** Параллельные GET одной поставки не должны плодить запросы в Ozon. */
const suppliesGetInflight = new Map();

function suppliesGetCacheKey(ozonSupplyId, ozonApiOpts) {
  const pid = ozonApiOpts?.profileId ?? ozonApiOpts?.profile_id ?? '';
  const org = ozonApiOpts?.organizationId ?? ozonApiOpts?.organization_id ?? '';
  const cid =
    ozonApiOpts?.ozonOverride?.client_id ??
    ozonApiOpts?.ozonOverride?.clientId ??
    ozonApiOpts?.client_id ??
    '';
  return `${cid || pid || org || 'default'}:${String(ozonSupplyId)}`;
}

function readSuppliesGetCache(key) {
  const hit = suppliesGetCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > SUPPLIES_GET_CACHE_TTL_MS) {
    suppliesGetCache.delete(key);
    return null;
  }
  return hit.value;
}

export function invalidateOzonSuppliesGetCache(ozonSupplyId, ozonApiOpts) {
  if (ozonSupplyId == null) {
    suppliesGetCache.clear();
    return;
  }
  suppliesGetCache.delete(suppliesGetCacheKey(ozonSupplyId, ozonApiOpts || {}));
}

function normalizeMp(marketplace) {
  const m = String(marketplace || 'ozon').trim().toLowerCase();
  if (m === 'wb' || m === 'wildberries') return 'wb';
  if (m === 'ym' || m === 'yandex') return 'ym';
  return 'ozon';
}

function mpLabelRu(mp) {
  if (mp === 'wb') return 'Wildberries';
  if (mp === 'ym') return 'Яндекс Маркет';
  return 'Ozon';
}

async function markSupplyReadyForShipment(supplyId, { profileId } = {}) {
  return fboSuppliesService.update(supplyId, { status: 'ready_for_supply' }, { profileId });
}

function formatOzonExpiry(value) {
  if (value == null || value === '') return null;
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

function ozonCargoType(cargoKind) {
  return cargoKind === 'pallet' ? 'PALLET' : 'BOX';
}

function extractOzonOperationId(data) {
  const root = data?.result ?? data ?? {};
  return (
    root.operation_id ??
    root.operationId ??
    root.id ??
    data?.operation_id ??
    data?.operationId ??
    null
  );
}

/** status у /v2/cargoes/create/info лежит рядом с result, не внутри него. */
export function extractOzonCreateInfoStatus(data) {
  const envelope = data && typeof data === 'object' ? data : {};
  const result =
    envelope.result && typeof envelope.result === 'object' && !Array.isArray(envelope.result)
      ? envelope.result
      : null;
  const status = String(
    envelope.status ?? envelope.state ?? result?.status ?? result?.state ?? ''
  ).toUpperCase();
  const errors = envelope.errors ?? result?.errors ?? envelope.error ?? result?.error ?? null;
  const cargoes = result?.cargoes ?? envelope.cargoes ?? [];
  return { status, errors, raw: result || envelope, cargoes };
}

export function ozonCreateInfoHasCargoIds(cargoes) {
  return (cargoes || []).some((entry) => {
    const id = entry?.value?.cargo_id ?? entry?.cargo_id;
    return id != null && String(id).trim() !== '';
  });
}

async function pollOzonCargoesCreateInfo(
  operationId,
  ozonApiOpts,
  { maxAttempts, pollIntervalMs, priority = 'normal' } = {}
) {
  const interactive = priority === 'interactive';
  const attempts = maxAttempts ?? (interactive ? 16 : 24);
  const interval = pollIntervalMs ?? (interactive ? 500 : 2500);
  for (let i = 0; i < attempts; i++) {
    if (i > 0) {
      await new Promise((r) => setTimeout(r, interval));
    }
    const data = await ozonApiPostWithRetry(
      '/v2/cargoes/create/info',
      { operation_id: operationId },
      ozonApiOpts,
      { priority, minGapMs: interactive ? 400 : undefined }
    );
    const info = extractOzonCreateInfoStatus(data);
    if (i === 0) {
      logger.info('[FBO Ozon] cargoes/create/info', {
        operationId,
        status: info.status || null,
        cargoes: info.cargoes?.length || 0,
      });
    }
    const succeeded =
      info.status === 'SUCCESS' ||
      info.status === 'COMPLETED' ||
      info.status === 'DONE' ||
      info.status.includes('SUCCESS');
    // cargo_id в ответе IN_PROGRESS — это ещё не состав. Раньше из‑за этого писали «отправлено»,
    // а в кабинете Ozon грузоместа оставались пустыми.
    if (succeeded) {
      const reason = formatOzonCargoErrorReasons(info.errors);
      if (reason) {
        const err = new Error(reason);
        err.statusCode = 400;
        err.details = info.raw;
        throw err;
      }
      return {
        ok: true,
        status: info.status,
        data: info.raw,
        cargoes: info.cargoes,
      };
    }
    if (info.status === 'FAILED' || info.status === 'ERROR') {
      const err = new Error(
        formatOzonCargoErrorReasons(info.errors) || 'Ozon отклонил установку грузомест'
      );
      err.statusCode = 400;
      err.details = info.raw;
      throw err;
    }
  }
  return {
    ok: false,
    status: 'PENDING',
    message:
      'Ozon не подтвердил установку грузомест вовремя. Проверьте личный кабинет — состав мог не сохраниться.',
  };
}

async function pollOzonCargoesDeleteStatus(operationId, ozonApiOpts, { maxAttempts = 20, pollIntervalMs = 2000 } = {}) {
  for (let i = 0; i < maxAttempts; i++) {
    if (i > 0) {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
    const data = await ozonApiPostWithRetry(
      '/v1/cargoes/delete/status',
      { operation_id: operationId },
      ozonApiOpts
    );
    const root = data?.result ?? data ?? {};
    const status = String(root.status ?? root.state ?? '').toUpperCase();
    if (status === 'SUCCESS' || status === 'COMPLETED' || status === 'DONE') {
      return { ok: true, status, raw: root };
    }
    if (status === 'FAILED' || status === 'ERROR') {
      const err = new Error('Ozon не удалил лишние грузоместа');
      err.statusCode = 400;
      err.details = root;
      throw err;
    }
  }
  const err = new Error('Ozon не подтвердил удаление лишних грузомест вовремя');
  err.statusCode = 400;
  err.code = 'OZON_CARGO_DELETE_PENDING';
  throw err;
}

async function deleteOzonCargoesByIds(ozonSupplyId, cargoIds, ozonApiOpts) {
  const ids = (cargoIds || []).map((id) => toOzonJsonId(String(id).trim())).filter((id) => id != null && id !== '');
  if (!ids.length) return;

  const deleteData = await ozonApiPostWithRetry(
    '/v1/cargoes/delete',
    {
      supply_id: toOzonJsonId(ozonSupplyId),
      cargo_ids: ids,
    },
    ozonApiOpts
  );
  const operationId = extractOzonOperationId(deleteData);
  if (!operationId) {
    const err = new Error('Ozon не вернул идентификатор операции удаления грузомест');
    err.statusCode = 400;
    throw err;
  }
  await pollOzonCargoesDeleteStatus(operationId, ozonApiOpts);
}

async function extendOzonCargoesCreatePoll(pollResult, operationId, ozonApiOpts, { priority = 'normal' } = {}) {
  if (pollResult?.status !== 'PENDING') return pollResult;
  const interactive = priority === 'interactive';
  const rounds = interactive ? 8 : 10;
  const waitMs = interactive ? 600 : 2500;
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setTimeout(r, waitMs));
    const retry = await pollOzonCargoesCreateInfo(operationId, ozonApiOpts, {
      maxAttempts: 1,
      pollIntervalMs: 0,
      priority,
    });
    if (retry.status !== 'PENDING') return retry;
  }
  return pollResult;
}

async function pruneOzonExtraCargoes(ozonSupplyId, ermBarcodes, ozonApiOpts) {
  let ozonCargoes = await fetchOzonSupplyCargoes(ozonSupplyId, ozonApiOpts);
  const extra = findExtraOzonCargoes(ozonCargoes, ermBarcodes);
  if (!extra.length) return ozonCargoes;
  logger.info('[FBO Ozon] deleting extra cargoes', { ozonSupplyId, extraOzonCargoIds: extra });
  await deleteOzonCargoesByIds(ozonSupplyId, extra, ozonApiOpts);
  return fetchOzonSupplyCargoes(ozonSupplyId, ozonApiOpts);
}

export async function executeOzonCargoesCreate(body, ozonApiOpts, { priority = 'normal' } = {}) {
  const createData = await ozonApiPostWithRetry('/v1/cargoes/create', body, ozonApiOpts, {
    priority,
    maxAttempts: priority === 'interactive' ? 4 : 5,
  });
  const operationId = extractOzonOperationId(createData);
  if (!operationId) {
    const err = new Error('Ozon не вернул идентификатор операции установки грузомест');
    err.statusCode = 400;
    throw err;
  }
  let pollResult = await pollOzonCargoesCreateInfo(operationId, ozonApiOpts, { priority });
  pollResult = await extendOzonCargoesCreatePoll(pollResult, operationId, ozonApiOpts, { priority });
  return { operationId, pollResult };
}

export function assertPlanCargoesFilledAfterSubmit(submitPlan, ozonCargoesAfter) {
  const ozonById = new Map((ozonCargoesAfter || []).map((c) => [c.cargoId, c]));
  const notFilled = (submitPlan || []).filter((entry) => {
    const ozon = ozonById.get(entry.ozonCargoId);
    return !ozon || !isOzonCargoFilled(ozon);
  });
  if (!notFilled.length) return;
  const ids = notFilled.map((e) => e.ozonCargoId).join(', ');
  const err = new Error(
    `Ozon не заполнил состав грузомест (${ids}). Проверьте личный кабинет и повторите отправку.`
  );
  err.statusCode = 400;
  err.code = 'OZON_CARGO_NOT_FILLED';
  throw err;
}

async function verifyOzonCargoesSubmitResult(
  submitPlan,
  ermBarcodes,
  ozonSupplyId,
  ozonApiOpts,
  pollResult,
  { ignoreExtraCargoIds = [] } = {}
) {
  const extraOpts = { ignoreCargoIds: ignoreExtraCargoIds };
  if (pollResult?.status === 'PENDING') {
    try {
      const ozonCargoesAfter = await fetchOzonSupplyCargoes(ozonSupplyId, ozonApiOpts);
      assertPlanCargoIdsStillPresent(submitPlan, ozonCargoesAfter);
      assertNoExtraOzonCargoesAfterSubmit(ermBarcodes, ozonCargoesAfter, extraOpts);
      assertPlanCargoesFilledAfterSubmit(submitPlan, ozonCargoesAfter);
      const cargoIdMapping = extractOzonCargoIdMapping(pollResult);
      if (cargoIdMapping.size) {
        assertOzonPollCargoIdsMatchPlan(submitPlan, cargoIdMapping);
      }
      return ozonCargoesAfter;
    } catch (verifyErr) {
      logger.warn('[FBO Ozon] PENDING poll, fetch verify failed', {
        ozonSupplyId,
        error: verifyErr.message,
      });
    }
  }

  assertOzonCargoesCreateCompleted(pollResult);
  const cargoIdMapping = extractOzonCargoIdMapping(pollResult);
  assertOzonPollCargoIdsMatchPlan(submitPlan, cargoIdMapping);
  const ozonCargoesAfter = await fetchOzonSupplyCargoes(ozonSupplyId, ozonApiOpts);
  assertPlanCargoIdsStillPresent(submitPlan, ozonCargoesAfter);
  assertNoExtraOzonCargoesAfterSubmit(ermBarcodes, ozonCargoesAfter, extraOpts);
  assertPlanCargoesFilledAfterSubmit(submitPlan, ozonCargoesAfter);
  return ozonCargoesAfter;
}

function resolveOzonCargoItemBarcode(line) {
  const fromProduct =
    line?.productBarcode != null ? String(line.productBarcode).trim() : '';
  if (fromProduct) return fromProduct;
  const fromItem = line?.barcode != null ? String(line.barcode).trim() : '';
  return fromItem;
}

/** Штрихкод грузоместа из сборки ERM. */
export function ozonCargoKeyFromUnit(cargo) {
  return cargo?.barcode != null ? String(cargo.barcode).trim() : '';
}

function parseOzonSupplyList(data, ozonSupplyId) {
  const supplies = data?.result?.supply ?? data?.supply ?? [];
  const list = Array.isArray(supplies) ? supplies : [];
  const exact = list.find((s) => String(s?.supply_id ?? '') === String(ozonSupplyId));
  if (exact) return exact;
  // Не берём list[0] при нескольких поставках — иначе можно «потерять» короба нужной поставки.
  if (list.length === 1) return list[0];
  return null;
}

function mapOzonCargoEntry(c, { transportCargoId = null } = {}) {
  // В /v1/cargoes/supplies/get у разных коробов часто один cargo_id, а уникален barcode (номер на этикетке).
  // В /v1/cargoes/get barcode может отсутствовать — тогда остаётся cargo_id.
  const labelBarcode = c?.barcode != null ? String(c.barcode).trim() : '';
  const apiCargoId = c?.cargo_id != null ? String(c.cargo_id).trim() : '';
  const cargoId = labelBarcode || apiCargoId;
  if (!cargoId) return null;
  const transportId =
    transportCargoId != null && String(transportCargoId).trim() !== ''
      ? String(transportCargoId).trim()
      : c?.transport_cargo_id != null
        ? String(c.transport_cargo_id).trim()
        : null;
  return {
    cargoId,
    barcode: cargoId,
    apiCargoId: apiCargoId || cargoId,
    contentType: c?.content_type != null ? String(c.content_type).trim().toUpperCase() : '',
    bundleId: c?.bundle_id != null ? String(c.bundle_id).trim() : '',
    type: c?.type != null ? String(c.type).trim().toUpperCase() : '',
    transportCargoId: transportId || null,
  };
}

export function parseOzonSupplyCargoes(data, ozonSupplyId) {
  const match = parseOzonSupplyList(data, ozonSupplyId);
  const cargoes = match?.cargoes ?? [];
  return (Array.isArray(cargoes) ? cargoes : [])
    .map((c) => mapOzonCargoEntry(c))
    .filter(Boolean);
}

/**
 * /v1/cargoes/supplies/get — полный список коробов, в т.ч. привязанных к ТГМ.
 */
export function parseOzonSuppliesGetCargoes(data, ozonSupplyId) {
  const root = data?.result ?? data ?? {};
  const list = root.supplies_cargoes ?? root.supplies ?? [];
  const arr = Array.isArray(list) ? list : [];
  const match =
    arr.find((s) => String(s?.supply_id ?? '') === String(ozonSupplyId)) ??
    (arr.length === 1 ? arr[0] : null);
  if (!match) return { cargoes: [], transportCargoes: [] };

  const byId = new Map();
  const push = (c, transportCargoId = null) => {
    const mapped = mapOzonCargoEntry(c, { transportCargoId });
    if (!mapped) return;
    const prev = byId.get(mapped.cargoId);
    if (!prev || (!prev.transportCargoId && mapped.transportCargoId)) {
      byId.set(mapped.cargoId, mapped);
    }
  };

  for (const c of match.cargoes_without_transport_cargoes || []) {
    push(c, null);
  }
  // На всякий случай: плоский список cargoes, если API его отдаёт.
  for (const c of match.cargoes || []) {
    push(c, c?.transport_cargo_id ?? null);
  }

  const transportCargoes = [];
  for (const tc of match.transport_cargoes || []) {
    const tid = String(tc?.transport_cargo_id ?? tc?.id ?? '').trim();
    if (!tid) continue;
    transportCargoes.push({
      transportCargoId: tid,
      type: tc?.type != null ? String(tc.type).trim().toUpperCase() : 'PALLET',
      boxCount: Number(tc?.box_count) || (Array.isArray(tc?.cargoes) ? tc.cargoes.length : 0),
    });
    for (const c of tc.cargoes || []) {
      push(c, tid);
    }
  }

  return { cargoes: [...byId.values()], transportCargoes };
}

export function parseOzonSupplyCargoIds(data, ozonSupplyId) {
  return parseOzonSupplyCargoes(data, ozonSupplyId).map((c) => c.cargoId);
}

async function fetchOzonSupplyCargoesDetailedUncached(ozonSupplyId, ozonApiOpts, opts, cacheKey) {
  const priority = opts.priority || 'normal';
  let fromSupplies = { cargoes: [], transportCargoes: [] };
  try {
    const data = await ozonApiPostWithRetry(
      '/v1/cargoes/supplies/get',
      { supply_ids: [String(ozonSupplyId)] },
      ozonApiOpts,
      { priority }
    );
    fromSupplies = parseOzonSuppliesGetCargoes(data, ozonSupplyId);
  } catch (err) {
    logger.warn('[FBO Ozon] cargoes/supplies/get failed', {
      ozonSupplyId,
      error: err?.message,
    });
  }

  // supplies/get даёт уникальные barcode; v1/get часто дублирует один cargo_id на все короба.
  if (fromSupplies.cargoes.length || fromSupplies.transportCargoes.length) {
    logger.info('[FBO Ozon] cargoes from supplies/get', {
      ozonSupplyId,
      cargoes: fromSupplies.cargoes.length,
      transport: fromSupplies.transportCargoes.length,
    });
    suppliesGetCache.set(cacheKey, { at: Date.now(), value: fromSupplies });
    return fromSupplies;
  }

  const data = await ozonApiPostWithRetry(
    '/v1/cargoes/get',
    { supply_ids: [String(ozonSupplyId)] },
    ozonApiOpts,
    { priority }
  );
  const cargoes = parseOzonSupplyCargoes(data, ozonSupplyId);
  const unique = [...new Map(cargoes.map((c) => [c.cargoId, c])).values()];
  if (cargoes.length > unique.length) {
    logger.warn('[FBO Ozon] /v1/cargoes/get returned duplicate cargo_id; unique only', {
      ozonSupplyId,
      raw: cargoes.length,
      unique: unique.length,
    });
  }
  const fallback = { cargoes: unique, transportCargoes: [] };
  suppliesGetCache.set(cacheKey, { at: Date.now(), value: fallback });
  return fallback;
}

export async function fetchOzonSupplyCargoesDetailed(ozonSupplyId, ozonApiOpts, opts = {}) {
  const bypassCache = opts.bypassCache === true;
  const cacheKey = suppliesGetCacheKey(ozonSupplyId, ozonApiOpts || {});
  if (!bypassCache) {
    const cached = readSuppliesGetCache(cacheKey);
    if (cached) return cached;
    const pending = suppliesGetInflight.get(cacheKey);
    if (pending) return pending;
  }

  const job = fetchOzonSupplyCargoesDetailedUncached(ozonSupplyId, ozonApiOpts, opts, cacheKey);
  if (!bypassCache) {
    suppliesGetInflight.set(cacheKey, job);
    job.finally(() => {
      if (suppliesGetInflight.get(cacheKey) === job) suppliesGetInflight.delete(cacheKey);
    });
  }
  return job;
}

export async function fetchOzonSupplyCargoes(ozonSupplyId, ozonApiOpts, opts = {}) {
  const detailed = await fetchOzonSupplyCargoesDetailed(ozonSupplyId, ozonApiOpts, opts);
  return detailed.cargoes;
}

export async function fetchOzonSupplyCargoIds(ozonSupplyId, ozonApiOpts) {
  const cargoes = await fetchOzonSupplyCargoes(ozonSupplyId, ozonApiOpts);
  return cargoes.map((c) => c.cargoId);
}

export function isOzonCargoFilled(cargo) {
  const content = String(cargo?.contentType || '').toUpperCase();
  // bundle_id бывает и у пустого грузоместа (content_type NONE) — кабинет при этом пустой.
  return content === 'MONO' || content === 'MIX';
}

/** Грузоместа Ozon, сопоставленные со ШК из сборки ERM (пустые и уже заполненные). */
export function resolveOzonCargoesForSubmit(ozonCargoes, ermBarcodes) {
  const erm = (ermBarcodes || []).map((id) => String(id).trim()).filter(Boolean);
  const ozonById = new Map(
    (ozonCargoes || [])
      .filter((c) => c?.cargoId)
      .map((c) => [c.cargoId, c])
  );
  const matched = erm.map((barcode) => ozonById.get(barcode)).filter(Boolean);
  if (matched.length !== erm.length) {
    const found = new Set(matched.map((c) => c.cargoId));
    const missing = erm.filter((code) => !found.has(code));
    const err = new Error(
      `Штрихкоды грузомест в сборке не найдены в Ozon: ${missing.join(', ')}. Отсканируйте актуальные этикетки из личного кабинета Ozon.`
    );
    err.statusCode = 400;
    err.code = 'OZON_CARGO_BARCODE_MISMATCH';
    throw err;
  }
  return matched.sort((a, b) =>
    a.cargoId.localeCompare(b.cargoId, undefined, { numeric: true })
  );
}

export function detectOzonCargoSubmitMode(ozonCargoesForSubmit) {
  const filled = (ozonCargoesForSubmit || []).some(isOzonCargoFilled);
  return filled ? 'update' : 'create';
}

function extraOzonNote(extraOzonCargoIds) {
  if (!extraOzonCargoIds?.length) return '';
  return ` В Ozon остались грузоместа вне этой отправки (${extraOzonCargoIds.length}): ${extraOzonCargoIds.join(', ')}.`;
}

export function findExtraOzonCargoes(ozonCargoes, ermBarcodes) {
  const ermSet = new Set((ermBarcodes || []).map((id) => String(id).trim()).filter(Boolean));
  return (ozonCargoes || [])
    .map((c) => c.cargoId)
    .filter((id) => id && !ermSet.has(id));
}

export function resolveOzonDeleteCurrentVersion() {
  // true — Ozon удаляет все ГМ и создаёт заново с новыми cargo_id.
  // false + key=cargo_id — заполняет пустые (NONE) или обновляет после сброса состава.
  return false;
}

export function listFilledOzonCargoesInPlan(submitPlan, ozonCargoes) {
  const ozonById = new Map((ozonCargoes || []).map((c) => [c.cargoId, c]));
  return (submitPlan || [])
    .map((entry) => ({ entry, ozon: ozonById.get(entry.ozonCargoId) }))
    .filter(({ ozon }) => ozon && isOzonCargoFilled(ozon));
}

/** Перед отправкой: в Ozon грузоместа должны быть пустыми (NONE), иначе состав не перезапишется. */
export function assertOzonEmptyCargoesForSubmit(submitPlan, ozonCargoes) {
  const filled = listFilledOzonCargoesInPlan(submitPlan, ozonCargoes);
  if (!filled.length) return;
  const ids = filled.map(({ ozon }) => ozon.cargoId).join(', ');
  const err = new Error(
    `Состав грузомест уже заполнен в Ozon (${ids}). Отправка из ERM не изменит его — выгрузите Excel по грузоместам и загрузите файл в личном кабинете Ozon (вкладка «Грузоместа»). Чтобы отправить через ERM, сначала очистите состав в ЛК Ozon.`
  );
  err.statusCode = 400;
  err.code = 'OZON_CARGO_ALREADY_FILLED';
  err.details = { cargoIds: filled.map(({ ozon }) => ozon.cargoId) };
  throw err;
}

export function assertOzonCargoesCreateCompleted(pollResult) {
  if (!pollResult?.ok) {
    const err = new Error('Ozon не принял установку грузомест');
    err.statusCode = 400;
    throw err;
  }
  if (pollResult.status === 'PENDING') {
    const err = new Error(
      'Ozon не подтвердил установку грузомест вовремя. Проверьте личный кабинет — состав мог не сохраниться.'
    );
    err.statusCode = 400;
    err.code = 'OZON_CARGO_CREATE_PENDING';
    throw err;
  }
}

export function assertNoExtraOzonCargoesAfterSubmit(
  ermBarcodes,
  ozonCargoesAfter,
  { ignoreCargoIds = [] } = {}
) {
  const ermSet = new Set((ermBarcodes || []).map((id) => String(id).trim()).filter(Boolean));
  const ignore = new Set((ignoreCargoIds || []).map((id) => String(id).trim()).filter(Boolean));
  const extra = (ozonCargoesAfter || [])
    .map((c) => c.cargoId)
    .filter((id) => id && !ermSet.has(id) && !ignore.has(id));
  if (!extra.length) return;
  const err = new Error(
    `Ozon создал дополнительные грузоместа: ${extra.join(', ')}. Состав мог задвоиться — удалите лишние грузоместа в личном кабинете Ozon.`
  );
  err.statusCode = 400;
  err.code = 'OZON_EXTRA_CARGOES_CREATED';
  err.details = { extraOzonCargoIds: extra, ermBarcodes: [...ermSet] };
  throw err;
}

export function extractOzonCargoIdMapping(pollData) {
  const cargoes =
    pollData?.cargoes ??
    pollData?.data?.cargoes ??
    pollData?.raw?.cargoes ??
    pollData?.result?.cargoes ??
    [];
  const mapping = new Map();
  for (const entry of cargoes || []) {
    const key = entry?.key != null ? String(entry.key).trim() : '';
    const cargoId = entry?.value?.cargo_id ?? entry?.cargo_id;
    if (key && cargoId != null && String(cargoId).trim() !== '') {
      mapping.set(key, String(cargoId).trim());
    }
  }
  return mapping;
}

function packedCargoUnits(packing) {
  return (packing?.cargoUnits || [])
    .filter((c) => (c.contents || []).length > 0)
    .sort((a, b) => Number(a.id) - Number(b.id));
}

function packedCargoBarcodes(packing) {
  return packedCargoUnits(packing).map((c) => ozonCargoKeyFromUnit(c)).filter(Boolean);
}

/**
 * Сопоставляем ШК ERM с cargo_id Ozon; в API key = cargo_id (номер на этикетке).
 */
export function buildOzonCargoSubmitPlan(packing, ozonCargoesForSubmit) {
  const packedUnits = packedCargoUnits(packing);
  const ermBarcodes = packedUnits.map((u) => ozonCargoKeyFromUnit(u)).filter(Boolean);

  assertOzonCargoBarcodesMatchExisting(
    ermBarcodes,
    (ozonCargoesForSubmit || []).map((c) => c.cargoId)
  );

  const ozonSorted = resolveOzonCargoesForSubmit(ozonCargoesForSubmit, ermBarcodes);

  const ozonById = new Map(ozonSorted.map((c) => [c.cargoId, c]));
  const pairs = packedUnits.map((unit) => {
    const barcode = ozonCargoKeyFromUnit(unit);
    const ozonCargo = ozonById.get(barcode);
    if (!ozonCargo) {
      const err = new Error(`Не удалось сопоставить грузоместо ERM «${barcode}» с Ozon`);
      err.statusCode = 400;
      throw err;
    }
    return { unit, ozonCargo, barcode };
  });

  pairs.sort((a, b) =>
    a.ozonCargo.cargoId.localeCompare(b.ozonCargo.cargoId, undefined, { numeric: true })
  );

  const mode = detectOzonCargoSubmitMode(ozonSorted);

  return pairs.map((pair) => {
    const label = String(pair.ozonCargo.cargoId || pair.barcode || '').trim();
    const apiId = String(pair.ozonCargo.apiCargoId || '').trim();
    // Если номер на этикетке и cargo_id Ozon различаются, состав пишем в cargo_id.
    const requestKey = apiId && apiId !== label ? apiId : label;
    return {
      requestKey,
      ozonCargoId: label,
      apiCargoId: apiId || label,
      ermBarcode: pair.barcode,
      unit: pair.unit,
      mode,
    };
  });
}

/**
 * Проверяем, что ШК в сборке ERM совпадают с cargo_id в Ozon.
 */
export function assertOzonCargoBarcodesMatchExisting(ermBarcodes, ozonCargoIds) {
  const ozonIds = (ozonCargoIds || []).map((id) => String(id).trim()).filter(Boolean);
  if (!ozonIds.length) {
    const err = new Error(
      'В Ozon ещё нет грузомест для этой поставки. Сначала создайте их в личном кабинете Ozon (вкладка «Грузоместа»), распечатайте этикетки и отсканируйте штрихкоды в сборку ERM.'
    );
    err.statusCode = 400;
    err.code = 'OZON_CARGO_NOT_CREATED';
    throw err;
  }

  const erm = [...ermBarcodes];
  const ozonSet = new Set(ozonIds);
  const unknown = erm.filter((code) => !ozonSet.has(code));
  if (unknown.length) {
    const err = new Error(
      `Штрихкоды грузомест в сборке не найдены в Ozon. В Ozon: ${ozonIds.join(', ')}. В сборке: ${erm.join(', ')}. Отсканируйте в сборку актуальные этикетки из личного кабинета Ozon.`
    );
    err.statusCode = 400;
    err.code = 'OZON_CARGO_BARCODE_MISMATCH';
    err.details = { ozonCargoIds: ozonIds, ermBarcodes: erm };
    throw err;
  }
}

export function assertOzonPollCargoIdsMatchPlan(plan, mapping) {
  const mismatches = [];
  for (const entry of plan) {
    const assigned = mapping.get(entry.requestKey);
    if (!assigned) continue;
    const expected = new Set(
      [entry.requestKey, entry.ozonCargoId, entry.apiCargoId]
        .filter((id) => id != null && String(id).trim() !== '')
        .map((id) => String(id).trim())
    );
    if (!expected.has(assigned)) {
      mismatches.push(`${entry.ermBarcode} (key ${entry.requestKey}) → ${assigned}`);
    }
  }
  if (!mismatches.length) return;
  const err = new Error(
    `Ozon присвоил другие ID грузомест: ${mismatches.join(', ')}. Состав не сохранён — проверьте личный кабинет Ozon.`
  );
  err.statusCode = 400;
  err.code = 'OZON_CARGO_ID_CHANGED';
  err.details = { mismatches, plan, mapping: Object.fromEntries(mapping) };
  throw err;
}

export function assertPlanCargoIdsStillPresent(plan, ozonCargoesAfter) {
  const afterSet = new Set(
    (ozonCargoesAfter || [])
      .map((c) => (typeof c === 'string' ? c : c?.cargoId))
      .filter(Boolean)
      .map(String)
  );
  const missing = (plan || []).filter((entry) => !afterSet.has(String(entry.ozonCargoId)));
  if (!missing.length) return;
  const err = new Error(
    `Ozon изменил номера грузомест после отправки. Не найдены: ${missing.map((m) => m.ozonCargoId).join(', ')}. Состав мог не сохраниться — проверьте личный кабинет.`
  );
  err.statusCode = 400;
  err.code = 'OZON_CARGO_ID_CHANGED';
  err.details = { missing: missing.map((m) => m.ozonCargoId), after: [...afterSet] };
  throw err;
}

export function buildOzonCargoesBody(supply, packing, { ozonSupplyId, submitPlan, deleteCurrentVersion = false } = {}) {
  const supplyIdRaw = ozonSupplyId ?? supply.externalSupplyId;
  if (!supplyIdRaw) {
    const err = new Error('У поставки не указан ID поставки на маркетплейсе (поле «ID поставки»)');
    err.statusCode = 400;
    throw err;
  }

  const plan = submitPlan ?? buildOzonCargoSubmitPlan(packing, []);
  if (!plan.length) {
    const err = new Error('Нет грузомест — сначала выполните сборку');
    err.statusCode = 400;
    throw err;
  }

  const cargoes = [];
  for (const entry of plan) {
    const lines = entry.unit.contents || [];
    const items = [];
    for (const line of lines) {
      const productBarcode = resolveOzonCargoItemBarcode(line);
      if (!productBarcode) {
        const err = new Error(
          `У товара «${line.productName || line.sku || 'без названия'}» не указан штрихкод — Ozon принимает состав грузомест только по ШК товара`
        );
        err.statusCode = 400;
        throw err;
      }
      const offerId = String(line.offerId || line.sku || '').trim();
      const item = {
        barcode: productBarcode,
        quantity: Number(line.quantity) || 0,
      };
      if (offerId) item.offer_id = offerId;
      const expiry = formatOzonExpiry(line.expiresAt);
      if (expiry) item.expires_at = expiry;
      if (item.quantity > 0) items.push(item);
    }

    if (!items.length) continue;

    cargoes.push({
      key: entry.requestKey,
      value: {
        type: ozonCargoType(entry.unit.cargoKind),
        items,
      },
    });
  }

  if (!cargoes.length) {
    const err = new Error('Нет упакованных товаров в грузоместах');
    err.statusCode = 400;
    throw err;
  }

  return {
    supply_id: toOzonJsonId(supplyIdRaw),
    // false + key=cargo_id: обновление состава без смены номеров (после сброса или для пустых ГМ)
    delete_current_version: Boolean(deleteCurrentVersion),
    cargoes,
  };
}

class FboSuppliesSubmitService {
  async submitPackingToMarketplace(supplyId, { profileId } = {}) {
    const supply = await fboSuppliesService.getById(supplyId, { profileId });
    const mp = normalizeMp(supply.marketplace);
    const mpLabel = mpLabelRu(mp);

    if (supply.status !== 'ready_for_supply') {
      const err = new Error(
        `Отправить состав грузомест на ${mpLabel} можно в статусе «Готова к отгрузке»`
      );
      err.statusCode = 400;
      throw err;
    }

    assertPackingReadyForMarketplaceSubmit(await evaluateSupplyPacking(supplyId));

    const packing = await fboSuppliesPackingService.getPackingState(supplyId, { profileId });
    const cargoCount = packedCargoUnits(packing).length;

    if (mp === 'wb') {
      const updatedSupply = await markSupplyReadyForShipment(supplyId, { profileId });
      return {
        marketplace: 'wb',
        cargoCount,
        supply: updatedSupply,
        supplyStatus: updatedSupply.status,
        message: `Сборка зафиксирована (${cargoCount} грузомест). Статус: «Готов к отгрузке». Выгрузите Excel грузомест и загрузите файл в личном кабинете ${mpLabel}.`,
      };
    }

    if (mp === 'ym') {
      const updatedSupply = await markSupplyReadyForShipment(supplyId, { profileId });
      return {
        marketplace: 'ym',
        cargoCount,
        supply: updatedSupply,
        supplyStatus: updatedSupply.status,
        message: `Сборка зафиксирована (${cargoCount} грузомест). Статус: «Готов к отгрузке». Укажите состав грузомест в личном кабинете ${mpLabel}.`,
      };
    }

    const ozonCfg = await integrationsService.getMarketplaceConfig('ozon', {
      profileId,
      organizationId: supply.organizationId ?? null,
    });
    const clientId = ozonCfg?.client_id ?? ozonCfg?.clientId;
    const apiKey = ozonCfg?.api_key ?? ozonCfg?.apiKey;
    if (!clientId || !apiKey) {
      const err = new Error(
        'Не настроены Client ID и API Key Ozon для организации поставки. Укажите их в «Интеграции».'
      );
      err.statusCode = 400;
      throw err;
    }

    const ozonApiOpts = {
      profileId,
      organizationId: supply.organizationId ?? null,
      ozonOverride: ozonCfg,
    };

    const { supplyId: ozonSupplyId } = await fboSuppliesImportService.resolveOzonSupplyApiIds(
      supplyId,
      { profileId }
    );

    const ozonCargoesCurrent = await fetchOzonSupplyCargoes(ozonSupplyId, ozonApiOpts);
    const submitPlan = buildOzonCargoSubmitPlan(packing, ozonCargoesCurrent);
    const submitMode = submitPlan[0]?.mode ?? 'create';
    const ermBarcodes = submitPlan.map((p) => p.ermBarcode);
    const cargoIdsBefore = submitPlan.map((p) => p.ozonCargoId);
    // Лишние короба в Ozon не блокируют отправку и не удаляются: состав уходит по сборке ERM.
    const extraOzonCargoIds = findExtraOzonCargoes(ozonCargoesCurrent, ermBarcodes);

    assertOzonEmptyCargoesForSubmit(submitPlan, ozonCargoesCurrent);

    const deleteCurrentVersion = resolveOzonDeleteCurrentVersion();

    const body = buildOzonCargoesBody(supply, packing, {
      ozonSupplyId,
      submitPlan,
      deleteCurrentVersion,
    });
    logger.info('[FBO Ozon] cargoes/create request', {
      supplyId,
      ozonSupplyId,
      submitMode,
      deleteCurrentVersion,
      extraOzonCargoIds,
      cargoIdsBefore,
      ermBarcodes: submitPlan.map((p) => p.ermBarcode),
      requestKeys: body.cargoes.map((c) => c.key),
    });

    const { operationId, pollResult } = await executeOzonCargoesCreate(body, ozonApiOpts);
    await verifyOzonCargoesSubmitResult(
      submitPlan,
      ermBarcodes,
      ozonSupplyId,
      ozonApiOpts,
      pollResult,
      { ignoreExtraCargoIds: extraOzonCargoIds }
    );

    const updatedSupply = await markSupplyReadyForShipment(supplyId, { profileId });

    return {
      marketplace: 'ozon',
      operationId,
      cargoCount: body.cargoes.length,
      sentCargoKeys: ermBarcodes,
      ozonSupplyId,
      poll: pollResult,
      supply: updatedSupply,
      supplyStatus: updatedSupply.status,
      message:
        pollResult?.message ||
        (pollResult?.ok
          ? submitMode === 'update'
            ? `Состав грузомест обновлён в ${mpLabel} (${body.cargoes.length} шт.): ${ermBarcodes.join(', ')}. Номера грузомест сохранены.${extraOzonNote(extraOzonCargoIds)}`
            : `Грузоместа отправлены в ${mpLabel} (${body.cargoes.length} шт.): ${ermBarcodes.join(', ')}. Статус: «Готов к отгрузке».${extraOzonNote(extraOzonCargoIds)}`
          : `Запрос на установку грузомест отправлен в ${mpLabel}. Статус: «Готов к отгрузке».${extraOzonNote(extraOzonCargoIds)}`),
    };
  }
}

export default new FboSuppliesSubmitService();
