import logger from '../utils/logger.js';
import { query } from '../config/database.js';
import integrationsService from './integrations.service.js';
import repositoryFactory from '../config/repository-factory.js';
import { findAll as findAllMarketplaceCabinets } from '../repositories/marketplace_cabinets.repository.pg.js';
import { ozonListTotal } from '../utils/ozonSellerApi.js';
import { appendOzonAnalyticsStockLines } from '../utils/ozonAnalyticsStocks.js';
import { getYandexHttpsAgent } from '../utils/yandex-https-agent.js';

/**
 * Ежедневный импорт:
 * - остатки на складах маркетплейсов
 * - товары "в пути" к клиенту
 * - товары, которые возвращаются
 *
 * Примечание: конкретные адаптеры по API МП будут добавляться по мере подключения.
 * Сейчас сервис создаёт снапшот и готов к наполнению lines.
 */

function normMp(mp) {
  const m = String(mp || '').toLowerCase();
  if (m === 'wb') return 'wildberries';
  if (m === 'ym' || m === 'yandexmarket') return 'yandex';
  return m;
}

function normDbMp(mp) {
  const m = String(mp || '').toLowerCase();
  if (m === 'wildberries') return 'wb';
  if (m === 'yandex') return 'ym';
  return m;
}

function toInt(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.trunc(n);
}

