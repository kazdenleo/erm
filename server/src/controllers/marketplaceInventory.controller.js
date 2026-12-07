import {
  runMarketplaceInventoryDailySnapshot,
  sumFbsReturnsOffWarehouse,
} from '../services/marketplaceInventorySnapshots.service.js';
import repositoryFactory from '../config/repository-factory.js';

const MARKETPLACES = ['ozon', 'wildberries', 'yandex'];

function normMp(mp) {
  const m = String(mp || '').toLowerCase().trim();
  if (m === 'wb') return 'wildberries';
  if (m === 'ym' || m === 'yandexmarket') return 'yandex';
  return m;
}

function stateLabel(state) {
  const s = String(state || '').toLowerCase();
  if (s === 'mp_warehouse') return 'На складах МП';
  if (s === 'inbound') return 'В поставках / скоро на складе';
  if (s === 'to_customer') return 'В пути к клиенту';
  if (s === 'returning') return 'Возвраты / обратно';
  if (s === 'blocked') return 'Проблемные / прочие статусы';
  return s;
}

const HOME_REFRESH_MAX_AGE_MS = 15 * 60 * 1000;
const RETURNS_CACHE_MS = 15 * 60 * 1000;
const RETURNS_WAIT_MS = 8000;
const snapshotRefreshInflight = new Map();
const fbsReturnsCache = new Map();

function stateQty(bucket, state) {
  const row = bucket?.totals?.find((x) => x.state === state);
  return Number(row?.qty) || 0;
}

async function loadFbsReturns(profileId, organizationId) {
  const key = `${profileId || ''}:${organizationId || ''}`;
  const now = Date.now();
  const hit = fbsReturnsCache.get(key);
  if (hit && !hit.pending && now - hit.at < RETURNS_CACHE_MS) return hit.rows;
  if (hit?.pending) {
    const ready = await Promise.race([
      hit.pending,
      new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
    ]);
    return ready || hit.rows || [];
  }
  const pending = sumFbsReturnsOffWarehouse({ profileId, organizationId })
    .then((rows) => {
      const list = Array.isArray(rows) ? rows : [];
      fbsReturnsCache.set(key, { at: Date.now(), rows: list });
      return list;
    })
    .catch(() => {
      const list = hit?.rows || [];
      fbsReturnsCache.set(key, { at: Date.now() - RETURNS_CACHE_MS + 60 * 1000, rows: list });
      return list;
    });
  fbsReturnsCache.set(key, { at: hit?.at || 0, rows: hit?.rows || [], pending });
  const ready = await Promise.race([
    pending,
    new Promise((resolve) => setTimeout(() => resolve(null), RETURNS_WAIT_MS)),
  ]);
  return ready || hit?.rows || [];
}

async function snapshotsAreFresh({ profileId, organizationId, maxAgeMs }) {
  const invRepo = repositoryFactory.getMarketplaceInventorySnapshotsRepository();
  const now = Date.now();
  let seen = 0;
  for (const mp of MARKETPLACES) {
    const snap = await invRepo.getLatestSnapshotByMarketplace(mp, { profileId, organizationId });
    if (!snap?.created_at) continue;
    seen += 1;
    const age = now - new Date(snap.created_at).getTime();
    if (!Number.isFinite(age) || age > maxAgeMs) return false;
  }
  return seen > 0;
}

const COMPARISON_NOTE =
  '«На складе» — последний снимок склада маркетплейса. «К клиенту» по Ozon и Яндексу — ещё текущие заказы FBS (отгружен, в доставке, у курьера) и их себестоимость. Wildberries эти штуки уже отдаёт в inWayToClient / inWayFromClient, поэтому заказы FBS туда не прибавляются. «От клиента» — возвраты в пути из снимка.';

