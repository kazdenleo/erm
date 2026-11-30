/**
 * Обращения в поддержку (PostgreSQL)
 */

import { query } from '../config/database.js';

class InquiriesRepositoryPG {
  /**
   * @param {{ profileId?: number|string, authorUserId?: number|string }} filters
   */
  _selectList() {
    return `
      SELECT
        si.id,
        si.profile_id,
        si.author_user_id,
        si.body_text,
        si.kind,
        si.status,
        si.admin_reply,
        si.admin_replied_at,
        si.admin_replied_by,
        si.created_at,
        si.updated_at,
        p.name AS profile_name,
        u.email AS author_email,
        u.full_name AS author_full_name,
        ru.email AS replied_by_email,
        ru.full_name AS replied_by_full_name
      FROM support_inquiries si
      LEFT JOIN profiles p ON p.id = si.profile_id
      LEFT JOIN users u ON u.id = si.author_user_id
      LEFT JOIN users ru ON ru.id = si.admin_replied_by
    `;
  }

  async findAll(filters = {}) {
    const { profileId, authorUserId } = filters;
    let sql = this._selectList();
    const params = [];
    const where = [];
    if (profileId != null && profileId !== '') {
      params.push(Number(profileId));
      where.push(`si.profile_id = $${params.length}`);
    }
    if (authorUserId != null && authorUserId !== '') {
      params.push(Number(authorUserId));
      where.push(`si.author_user_id = $${params.length}`);
    }
    if (where.length > 0) {
      sql += ` WHERE ${where.join(' AND ')}`;
    }
    sql += ' ORDER BY si.created_at DESC';
    const result = await query(sql, params);
    return result.rows;
  }

  async findById(id) {
    const result = await query(`${this._selectList()} WHERE si.id = $1`, [id]);
    return result.rows[0] || null;
  }

  /**
   * Счётчики для бейджей.
   * @param {{ profileId?: number|string, authorUserId?: number|string }} filters
   */
  async countSummary(filters = {}) {
    const { profileId, authorUserId } = filters;
    const params = [];
    const where = [];
    if (profileId != null && profileId !== '') {
      params.push(Number(profileId));
      where.push(`profile_id = $${params.length}`);
    }
    if (authorUserId != null && authorUserId !== '') {
      params.push(Number(authorUserId));
      where.push(`author_user_id = $${params.length}`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const result = await query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'new')::int AS new_count,
         COUNT(*) FILTER (WHERE status = 'in_progress')::int AS in_progress_count,
         COUNT(*) FILTER (WHERE status IN ('new', 'in_progress'))::int AS open_count
       FROM support_inquiries
       ${whereSql}`,
      params
    );
    const row = result.rows[0] || {};
    return {
      new: Number(row.new_count) || 0,
      inProgress: Number(row.in_progress_count) || 0,
      open: Number(row.open_count) || 0,
    };
  }

  async create({ profileId, authorUserId, bodyText, kind = 'support', status = 'new' }) {
    const k = kind === 'idea' ? 'idea' : 'support';
    const result = await query(
      `INSERT INTO support_inquiries (profile_id, author_user_id, body_text, kind, status)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, profile_id, author_user_id, body_text, kind, status, created_at, updated_at`,
      [profileId, authorUserId, bodyText || '', k, status]
    );
    return result.rows[0];
  }

  async updateStatus(id, status) {
    const result = await query(
      `UPDATE support_inquiries
       SET status = $1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2
       RETURNING id, profile_id, author_user_id, body_text, status,
                 admin_reply, admin_replied_at, admin_replied_by, created_at, updated_at`,
      [status, id]
    );
    return result.rows[0] || null;
  }

  async touch(id) {
    await query(
      `UPDATE support_inquiries SET updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [id]
    );
  }

