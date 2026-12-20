/**
 * Сессии расчёта закупки FBO: хранение до полного оформления закупок, частичные закупки у разных поставщиков.
 */

import crypto from 'crypto';
import { query, transaction } from '../config/database.js';
import repositoryFactory from '../config/repository-factory.js';
import fboSuppliesPurchaseCalcService from './fboSuppliesPurchaseCalc.service.js';
import purchasesService from './purchases.service.js';
import fboSupplyReserveService from './fboSupplyReserve.service.js';
import { isProfileSupplierSyncEnabled } from '../utils/profileSupplierSync.js';
import { parseMaxWaitDays, planFboLeadPurchaseGroups } from './fboSupplierLeadPurchase.service.js';
import { trySubmitPurchaseToSupplier } from './supplierOrderPlacement.service.js';

function normalizeProfileId(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'string' ? parseInt(v, 10) : Number(v);
  return Number.isNaN(n) ? null : n;
}

function normalizeSupplyIds(ids) {
  const list = Array.isArray(ids) ? ids : [];
  const out = [];
  for (const raw of list) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  out.sort((a, b) => a - b);
  return out;
}

function supplyIdsHash(supplyIds) {
  return crypto.createHash('sha256').update(supplyIds.join(',')).digest('hex');
}

function cellPartDemand(part, cell) {
  const kits = Math.max(0, Math.floor(Number(part?.quantity) || 0));
  const perKit = Math.max(1, Math.floor(Number(part?.perKit) || Number(cell?.perKit) || 1));
  if (cell?.isKitComponent || part?.perKit) return kits * perKit;
  return kits;
}

/** Сколько штук строки расчёта нужно закрыть резервом по каждой поставке сессии. */
export function purchaseReserveTargets(row, supplyIds) {
  if (!row || row.rowType === 'kit' || row.isKitHeader) return [];
  const cells = row.supplyCells || {};
  const order = Array.isArray(supplyIds) && supplyIds.length ? supplyIds : Object.keys(cells);
  const targets = [];
  for (const supplyId of order) {
    const cell = cells[supplyId] ?? cells[String(supplyId)];
    if (!cell) continue;
    const parts = Array.isArray(cell.parts) && cell.parts.length ? cell.parts : [cell];
    for (const part of parts) {
      const supplyItemId = Number(part?.supplyItemId);
      const demand = cellPartDemand(part, cell);
      if (!Number.isFinite(supplyItemId) || supplyItemId < 1 || demand < 1) continue;
      const kitProductId = Number(part?.kitProductId || cell?.kitProductId || row?.kitProductId);
      targets.push({
        supplyId: Number(supplyId),
        supplyItemId,
        demand,
        kitProductId: Number.isFinite(kitProductId) && kitProductId > 0 ? kitProductId : null,
      });
    }
  }
  return targets;
}

function sortSessionPurchaseRows(rows) {
  const groups = [];
  let current = null;
  for (const row of rows) {
    if (row.rowType === 'kit' || row.isKitHeader) {
      current = { header: row, components: [] };
      groups.push(current);
      continue;
    }
    if (row.rowType === 'component' && current) {
      current.components.push(row);
      continue;
    }
    current = null;
    groups.push({ header: null, components: [row] });
  }
  groups.sort((ga, gb) => {
    const aDone = ga.header
      ? ga.components.every((r) => r.purchaseComplete)
      : ga.components[0]?.purchaseComplete;
    const bDone = gb.header
      ? gb.components.every((r) => r.purchaseComplete)
      : gb.components[0]?.purchaseComplete;
    if (aDone !== bDone) return aDone ? 1 : -1;
    const aName = ga.header?.productName || ga.components[0]?.productName || '';
    const bName = gb.header?.productName || gb.components[0]?.productName || '';
    return String(aName).localeCompare(String(bName), 'ru');
  });
  const out = [];
  for (const g of groups) {
    if (g.header) out.push(g.header);
    out.push(...g.components);
  }
  return out;
}