async function buildInventorySummaryPayload(req) {
  const profileId = req.user?.profileId ?? null;
  const orgHeader = req.get('x-organization-id') || req.get('X-Organization-Id');
  const organizationId = orgHeader != null && String(orgHeader).trim() !== '' ? Number(orgHeader) : null;
  const invRepo = repositoryFactory.getMarketplaceInventorySnapshotsRepository();
  const rows = await invRepo.getWidgetTotals({ profileId, organizationId });
  const byMp = new Map(MARKETPLACES.map((mp) => [mp, { snapshot: null, totals: [], costs: [] }]));
  for (const row of rows) {
    const mp = normMp(row.marketplace);
    const bucket = byMp.get(mp);
    if (!bucket) continue;
    if (!bucket.snapshot && row.created_at) {
      bucket.snapshot = { created_at: row.created_at, marketplace: mp };
    }
    const qty = Number(row.qty) || 0;
    const costSum = row.cost_sum != null ? Number(row.cost_sum) : 0;
    bucket.totals.push({ state: row.state, qty });
    bucket.costs.push({
      state: row.state,
      label: stateLabel(row.state),
      qty,
      costSum,
      matchedProducts: 0,
    });
  }
  const fbsRows = await invRepo.listFbsInTransitByProduct({ profileId });
  for (const row of fbsRows) {
    const mp = normMp(row.marketplace);
    const bucket = byMp.get(mp);
    if (!bucket) continue;
    addStateQty(bucket, 'to_customer', Number(row.qty) || 0, Number(row.cost_sum) || 0);
  }
  const needLiveReturns = ['ozon', 'yandex'].some((mp) => stateQty(byMp.get(mp), 'returning') <= 0);
  if (needLiveReturns) {
    const liveReturns = await loadFbsReturns(profileId, organizationId);
    for (const row of liveReturns) {
      const mp = normMp(row.marketplace);
      const bucket = byMp.get(mp);
      if (!bucket || stateQty(bucket, 'returning') > 0) continue;
      addStateQty(bucket, 'returning', Number(row.qty) || 0, Number(row.costSum) || 0);
    }
  }
  const out = MARKETPLACES.map((mp) => ({
    marketplace: mp,
    snapshot: byMp.get(mp).snapshot,
    totals: byMp.get(mp).totals,
    costs: byMp.get(mp).costs,
  }));
  return { ok: true, data: out, comparisonNote: COMPARISON_NOTE };
}

function addStateQty(bucket, state, qty, costSum) {
  const addQty = Number(qty) || 0;
  const addCost = Number(costSum) || 0;
  if (!addQty && !addCost) return;
  let total = bucket.totals.find((x) => x.state === state);
  if (!total) {
    total = { state, qty: 0 };
    bucket.totals.push(total);
  }
  total.qty += addQty;
  let cost = bucket.costs.find((x) => x.state === state);
  if (!cost) {
    cost = { state, label: stateLabel(state), qty: 0, costSum: 0, matchedProducts: 0 };
    bucket.costs.push(cost);
  }
  cost.qty += addQty;
  cost.costSum += addCost;
}

function stockRowKey(row) {
  const mp = String(row?.marketplace || '');
  const productId = row?.productId != null ? Number(row.productId) : row?.product_id != null ? Number(row.product_id) : null;
  if (Number.isFinite(productId) && productId > 0) return `${mp}:p:${productId}`;
  const sku = String(row?.externalSku || row?.erpSku || row?.erp_sku || row?.sku_key || '').trim();
  return `${mp}:s:${sku}`;
}

function detachFbsPostingTransit(row) {
  if (row.marketplace === 'wildberries') return;
  const places = Array.isArray(row.places) ? row.places : [];
  const keep = [];
  let stripQty = 0;
  for (const place of places) {
    if (place.state === 'to_customer' && String(place.warehouse || '').toLowerCase() === 'fbs') {
      stripQty += Number(place.qty) || 0;
    } else {
      keep.push(place);
    }
  }
  if (!stripQty) return;
  const prevQty = Number(row.qty.to_customer) || 0;
  const prevCost = Number(row.cost.to_customer) || 0;
  const stripCost = prevQty > 0 ? (prevCost * stripQty) / prevQty : 0;
  row.qty.to_customer = Math.max(0, prevQty - stripQty);
  row.qty.total = Math.max(0, (Number(row.qty.total) || 0) - stripQty);
  row.cost.to_customer = Math.max(0, prevCost - stripCost);
  row.cost.total = Math.max(0, (Number(row.cost.total) || 0) - stripCost);
  row.places = keep;
}

