import { query } from '../config/database.js';

export class MarketplaceInventorySnapshotsRepositoryPG {
  async createSnapshot({ profileId = null, organizationId = null, marketplace, source = null, notes = null }) {
    const res = await query(
      `
      INSERT INTO marketplace_inventory_snapshots (profile_id, organization_id, marketplace, source, notes)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING id, profile_id, organization_id, marketplace, created_at, source, notes
    `,
      [profileId, organizationId != null ? Number(organizationId) : null, String(marketplace), source, notes]
    );
    return res.rows?.[0] || null;
  }

  async insertLines(snapshotId, lines) {
    const sid = Number(snapshotId);
    if (!Number.isFinite(sid) || sid < 1) return 0;
    const list = Array.isArray(lines) ? lines : [];
    if (list.length === 0) return 0;

    const cols = `snapshot_id, state, external_sku, warehouse_name, quantity, wb_vendor_code`;
    const params = [];
    const placeholders = [];
    let p = 1;
    for (const line of list) {
      const state = String(line?.state ?? '').trim();
      const externalSku = String(line?.externalSku ?? line?.external_sku ?? '').trim();
      if (!state || !externalSku) continue;
      const warehouseName =
        line?.warehouseName != null && String(line.warehouseName).trim() !== ''
          ? String(line.warehouseName).trim()
          : null;
      const qty = Math.trunc(Number(line?.quantity ?? 0));
      const wbVendorRaw = line?.wbVendorCode ?? line?.wb_vendor_code;
      const wbVendorCode =
        wbVendorRaw != null && String(wbVendorRaw).trim() !== '' ? String(wbVendorRaw).trim() : null;
      params.push(sid, state, externalSku, warehouseName, Number.isFinite(qty) ? qty : 0, wbVendorCode);
      placeholders.push(`($${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++})`);
    }
    if (placeholders.length === 0) return 0;

    const res = await query(
      `INSERT INTO marketplace_inventory_snapshot_lines (${cols}) VALUES ${placeholders.join(', ')}`,
      params
    );
    return res.rowCount || 0;
  }

  /**
   * Итоги виджета: штуки и себестоимость последнего снимка по трём статусам.
   * Один проход по строкам снимка и точечный поиск карточки по индексу sku.
   */
  async getWidgetTotals({ profileId = null, organizationId = null } = {}) {
    const res = await query(
      `
      WITH latest AS (
        SELECT DISTINCT ON (marketplace)
          id, marketplace, created_at
        FROM marketplace_inventory_snapshots
        WHERE marketplace IN ('ozon', 'wildberries', 'yandex')
          AND ($1::bigint IS NULL OR profile_id = $1::bigint)
          AND ($2::bigint IS NULL OR organization_id = $2::bigint)
        ORDER BY marketplace, created_at DESC, id DESC
      ),
      lined AS (
        SELECT
          s.marketplace,
          s.created_at,
          l.state,
          GREATEST(0, l.quantity) AS quantity,
          TRIM(l.external_sku) AS external_sku,
          NULLIF(TRIM(l.wb_vendor_code), '') AS wb_vendor_code
        FROM latest s
        JOIN marketplace_inventory_snapshot_lines l ON l.snapshot_id = s.id
        WHERE l.state IN ('mp_warehouse', 'to_customer', 'returning')
          AND l.quantity <> 0
          AND NOT (
            l.state = 'to_customer'
            AND lower(COALESCE(l.warehouse_name, '')) = 'fbs'
          )
      )
      SELECT
        marketplace,
        MAX(created_at) AS created_at,
        state,
        SUM(quantity)::int AS qty,
        SUM(quantity * COALESCE(cost, 0))::numeric(14,2) AS cost_sum
      FROM (
        SELECT
          l.marketplace,
          l.created_at,
          l.state,
          l.quantity,
          COALESCE(
            (
              SELECT p.cost
              FROM product_skus ps
              JOIN products p ON p.id = ps.product_id
              WHERE ps.marketplace = CASE l.marketplace
                  WHEN 'wildberries' THEN 'wb'
                  WHEN 'yandex' THEN 'ym'
                  ELSE l.marketplace
                END
                AND ps.sku = l.external_sku
              ORDER BY (COALESCE(p.cost, 0) > 0) DESC, p.id
              LIMIT 1
            ),
            (
              SELECT p.cost
              FROM product_skus ps
              JOIN products p ON p.id = ps.product_id
              WHERE l.marketplace = 'ozon'
                AND ps.marketplace = 'ozon'
                AND l.external_sku ~ '^[0-9]+$'
                AND ps.marketplace_product_id = l.external_sku::bigint
              ORDER BY (COALESCE(p.cost, 0) > 0) DESC, p.id
              LIMIT 1
            ),
            (
              SELECT p.cost
              FROM product_skus ps
              JOIN products p ON p.id = ps.product_id
              WHERE l.marketplace = 'wildberries'
                AND ps.marketplace = 'wb'
                AND l.wb_vendor_code IS NOT NULL
                AND ps.sku = l.wb_vendor_code
              ORDER BY (COALESCE(p.cost, 0) > 0) DESC, p.id
              LIMIT 1
            )
          ) AS cost
        FROM lined l
      ) priced
      GROUP BY marketplace, state
      `,
      [
        profileId != null ? Number(profileId) : null,
        organizationId != null ? Number(organizationId) : null,
      ]
    );
    return res.rows || [];
  }

