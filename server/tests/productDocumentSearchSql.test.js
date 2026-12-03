import {
  documentHasMatchingProductSql,
  escapeLikePattern,
  normalizeDocumentProductSearch,
  productRowMatchesSql,
} from '../src/utils/productDocumentSearchSql.js';

describe('productDocumentSearchSql', () => {
  test('экранирует % _ \\ для ILIKE', () => {
    expect(escapeLikePattern('50%_1\\')).toBe('50\\%\\_1\\\\');
  });

  test('пустой запрос — без предиката', () => {
    expect(normalizeDocumentProductSearch('  \n  ')).toBe('');
    const empty = documentHasMatchingProductSql({
      documentIdExpr: 'r.id',
      linesTable: 'warehouse_receipt_lines',
      linesFk: 'receipt_id',
      paramIndex: 3,
      rawQuery: '   ',
    });
    expect(empty).toEqual({ sql: '', params: [] });
  });

  test('EXISTS по строкам документа и ILIKE-параметр', () => {
    const { sql, params } = documentHasMatchingProductSql({
      documentIdExpr: 'r.id',
      linesTable: 'warehouse_receipt_lines',
      linesFk: 'receipt_id',
      paramIndex: 4,
      rawQuery: '  501-24  ',
    });
    expect(params).toEqual(['%501-24%']);
    expect(sql).toContain('warehouse_receipt_lines l_hit');
    expect(sql).toContain('l_hit.receipt_id = r.id');
    expect(sql).toContain(productRowMatchesSql('p_hit', 4));
    expect(sql).toContain('barcodes bc_hit');
    expect(sql).toContain('product_skus ps_hit');
  });
});
