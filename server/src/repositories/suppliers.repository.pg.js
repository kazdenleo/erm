/**
 * Suppliers Repository (PostgreSQL)
 * Репозиторий для работы с поставщиками в PostgreSQL
 */

import { query, transaction } from '../config/database.js';

function normalizeProfileId(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Канонический код для API интеграций (mikado / moskvorechie). */
export function canonicalSupplierApiCode(code) {
  const c = String(code || '').trim().toLowerCase();
  if (c === 'москворечье' || c === 'moskvorechie') return 'moskvorechie';
  if (c === 'микадо' || c === 'mikado') return 'mikado';
  return c;
}

/** Варианты code для поиска (латиница/кириллица в БД могут отличаться). */
export function supplierCodeLookupAliases(code) {
  const c = String(code || '').trim().toLowerCase();
  const aliases = new Set([c]);
  if (c === 'moskvorechie' || c === 'москворечье') {
    aliases.add('moskvorechie');
    aliases.add('москворечье');
  }
  if (c === 'mikado' || c === 'микадо') {
    aliases.add('mikado');
    aliases.add('микадо');
  }
  return [...aliases];
}

class SuppliersRepositoryPG {
  /**
   * Получить всех поставщиков
   */
  async findAll(options = {}) {
    const { isActive, profileId } = options;
    const pid = normalizeProfileId(profileId);
    
    let sql = 'SELECT * FROM suppliers WHERE 1=1';
    const params = [];
    let paramIndex = 1;

    if (pid) {
      sql += ` AND profile_id = $${paramIndex++}`;
      params.push(pid);
    }
    
    if (isActive !== undefined) {
      sql += ` AND is_active = $${paramIndex++}`;
      params.push(isActive);
    }
    
    sql += ' ORDER BY name';
    
    const result = await query(sql, params);
    console.log('[SuppliersRepository] findAll - raw rows count:', result.rows.length);
    
    // Парсим JSONB поле api_config и преобразуем в camelCase
    const mapped = result.rows.map(row => {
      let apiConfig = {};
      try {
        if (row.api_config) {
          apiConfig = typeof row.api_config === 'string' 
            ? JSON.parse(row.api_config) 
            : row.api_config;
        }
      } catch (e) {
        console.error('[SuppliersRepository] Error parsing api_config:', e);
      }
      
      // Удаляем snake_case поля, оставляем только camelCase
      const { api_config, is_active, ...rest } = row;
      const supplier = {
        id: rest.id,
        name: rest.name,
        code: rest.code,
        inn: rest.inn || null,
        kpp: rest.kpp || null,
        created_at: rest.created_at,
        updated_at: rest.updated_at,
        apiConfig: apiConfig,
        isActive: row.is_active
      };
      
      return supplier;
    });
    
    console.log('[SuppliersRepository] findAll - mapped count:', mapped.length);
    return mapped;
  }
  
  /**
   * Получить поставщика по ID
   */
  async findById(id, profileId = null) {
    const pid = normalizeProfileId(profileId);
    // Fail-closed: без profileId не отдаём строку (изоляция тенантов).
    if (!pid) return null;
    const result = await query('SELECT * FROM suppliers WHERE id = $1 AND profile_id = $2', [id, pid]);
    if (!result.rows[0]) {
      return null;
    }

    const row = result.rows[0];
    let apiConfig = {};
    try {
      if (row.api_config) {
        apiConfig = typeof row.api_config === 'string' 
          ? JSON.parse(row.api_config) 
          : row.api_config;
      }
    } catch (e) {
      console.error('[SuppliersRepository] Error parsing api_config:', e);
    }
    
    return {
      ...row,
      apiConfig: apiConfig,
      isActive: row.is_active
    };
  }
  
  /**
   * Получить поставщика по коду
   */
  async findByCode(code, profileId = null) {
    const pid = normalizeProfileId(profileId);
    const aliases = supplierCodeLookupAliases(code);
    // Fail-closed: без profileId не ищем по всей БД.
    if (!pid) return null;
    const result = await query(
      `SELECT * FROM suppliers
       WHERE LOWER(TRIM(code)) = ANY($1::text[]) AND profile_id = $2
       LIMIT 1`,
      [aliases, pid]
    );
    if (!result.rows[0]) {
      return null;
    }
    
    const row = result.rows[0];
    let apiConfig = {};
    try {
      if (row.api_config) {
        apiConfig = typeof row.api_config === 'string' 
          ? JSON.parse(row.api_config) 
          : row.api_config;
      }
    } catch (e) {
      console.error('[SuppliersRepository] Error parsing api_config:', e);
    }
    
    return {
      ...row,
      apiConfig: apiConfig,
      isActive: row.is_active
    };
  }
  
  /**
   * Создать поставщика
   */
  async create(supplierData) {
    const profileId = normalizeProfileId(supplierData.profile_id ?? supplierData.profileId);
    const result = await query(`
      INSERT INTO suppliers (name, code, api_config, is_active, profile_id, inn, kpp)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING *
    `, [
      supplierData.name,
      supplierData.code,
      JSON.stringify(supplierData.api_config || supplierData.apiConfig || {}),
      supplierData.is_active !== undefined ? supplierData.is_active : (supplierData.isActive !== undefined ? supplierData.isActive : true),
      profileId,
      supplierData.inn || null,
      supplierData.kpp || null,
    ]);
    
    const row = result.rows[0];
    let apiConfig = {};
    try {
      if (row.api_config) {
        apiConfig = typeof row.api_config === 'string' 
          ? JSON.parse(row.api_config) 
          : row.api_config;
      }
    } catch (e) {
      console.error('[SuppliersRepository] Error parsing api_config:', e);
    }
    
    return {
      ...row,
      apiConfig: apiConfig,
      isActive: row.is_active
    };
  }
  
  /**
   * Обновить поставщика
   */
  async update(id, updates, profileId = null) {
    const updateFields = [];
    const params = [];
    let paramIndex = 1;
    const pid = normalizeProfileId(profileId);

    const patch = { ...updates };
    if (patch.apiConfig !== undefined && patch.api_config === undefined) {
      patch.api_config = patch.apiConfig;
    }

    const allowedFields = ['name', 'code', 'api_config', 'is_active', 'inn', 'kpp'];
    
    for (const field of allowedFields) {
      if (Object.prototype.hasOwnProperty.call(patch, field)) {
        if (field === 'api_config') {
          updateFields.push(`${field} = $${paramIndex++}`);
          params.push(JSON.stringify(patch[field]));
        } else {
          updateFields.push(`${field} = $${paramIndex++}`);
          params.push(patch[field]);
        }
      }
    }
    
    if (updateFields.length === 0) {
      return await this.findById(id, profileId);
    }
    
    params.push(id);
    const result = await query(`
      UPDATE suppliers 
      SET ${updateFields.join(', ')}, updated_at = CURRENT_TIMESTAMP
      WHERE id = $${paramIndex}${pid ? ` AND profile_id = $${paramIndex + 1}` : ''}
      RETURNING *
    `, pid ? [...params, pid] : params);
    
    if (!result.rows[0]) {
      return null;
    }
    
    const row = result.rows[0];
    let apiConfig = {};
    try {
      if (row.api_config) {
        apiConfig = typeof row.api_config === 'string' 
          ? JSON.parse(row.api_config) 
          : row.api_config;
      }
    } catch (e) {
      console.error('[SuppliersRepository] Error parsing api_config:', e);
    }
    
    return {
      ...row,
      apiConfig: apiConfig,
      isActive: row.is_active
    };
  }
  
  /**
   * Удалить поставщика
   */
  async delete(id, profileId = null) {
    const pid = normalizeProfileId(profileId);
    const result = pid
      ? await query('DELETE FROM suppliers WHERE id = $1 AND profile_id = $2 RETURNING id', [id, pid])
      : await query('DELETE FROM suppliers WHERE id = $1 RETURNING id', [id]);
    return result.rows.length > 0;
  }
  
  /**
   * Получить остатки поставщика для товара
   */
  async getProductStock(supplierId, productId) {
    const result = await query(`
      SELECT * FROM supplier_stocks
      WHERE supplier_id = $1 AND product_id = $2
    `, [supplierId, productId]);
    
    return result.rows[0] || null;
  }
  
  /**
   * Обновить остатки поставщика
   */
  async updateProductStock(supplierId, productId, stockData) {
    const result = await query(`
      INSERT INTO supplier_stocks (
        supplier_id, product_id, stock, price, delivery_days,
        stock_name, source, warehouses, cached_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      ON CONFLICT (supplier_id, product_id) 
      DO UPDATE SET
        stock = EXCLUDED.stock,
        price = EXCLUDED.price,
        delivery_days = EXCLUDED.delivery_days,
        stock_name = EXCLUDED.stock_name,
        source = EXCLUDED.source,
        warehouses = EXCLUDED.warehouses,
        cached_at = EXCLUDED.cached_at,
        updated_at = CURRENT_TIMESTAMP
      RETURNING *
    `, [
      supplierId,
      productId,
      stockData.stock || 0,
      stockData.price || null,
      stockData.delivery_days || 0,
      stockData.stock_name || null,
      stockData.source || 'api',
      stockData.warehouses ? JSON.stringify(stockData.warehouses) : null,
      stockData.cached_at || new Date()
    ]);
    
    return result.rows[0];
  }
}

export default new SuppliersRepositoryPG();