function applyRowState(calc, rowStateMaps) {
  const isPurchasable = (row) => row.rowType !== 'kit' && !row.isKitHeader;
  const byKey = rowStateMaps?.byKey || rowStateMaps || new Map();
  const byProductId = rowStateMaps?.byProductId || new Map();
  const productRowCount = new Map();
  for (const row of calc.rows || []) {
    if (!isPurchasable(row) || !row.productId) continue;
    const pid = Number(row.productId);
    productRowCount.set(pid, (productRowCount.get(pid) || 0) + 1);
  }
  const lookupCtx = {
    byKey,
    byProductId,
    unboughtByProductId: rowStateMaps?.unboughtByProductId || new Map(),
    productRowCount,
  };

  const rows = sortSessionPurchaseRows(
    (calc.rows || []).map((row) => {
    if (!isPurchasable(row)) {
      return {
        ...row,
        purchasedQty: 0,
        unboughtQty: 0,
        remainingToPurchase: 0,
        needsSupplyFix: false,
        lineCostTotal: 0,
        purchaseComplete: true,
      };
    }
    const purchasedQty = resolvePurchasedQty(row, lookupCtx);
    const unboughtQty = resolveUnboughtQty(row, lookupCtx);
    const needQty = Math.max(0, Number(row.toPurchase) || 0);
    const remainingToPurchase = Math.max(0, needQty - purchasedQty);
    const cost = Number(row.cost) || 0;
    const lineCostTotal = Math.round(remainingToPurchase * cost * 100) / 100;
    return {
      ...row,
      purchasedQty,
      unboughtQty,
      remainingToPurchase,
      needsSupplyFix: unboughtQty > 0 && remainingToPurchase > 0,
      lineCostTotal,
      purchaseComplete: needQty === 0 || remainingToPurchase === 0,
    };
    })
  );

  const marked = markKitHeadersSupplyFix(rows, isPurchasable);
  rows.length = 0;
  rows.push(...marked);

  const purchasableRows = rows.filter(isPurchasable);
  const totals = purchasableRows.reduce(
    (acc, r) => {
      acc.toPurchaseQty += r.remainingToPurchase || 0;
      acc.purchasedQty += r.purchasedQty || 0;
      acc.needQty += Math.max(0, Number(r.toPurchase) || 0);
      acc.costSum += r.lineCostTotal || 0;
      return acc;
    },
    { toPurchaseQty: 0, purchasedQty: 0, needQty: 0, costSum: 0 }
  );
  totals.costSum = Math.round(totals.costSum * 100) / 100;

  const pendingRows = purchasableRows.filter(
    (r) => (Number(r.toPurchase) || 0) > 0 && (Number(r.remainingToPurchase) || 0) > 0 && r.productId
  );
  const hadNeed = purchasableRows.some((r) => (Number(r.toPurchase) || 0) > 0);
  const allComplete = hadNeed && pendingRows.length === 0;
  const supplyFixPositions = purchasableRows.filter((r) => r.needsSupplyFix).length;

  return {
    ...calc,
    rows,
    totals,
    allComplete,
    pendingPositions: pendingRows.length,
    supplyFixPositions,
  };
}

async function loadRowStateMap(sessionId) {
  const r = await query(
    `SELECT row_key, product_id, purchased_qty, unbought_qty
     FROM fbo_purchase_calc_row_state
     WHERE session_id = $1`,
    [sessionId]
  );
  const byKey = new Map();
  const byProductId = new Map();
  const unboughtByProductId = new Map();
  for (const row of r.rows || []) {
    const purchasedQty = Number(row.purchased_qty) || 0;
    const unboughtQty = Number(row.unbought_qty) || 0;
    byKey.set(String(row.row_key), {
      purchasedQty,
      unboughtQty,
      productId: row.product_id != null ? Number(row.product_id) : null,
    });
    const pid = row.product_id != null ? Number(row.product_id) : null;
    if (pid != null && pid > 0) {
      byProductId.set(pid, (byProductId.get(pid) || 0) + purchasedQty);
      unboughtByProductId.set(pid, (unboughtByProductId.get(pid) || 0) + unboughtQty);
    }
  }
  return { byKey, byProductId, unboughtByProductId };
}

function markKitHeadersSupplyFix(rows, isPurchasable) {
  const groups = [];
  let current = null;
  for (const row of rows || []) {
    if (row.rowType === 'kit' || row.isKitHeader) {
      current = { header: row, components: [] };
      groups.push(current);
      continue;
    }
    if (row.rowType === 'component' && current) {
      current.components.push(row);
      continue;
    }
    current = null;
  }
  const headerKeys = new Set();
  for (const g of groups) {
    if (g.header && g.components.some((c) => isPurchasable(c) && c.needsSupplyFix)) {
      headerKeys.add(g.header.key);
    }
  }
  if (!headerKeys.size) return rows;
  return rows.map((row) =>
    headerKeys.has(row.key) ? { ...row, needsSupplyFix: true } : row
  );
}

function resolvePurchasedQty(row, { byKey, byProductId, productRowCount }) {
  const direct = byKey.get(String(row.key));
  if (direct) return Math.max(0, Number(direct.purchasedQty) || 0);

  const pid = row.productId != null ? Number(row.productId) : null;
  if (!pid || pid < 1) return 0;

  const legacyKey = `p:${pid}`;
  const legacy = byKey.get(legacyKey);
  if (legacy) return Math.max(0, Number(legacy.purchasedQty) || 0);

  if ((productRowCount.get(pid) || 0) === 1) {
    return Math.max(0, Number(byProductId.get(pid)) || 0);
  }
  return 0;
}