async function fetchWbWarehousesInventory(apiKey) {
  const token = String(apiKey || '').trim();
  if (!token) return [];

  const hosts = [
    'https://seller-analytics-api.wildberries.ru',
    'https://statistics-api.wildberries.ru',
  ];

  const body = { nmIds: [], chrtIds: [], limit: 250000, offset: 0 };
  let lastErr = '';

  for (const base of hosts) {
    try {
      const r = await fetch(`${base}/api/analytics/v1/stocks-report/wb-warehouses`, {
        method: 'POST',
        headers: {
          Authorization: token,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
      });
      if (!r.ok) {
        lastErr = `${r.status}: ${await r.text().catch(() => '')}`;
        continue;
      }
      const data = await r.json();
      const items = data?.data?.items;
      if (Array.isArray(items)) return items;
      return [];
    } catch (e) {
      lastErr = e?.message || String(e);
    }
  }

  throw new Error(`WB inventory fetch failed: ${lastErr || 'unknown error'}`);
}

const YM_FBO_PLACEMENTS = new Set(['FBY', 'LAAS']);

function yandexToken(apiKey) {
  return String(apiKey || '')
    .replace(/^\uFEFF/, '')
    .replace(/[\r\n\t]+/g, '')
    .trim();
}

async function yandexApi(url, { token, method = 'GET', body = null } = {}) {
  const agent = getYandexHttpsAgent();
  const r = await fetch(url, {
    method,
    headers: {
      'Api-Key': token,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    ...(agent ? { agent } : {}),
  });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error(`YM ${method} ${r.status} ${t.substring(0, 300)}`);
  }
  return r.json();
}

async function listYandexCampaigns(token) {
  const data = await yandexApi('https://api.partner.market.yandex.ru/v2/campaigns', { token });
  const list = data?.campaigns ?? data?.result?.campaigns ?? [];
  return Array.isArray(list) ? list : [];
}

async function fetchYandexWarehouseNames(token) {
  try {
    const data = await yandexApi('https://api.partner.market.yandex.ru/v2/warehouses', { token });
    const list = data?.result?.warehouses ?? data?.warehouses ?? [];
    const map = new Map();
    for (const w of Array.isArray(list) ? list : []) {
      const id = w?.id ?? w?.warehouseId;
      const name = String(w?.name ?? '').trim();
      if (id != null && name) map.set(String(id), name);
    }
    return map;
  } catch (e) {
    logger.warn(`[MP Inventory] YM warehouse names: ${e?.message || e}`);
    return new Map();
  }
}

/** Остатки магазинов FBY/LAAS. Кабинет FBS — это остаток нашего склада, его не берём. */
async function fetchYandexFboStocks(token, campaignId) {
  const warehouses = [];
  let pageToken = '';
  for (let page = 0; page < 200; page += 1) {
    const qs = new URLSearchParams({ limit: '100' });
    if (pageToken) qs.set('pageToken', pageToken);
    const data = await yandexApi(
      `https://api.partner.market.yandex.ru/v2/campaigns/${encodeURIComponent(campaignId)}/offers/stocks?${qs}`,
      { token, method: 'POST', body: {} }
    );
    const chunk = data?.result?.warehouses;
    if (Array.isArray(chunk)) warehouses.push(...chunk);
    const next = String(data?.result?.paging?.nextPageToken || '').trim();
    if (!next || next === pageToken) break;
    pageToken = next;
  }
  return warehouses;
}

const OZON_FBS_RETURN_STATUSES = [
  'MovingToSeller',
  'ArrivedAtReturnPlace',
  'ReturningToSellerByCourier',
  'MovingToOzon',
  'ReturnedToOzon',
];

const YM_RETURN_OFF_WAREHOUSE = new Set([
  'RECEIVED',
  'IN_TRANSIT',
  'READY_FOR_PICKUP',
  'FULFILMENT_RECEIVED',
]);

function pushReturnProductLines(lines, products) {
  for (const p of products) {
    const externalSku = String(p?.offer_id ?? p?.offerId ?? p?.shopSku ?? p?.sku ?? '').trim();
    const qty = toInt(p?.quantity ?? p?.count ?? 1);
    if (!externalSku || qty <= 0) continue;
    lines.push({ state: 'returning', externalSku, warehouseName: 'fbs-return', quantity: qty });
  }
}

/** Возвраты FBS, которые ещё не приняты на наш склад. */
async function appendOzonFbsReturnLines({ clientId, apiKey, lines }) {
  const cid = String(clientId || '').trim();
  const key = String(apiKey || '').trim();
  if (!cid || !key) return 0;
  const before = lines.length;
  for (const statusName of OZON_FBS_RETURN_STATUSES) {
    let lastId = 0;
    for (let page = 0; page < 20; page += 1) {
      const body = { filter: { visual_status_name: statusName }, limit: 100 };
      if (lastId) body.last_id = lastId;
      const r = await fetch('https://api-seller.ozon.ru/v1/returns/list', {
        method: 'POST',
        headers: {
          'Client-Id': cid,
          'Api-Key': key,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
      });
      if (!r.ok) {
        const t = await r.text().catch(() => '');
        throw new Error(`Ozon returns/list ${statusName} ${r.status} ${t.substring(0, 200)}`);
      }
      const data = await r.json();
      const rows = Array.isArray(data?.returns) ? data.returns : [];
      for (const ret of rows) {
        const schema = String(ret?.schema || '').trim().toLowerCase();
        if (schema && schema !== 'fbs' && schema !== 'rfbs') continue;
        if (ret?.logistic?.final_moment) continue;
        const products = Array.isArray(ret?.products) && ret.products.length
          ? ret.products
          : ret?.product
            ? [ret.product]
            : [];
        pushReturnProductLines(lines, products);
      }
      const hasNext = data?.has_next === true;
      const tailId = rows.length ? rows[rows.length - 1]?.id : null;
      if (!hasNext || !rows.length || tailId == null || tailId === lastId) break;
      lastId = tailId;
    }
  }
  return lines.length - before;
}

/** Возвраты Яндекса, которые ещё не выданы магазину. FBS и FBY: это не остаток «Годный». */
async function appendYandexReturnLines({ token, campaigns, lines }) {
  if (!token || !Array.isArray(campaigns) || campaigns.length === 0) return 0;
  const from = new Date();
  from.setDate(from.getDate() - 90);
  const fromYmd = from.toISOString().slice(0, 10);
  const toYmd = new Date().toISOString().slice(0, 10);
  const seen = new Set();
  const before = lines.length;
  for (const camp of campaigns) {
    const cid = camp?.id ?? camp?.campaignId;
    if (cid == null || String(cid).trim() === '') continue;
    let pageToken = '';
    for (let page = 0; page < 20; page += 1) {
      const qs = new URLSearchParams({ fromDate: fromYmd, toDate: toYmd });
      if (pageToken) qs.set('pageToken', pageToken);
      const data = await yandexApi(
        `https://api.partner.market.yandex.ru/v2/campaigns/${encodeURIComponent(String(cid))}/returns?${qs}`,
        { token }
      );
      const result = data?.result ?? data;
      const rows = Array.isArray(result?.returns) ? result.returns : [];
      for (const ret of rows) {
        const rid = ret?.id != null ? String(ret.id) : '';
        if (rid && seen.has(rid)) continue;
        if (rid) seen.add(rid);
        const st = String(ret?.shipmentStatus || '').toUpperCase();
        if (!YM_RETURN_OFF_WAREHOUSE.has(st)) continue;
        const items = Array.isArray(ret?.items) ? ret.items : [];
        pushReturnProductLines(lines, items);
      }
      const next = String(result?.paging?.nextPageToken || '').trim();
      if (!next || next === pageToken || rows.length === 0) break;
      pageToken = next;
    }
  }
  return lines.length - before;
}

async function priceReturnLines(marketplace, lines) {
  const qtyBySku = new Map();
  for (const line of lines) {
    const sku = String(line?.externalSku || '').trim();
    const qty = toInt(line?.quantity);
    if (!sku || qty <= 0) continue;
    qtyBySku.set(sku, (qtyBySku.get(sku) || 0) + qty);
  }
  const skus = [...qtyBySku.keys()];
  let qty = 0;
  let costSum = 0;
  if (skus.length > 0) {
    const dbMp = marketplace === 'yandex' ? 'ym' : marketplace;
    const res = await query(
      `
      SELECT ps.sku, p.cost
      FROM product_skus ps
      JOIN products p ON p.id = ps.product_id
      WHERE ps.marketplace = $1
        AND ps.sku = ANY($2::text[])
      ORDER BY (COALESCE(p.cost, 0) > 0) DESC, p.id
      `,
      [dbMp, skus]
    );
    const costBySku = new Map();
    for (const row of res.rows || []) {
      if (!costBySku.has(row.sku)) costBySku.set(row.sku, Number(row.cost) || 0);
    }
    for (const [sku, q] of qtyBySku) {
      qty += q;
      costSum += q * (costBySku.get(sku) || 0);
    }
  }
  return { marketplace, qty, costSum };
}

/**
 * Возвраты, которые ещё не на нашем складе.
 * Виджет читает это отдельно от снимка остатков.
 */
export async function sumFbsReturnsOffWarehouse({ profileId = null, organizationId = null } = {}) {
  const { marketplaces } = await resolveMarketplaceConfigsForSnapshot({ profileId, organizationId });
  const ozonLines = [];
  const yandexLines = [];
  const oz = marketplaces?.ozon || {};
  const ym = marketplaces?.yandex || {};
  await Promise.all([
    appendOzonFbsReturnLines({
      clientId: oz.client_id ?? oz.clientId,
      apiKey: oz.api_key ?? oz.apiKey,
      lines: ozonLines,
    }).catch((e) => {
      logger.warn(`[MP Inventory] Ozon return totals: ${e?.message || e}`);
    }),
    (async () => {
      const token = yandexToken(ym.api_key ?? ym.apiKey);
      if (!token) return;
      const campaigns = await listYandexCampaigns(token);
      await appendYandexReturnLines({ token, campaigns, lines: yandexLines });
    })().catch((e) => {
      logger.warn(`[MP Inventory] YM return totals: ${e?.message || e}`);
    }),
  ]);
  const [ozon, yandex] = await Promise.all([
    priceReturnLines('ozon', ozonLines),
    priceReturnLines('yandex', yandexLines),
  ]);
  return [ozon, yandex].filter((row) => row.qty > 0);
}

/**
 * Все product_id (SKU в терминах Ozon) для кабинета — нужны для POST /v1/analytics/stocks.
 * Пагинация по last_id; total_items (не устаревший total) — только для раннего выхода.
 */
async function fetchOzonProductIdSkus({ clientId, apiKey }) {
  const cid = String(clientId || '').trim();
  const key = String(apiKey || '').trim();
  if (!cid || !key) return [];

  const acc = [];
  let lastId = '';
  for (let safety = 0; safety < 500; safety++) {
    const body = {
      filter: { visibility: 'ALL' },
      limit: 1000,
    };
    if (lastId) body.last_id = lastId;

    const r = await fetch('https://api-seller.ozon.ru/v3/product/list', {
      method: 'POST',
      headers: {
        'Client-Id': cid,
        'Api-Key': key,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      throw new Error(`Ozon v3/product/list failed: ${r.status} ${t.substring(0, 300)}`);
    }
    const data = await r.json();
    const items = Array.isArray(data?.result?.items) ? data.result.items : [];
    for (const it of items) {
      const id = it?.product_id ?? it?.productId;
      if (id != null && String(id).trim() !== '') acc.push(String(id).trim());
    }
    const next = data?.result?.last_id ?? data?.result?.lastId;
    if (next != null && String(next).trim() !== '') {
      lastId = String(next).trim();
    } else if (items.length > 0) {
      const last = items[items.length - 1];
      const lid = last?.product_id ?? last?.productId;
      lastId = lid != null ? String(lid).trim() : '';
    } else {
      lastId = '';
    }
    const totalItems = ozonListTotal(data, NaN);
    if (
      items.length < 1000 ||
      !lastId ||
      (Number.isFinite(totalItems) && acc.length >= totalItems)
    ) {
      break;
    }
  }
  return [...new Set(acc)];
}

/**
 * Аналитика остатков (актуальный метод; заменяет v2/analytics/stock_on_warehouses).
 * @see https://api-seller.ozon.ru/v1/analytics/stocks — до 100 SKU за запрос.
 */
async function fetchOzonV1AnalyticsStocksAll({ clientId, apiKey, skus }) {
  const cid = String(clientId || '').trim();
  const key = String(apiKey || '').trim();
  const list = Array.isArray(skus) ? skus.map((s) => String(s).trim()).filter(Boolean) : [];
  if (!cid || !key || list.length === 0) return [];

  const allItems = [];
  const chunk = 100;
  for (let i = 0; i < list.length; i += chunk) {
    const part = list.slice(i, i + chunk);
    const r = await fetch('https://api-seller.ozon.ru/v1/analytics/stocks', {
      method: 'POST',
      headers: {
        'Client-Id': cid,
        'Api-Key': key,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ skus: part }),
    });
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      throw new Error(`Ozon v1/analytics/stocks failed: ${r.status} ${t.substring(0, 300)}`);
    }
    const data = await r.json();
    const items = Array.isArray(data?.result?.items)
      ? data.result.items
      : Array.isArray(data?.items)
        ? data.items
        : [];
    allItems.push(...items);
    /* eslint-disable no-await-in-loop */
    if (i + chunk < list.length) await new Promise((res) => setTimeout(res, 150));
    /* eslint-enable no-await-in-loop */
  }
  return allItems;
}

/** Fallback: старый отчёт (может не совпадать с аналитикой ЛК) */
async function fetchOzonStockOnWarehouses({ clientId, apiKey }) {
  const cid = String(clientId || '').trim();
  const key = String(apiKey || '').trim();
  if (!cid || !key) return [];

  const acc = [];
  const limit = 1000;
  let offset = 0;
  for (let safety = 0; safety < 200; safety++) {
    const r = await fetch('https://api-seller.ozon.ru/v2/analytics/stock_on_warehouses', {
      method: 'POST',
      headers: {
        'Client-Id': cid,
        'Api-Key': key,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        limit,
        offset,
        warehouse_type: 'ALL',
      }),
    });
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      throw new Error(`Ozon stock_on_warehouses failed: ${r.status} ${t.substring(0, 300)}`);
    }
    const data = await r.json();
    const rows = data?.result?.rows;
    const list = Array.isArray(rows) ? rows : [];
    acc.push(...list);
    if (list.length < limit) break;
    offset += limit;
  }
  return acc;
}