  async getLatestSnapshotByMarketplace(marketplace, { profileId = null, organizationId = null } = {}) {
    const mp = String(marketplace || '').trim().toLowerCase();
    if (!mp) return null;
    const res = await query(
      `
      SELECT id, profile_id, organization_id, marketplace, created_at, source, notes
      FROM marketplace_inventory_snapshots
      WHERE marketplace = $1
        AND ($2::bigint IS NULL OR profile_id = $2::bigint)
        AND ($3::bigint IS NULL OR organization_id = $3::bigint)
      ORDER BY created_at DESC, id DESC
      LIMIT 1
    `,
      [mp, profileId != null ? Number(profileId) : null, organizationId != null ? Number(organizationId) : null]
    );
    return res.rows?.[0] || null;
  }

  async getTotalsBySnapshotId(snapshotId) {
    const sid = Number(snapshotId);
    if (!Number.isFinite(sid) || sid < 1) return [];
    const res = await query(
      `
      SELECT state, SUM(quantity)::int AS qty
      FROM marketplace_inventory_snapshot_lines
      WHERE snapshot_id = $1
      GROUP BY state
      ORDER BY state
    `,
      [sid]
    );
    return res.rows || [];
  }

  /**
   * Сумма себестоимостей по снапшоту: join lines.external_sku → product_skus.sku → products.cost.
   * Важно: считаем только товары, которые сопоставлены с каталогом.
   */
  async getCostSumsBySnapshotId(snapshotId, marketplace) {
    const sid = Number(snapshotId);
    if (!Number.isFinite(sid) || sid < 1) return [];
    const mp = String(marketplace || '').trim().toLowerCase();
    if (!mp) return [];
    const dbMarketplace = mp === 'wildberries' ? 'wb' : mp === 'yandex' ? 'ym' : mp;
    const res = await query(
      `
      SELECT
        l.state,
        SUM(GREATEST(0, l.quantity) * COALESCE(p.cost, 0))::numeric(14,2) AS cost_sum,
        SUM(GREATEST(0, l.quantity))::int AS qty_sum,
        COUNT(DISTINCT ps.product_id)::int AS matched_products
      FROM marketplace_inventory_snapshot_lines l
      JOIN product_skus ps
        ON ps.marketplace = $2::text
       AND (
         TRIM(ps.sku) = TRIM(l.external_sku)
         OR (
           $2::text = 'ozon'
           AND NULLIF(ps.marketplace_product_id, 0) IS NOT NULL
           AND TRIM(l.external_sku) ~ '^[0-9]+$'
           AND ps.marketplace_product_id = (TRIM(l.external_sku))::bigint
         )
         OR (
           $2::text = 'wb'
           AND (
             TRIM(ps.sku) = NULLIF(split_part(TRIM(l.external_sku), ':', 1), '')
             OR (
               NULLIF(split_part(TRIM(l.external_sku), ':', 2), '') IS NOT NULL
               AND TRIM(ps.sku) = NULLIF(split_part(TRIM(l.external_sku), ':', 2), '')
             )
             OR (
               NULLIF(TRIM(REGEXP_REPLACE(TRIM(ps.sku), '^.*?([0-9]+)$', '\\1')), '') IS NOT NULL
               AND (
                 TRIM(REGEXP_REPLACE(TRIM(ps.sku), '^.*?([0-9]+)$', '\\1')) = NULLIF(split_part(TRIM(l.external_sku), ':', 1), '')
                 OR (
                   NULLIF(split_part(TRIM(l.external_sku), ':', 2), '') IS NOT NULL
                   AND TRIM(REGEXP_REPLACE(TRIM(ps.sku), '^.*?([0-9]+)$', '\\1')) = NULLIF(split_part(TRIM(l.external_sku), ':', 2), '')
                 )
               )
             )
             OR (
               NULLIF(TRIM(l.wb_vendor_code), '') IS NOT NULL
               AND LOWER(TRIM(ps.sku)) = LOWER(TRIM(l.wb_vendor_code))
             )
           )
         )
       )
      JOIN products p ON p.id = ps.product_id
      JOIN marketplace_inventory_snapshots snap ON snap.id = l.snapshot_id
      WHERE l.snapshot_id = $1
        AND (snap.profile_id IS NULL OR p.profile_id = snap.profile_id)
      GROUP BY l.state
      ORDER BY l.state
    `,
      [sid, dbMarketplace]
    );
    return res.rows || [];
  }