function addFbsOrderTransit(row, qty, cost) {
  const addQty = Number(qty) || 0;
  const addCost = Number(cost) || 0;
  if (!addQty && !addCost) return;
  row.qty.to_customer += addQty;
  row.qty.total += addQty;
  row.cost.to_customer += addCost;
  row.cost.total += addCost;
  row.places = [...(row.places || []), { state: 'to_customer', warehouse: 'Заказы FBS', qty: addQty }];
}

function fbsTransitRow(order) {
  const productId = order.product_id != null ? Number(order.product_id) : null;
  const qty = Number(order.qty) || 0;
  const cost = Number(order.cost_sum) || 0;
  const sku = order.erp_sku || '';
  return {
    marketplace: normMp(order.marketplace),
    productId: Number.isFinite(productId) && productId > 0 ? productId : null,
    matched: Number.isFinite(productId) && productId > 0,
    erpSku: sku,
    productName: order.product_name || '',
    externalSku: sku,
    wbVendorCode: '',
    snapshotAt: null,
    places: [{ state: 'to_customer', warehouse: 'Заказы FBS', qty }],
    qty: {
      mp_warehouse: 0,
      inbound: 0,
      to_customer: qty,
      returning: 0,
      blocked: 0,
      total: qty,
    },
    cost: {
      mp_warehouse: 0,
      inbound: 0,
      to_customer: cost,
      returning: 0,
      blocked: 0,
      total: cost,
    },
  };
}

function mapPlaces(raw) {
  let list = raw;
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw);
    } catch {
      list = [];
    }
  }
  if (!Array.isArray(list)) return [];
  return list
    .map((p) => ({
      state: String(p?.state || ''),
      warehouse: p?.warehouse != null ? String(p.warehouse) : '',
      qty: Number(p?.qty) || 0,
    }))
    .filter((p) => p.qty > 0 && p.state);
}

function mapStockRow(row) {
  const num = (v) => Number(v) || 0;
  const productId = row.product_id != null ? Number(row.product_id) : null;
  return {
    marketplace: normMp(row.marketplace),
    productId: Number.isFinite(productId) && productId > 0 ? productId : null,
    matched: productId != null && productId > 0,
    erpSku: row.erp_sku || '',
    productName: row.product_name || '',
    externalSku: row.external_sku || '',
    wbVendorCode: row.wb_vendor_code || '',
    snapshotAt: row.snapshot_at || null,
    places: mapPlaces(row.places),
    qty: {
      mp_warehouse: num(row.qty_warehouse),
      inbound: num(row.qty_inbound),
      to_customer: num(row.qty_to_customer),
      returning: num(row.qty_returning),
      blocked: num(row.qty_blocked),
      total: num(row.qty_total),
    },
    cost: {
      mp_warehouse: num(row.cost_warehouse),
      inbound: num(row.cost_inbound),
      to_customer: num(row.cost_to_customer),
      returning: num(row.cost_returning),
      blocked: num(row.cost_blocked),
      total: num(row.cost_total),
    },
  };
}