async function fetchOzonReturnsList({ clientId, apiKey, status }) {
  const cid = String(clientId || '').trim();
  const key = String(apiKey || '').trim();
  const st = String(status || '').trim();
  if (!cid || !key || !st) return [];

  const limit = 1000;
  let offset = 0;
  const acc = [];
  for (let safety = 0; safety < 200; safety++) {
    const r = await fetch('https://api-seller.ozon.ru/v1/returns/list', {
      method: 'POST',
      headers: {
        'Client-Id': cid,
        'Api-Key': key,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        filter: { status: st },
        limit,
        offset,
      }),
    });
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      throw new Error(`Ozon returns/list failed: ${r.status} ${t.substring(0, 300)}`);
    }
    const data = await r.json();
    const rows = Array.isArray(data?.returns) ? data.returns : [];
    acc.push(...rows);
    if (rows.length < limit) break;
    offset += limit;
  }
  return acc;
}

/**
 * Ключ товара для снапшота: offer_id (артикул), иначе Ozon product_id из поля sku в постинге —
 * так лучше совпадает с product_skus (sku и/или marketplace_product_id).
 */
function ozonPostingProductKey(p) {
  const offer = String(p?.offer_id ?? p?.offerId ?? '').trim();
  const sku = p?.sku != null && String(p.sku).trim() !== '' ? String(p.sku).trim() : '';
  return offer || sku;
}