function resolveUnboughtQty(row, { byKey, unboughtByProductId, productRowCount }) {
  const direct = byKey.get(String(row.key));
  if (direct) return Math.max(0, Number(direct.unboughtQty) || 0);

  const pid = row.productId != null ? Number(row.productId) : null;
  if (!pid || pid < 1) return 0;

  const legacyKey = `p:${pid}`;
  const legacy = byKey.get(legacyKey);
  if (legacy) return Math.max(0, Number(legacy.unboughtQty) || 0);

  if ((productRowCount.get(pid) || 0) === 1) {
    return Math.max(0, Number(unboughtByProductId?.get(pid)) || 0);
  }
  return 0;
}

function normalizeDeclinedItems(declined) {
  const out = [];
  for (const it of Array.isArray(declined) ? declined : []) {
    const rowKey = String(it?.rowKey ?? it?.row_key ?? '').trim();
    const productId = parseInt(it?.productId ?? it?.product_id, 10);
    const quantity = Math.max(0, parseInt(it?.quantity, 10) || 0);
    if (!rowKey || !productId || Number.isNaN(productId) || quantity < 1) continue;
    out.push({ rowKey, productId, quantity });
  }
  return out;
}

async function addUnboughtQty(client, sessionId, items) {
  for (const li of items || []) {
    const qty = Math.max(0, parseInt(li?.quantity, 10) || 0);
    const rowKey = String(li?.rowKey || '').trim();
    const productId = Number(li?.productId);
    if (!rowKey || !Number.isFinite(productId) || productId < 1 || qty < 1) continue;
    await client.query(
      `INSERT INTO fbo_purchase_calc_row_state (session_id, row_key, product_id, purchased_qty, unbought_qty)
       VALUES ($1, $2, $3, 0, $4)
       ON CONFLICT (session_id, row_key)
       DO UPDATE SET
         product_id = COALESCE(EXCLUDED.product_id, fbo_purchase_calc_row_state.product_id),
         unbought_qty = fbo_purchase_calc_row_state.unbought_qty + EXCLUDED.unbought_qty,
         updated_at = CURRENT_TIMESTAMP`,
      [sessionId, rowKey, productId, qty]
    );
  }
}

async function assertSessionInProfile(client, sessionId, profileId) {
  const r = await client.query(
    `SELECT id, status, supply_ids FROM fbo_purchase_calc_sessions
     WHERE id = $1 AND profile_id = $2`,
    [sessionId, profileId]
  );
  const row = r.rows?.[0];
  if (!row) {
    const err = new Error('Сессия расчёта не найдена');
    err.statusCode = 404;
    throw err;
  }
  return row;
}

/** Поставки, после которых расчёт больше не нужен. */
const CALC_SESSION_FINISHED_SUPPLY_STATUSES = ['shipped', 'closed', 'return'];

class FboPurchaseCalcSessionService {
  /**
   * Удалить расчёты, у которых все связанные поставки отгружены/закрыты/возврат
   * (или поставок уже нет в БД). Закупки не трогаем.
   */
  async purgeSessionsForFinishedSupplies({ profileId } = {}) {
    const pid = normalizeProfileId(profileId);
    const params = [CALC_SESSION_FINISHED_SUPPLY_STATUSES];
    let sql = `
      DELETE FROM fbo_purchase_calc_sessions s
      WHERE NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements_text(COALESCE(s.supply_ids, '[]'::jsonb)) AS elem(txt)
        INNER JOIN fbo_supplies fs
          ON fs.id = NULLIF(TRIM(elem.txt), '')::bigint
        WHERE fs.status <> ALL($1::text[])
      )`;
    if (pid != null) {
      params.push(pid);
      sql += ` AND s.profile_id = $${params.length}`;
    }
    sql += ` RETURNING s.id`;
    const r = await query(sql, params);
    return {
      deletedIds: (r.rows || []).map((row) => Number(row.id)).filter((id) => Number.isFinite(id)),
    };
  }

  async listOpen({ profileId } = {}) {
    const pid = normalizeProfileId(profileId);
    try {
      await this.purgeSessionsForFinishedSupplies({ profileId: pid });
    } catch (e) {
      console.warn(
        '[FboPurchaseCalcSession] purge on listOpen:',
        e?.message || e
      );
    }
    const params = [];
    let sql = `SELECT s.id, s.supply_ids, s.status, s.created_at, s.updated_at,
              (SELECT COUNT(*)::int FROM fbo_purchase_calc_row_state rs WHERE rs.session_id = s.id) AS state_rows,
              (SELECT COALESCE(SUM(rs.purchased_qty), 0)::int FROM fbo_purchase_calc_row_state rs WHERE rs.session_id = s.id) AS purchased_qty
       FROM fbo_purchase_calc_sessions s
       WHERE s.status = 'open'`;
    if (pid != null) {
      params.push(pid);
      sql += ` AND s.profile_id = $${params.length}`;
    }
    sql += ` ORDER BY s.updated_at DESC`;
    const r = await query(sql, params);
    return (r.rows || []).map((row) => {
      const supplyIds = normalizeSupplyIds(row.supply_ids);
      const purchasedQty = Number(row.purchased_qty) || 0;
      return {
        id: Number(row.id),
        supplyIds,
        status: row.status,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        purchasedQty,
        hasPurchaseProgress: purchasedQty > 0 || (Number(row.state_rows) || 0) > 0,
        canDelete: true,
      };
    });
  }

