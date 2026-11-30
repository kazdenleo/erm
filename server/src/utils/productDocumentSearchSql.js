/**
 * Поиск складских документов по товару: название, артикул, ШК.
 */

export function escapeLikePattern(value) {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/%/g, '\\%')
    .replace(/_/g, '\\_');
}

export function normalizeDocumentProductSearch(value) {
  return String(value || '')
    .replace(/[\r\n]+/g, '')
    .trim();
}

/**
 * Совпадение строки товара с запросом (ILIKE, один параметр $n).
 * @param {string} productAlias
 * @param {number} likeParamIndex
 */
export function productRowMatchesSql(productAlias, likeParamIndex) {
  const a = productAlias;
  const p = `$${likeParamIndex}`;
  return `(
    ${a}.sku ILIKE ${p} ESCAPE '\\'
    OR ${a}.name ILIKE ${p} ESCAPE '\\'
    OR EXISTS (
      SELECT 1 FROM product_skus ps_hit
      WHERE ps_hit.product_id = ${a}.id
        AND COALESCE(TRIM(ps_hit.sku::text), '') ILIKE ${p} ESCAPE '\\'
    )
    OR EXISTS (
      SELECT 1 FROM barcodes bc_hit
      WHERE bc_hit.product_id = ${a}.id
        AND TRIM(bc_hit.barcode) ILIKE ${p} ESCAPE '\\'
    )
  )`;
}

/**
 * EXISTS: в документе есть позиция с подходящим товаром.
 * @returns {{ sql: string, params: string[] }}
 */
export function documentHasMatchingProductSql({
  documentIdExpr,
  linesTable,
  linesFk,
  paramIndex,
  rawQuery,
} = {}) {
  const q = normalizeDocumentProductSearch(rawQuery);
  if (!q || !documentIdExpr || !linesTable || !linesFk || !paramIndex) {
    return { sql: '', params: [] };
  }
  const sql = `EXISTS (
    SELECT 1
    FROM ${linesTable} l_hit
    JOIN products p_hit ON p_hit.id = l_hit.product_id
    WHERE l_hit.${linesFk} = ${documentIdExpr}
      AND ${productRowMatchesSql('p_hit', paramIndex)}
  )`;
  return { sql, params: [`%${escapeLikePattern(q)}%`] };
}
