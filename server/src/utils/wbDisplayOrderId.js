/**
 * Номер заказа WB в аналитике — номер сборочного задания (цифры), как orders.order_id.
 * srid / orderUid вида `mp.f:…` — внутренний ключ отгрузки, его в колонку «Заказ» не ставим.
 */

export function isWbHumanOrderId(value) {
  const s = String(value ?? '').trim();
  return /^[0-9]+$/.test(s) && s !== '0';
}

export function isWbInternalOrderKey(value) {
  const s = String(value ?? '').trim();
  if (!s || isWbHumanOrderId(s)) return false;
  if (/^mp[.:]/i.test(s)) return true;
  if (s.includes('.')) return true;
  if (/^[a-f0-9]{16,}$/i.test(s)) return true;
  return false;
}

export function pickWbHumanOrderId(row) {
  const assemblyRaw = row?.assembly_id ?? row?.assemblyId ?? row?.orderId ?? null;
  const gNumberRaw = row?.gNumber ?? row?.g_number ?? null;
  for (const raw of [assemblyRaw, gNumberRaw]) {
    const s = raw != null ? String(raw).trim() : '';
    if (isWbHumanOrderId(s)) return s;
  }
  return null;
}

const WB_REPORT_TABLES = new Set([
  'marketplace_fbs_report_lines',
  'marketplace_fbo_report_lines',
]);

/**
 * Строка с внутренним srid (mp.…) часто соседствует с «Доставкой»,
 * у которой тот же posting_number и уже есть номер сборочного задания.
 */
export async function repairWbOrderIdFromSiblingPosting(query, table, profileId) {
  if (!WB_REPORT_TABLES.has(table)) {
    throw new Error(`repairWbOrderIdFromSiblingPosting: unexpected table ${table}`);
  }
  await query(
    `UPDATE ${table} AS child
        SET order_id = src.order_id,
            sku = CASE
              WHEN child.sku IS NULL OR TRIM(child.sku) = '' OR TRIM(child.sku) = '0'
              THEN src.sku ELSE child.sku END,
            product_name = CASE
              WHEN child.product_name IS NULL OR TRIM(child.product_name) = ''
              THEN src.product_name ELSE child.product_name END,
            product_id = COALESCE(child.product_id, src.product_id)
       FROM (
         SELECT DISTINCT ON (profile_id, posting_number)
                profile_id,
                TRIM(posting_number) AS posting_number,
                TRIM(order_id) AS order_id,
                NULLIF(TRIM(sku), '') AS sku,
                NULLIF(TRIM(product_name), '') AS product_name,
                product_id
           FROM ${table}
          WHERE profile_id = $1
            AND LOWER(marketplace) IN ('wb', 'wildberries')
            AND order_id ~ '^[0-9]+$'
            AND posting_number IS NOT NULL
            AND TRIM(posting_number) <> ''
            AND TRIM(posting_number) <> '0'
          ORDER BY profile_id, posting_number,
                   (operation_type = 'Продажа') DESC,
                   id DESC
       ) src
      WHERE child.profile_id = src.profile_id
        AND child.profile_id = $1
        AND LOWER(child.marketplace) IN ('wb', 'wildberries')
        AND child.posting_number IS NOT NULL
        AND TRIM(child.posting_number) = src.posting_number
        AND (child.order_id IS NULL OR TRIM(child.order_id) !~ '^[0-9]+$')`,
    [profileId]
  );
}

