import {
  getLatestMarketplaceInventorySummary,
  runMarketplaceInventoryDailySnapshot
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
const snapshotRefreshInflight = new Map();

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
  'Колонка «В пути к клиенту» в таблице — из последнего снапшота по API МП (WB: сумма inWayToClient по отчёту складов; Ozon: товары в FBS-постингах с логистическими статусами). Поле ermOrdersInDelivery — ваши заказы «В доставке» в ERM; расхождение обычно нормально. Срез ответа МП после «Обновить» — в mpApiDiagnostics.';

async function buildInventorySummaryPayload(req) {
  const profileId = req.user?.profileId ?? null;
  const orgHeader = req.get('x-organization-id') || req.get('X-Organization-Id');
  const organizationId = orgHeader != null && String(orgHeader).trim() !== '' ? Number(orgHeader) : null;
  const invRepo = repositoryFactory.getMarketplaceInventorySnapshotsRepository();
  const out = [];
  for (const mp of MARKETPLACES) {
    const m = normMp(mp);
    const data = await getLatestMarketplaceInventorySummary({ marketplace: m, profileId, organizationId });
    const costs = Array.isArray(data?.costs) ? data.costs : [];
    let ermInDelivery = null;
    if (profileId != null && String(profileId).trim() !== '') {
      const row = await invRepo.getToCustomerFromOrders({ profileId, marketplace: m }).catch(() => null);
      if (row) {
        ermInDelivery = {
          qty: Number(row.qty_sum ?? 0) || 0,
          costSum: row.cost_sum != null ? Number(row.cost_sum) : 0,
          matchedProducts: Number(row.matched_products ?? 0) || 0,
          note:
            'Это сумма quantity по заказам в ERM со статусом in_transit или shipped — для сравнения с колонкой «В пути к клиенту», которая считается из API маркетплейса (другая метрика).',
        };
      }
    }
    out.push({
      marketplace: m,
      snapshot: data?.snapshot ?? null,
      totals: data?.totals ?? [],
      costs: costs.map((r) => ({
        state: r.state,
        label: stateLabel(r.state),
        qty: Number(r.qty_sum ?? r.qty ?? 0) || 0,
        costSum: r.cost_sum != null ? Number(r.cost_sum) : 0,
        matchedProducts: Number(r.matched_products ?? 0) || 0,
      })),
      ermOrdersInDelivery: ermInDelivery,
    });
  }
  return { ok: true, data: out, comparisonNote: COMPARISON_NOTE };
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
      'Штуки — из последнего снимка API маркетплейса (склад, поставки, путь к клиенту, возвраты, проблемные). Рубли — штуки × себестоимость карточки, только если артикул снимка нашёлся в каталоге.',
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