  /**
   * "В пути к клиенту" по заказам в системе (orders.status IN in_transit/shipped),
   * чтобы цифры совпадали с фактическими заказами FBS, даже если API остатков МП не отдаёт in_transit.
   *
   * Матчинг на каталог:
   * - если orders.product_id заполнен — берём его cost
   * - иначе пытаемся сопоставить по product_skus (sku = offer_id / marketplace_sku)
   */
  async getToCustomerFromOrders({ profileId, marketplace }) {
    const pid = profileId != null && String(profileId).trim() !== '' ? Number(profileId) : null;
    if (!Number.isFinite(pid) || pid < 1) return null;
    const mp = String(marketplace || '').trim().toLowerCase();
    if (!mp) return null;
    const dbMp = mp === 'wildberries' ? 'wb' : mp === 'yandex' ? 'ym' : mp;

    const res = await query(
      `
      SELECT
        'to_customer'::text AS state,
        SUM(GREATEST(0, o.quantity))::int AS qty_sum,
        SUM(GREATEST(0, o.quantity) * COALESCE(p_direct.cost, p_sku.cost, 0))::numeric(14,2) AS cost_sum,
        COUNT(DISTINCT COALESCE(p_direct.id, p_sku.id))::int AS matched_products
      FROM orders o
      LEFT JOIN products p_direct ON p_direct.id = o.product_id
      LEFT JOIN product_skus ps
        ON ps.marketplace = $2
       AND TRIM(ps.sku) = TRIM(
         COALESCE(
           NULLIF(o.offer_id, ''),
           NULLIF(o.marketplace_sku::text, '')
         )
       )
      LEFT JOIN products p_sku ON p_sku.id = ps.product_id
      WHERE o.profile_id = $1
        AND o.marketplace = $2
        AND LOWER(COALESCE(o.status, '')) IN ('in_transit', 'shipped')
    `,
      [pid, dbMp]
    );
    return res.rows?.[0] || null;
  }