  /** Найти открытую сессию или создать новую по набору поставок. Склад задаётся здесь и дальше не меняется со страницы расчёта. */
  async openOrCreate(supplyIds, { profileId, userId, warehouseId } = {}) {
    const pid = normalizeProfileId(profileId);
    if (!pid) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const ids = normalizeSupplyIds(supplyIds);
    if (!ids.length) {
      const err = new Error('Укажите хотя бы одну поставку FBO');
      err.statusCode = 400;
      throw err;
    }
    const requested = Number(warehouseId);
    if (!Number.isFinite(requested) || requested <= 0) {
      const err = new Error('Выберите склад: остатки и закупки в пути считаются по нему.');
      err.statusCode = 400;
      err.code = 'WAREHOUSE_REQUIRED';
      throw err;
    }
    const stockWarehouse = await fboSuppliesPurchaseCalcService.resolveStockWarehouse(pid, {
      warehouseId: requested,
    });
    const hash = supplyIdsHash(ids);

    return transaction(async (client) => {
      const existing = await client.query(
        `SELECT id, warehouse_id FROM fbo_purchase_calc_sessions
         WHERE profile_id = $1 AND supply_ids_hash = $2 AND status = 'open'
         LIMIT 1`,
        [pid, hash]
      );
      if (existing.rows?.[0]?.id) {
        const sessionId = Number(existing.rows[0].id);
        await client.query(
          `UPDATE fbo_purchase_calc_sessions
           SET warehouse_id = $2, updated_at = CURRENT_TIMESTAMP
           WHERE id = $1 AND warehouse_id IS DISTINCT FROM $2`,
          [sessionId, stockWarehouse.id]
        );
        return { id: sessionId, created: false, supplyIds: ids, warehouseId: stockWarehouse.id };
      }

      const ins = await client.query(
        `INSERT INTO fbo_purchase_calc_sessions (profile_id, supply_ids, supply_ids_hash, warehouse_id)
         VALUES ($1, $2::jsonb, $3, $4)
         RETURNING id`,
        [pid, JSON.stringify(ids), hash, stockWarehouse.id]
      );
      return {
        id: Number(ins.rows[0].id),
        created: true,
        supplyIds: ids,
        warehouseId: stockWarehouse.id,
      };
    });
  }

  /** Актуальный расчёт + прогресс закупок по сессии. */
  async getSessionView(sessionId, { profileId, supplierId = null } = {}) {
    const pid = normalizeProfileId(profileId);
    if (!pid) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const sid = parseInt(sessionId, 10);
    if (!sid || Number.isNaN(sid)) {
      const err = new Error('Некорректный ID сессии');
      err.statusCode = 400;
      throw err;
    }

    const head = await query(
      `SELECT id, supply_ids, status, created_at, updated_at, completed_at, warehouse_id
       FROM fbo_purchase_calc_sessions
       WHERE id = $1 AND profile_id = $2`,
      [sid, pid]
    );
    const session = head.rows?.[0];
    if (!session) {
      const err = new Error('Сессия расчёта не найдена');
      err.statusCode = 404;
      throw err;
    }

    const supplyIds = normalizeSupplyIds(session.supply_ids);
    let stockWarehouse = null;
    if (session.warehouse_id != null) {
      try {
        stockWarehouse = await fboSuppliesPurchaseCalcService.resolveStockWarehouse(pid, {
          warehouseId: session.warehouse_id,
        });
      } catch (e) {
        if (e.statusCode !== 400) throw e;
      }
    }
    if (!stockWarehouse) {
      return {
        session: {
          id: sid,
          supplyIds,
          status: session.status,
          createdAt: session.created_at,
          updatedAt: session.updated_at,
          completedAt: session.completed_at,
          canDelete: true,
        },
        calc: null,
        needsWarehouse: true,
        purchaseLinks: [],
      };
    }
    const calc = await fboSuppliesPurchaseCalcService.calculate(supplyIds, {
      profileId: pid,
      supplierId,
      warehouseId: stockWarehouse.id,
    });
    const rowStateMaps = await loadRowStateMap(sid);
    const merged = applyRowState(calc, rowStateMaps);

    const linksR = await query(
      `SELECT l.id, l.purchase_id, l.supplier_id, l.items, l.created_at, s.name AS supplier_name
       FROM fbo_purchase_calc_purchase_links l
       LEFT JOIN suppliers s ON s.id = l.supplier_id
       WHERE l.session_id = $1
       ORDER BY l.created_at DESC`,
      [sid]
    );

    if (merged.allComplete && session.status === 'open') {
      await query(
        `UPDATE fbo_purchase_calc_sessions
         SET status = 'completed', completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND status = 'open'`,
        [sid]
      );
      session.status = 'completed';
    }

    return {
      session: {
        id: sid,
        supplyIds,
        status: session.status,
        createdAt: session.created_at,
        updatedAt: session.updated_at,
        completedAt: session.completed_at,
        canDelete: true,
      },
      calc: merged,
      purchaseLinks: (linksR.rows || []).map((l) => ({
        id: Number(l.id),
        purchaseId: Number(l.purchase_id),
        supplierId: l.supplier_id != null ? Number(l.supplier_id) : null,
        supplierName: l.supplier_name,
        items: l.items,
        createdAt: l.created_at,
      })),
    };
  }