/** ШК совпал ровно с одним номером сборочного задания — можно подставить его. */
export async function repairWbOrderIdFromUniqueShk(query, table, profileId) {
  if (!WB_REPORT_TABLES.has(table)) {
    throw new Error(`repairWbOrderIdFromUniqueShk: unexpected table ${table}`);
  }
  await query(
    `UPDATE ${table} AS child
        SET order_id = src.order_id,
            sku = CASE
              WHEN child.sku IS NULL OR TRIM(child.sku) = '' OR TRIM(child.sku) = '0'
              THEN src.sku ELSE child.sku END,
            product_name = CASE
              WHEN child.product_name IS NULL OR TRIM(child.product_name) = ''
              THEN src.product_name ELSE child.product_name END,
            product_id = COALESCE(child.product_id, src.product_id)
       FROM (
         SELECT DISTINCT ON (l.profile_id, l.shk)
                l.profile_id,
                l.shk,
                TRIM(l.order_id) AS order_id,
                NULLIF(TRIM(l.sku), '') AS sku,
                NULLIF(TRIM(l.product_name), '') AS product_name,
                l.product_id
           FROM (
             SELECT t.*,
                    TRIM(COALESCE(t.raw_json->>'shk_id', t.raw_json->>'shkId', '')) AS shk
               FROM ${table} t
              WHERE t.profile_id = $1
                AND LOWER(t.marketplace) IN ('wb', 'wildberries')
                AND t.order_id ~ '^[0-9]+$'
                AND TRIM(COALESCE(t.raw_json->>'shk_id', t.raw_json->>'shkId', '')) ~ '^[0-9]+$'
                AND TRIM(COALESCE(t.raw_json->>'shk_id', t.raw_json->>'shkId', '')) <> '0'
           ) l
           JOIN (
             SELECT profile_id,
                    TRIM(COALESCE(raw_json->>'shk_id', raw_json->>'shkId', '')) AS shk
               FROM ${table}
              WHERE profile_id = $1
                AND LOWER(marketplace) IN ('wb', 'wildberries')
                AND order_id ~ '^[0-9]+$'
                AND TRIM(COALESCE(raw_json->>'shk_id', raw_json->>'shkId', '')) ~ '^[0-9]+$'
                AND TRIM(COALESCE(raw_json->>'shk_id', raw_json->>'shkId', '')) <> '0'
              GROUP BY 1, 2
             HAVING COUNT(DISTINCT order_id) = 1
           ) one ON one.profile_id = l.profile_id AND one.shk = l.shk
          ORDER BY l.profile_id, l.shk, (l.operation_type = 'Продажа') DESC, l.id DESC
       ) src
      WHERE child.profile_id = src.profile_id
        AND child.profile_id = $1
        AND LOWER(child.marketplace) IN ('wb', 'wildberries')
        AND (child.order_id IS NULL OR TRIM(child.order_id) !~ '^[0-9]+$')
        AND TRIM(COALESCE(child.raw_json->>'shk_id', child.raw_json->>'shkId', '')) = src.shk`,
    [profileId]
  );
}

/** Если в order_id лежит srid/orderUid, а в raw есть номер сборочного задания — вернуть цифры. */
export async function repairWbNumericOrderIds(query, table, profileId) {
  if (!WB_REPORT_TABLES.has(table)) {
    throw new Error(`repairWbNumericOrderIds: unexpected table ${table}`);
  }
  await query(
    `UPDATE ${table} AS l
        SET order_id = picked.num
       FROM (
         SELECT id,
                COALESCE(
                  CASE
                    WHEN TRIM(COALESCE(raw_json->>'assembly_id', '')) ~ '^[0-9]+$'
                     AND TRIM(raw_json->>'assembly_id') <> '0'
                    THEN TRIM(raw_json->>'assembly_id')
                  END,
                  CASE
                    WHEN TRIM(COALESCE(raw_json->>'orderId', '')) ~ '^[0-9]+$'
                     AND TRIM(raw_json->>'orderId') <> '0'
                    THEN TRIM(raw_json->>'orderId')
                  END,
                  CASE
                    WHEN TRIM(COALESCE(raw_json->>'gNumber', raw_json->>'g_number', '')) ~ '^[0-9]+$'
                     AND TRIM(COALESCE(raw_json->>'gNumber', raw_json->>'g_number', '')) <> '0'
                    THEN TRIM(COALESCE(raw_json->>'gNumber', raw_json->>'g_number', ''))
                  END
                ) AS num
           FROM ${table}
          WHERE profile_id = $1
            AND LOWER(marketplace) IN ('wb', 'wildberries')
       ) picked
      WHERE l.id = picked.id
        AND picked.num IS NOT NULL
        AND (l.order_id IS NULL OR TRIM(l.order_id) !~ '^[0-9]+$')`,
    [profileId]
  );
}