/**
 * FBS-постинги «в пути к клиенту»: /v4/posting/fbs/list по статусам и по чанкам дат.
 * Окно 90 дней отрезало старые, но ещё не доставленные отправления — берём до ~400 дней чанками (как синк заказов).
 */
async function fetchOzonFbsPostingsByStatuses({ clientId, apiKey, statuses, daysBack = 400, chunkDays = 30 }) {
  const cid = String(clientId || '').trim();
  const key = String(apiKey || '').trim();
  const stList = Array.isArray(statuses) ? statuses.map((s) => String(s || '').trim()).filter(Boolean) : [];
  if (!cid || !key || stList.length === 0) return [];

  const now = new Date();
  const windowStart = new Date(now.getTime() - daysBack * 24 * 60 * 60 * 1000);
  const chunkMs = chunkDays * 24 * 60 * 60 * 1000;

  const byPosting = new Map();
  for (let t = windowStart.getTime(); t < now.getTime(); t += chunkMs) {
    const since = new Date(t);
    const to = new Date(Math.min(t + chunkMs, now.getTime()));

    for (const st of stList) {
      let cursor = '';
      /** v4: Limit must be in (0, 100] */
      const limit = 100;
      for (let safety = 0; safety < 500; safety++) {
        const r = await fetch('https://api-seller.ozon.ru/v4/posting/fbs/list', {
          method: 'POST',
          headers: {
            'Client-Id': cid,
            'Api-Key': key,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            dir: 'ASC',
            cursor,
            limit,
            filter: {
              since: since.toISOString(),
              to: to.toISOString(),
              statuses: [st],
            },
            with: {
              analytics_data: false,
              financial_data: false,
            },
            translit: false,
          }),
        });
        if (!r.ok) {
          const errText = await r.text().catch(() => '');
          throw new Error(`Ozon posting/fbs/list failed: ${r.status} ${errText.substring(0, 300)}`);
        }
        const data = await r.json();
        const rows = Array.isArray(data?.postings)
          ? data.postings
          : Array.isArray(data?.result?.postings)
            ? data.result.postings
            : [];
        for (const p of rows) {
          const pn = p?.posting_number;
          if (pn) byPosting.set(String(pn), p);
        }
        const hasNext = data?.has_next === true || data?.result?.has_next === true;
        const nextCursor = data?.cursor ?? data?.result?.cursor ?? '';
        if (!hasNext || !nextCursor || rows.length === 0) break;
        cursor = String(nextCursor);
      }
      /* eslint-disable no-await-in-loop */
      await new Promise((res) => setTimeout(res, 80));
      /* eslint-enable no-await-in-loop */
    }
  }
  return [...byPosting.values()];
}

