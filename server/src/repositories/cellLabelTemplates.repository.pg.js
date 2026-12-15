/**
 * Шаблон этикетки ячейки (на профиль × размер)
 */

import { query } from '../config/database.js';

function parseElements(raw) {
  if (raw == null) return [];
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return [];
    }
  }
  return Array.isArray(raw) ? raw : [];
}

function rowToTemplate(row) {
  if (!row) return null;
  return {
    id: row.id,
    profile_id: row.profile_id,
    profileId: row.profile_id,
    size_preset: row.size_preset,
    sizePreset: row.size_preset,
    width_mm: row.width_mm != null ? Number(row.width_mm) : null,
    widthMm: row.width_mm != null ? Number(row.width_mm) : null,
    height_mm: row.height_mm != null ? Number(row.height_mm) : null,
    heightMm: row.height_mm != null ? Number(row.height_mm) : null,
    margin_top_mm: Number(row.margin_top_mm),
    marginTopMm: Number(row.margin_top_mm),
    margin_right_mm: Number(row.margin_right_mm),
    marginRightMm: Number(row.margin_right_mm),
    margin_bottom_mm: Number(row.margin_bottom_mm),
    marginBottomMm: Number(row.margin_bottom_mm),
    margin_left_mm: Number(row.margin_left_mm),
    marginLeftMm: Number(row.margin_left_mm),
    line_gap_mm: Number(row.line_gap_mm ?? 1),
    lineGapMm: Number(row.line_gap_mm ?? 1),
    elements: parseElements(row.elements),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function normalizeSizePreset(sizePreset) {
  const s = String(sizePreset || '58x40').trim() || '58x40';
  return s === 'custom' ? 'custom' : s;
}

export const cellLabelTemplatesRepository = {
  /** Последний сохранённый шаблон профиля (для печати). */
  async findByProfileId(profileId) {
    if (profileId == null || profileId === '') return null;
    const result = await query(
      `SELECT t.* FROM cell_label_templates t
       WHERE t.profile_id = $1::bigint
       ORDER BY t.updated_at DESC NULLS LAST, t.id DESC
       LIMIT 1`,
      [profileId]
    );
    return rowToTemplate(result.rows[0] || null);
  },

  async findByProfileIdAndSize(profileId, sizePreset) {
    if (profileId == null || profileId === '') return null;
    const size = normalizeSizePreset(sizePreset);
    const result = await query(
      `SELECT t.* FROM cell_label_templates t
       WHERE t.profile_id = $1::bigint AND t.size_preset = $2
       LIMIT 1`,
      [profileId, size]
    );
    return rowToTemplate(result.rows[0] || null);
  },

  /** Старый «свой размер» становится отдельным ключом 49x21 и попадает в список размеров. */
  async promoteCustomSizes(profileId) {
    if (profileId == null || profileId === '') return;
    const found = await query(
      `SELECT id, width_mm, height_mm, updated_at
       FROM cell_label_templates
       WHERE profile_id = $1::bigint AND size_preset = 'custom'`,
      [profileId]
    );
    for (const row of found.rows || []) {
      const w = Math.round(Number(row.width_mm));
      const h = Math.round(Number(row.height_mm));
      if (!Number.isFinite(w) || !Number.isFinite(h) || w < 15 || h < 15) continue;
      const key = `${w}x${h}`.slice(0, 32);
      if (key === 'custom') continue;
      const existing = await query(
        `SELECT id, updated_at
         FROM cell_label_templates
         WHERE profile_id = $1::bigint AND size_preset = $2`,
        [profileId, key]
      );
      const other = existing.rows[0];
      if (other && Number(other.id) !== Number(row.id)) {
        const otherAt = other.updated_at ? new Date(other.updated_at).getTime() : 0;
        const customAt = row.updated_at ? new Date(row.updated_at).getTime() : 0;
        if (otherAt >= customAt) {
          await query(`DELETE FROM cell_label_templates WHERE id = $1`, [row.id]);
          continue;
        }
        await query(`DELETE FROM cell_label_templates WHERE id = $1`, [other.id]);
      }
      await query(
        `UPDATE cell_label_templates
         SET size_preset = $2, width_mm = $3, height_mm = $4
         WHERE id = $1`,
        [row.id, key, w, h]
      );
    }
  },

  async listSavedSizes(profileId) {
    if (profileId == null || profileId === '') return [];
    const result = await query(
      `SELECT size_preset, updated_at
       FROM cell_label_templates
       WHERE profile_id = $1::bigint
       ORDER BY updated_at DESC NULLS LAST, size_preset`,
      [profileId]
    );
    return (result.rows || []).map((r) => ({
      size_preset: r.size_preset,
      sizePreset: r.size_preset,
      updated_at: r.updated_at,
    }));
  },

  async upsert(data) {
    const {
      profileId,
      sizePreset = '58x40',
      widthMm = null,
      heightMm = null,
      marginTopMm = 2,
      marginRightMm = 2,
      marginBottomMm = 2,
      marginLeftMm = 2,
      lineGapMm = 1,
      elements = [],
    } = data;
    if (profileId == null || profileId === '') {
      const err = new Error('Нужен профиль для шаблона этикетки ячейки');
      err.statusCode = 400;
      throw err;
    }
    const size = normalizeSizePreset(sizePreset);
    const result = await query(
      `INSERT INTO cell_label_templates (
         profile_id, size_preset, width_mm, height_mm,
         margin_top_mm, margin_right_mm, margin_bottom_mm, margin_left_mm, line_gap_mm, elements, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, CURRENT_TIMESTAMP)
       ON CONFLICT (profile_id, size_preset) DO UPDATE SET
         width_mm = EXCLUDED.width_mm,
         height_mm = EXCLUDED.height_mm,
         margin_top_mm = EXCLUDED.margin_top_mm,
         margin_right_mm = EXCLUDED.margin_right_mm,
         margin_bottom_mm = EXCLUDED.margin_bottom_mm,
         margin_left_mm = EXCLUDED.margin_left_mm,
         line_gap_mm = EXCLUDED.line_gap_mm,
         elements = EXCLUDED.elements,
         updated_at = CURRENT_TIMESTAMP
       RETURNING *`,
      [
        profileId,
        size,
        widthMm,
        heightMm,
        marginTopMm,
        marginRightMm,
        marginBottomMm,
        marginLeftMm,
        lineGapMm,
        JSON.stringify(Array.isArray(elements) ? elements : []),
      ]
    );
    return rowToTemplate(result.rows[0]);
  },

  async deleteByProfileId(profileId, sizePreset = null) {
    if (profileId == null || profileId === '') return false;
    if (sizePreset != null && String(sizePreset).trim() !== '') {
      const result = await query(
        `DELETE FROM cell_label_templates
         WHERE profile_id = $1::bigint AND size_preset = $2
         RETURNING id`,
        [profileId, normalizeSizePreset(sizePreset)]
      );
      return (result.rows || []).length > 0;
    }
    const result = await query(
      `DELETE FROM cell_label_templates
       WHERE profile_id = $1::bigint
       RETURNING id`,
      [profileId]
    );
    return (result.rows || []).length > 0;
  },
};