  /**
   * Заказы FBS, которые уже ушли со склада и ещё не доставлены.
   * Ozon и Яндекс: снимок склада этого не содержит (или дублирует те же постинги).
   * Wildberries не включаем — inWayToClient / inWayFromClient уже в снимке.
   */
  async listFbsInTransitByProduct({
    profileId = null,
    marketplace = null,
    q = '',
    match = 'all',
  } = {}) {
    const pid = profileId != null && String(profileId).trim() !== '' ? Number(profileId) : null;
    if (!Number.isFinite(pid) || pid < 1) return [];
    const mp = marketplace != null && String(marketplace).trim() !== '' ? String(marketplace).trim().toLowerCase() : null;
    if (mp === 'wildberries' || mp === 'wb') return [];
    const dbMp = mp === 'yandex' || mp === 'ym' ? 'ym' : mp === 'ozon' ? 'ozon' : null;
    const queryText = String(q || '').trim();
    const like = queryText ? `%${queryText}%` : null;
    const matchMode = match === 'matched' || match === 'unmatched' ? match : 'all';
    const res = await query(
      `
      SELECT
        CASE o.marketplace WHEN 'ym' THEN 'yandex' ELSE o.marketplace END AS marketplace,
        COALESCE(p.id, alt.id) AS product_id,
        CASE
          WHEN COALESCE(p.id, alt.id) IS NULL THEN COALESCE(NULLIF(TRIM(o.offer_id), ''), '')
          ELSE ''
        END AS sku_key,
        MAX(COALESCE(NULLIF(TRIM(p.sku), ''), NULLIF(TRIM(alt.sku), ''), NULLIF(TRIM(o.offer_id), ''), '')) AS erp_sku,
        MAX(COALESCE(NULLIF(TRIM(p.name), ''), NULLIF(TRIM(alt.name), ''), NULLIF(TRIM(o.product_name), ''), '')) AS product_name,
        SUM(GREATEST(0, o.quantity))::int AS qty,
        SUM(GREATEST(0, o.quantity) * COALESCE(p.cost, alt.cost, 0))::numeric(14,2) AS cost_sum
      FROM orders o
      LEFT JOIN products p ON p.id = o.product_id AND p.profile_id = o.profile_id
      LEFT JOIN LATERAL (
        SELECT p2.id, p2.sku, p2.name, p2.cost
        FROM products p2
        JOIN product_skus ps ON ps.product_id = p2.id
        WHERE p.id IS NULL
          AND p2.profile_id = o.profile_id
          AND TRIM(ps.sku) = TRIM(o.offer_id)
        ORDER BY (COALESCE(p2.cost, 0) > 0) DESC, p2.id
        LIMIT 1
      ) alt ON TRUE
      WHERE o.profile_id = $1
        AND o.archived_at IS NULL
        AND o.marketplace IN ('ozon', 'ym')
        AND ($2::text IS NULL OR o.marketplace = $2)
        AND o.status IN ('in_transit', 'shipped', 'out_for_delivery')
        AND (o.sales_scheme IS NULL OR o.sales_scheme = 'fbs')
        AND NOT EXISTS (
          SELECT 1
          FROM orders o2
          JOIN product_skus ps2
            ON ps2.marketplace = o.marketplace
           AND TRIM(ps2.sku) = TRIM(o.offer_id)
          JOIN products p2
            ON p2.id = ps2.product_id
           AND p2.profile_id = o2.profile_id
          WHERE o.order_id IS NOT NULL
            AND o2.order_id = o.order_id
            AND o2.marketplace = o.marketplace
            AND o2.profile_id <> o.profile_id
            AND NOT EXISTS (
              SELECT 1
              FROM product_skus ps1
              JOIN products p1 ON p1.id = ps1.product_id AND p1.profile_id = o.profile_id
              WHERE ps1.marketplace = o.marketplace
                AND TRIM(ps1.sku) = TRIM(o.offer_id)
            )
        )
        AND (
          $3::text = 'all'
          OR ($3::text = 'matched' AND COALESCE(p.id, alt.id) IS NOT NULL)
          OR ($3::text = 'unmatched' AND COALESCE(p.id, alt.id) IS NULL)
        )
        AND (
          $4::text IS NULL
          OR p.sku ILIKE $4
          OR p.name ILIKE $4
          OR alt.sku ILIKE $4
          OR alt.name ILIKE $4
          OR o.offer_id ILIKE $4
          OR o.product_name ILIKE $4
        )
      GROUP BY 1, 2, 3
      `,
      [pid, dbMp, matchMode, like]
    );
    return res.rows || [];
  }