  /**
   * Сохранить / обновить / очистить ответ администратора.
   * @param {number|string} id
   * @param {{ replyText: string|null, repliedBy: number|string|null, status?: string|null }} opts
   */
  async setAdminReply(id, { replyText, repliedBy, status = null }) {
    const text = replyText == null ? null : String(replyText).trim() || null;
    const repliedById =
      text && repliedBy != null && repliedBy !== '' && Number.isFinite(Number(repliedBy))
        ? Number(repliedBy)
        : null;
    const repliedAt = text ? new Date().toISOString() : null;
    const params = [id, text, repliedAt, repliedById];
    let statusSql = '';
    if (status) {
      params.push(status);
      statusSql = `, status = $${params.length}`;
    }
    const result = await query(
      `UPDATE support_inquiries
       SET admin_reply = $2::text,
           admin_replied_at = $3::timestamptz,
           admin_replied_by = $4::bigint,
           updated_at = CURRENT_TIMESTAMP
           ${statusSql}
       WHERE id = $1
       RETURNING id, profile_id, author_user_id, body_text, status,
                 admin_reply, admin_replied_at, admin_replied_by, created_at, updated_at`,
      params
    );
    return result.rows[0] || null;
  }

  async listAttachments(inquiryId) {
    const result = await query(
      `SELECT id, inquiry_id, stored_name, original_name, mime_type, created_at
       FROM support_inquiry_attachments
       WHERE inquiry_id = $1
       ORDER BY id ASC`,
      [inquiryId]
    );
    return result.rows;
  }

  async findAttachmentById(attachmentId) {
    const result = await query(
      `SELECT id, inquiry_id, stored_name, original_name, mime_type
       FROM support_inquiry_attachments
       WHERE id = $1`,
      [attachmentId]
    );
    return result.rows[0] || null;
  }

  async addAttachment({ inquiryId, storedName, originalName, mimeType }) {
    const result = await query(
      `INSERT INTO support_inquiry_attachments (inquiry_id, stored_name, original_name, mime_type)
       VALUES ($1, $2, $3, $4)
       RETURNING id, inquiry_id, stored_name, original_name, mime_type, created_at`,
      [inquiryId, storedName, originalName || null, mimeType || null]
    );
    return result.rows[0];
  }

  async listMessages(inquiryId) {
    const result = await query(
      `SELECT
         m.id,
         m.inquiry_id,
         m.author_user_id,
         m.author_role,
         m.body_text,
         m.created_at,
         u.email AS author_email,
         u.full_name AS author_full_name
       FROM support_inquiry_messages m
       LEFT JOIN users u ON u.id = m.author_user_id
       WHERE m.inquiry_id = $1
       ORDER BY m.id ASC`,
      [inquiryId]
    );
    return result.rows;
  }

  async addMessage({ inquiryId, authorUserId, authorRole, bodyText, createdAt = null }) {
    const role = authorRole === 'admin' ? 'admin' : 'user';
    const text = bodyText == null ? '' : String(bodyText);
    const params = [inquiryId, authorUserId ?? null, role, text];
    let sql;
    if (createdAt) {
      params.push(createdAt);
      sql = `INSERT INTO support_inquiry_messages (inquiry_id, author_user_id, author_role, body_text, created_at)
             VALUES ($1, $2, $3, $4, $5::timestamptz)
             RETURNING id, inquiry_id, author_user_id, author_role, body_text, created_at`;
    } else {
      sql = `INSERT INTO support_inquiry_messages (inquiry_id, author_user_id, author_role, body_text)
             VALUES ($1, $2, $3, $4)
             RETURNING id, inquiry_id, author_user_id, author_role, body_text, created_at`;
    }
    const result = await query(sql, params);
    return result.rows[0];
  }

  /** Обновить legacy-поля admin_reply по последнему сообщению админа. */
  async syncAdminReplyFromMessages(inquiryId) {
    const result = await query(
      `SELECT id, author_user_id, body_text, created_at
       FROM support_inquiry_messages
       WHERE inquiry_id = $1 AND author_role = 'admin'
       ORDER BY id DESC
       LIMIT 1`,
      [inquiryId]
    );
    const last = result.rows[0] || null;
    if (!last) {
      await query(
        `UPDATE support_inquiries
         SET admin_reply = NULL,
             admin_replied_at = NULL,
             admin_replied_by = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [inquiryId]
      );
      return null;
    }
    await query(
      `UPDATE support_inquiries
       SET admin_reply = $2::text,
           admin_replied_at = $3::timestamptz,
           admin_replied_by = $4::bigint,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [inquiryId, last.body_text, last.created_at, last.author_user_id]
    );
    return last;
  }
}

export default new InquiriesRepositoryPG();