  /**
   * Удалить сессию расчёта. Созданные закупки не трогаем — только книгу расчёта.
   */
  async deleteSession(sessionId, { profileId } = {}) {
    const pid = normalizeProfileId(profileId);
    if (!pid) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const sid = parseInt(sessionId, 10);
    if (!sid || Number.isNaN(sid)) {
      const err = new Error('Некорректный ID сессии');
      err.statusCode = 400;
      throw err;
    }

    return transaction(async (client) => {
      await assertSessionInProfile(client, sid, pid);
      await client.query(`DELETE FROM fbo_purchase_calc_sessions WHERE id = $1 AND profile_id = $2`, [
        sid,
        pid,
      ]);
      return { id: sid, deleted: true };
    });
  }

  /**
   * FBO + API поставщика: закупки по складам в пределах срока, сразу отправка.
   * Неотправленная закупка удаляется, в сессии остаётся только принятое количество.
   */
  async _createLeadPurchases({
    sid,
    pid,
    supId,
    organizationId,
    warehouseId,
    userId,
    maxWaitDays,
    supplyLabel,
    linkItems,
    reserveLines,
    declined = [],
  }) {
    const byProduct = new Map();
    for (const li of linkItems) {
      const prev = byProduct.get(li.productId);
      if (prev) prev.quantity += li.quantity;
      else {
        byProduct.set(li.productId, {
          productId: li.productId,
          quantity: li.quantity,
          sku: li.sku || '',
        });
      }
    }

    const plan = await planFboLeadPurchaseGroups({
      supplierId: supId,
      profileId: pid,
      warehouseId,
      needs: [...byProduct.values()],
      maxWaitDays,
    });

    if (!plan.groups.length) {
      const detail = plan.uncovered
        .map((u) => `${u.sku || u.productId}: ${u.missing} шт.`)
        .join(', ');
      const err = new Error(
        detail
          ? `В срок ${maxWaitDays} дн. поставщик не закрывает позиции. Не хватило: ${detail}`
          : `В срок ${maxWaitDays} дн. у поставщика нет нужного остатка`
      );
      err.statusCode = 400;
      throw err;
    }

    const successful = [];
    const failedNotes = [];
    for (const group of plan.groups) {
      let created;
      try {
        created = await purchasesService.create(
        {
          supplierId: supId,
          organizationId: organizationId != null ? Number(organizationId) : null,
          warehouseId: warehouseId != null ? Number(warehouseId) : null,
          items: group.items,
          note: `FBO расчёт №${sid}, поставки: ${supplyLabel}, ждать ${maxWaitDays} дн., склад ${group.warehouseName}`,
          supplierWarehouseName: group.warehouseName,
          shipDate: group.shipDate,
          plannedDeliveryDate: group.plannedDeliveryDate,
        },
        { userId, profileId: pid, lightIncoming: true }
        );
      } catch (e) {
        failedNotes.push(`${group.warehouseName}: ${e?.message || 'не удалось создать закупку'}`);
        continue;
      }
      const purchaseId = created?.id;
      let submit = { submitted: false, message: 'Поставщик не принял заказ' };
      try {
        submit = await trySubmitPurchaseToSupplier({
          purchaseId,
          supplierId: supId,
          profileId: pid,
        });
      } catch (e) {
        submit = { submitted: false, message: e?.message || String(e) };
      }
      const assumedSent =
        submit?.ambiguousSuccess || submit?.reason === 'ambiguous_assumed_submitted';
      if (!submit?.submitted && !assumedSent) {
        if (purchaseId) {
          await purchasesService.deletePurchase(purchaseId, { profileId: pid }).catch(() => {});
        }
        failedNotes.push(
          `${group.warehouseName}: ${submit?.message || 'не отправлено'}`
        );
        continue;
      }
      successful.push({
        purchaseId,
        group,
        message: submit?.message || null,
      });
    }

    if (!successful.length) {
      const err = new Error(
        failedNotes[0] || 'Не удалось отправить заказ поставщику'
      );
      err.statusCode = 400;
      throw err;
    }

    const remaining = linkItems.map((li, index) => ({
      rowKey: li.rowKey,
      productId: li.productId,
      quantity: li.quantity,
      sku: li.sku || '',
      targets: reserveLines[index]?.targets || [],
    }));
    const declinedItems = normalizeDeclinedItems(declined);
    const purchases = [];

    for (const ok of successful) {
      const taken = [];
      for (const item of ok.group.items) {
        let need = item.quantity;
        for (const row of remaining) {
          if (need < 1) break;
          if (row.productId !== item.productId || row.quantity < 1) continue;
          const take = Math.min(row.quantity, need);
          taken.push({
            rowKey: row.rowKey,
            productId: row.productId,
            quantity: take,
            targets: row.targets,
          });
          row.quantity -= take;
          need -= take;
        }
      }
      if (!taken.length || !ok.purchaseId) continue;

      await transaction(async (client) => {
        await assertSessionInProfile(client, sid, pid);
        for (const li of taken) {
          await client.query(
            `INSERT INTO fbo_purchase_calc_row_state (session_id, row_key, product_id, purchased_qty)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (session_id, row_key)
             DO UPDATE SET
               product_id = EXCLUDED.product_id,
               purchased_qty = fbo_purchase_calc_row_state.purchased_qty + EXCLUDED.purchased_qty,
               updated_at = CURRENT_TIMESTAMP`,
            [sid, li.rowKey, li.productId, li.quantity]
          );
        }
        await client.query(
          `INSERT INTO fbo_purchase_calc_purchase_links (session_id, purchase_id, supplier_id, items)
           VALUES ($1, $2, $3, $4::jsonb)`,
          [
            sid,
            ok.purchaseId,
            supId,
            JSON.stringify(
              taken.map((li) => ({
                rowKey: li.rowKey,
                productId: li.productId,
                quantity: li.quantity,
              }))
            ),
          ]
        );
        await client.query(
          `UPDATE fbo_purchase_calc_sessions SET updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
          [sid]
        );
      });

      try {
        await fboSupplyReserveService.reservePurchasedQtyForSupplies({
          profileId: pid,
          purchaseId: ok.purchaseId,
          warehouseId: warehouseId != null ? Number(warehouseId) : null,
          lines: taken.map((li) => ({
            productId: li.productId,
            quantity: li.quantity,
            targets: li.targets,
          })),
        });
      } catch (err) {
        console.warn('[FBO purchase reserve]', err?.message || err);
      }

      purchases.push({
        id: ok.purchaseId,
        warehouseName: ok.group.warehouseName,
        plannedDeliveryDate: ok.group.plannedDeliveryDate,
        shipDate: ok.group.shipDate,
        message: ok.message,
      });
    }

    const boughtByProduct = new Map();
    for (const ok of successful) {
      for (const item of ok.group.items) {
        boughtByProduct.set(
          item.productId,
          (boughtByProduct.get(item.productId) || 0) + item.quantity
        );
      }
    }
    const uncovered = [];
    for (const need of byProduct.values()) {
      const bought = boughtByProduct.get(need.productId) || 0;
      if (bought >= need.quantity) continue;
      uncovered.push({
        productId: need.productId,
        sku: need.sku || '',
        requested: need.quantity,
        bought,
        missing: need.quantity - bought,
      });
    }

    const leftover = remaining
      .filter((row) => (Number(row.quantity) || 0) > 0)
      .map((row) => ({
        rowKey: row.rowKey,
        productId: row.productId,
        quantity: Number(row.quantity) || 0,
      }));
    if (declinedItems.length || leftover.length) {
      await transaction(async (client) => {
        await assertSessionInProfile(client, sid, pid);
        await addUnboughtQty(client, sid, [...declinedItems, ...leftover]);
      });
    }

    const after = await this.getSessionView(sid, { profileId: pid });
    return {
      purchaseId: purchases[0]?.id ?? null,
      purchaseIds: purchases.map((p) => p.id),
      purchases,
      uncovered,
      submitNotes: failedNotes,
      session: after.session,
      calc: after.calc,
      purchaseLinks: after.purchaseLinks,
    };
  }

  /**
   * Создать закупку по выбранным строкам сессии (разные поставщики — отдельные вызовы).
   * items: [{ rowKey, productId, quantity? }] — quantity из предпросмотра; по умолчанию remainingToPurchase
   */
  async createPurchaseFromSession(
    sessionId,
    {
      supplierId,
      organizationId,
      warehouseId,
      items = [],
      declined = [],
      note,
      userId,
      profileId,
      maxWaitDays: maxWaitDaysRaw,
    } = {}
  ) {
    const pid = normalizeProfileId(profileId);
    if (!pid) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const sid = parseInt(sessionId, 10);
    const supId = parseInt(supplierId, 10);
    const declinedItems = normalizeDeclinedItems(declined);
    if (!sid || Number.isNaN(sid)) {
      const err = new Error('Некорректный ID сессии');
      err.statusCode = 400;
      throw err;
    }
    if ((!Array.isArray(items) || items.length === 0) && !declinedItems.length) {
      const err = new Error('Выберите хотя бы одну позицию');
      err.statusCode = 400;
      throw err;
    }
    if ((!supId || Number.isNaN(supId)) && Array.isArray(items) && items.length > 0) {
      const err = new Error('Выберите поставщика');
      err.statusCode = 400;
      throw err;
    }

    const view = await this.getSessionView(sid, { profileId: pid });
    if (!view.calc) {
      const err = new Error('Выберите склад: остатки и закупки в пути считаются по нему.');
      err.statusCode = 400;
      throw err;
    }
    if (view.session.status !== 'open') {
      await query(
        `UPDATE fbo_purchase_calc_sessions
         SET status = 'open', completed_at = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [sid]
      );
      view.session.status = 'open';
    }

    const rowByKey = new Map((view.calc.rows || []).map((r) => [r.key, r]));
    const cappedDeclined = [];
    for (const it of declinedItems) {
      const row = rowByKey.get(it.rowKey);
      if (!row) continue;
      const remaining = Math.max(0, Number(row.remainingToPurchase) || 0);
      const quantity = Math.min(it.quantity, remaining);
      if (quantity > 0) cappedDeclined.push({ ...it, quantity });
    }
    declinedItems.length = 0;
    declinedItems.push(...cappedDeclined);
    const purchaseLines = [];
    const linkItems = [];
    const reserveLines = [];

    for (const it of items) {
      const rowKey = String(it?.rowKey ?? it?.row_key ?? '').trim();
      const productId = parseInt(it?.productId ?? it?.product_id, 10);
      if (!rowKey || !productId || Number.isNaN(productId)) continue;

      const row = rowByKey.get(rowKey);
      if (!row) {
        const err = new Error(`Строка расчёта не найдена: ${rowKey}`);
        err.statusCode = 400;
        throw err;
      }
      // Можно подставить другой товар (замена в предпросмотре) — прогресс всё равно по rowKey.
      const purchaseProductId = productId;
      const remaining = Math.max(0, Number(row.remainingToPurchase) || 0);
      let qty = it?.quantity != null ? parseInt(it.quantity, 10) : remaining;
      if (!Number.isFinite(qty) || qty < 1) continue;
      if (qty > 99999) {
        const err = new Error(`Количество по «${row.sku || row.productName}» слишком большое`);
        err.statusCode = 400;
        throw err;
      }
      purchaseLines.push({ productId: purchaseProductId, quantity: qty });
      linkItems.push({
        rowKey,
        productId: purchaseProductId,
        quantity: qty,
        sku: row.sku || '',
      });
      reserveLines.push({
        productId: purchaseProductId,
        quantity: qty,
        targets: purchaseReserveTargets(row, view.session.supplyIds),
      });
    }

    if (!purchaseLines.length) {
      if (!declinedItems.length) {
        const err = new Error('Нет валидных позиций для закупки');
        err.statusCode = 400;
        throw err;
      }
      await transaction(async (client) => {
        await assertSessionInProfile(client, sid, pid);
        await addUnboughtQty(client, sid, declinedItems);
        await client.query(
          `UPDATE fbo_purchase_calc_sessions SET updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
          [sid]
        );
      });
      const afterDecline = await this.getSessionView(sid, { profileId: pid });
      return {
        purchaseId: null,
        session: afterDecline.session,
        calc: afterDecline.calc,
        purchaseLinks: afterDecline.purchaseLinks,
      };
    }

    const supplyLabel = (view.session.supplyIds || []).join(', ');
    const purchaseNote =
      note ||
      `FBO расчёт №${sid}, поставки: ${supplyLabel}`;

    const maxWaitDays = parseMaxWaitDays(maxWaitDaysRaw);
    if (maxWaitDays != null) {
      const profilesRepo = repositoryFactory.getProfilesRepository?.();
      const profileRow =
        profilesRepo && typeof profilesRepo.findById === 'function'
          ? await profilesRepo.findById(pid)
          : null;
      if (isProfileSupplierSyncEnabled(profileRow)) {
        return this._createLeadPurchases({
          sid,
          pid,
          supId,
          organizationId,
          warehouseId,
          userId,
          maxWaitDays,
          supplyLabel,
          linkItems,
          reserveLines,
          declined: declinedItems,
        });
      }
    }

    const created = await purchasesService.create(
      {
        supplierId: supId,
        organizationId: organizationId != null ? Number(organizationId) : null,
        warehouseId: warehouseId != null ? Number(warehouseId) : null,
        items: purchaseLines,
        note: purchaseNote,
      },
      { userId, profileId: pid, lightIncoming: true }
    );

    const purchaseId = created?.id;

    await transaction(async (client) => {
      await assertSessionInProfile(client, sid, pid);

      for (const li of linkItems) {
        await client.query(
          `INSERT INTO fbo_purchase_calc_row_state (session_id, row_key, product_id, purchased_qty)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (session_id, row_key)
           DO UPDATE SET
             product_id = EXCLUDED.product_id,
             purchased_qty = fbo_purchase_calc_row_state.purchased_qty + EXCLUDED.purchased_qty,
             updated_at = CURRENT_TIMESTAMP`,
          [sid, li.rowKey, li.productId, li.quantity]
        );
      }
      await addUnboughtQty(client, sid, declinedItems);

      if (purchaseId) {
        await client.query(
          `INSERT INTO fbo_purchase_calc_purchase_links (session_id, purchase_id, supplier_id, items)
           VALUES ($1, $2, $3, $4::jsonb)`,
          [sid, purchaseId, supId, JSON.stringify(linkItems)]
        );
      }

      await client.query(
        `UPDATE fbo_purchase_calc_sessions SET updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [sid]
      );
    });

    if (purchaseId && reserveLines.length) {
      try {
        await fboSupplyReserveService.reservePurchasedQtyForSupplies({
          profileId: pid,
          purchaseId,
          warehouseId: warehouseId != null ? Number(warehouseId) : null,
          lines: reserveLines,
        });
      } catch (err) {
        console.warn('[FBO purchase reserve]', err?.message || err);
      }
    }

    const after = await this.getSessionView(sid, { profileId: pid });

    return {
      purchaseId,
      purchase: created,
      session: after.session,
      calc: after.calc,
      purchaseLinks: after.purchaseLinks,
    };
  }

  /**
   * Уже созданные открытые закупки расчёта: дорезервировать купленное под поставки сессии.
   * Повторный запуск не удваивает резерв — дырка считается от текущего нетто строки.
   */
  async backfillOpenPurchaseReserves({ profileId = null } = {}) {
    const pid = normalizeProfileId(profileId);
    const r = await query(
      `SELECT l.session_id, l.purchase_id, l.items, p.warehouse_id, p.profile_id
       FROM fbo_purchase_calc_purchase_links l
       INNER JOIN purchases p ON p.id = l.purchase_id
       WHERE p.status = 'open'
         AND ($1::bigint IS NULL OR p.profile_id = $1)
       ORDER BY l.id`,
      [pid]
    );
    let purchases = 0;
    let lines = 0;
    const reserved = [];
    for (const row of r.rows || []) {
      const profile = Number(row.profile_id);
      let view;
      try {
        view = await this.getSessionView(row.session_id, { profileId: profile });
      } catch (err) {
        console.warn('[FBO purchase reserve backfill] session', row.session_id, err?.message || err);
        continue;
      }
      let calcRows = view?.calc?.rows;
      if (!calcRows && row.warehouse_id && view?.session?.supplyIds?.length) {
        const calc = await fboSuppliesPurchaseCalcService.calculate(view.session.supplyIds, {
          profileId: profile,
          warehouseId: Number(row.warehouse_id),
        });
        calcRows = calc?.rows;
      }
      if (!calcRows) {
        console.warn(
          '[FBO purchase reserve backfill] нет расчёта',
          row.purchase_id,
          'session',
          row.session_id
        );
        continue;
      }
      const rowByKey = new Map(calcRows.map((calcRow) => [calcRow.key, calcRow]));
      const items = Array.isArray(row.items) ? row.items : [];
      const reserveLines = [];
      for (const it of items) {
        const rowKey = String(it?.rowKey ?? it?.row_key ?? '').trim();
        const productId = Number(it?.productId ?? it?.product_id);
        const quantity = Math.max(0, Math.floor(Number(it?.quantity) || 0));
        const calcRow = rowByKey.get(rowKey);
        if (!calcRow || !Number.isFinite(productId) || productId < 1 || quantity < 1) continue;
        const targets = purchaseReserveTargets(calcRow, view.session.supplyIds);
        if (!targets.length) continue;
        reserveLines.push({ productId, quantity, targets });
      }
      if (!reserveLines.length) continue;
      console.log(
        `[FBO purchase reserve backfill] закупка ${row.purchase_id}, строк ${reserveLines.length}`
      );
      const placed = await fboSupplyReserveService.reservePurchasedQtyForSupplies({
        profileId: profile,
        purchaseId: Number(row.purchase_id),
        warehouseId: row.warehouse_id != null ? Number(row.warehouse_id) : null,
        lines: reserveLines,
      });
      purchases += 1;
      lines += reserveLines.length;
      for (const item of placed || []) {
        reserved.push({
          purchaseId: Number(row.purchase_id),
          productId: item.productId,
          quantity: item.quantity,
        });
      }
    }
    return { purchases, lines, reserved };
  }
}

export default new FboPurchaseCalcSessionService();