  /**
   * Строки последнего снапшота по каждому МП, сведённые к товару.
   * Штуки — все строки API. Себестоимость — quantity × products.cost, если SKU сопоставился.
   */
  async listLatestStockByProduct({
    profileId = null,
    organizationId = null,
    marketplace = null,
    q = '',
    match = 'all',
  } = {}) {
    const mp = marketplace != null && String(marketplace).trim() !== '' ? String(marketplace).trim().toLowerCase() : null;
    const queryText = String(q || '').trim();
    const like = queryText ? `%${queryText}%` : null;
    const matchMode = match === 'matched' || match === 'unmatched' ? match : 'all';
    const res = await query(
      `
      WITH latest AS (
        SELECT DISTINCT ON (marketplace)
          id, marketplace, created_at, profile_id
        FROM marketplace_inventory_snapshots
        WHERE ($1::bigint IS NULL OR profile_id = $1::bigint)
          AND ($2::bigint IS NULL OR organization_id = $2::bigint)
          AND ($3::text IS NULL OR marketplace = $3::text)
        ORDER BY marketplace, created_at DESC, id DESC
      ),
      lined AS (
        SELECT
          s.marketplace,
          s.created_at AS snapshot_at,
          l.state,
          TRIM(l.external_sku) AS external_sku,
          NULLIF(TRIM(l.warehouse_name), '') AS warehouse_name,
          NULLIF(TRIM(l.wb_vendor_code), '') AS wb_vendor_code,
          GREATEST(0, l.quantity) AS quantity,
          m.product_id,
          m.erp_sku,
          m.product_name,
          COALESCE(m.cost, 0)::numeric AS cost
        FROM marketplace_inventory_snapshot_lines l
        JOIN latest s ON s.id = l.snapshot_id
        LEFT JOIN LATERAL (
          SELECT
            p.id AS product_id,
            NULLIF(TRIM(p.sku), '') AS erp_sku,
            NULLIF(TRIM(p.name), '') AS product_name,
            COALESCE(p.cost, 0)::numeric AS cost
          FROM product_skus ps
          JOIN products p ON p.id = ps.product_id
          WHERE (s.profile_id IS NULL OR p.profile_id = s.profile_id)
            AND ps.marketplace = CASE lower(s.marketplace)
              WHEN 'wildberries' THEN 'wb'
              WHEN 'yandex' THEN 'ym'
              ELSE lower(s.marketplace)
            END
            AND (
              TRIM(ps.sku) = TRIM(l.external_sku)
              OR (
                lower(s.marketplace) = 'ozon'
                AND NULLIF(ps.marketplace_product_id, 0) IS NOT NULL
                AND TRIM(l.external_sku) ~ '^[0-9]+$'
                AND ps.marketplace_product_id = TRIM(l.external_sku)::bigint
              )
              OR (
                lower(s.marketplace) = 'wildberries'
                AND (
                  TRIM(ps.sku) = NULLIF(split_part(TRIM(l.external_sku), ':', 1), '')
                  OR (
                    NULLIF(split_part(TRIM(l.external_sku), ':', 2), '') IS NOT NULL
                    AND TRIM(ps.sku) = NULLIF(split_part(TRIM(l.external_sku), ':', 2), '')
                  )
                  OR (
                    NULLIF(TRIM(REGEXP_REPLACE(TRIM(ps.sku), '^.*?([0-9]+)$', '\\1')), '') IS NOT NULL
                    AND (
                      TRIM(REGEXP_REPLACE(TRIM(ps.sku), '^.*?([0-9]+)$', '\\1')) = NULLIF(split_part(TRIM(l.external_sku), ':', 1), '')
                      OR (
                        NULLIF(split_part(TRIM(l.external_sku), ':', 2), '') IS NOT NULL
                        AND TRIM(REGEXP_REPLACE(TRIM(ps.sku), '^.*?([0-9]+)$', '\\1')) = NULLIF(split_part(TRIM(l.external_sku), ':', 2), '')
                      )
                    )
                  )
                  OR (
                    NULLIF(TRIM(l.wb_vendor_code), '') IS NOT NULL
                    AND LOWER(TRIM(ps.sku)) = LOWER(TRIM(l.wb_vendor_code))
                  )
                )
              )
            )
          ORDER BY (COALESCE(p.cost, 0) > 0) DESC, p.id
          LIMIT 1
        ) m ON TRUE
        WHERE l.quantity <> 0
      ),
      filtered AS (
        SELECT *
        FROM lined
        WHERE ($4::text IS NULL OR (
            COALESCE(erp_sku, '') ILIKE $4
            OR COALESCE(product_name, '') ILIKE $4
            OR COALESCE(external_sku, '') ILIKE $4
            OR COALESCE(wb_vendor_code, '') ILIKE $4
          ))
          AND (
            $5::text = 'all'
            OR ($5::text = 'matched' AND product_id IS NOT NULL)
            OR ($5::text = 'unmatched' AND product_id IS NULL)
          )
      ),
      by_place AS (
        SELECT
          marketplace,
          MAX(snapshot_at) AS snapshot_at,
          product_id,
          CASE WHEN product_id IS NULL THEN external_sku ELSE '' END AS sku_key,
          MAX(erp_sku) AS erp_sku,
          MAX(product_name) AS product_name,
          MIN(external_sku) AS external_sku,
          MAX(wb_vendor_code) AS wb_vendor_code,
          state,
          COALESCE(warehouse_name, '') AS warehouse_name,
          SUM(quantity)::int AS qty,
          SUM(quantity * cost)::numeric(14,2) AS cost
        FROM filtered
        GROUP BY marketplace, product_id, CASE WHEN product_id IS NULL THEN external_sku ELSE '' END, state, COALESCE(warehouse_name, '')
      )
      SELECT
        marketplace,
        MAX(snapshot_at) AS snapshot_at,
        product_id,
        MAX(erp_sku) AS erp_sku,
        MAX(product_name) AS product_name,
        MIN(external_sku) AS external_sku,
        MAX(wb_vendor_code) AS wb_vendor_code,
        COALESCE(SUM(qty) FILTER (WHERE state = 'mp_warehouse'), 0)::int AS qty_warehouse,
        COALESCE(SUM(qty) FILTER (WHERE state = 'inbound'), 0)::int AS qty_inbound,
        COALESCE(SUM(qty) FILTER (WHERE state = 'to_customer'), 0)::int AS qty_to_customer,
        COALESCE(SUM(qty) FILTER (WHERE state = 'returning'), 0)::int AS qty_returning,
        COALESCE(SUM(qty) FILTER (WHERE state = 'blocked'), 0)::int AS qty_blocked,
        COALESCE(SUM(cost) FILTER (WHERE state = 'mp_warehouse'), 0)::numeric(14,2) AS cost_warehouse,
        COALESCE(SUM(cost) FILTER (WHERE state = 'inbound'), 0)::numeric(14,2) AS cost_inbound,
        COALESCE(SUM(cost) FILTER (WHERE state = 'to_customer'), 0)::numeric(14,2) AS cost_to_customer,
        COALESCE(SUM(cost) FILTER (WHERE state = 'returning'), 0)::numeric(14,2) AS cost_returning,
        COALESCE(SUM(cost) FILTER (WHERE state = 'blocked'), 0)::numeric(14,2) AS cost_blocked,
        COALESCE(SUM(qty), 0)::int AS qty_total,
        COALESCE(SUM(cost), 0)::numeric(14,2) AS cost_total,
        COALESCE(
          json_agg(
            json_build_object(
              'state', state,
              'warehouse', NULLIF(warehouse_name, ''),
              'qty', qty
            )
            ORDER BY qty DESC, warehouse_name
          ) FILTER (WHERE qty > 0),
          '[]'::json
        ) AS places
      FROM by_place
      GROUP BY marketplace, product_id, sku_key
      ORDER BY cost_total DESC, qty_total DESC
      LIMIT 8000
      `,
      [
        profileId != null ? Number(profileId) : null,
        organizationId != null ? Number(organizationId) : null,
        mp,
        like,
        matchMode,
      ]
    );
    return res.rows || [];
  }
}

export default new MarketplaceInventorySnapshotsRepositoryPG();