async function resolveMarketplaceConfigsForSnapshot({ profileId, organizationId }) {
  // Если есть контекст организации — берём ключи из marketplace_cabinets (самый приоритетный/первый активный кабинет).
  if (organizationId != null && String(organizationId).trim() !== '') {
    const orgIdNum = Number(organizationId);
    if (Number.isFinite(orgIdNum) && orgIdNum > 0) {
      const cabinets = await findAllMarketplaceCabinets(orgIdNum).catch(() => []);
      const pickFirstActive = (type) =>
        (cabinets || []).find((c) => String(c?.marketplace_type).toLowerCase() === type && c?.is_active) || null;
      const oz = pickFirstActive('ozon');
      const wb = pickFirstActive('wildberries');
      const ym = pickFirstActive('yandex');
      return {
        marketplaces: {
          ozon: oz?.config || null,
          wildberries: wb?.config || null,
          yandex: ym?.config || null,
        },
      };
    }
  }

  // Фоллбек: общие интеграции профиля
  return await integrationsService.getAllConfigs(profileId ? { profileId } : {});
}

export async function runMarketplaceInventoryDailySnapshot({
  profileId = null,
  organizationId = null,
  onlyMarketplace = null,
} = {}) {
  if (!repositoryFactory.isUsingPostgreSQL()) {
    logger.info('[MP Inventory] Skipped: PostgreSQL disabled');
    return { ok: false, skipped: true, reason: 'postgres_disabled' };
  }

  const repo = repositoryFactory.getMarketplaceInventorySnapshotsRepository();
  const { marketplaces } = await resolveMarketplaceConfigsForSnapshot({ profileId, organizationId });

  const only = onlyMarketplace ? normMp(onlyMarketplace) : null;
  const enabled = [
    marketplaces?.ozon && Object.keys(marketplaces.ozon || {}).length ? 'ozon' : null,
    marketplaces?.wildberries && Object.keys(marketplaces.wildberries || {}).length ? 'wildberries' : null,
    marketplaces?.yandex && Object.keys(marketplaces.yandex || {}).length ? 'yandex' : null,
  ]
    .filter(Boolean)
    .filter((mp) => !only || normMp(mp) === only);

  if (only && enabled.length === 0) {
    return { ok: false, skipped: true, reason: 'no_credentials', marketplace: only };
  }

  const created = [];

  for (const mp of enabled) {
    const marketplace = normMp(mp);
    const snap = await repo.createSnapshot({
      profileId,
      organizationId,
      marketplace,
      source: 'daily-sync',
      notes: 'auto snapshot (stocks + in transit + returns)'
    });

    const lines = [];
    /** Срез ответа МП для сравнения с отчётами ЛК (без секретов). */
    let mpDiagnostics = null;
    try {
      if (marketplace === 'wildberries') {
        const items = await fetchWbWarehousesInventory(marketplaces?.wildberries?.api_key);
        const list = Array.isArray(items) ? items : [];
        const sumField = (field) => list.reduce((acc, it) => acc + toInt(it?.[field]), 0);
        const nmIdsForVendor = [
          ...new Set(
            list
              .map((row) => {
                const n = row?.nmId ?? row?.nmID;
                return n != null && String(n).trim() !== '' ? String(n).trim() : null;
              })
              .filter(Boolean)
          ),
        ];
        let vendorByNm = new Map();
        if (nmIdsForVendor.length > 0) {
          try {
            vendorByNm = await integrationsService.getWildberriesVendorCodeMapByNmIds(nmIdsForVendor, profileId);
          } catch (e) {
            logger.warn(`[MP Inventory] WB vendorCode map: ${e?.message || e}`);
          }
        }
        mpDiagnostics = {
          endpoint: 'POST /api/analytics/v1/stocks-report/wb-warehouses',
          hint:
            'Поле inWayToClient — остатки «к клиенту» по строкам склада×размер (не число заказов). Отчёт заказов в ЛК WB — другая выборка.',
          rowCount: list.length,
          sums: {
            quantity: sumField('quantity'),
            inWayToClient: sumField('inWayToClient'),
            inWayFromClient: sumField('inWayFromClient'),
          },
          vendorCodesResolved: vendorByNm.size,
          sampleItems: list.slice(0, 8).map((it) => {
            const nmKey =
              it?.nmId != null && String(it.nmId ?? it.nmID).trim() !== ''
                ? String(it.nmId ?? it.nmID).trim()
                : '';
            return {
              nmId: it?.nmId ?? it?.nmID,
              chrtId: it?.chrtId ?? it?.chrtID,
              wbVendorCode: nmKey ? vendorByNm.get(nmKey) ?? null : null,
              warehouseId: it?.warehouseId ?? it?.warehouseID,
              warehouseName: it?.warehouseName,
              quantity: it?.quantity,
              inWayToClient: it?.inWayToClient,
              inWayFromClient: it?.inWayFromClient,
            };
          }),
        };
        for (const it of list) {
          // WB /wb-warehouses: одна строка = размер (chrtId) в складе. В карточках и заказах в БД
          // часто в product_skus.sku лежит chrtId или nmId; для себестоимости храним оба, если есть.
          const nmRaw = it?.nmId ?? it?.nmID;
          const chrtRaw = it?.chrtId ?? it?.chrtID;
          const nmStr = nmRaw != null && String(nmRaw).trim() !== '' ? String(nmRaw).trim() : '';
          const chrtStr = chrtRaw != null && String(chrtRaw).trim() !== '' ? String(chrtRaw).trim() : '';
          const chrtNum = chrtStr ? Number(chrtStr) : NaN;
          let externalSku = '';
          if (nmStr && chrtStr && Number.isFinite(chrtNum) && chrtNum > 0) {
            externalSku = `${nmStr}:${chrtStr}`;
          } else if (nmStr) {
            externalSku = nmStr;
          } else {
            externalSku = chrtStr;
          }
          if (!externalSku) continue;
          const rawVc = nmStr ? vendorByNm.get(nmStr) : null;
          const wbVendorCode =
            rawVc != null && String(rawVc).trim() !== '' ? String(rawVc).trim() : null;
          const wid = it?.warehouseId ?? it?.warehouseID;
          const wname = String(it?.warehouseName || '').trim();
          const wh = wid != null && String(wid).trim() !== ''
            ? (wname ? `${String(wid).trim()} — ${wname}` : String(wid).trim())
            : (wname || null);

          const qty = toInt(it?.quantity);
          const toClient = toInt(it?.inWayToClient);
          const fromClient = toInt(it?.inWayFromClient);
          const wbLine = { externalSku, warehouseName: wh, wbVendorCode };
          if (qty) lines.push({ state: 'mp_warehouse', ...wbLine, quantity: qty });
          if (toClient) lines.push({ state: 'to_customer', ...wbLine, quantity: toClient });
          if (fromClient) lines.push({ state: 'returning', ...wbLine, quantity: fromClient });
        }
      } else if (marketplace === 'yandex') {
        const ycfg = marketplaces?.yandex || {};
        const token = yandexToken(ycfg.api_key);
        const campaigns = token ? await listYandexCampaigns(token) : [];
        const fboCampaigns = campaigns.filter((c) =>
          YM_FBO_PLACEMENTS.has(String(c?.placementType ?? c?.placement_type ?? '').trim().toUpperCase())
        );
        const warehouseNames = token && fboCampaigns.length ? await fetchYandexWarehouseNames(token) : new Map();
        let offerRows = 0;
        for (const camp of fboCampaigns) {
          const cid = camp?.id ?? camp?.campaignId;
          if (cid == null || String(cid).trim() === '') continue;
          const warehouses = await fetchYandexFboStocks(token, cid);
          for (const w of warehouses) {
            const whId = w?.warehouseId ?? w?.warehouseID;
            const wh =
              whId != null
                ? warehouseNames.get(String(whId)) || `Склад ${whId}`
                : null;
            const offers = Array.isArray(w?.offers) ? w.offers : [];
            offerRows += offers.length;
            for (const o of offers) {
              const externalSku = String(o?.offerId ?? '').trim();
              if (!externalSku) continue;
              const stocks = Array.isArray(o?.stocks) ? o.stocks : [];
              const fit = stocks.find((s) => String(s?.type || '').toUpperCase() === 'FIT');
              const qty = fit ? toInt(fit.count) : 0;
              if (qty) lines.push({ state: 'mp_warehouse', externalSku, warehouseName: wh, quantity: qty });
            }
          }
        }
        let returnsInTransit = 0;
        if (token && campaigns.length) {
          try {
            returnsInTransit = await appendYandexReturnLines({ token, campaigns, lines });
          } catch (e) {
            logger.warn(`[MP Inventory] YM returns: ${e?.message || e}`);
          }
        }
        mpDiagnostics = {
          endpoint: 'POST /v2/campaigns/{fbyCampaignId}/offers/stocks',
          hint: fboCampaigns.length
            ? 'Остатки магазина FBO (FBY): тип «Годный» на складах Маркета. Кабинет FBS не используется. Возвраты в пути — отдельно, и FBS, и FBY.'
            : 'Магазин FBO (FBY) по этому ключу не найден. Остатки FBS своего склада в отчёт не пишем. Возвраты в пути пишем отдельно.',
          campaigns: campaigns.map((c) => ({
            id: c?.id ?? c?.campaignId ?? null,
            placementType: c?.placementType ?? c?.placement_type ?? null,
            domain: c?.domain || null,
          })),
          offerRows,
          returnsInTransit,
        };
      } else if (marketplace === 'ozon') {
        const ocfg = marketplaces?.ozon || {};
        const clientId = ocfg.client_id ?? ocfg.clientId;
        const apiKey = ocfg.api_key ?? ocfg.apiKey;

        // 1) Остатки и «от клиента» — POST /v1/analytics/stocks (как в разделе аналитики ЛК).
        let usedV1 = false;
        try {
          const idSkus = await fetchOzonProductIdSkus({ clientId, apiKey });
          if (idSkus.length > 0) {
            const analyticsItems = await fetchOzonV1AnalyticsStocksAll({ clientId, apiKey, skus: idSkus });
            usedV1 = true;
            for (const row of analyticsItems || []) {
              const externalSku = String(row?.offer_id ?? row?.offerId ?? '').trim();
              if (!externalSku) continue;
              const whName = String(row?.warehouse_name ?? row?.warehouseName ?? '').trim();
              const clName = String(row?.cluster_name ?? row?.clusterName ?? '').trim();
              const wh =
                [whName, clName].filter(Boolean).join(' · ') ||
                String(row?.warehouse_id ?? row?.cluster_id ?? '').trim() ||
                'ozon';
              // available / inbound / returning / blocked — realtime-статусы analytics/stocks
              appendOzonAnalyticsStockLines(row, lines, { externalSku, warehouseName: wh });
            }
            logger.info(`[MP Inventory] Ozon v1/analytics/stocks: product_ids=${idSkus.length} rows=${analyticsItems.length}`);
          }
        } catch (e) {
          logger.warn(`[MP Inventory] Ozon v1 analytics stocks: ${e?.message || e}`);
        }

        if (!usedV1) {
          // Фоллбек: старый v2-отчёт (может расходиться с «Отчётом» в ЛК)
          const rows = await fetchOzonStockOnWarehouses({ clientId, apiKey });
          for (const row of rows || []) {
            const externalSku = String(row?.offer_id ?? row?.offerId ?? row?.item_code ?? row?.itemCode ?? '').trim();
            if (!externalSku) continue;
            const wh = String(row?.warehouse_name ?? row?.warehouseName ?? '').trim() || null;
            const free = toInt(row?.free_to_sell_amount ?? row?.freeToSellAmount);
            const reserved = toInt(row?.reserved_amount ?? row?.reservedAmount);
            const onMp = free + reserved;
            if (onMp) lines.push({ state: 'mp_warehouse', externalSku, warehouseName: wh, quantity: onMp });
          }
          const returns = await fetchOzonReturnsList({ clientId, apiKey, status: 'returned_to_ozon' }).catch(() => []);
          for (const ret of returns || []) {
            const prods = Array.isArray(ret?.products) ? ret.products : [];
            for (const p of prods) {
              const externalSku = String(p?.offer_id ?? p?.offerId ?? '').trim();
              if (!externalSku) continue;
              const qty = toInt(p?.quantity ?? 1);
              if (qty) lines.push({ state: 'returning', externalSku, warehouseName: 'returns', quantity: qty });
            }
          }
        }

        // 2) В пути к клиенту (Ozon FBS): считаем по posting/fbs/list статусам доставки.
        // API остатков stock_on_warehouses часто отдаёт in_transit=0 или другую семантику, поэтому берём из постингов.
        const toCustomerPostings = await fetchOzonFbsPostingsByStatuses({
          clientId,
          apiKey,
          statuses: [
            // Набор статусов Ozon, которые в нашем маппинге = "в доставке"
            'sent_by_seller',
            'driver_pickup',
            'delivering',
            'at_last_mile',
            'driving_to_pickup_point',
            'arrived_to_pickup_point',
            'delivery',
          ],
        }).catch(() => []);
        const postingList = Array.isArray(toCustomerPostings) ? toCustomerPostings : [];
        let unitsInTransitFromPostings = 0;
        let fbsReturns = 0;
        try {
          fbsReturns = await appendOzonFbsReturnLines({ clientId, apiKey, lines });
        } catch (e) {
          logger.warn(`[MP Inventory] Ozon FBS returns: ${e?.message || e}`);
        }
        for (const post of postingList) {
          const prods = Array.isArray(post?.products) ? post.products : [];
          for (const p of prods) {
            const externalSku = ozonPostingProductKey(p);
            if (!externalSku) continue;
            const qty = toInt(p?.quantity ?? 0);
            unitsInTransitFromPostings += qty;
            if (qty) lines.push({ state: 'to_customer', externalSku, warehouseName: 'fbs', quantity: qty });
          }
        }
        mpDiagnostics = {
          endpoint: 'POST https://api-seller.ozon.ru/v4/posting/fbs/list (несколько статусов «в доставке», окно дат)',
          hint:
            'Здесь — сумма quantity по товарам в FBS-постингах с логистическими статусами. Число заказов в ERM (in_transit) может отличаться: другой момент синка, FBO, частичные отмены, статус в ЛК.',
          postingsDistinct: postingList.length,
          productUnitsSum: unitsInTransitFromPostings,
          fbsReturns,
          samplePostings: postingList.slice(0, 6).map((post) => ({
            posting_number: post?.posting_number ?? post?.postingNumber,
            status: post?.status,
            substatus: post?.substatus ?? post?.subStatus,
            products: (Array.isArray(post?.products) ? post.products : []).map((p) => ({
              offer_id: p?.offer_id ?? p?.offerId,
              sku: p?.sku,
              quantity: p?.quantity,
            })),
          })),
        };
      }
    } catch (e) {
      logger.warn(`[MP Inventory] ${marketplace} snapshot fetch failed: ${e?.message || e}`);
    }

    const inserted = await repo.insertLines(snap.id, lines);
    created.push({
      marketplace,
      snapshotId: snap.id,
      linesInserted: inserted,
      diagnostics: mpDiagnostics,
    });
    logger.info(`[MP Inventory] snapshot created: mp=${marketplace} id=${snap.id} lines=${inserted}`);
  }

  return { ok: true, created };
}

export async function getLatestMarketplaceInventorySummary({ marketplace, profileId = null, organizationId = null }) {
  if (!repositoryFactory.isUsingPostgreSQL()) {
    return { snapshot: null, totals: [], costs: [] };
  }
  const repo = repositoryFactory.getMarketplaceInventorySnapshotsRepository();
  const snap = await repo.getLatestSnapshotByMarketplace(marketplace, { profileId, organizationId });
  if (!snap) return { snapshot: null, totals: [], costs: [] };
  const totals = await repo.getTotalsBySnapshotId(snap.id);
  const costs = await repo.getCostSumsBySnapshotId(snap.id, marketplace);
  return { snapshot: snap, totals, costs };
}