export async function getStockReport(req, res) {
  const profileId = req.user?.profileId ?? null;
  const orgHeader = req.get('x-organization-id') || req.get('X-Organization-Id');
  const organizationId = orgHeader != null && String(orgHeader).trim() !== '' ? Number(orgHeader) : null;
  const mpRaw = String(req.query?.marketplace || 'all').trim().toLowerCase();
  const marketplace = mpRaw === 'all' || mpRaw === '' ? null : normMp(mpRaw);
  if (marketplace && !MARKETPLACES.includes(marketplace)) {
    return res.status(400).json({ ok: false, message: 'Неизвестный маркетплейс' });
  }
  const q = String(req.query?.q || '').trim().slice(0, 120);
  const matchRaw = String(req.query?.match || 'all').trim().toLowerCase();
  const match = matchRaw === 'matched' || matchRaw === 'unmatched' ? matchRaw : 'all';

  const invRepo = repositoryFactory.getMarketplaceInventorySnapshotsRepository();
  const rowsRaw = await invRepo.listLatestStockByProduct({
    profileId,
    organizationId,
    marketplace,
    q,
    match,
  });
  const rows = rowsRaw.map(mapStockRow);
  for (const row of rows) detachFbsPostingTransit(row);
  const fbsOrders = await invRepo.listFbsInTransitByProduct({
    profileId,
    marketplace,
    q,
    match,
  });
  const byKey = new Map(rows.map((row) => [stockRowKey(row), row]));
  for (const order of fbsOrders) {
    const qty = Number(order.qty) || 0;
    const cost = Number(order.cost_sum) || 0;
    if (!qty && !cost) continue;
    const draft = fbsTransitRow(order);
    const existing = byKey.get(stockRowKey(draft));
    if (existing) {
      addFbsOrderTransit(existing, qty, cost);
      continue;
    }
    rows.push(draft);
    byKey.set(stockRowKey(draft), draft);
  }
  const summary = rows.reduce(
    (acc, row) => {
      acc.qty += row.qty.total;
      acc.cost += row.cost.total;
      acc.products += 1;
      if (!row.matched) acc.unmatchedQty += row.qty.total;
      return acc;
    },
    { qty: 0, cost: 0, products: 0, unmatchedQty: 0 }
  );
  const snapshots = [];
  const seen = new Set();
  for (const row of rows) {
    if (seen.has(row.marketplace)) continue;
    seen.add(row.marketplace);
    snapshots.push({ marketplace: row.marketplace, createdAt: row.snapshotAt });
  }
  return res.json({
    ok: true,
    snapshots,
    summary,
    rows,
    note:
      '«На складе» — снимок склада маркетплейса. «К клиенту» по Ozon и Яндексу включает текущие заказы FBS (отгружен, в доставке, у курьера). Wildberries путь к клиенту и обратно уже берёт из отчёта складов. Рубли — штуки × себестоимость карточки.',
  });
}

export async function getSummary(req, res) {
  const canManage =
    req.user?.role === 'admin' ||
    !!(req.user?.isProfileAdmin ?? req.user?.is_profile_admin) ||
    String(req.user?.accountRole ?? req.user?.account_role ?? '').toLowerCase() === 'admin';
  if (!canManage) {
    return res.status(403).json({ ok: false, message: 'Доступно только администратору аккаунта' });
  }

  const payload = await buildInventorySummaryPayload(req);
  return res.json(payload);
}

export async function runNow(req, res) {
  const canManage =
    req.user?.role === 'admin' ||
    !!(req.user?.isProfileAdmin ?? req.user?.is_profile_admin) ||
    String(req.user?.accountRole ?? req.user?.account_role ?? '').toLowerCase() === 'admin';
  if (!canManage) {
    return res.status(403).json({ ok: false, message: 'Доступно только администратору аккаунта' });
  }

  const profileId = req.user?.profileId ?? null;
  const orgHeader = req.get('x-organization-id') || req.get('X-Organization-Id');
  const organizationId = orgHeader != null && String(orgHeader).trim() !== '' ? Number(orgHeader) : null;
  const force = req.body?.force === true;
  const refreshKey = `${profileId || ''}:${organizationId || ''}`;
  if (!force) {
    const fresh = await snapshotsAreFresh({
      profileId,
      organizationId,
      maxAgeMs: HOME_REFRESH_MAX_AGE_MS,
    });
    if (fresh) {
      const payload = await buildInventorySummaryPayload(req);
      return res.json({ ...payload, skipped: true });
    }
  }
  let job = snapshotRefreshInflight.get(refreshKey);
  if (!job) {
    job = runMarketplaceInventoryDailySnapshot({ profileId, organizationId }).finally(() => {
      snapshotRefreshInflight.delete(refreshKey);
    });
    snapshotRefreshInflight.set(refreshKey, job);
  }
  const snapResult = await job;
  const mpApiDiagnostics = {};
  for (const c of snapResult?.created || []) {
    if (c?.marketplace && c?.diagnostics) mpApiDiagnostics[c.marketplace] = c.diagnostics;
  }
  const payload = await buildInventorySummaryPayload(req);
  return res.json({ ...payload, mpApiDiagnostics });
}

