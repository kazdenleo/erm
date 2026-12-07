/**
 * Обращения в поддержку
 */

import path from 'path';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';
import repositoryFactory from '../config/repository-factory.js';
import { resolveEffectiveProfileId } from '../utils/effectiveProfile.js';
import { addRuntimeNotification } from '../utils/runtime-notifications.js';
import logger from '../utils/logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UPLOADS_INQUIRIES = path.resolve(__dirname, '../../uploads/inquiries');

const inquiriesRepo = repositoryFactory.getInquiriesRepository();
const usersRepo = repositoryFactory.getUsersRepository();

const STATUSES = new Set(['new', 'in_progress', 'completed']);
const KINDS = new Set(['support', 'idea']);

function normalizeInquiryKind(raw) {
  const k = String(raw ?? 'support').trim().toLowerCase();
  if (k === 'idea' || k === 'идея' || k === 'suggestion') return 'idea';
  return 'support';
}

function canViewInquiry(req, row) {
  if (!row) return false;
  if (req.user.role === 'admin') return true;
  if (req.user.isProfileAdmin && Number(row.profile_id) === Number(req.user.profileId)) return true;
  if (Number(row.author_user_id) === Number(req.user.id)) return true;
  return false;
}

async function movePendingFilesToInquiry(inquiryId, pendingDirId, files) {
  if (!files?.length || !pendingDirId) return;
  const destDir = path.join(UPLOADS_INQUIRIES, String(inquiryId));
  await fs.mkdir(destDir, { recursive: true });
  const pendingBase = path.join(UPLOADS_INQUIRIES, '_pending', pendingDirId);
  for (const f of files) {
    const from = f.path;
    const to = path.join(destDir, f.filename);
    await fs.rename(from, to);
  }
  try {
    await fs.rm(pendingBase, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

export const inquiriesController = {
  async list(req, res, next) {
    try {
      const u = req.user;
      let rows;
      if (u.role === 'admin') {
        const pid = req.query.profile_id;
        rows = await inquiriesRepo.findAll(
          pid != null && pid !== '' ? { profileId: pid } : {}
        );
      } else if (u.isProfileAdmin && u.profileId != null) {
        rows = await inquiriesRepo.findAll({ profileId: u.profileId });
      } else {
        rows = await inquiriesRepo.findAll({ authorUserId: u.id });
      }
      res.json({ ok: true, data: rows });
    } catch (e) {
      next(e);
    }
  },

  /** Счётчики открытых обращений для бейджей. */
  async summary(req, res, next) {
    try {
      const u = req.user;
      let filters = {};
      if (u.role === 'admin') {
        const pid = req.query.profile_id;
        if (pid != null && pid !== '') filters = { profileId: pid };
      } else if (u.isProfileAdmin && u.profileId != null) {
        filters = { profileId: u.profileId };
      } else {
        filters = { authorUserId: u.id };
      }
      const data = await inquiriesRepo.countSummary(filters);
      res.json({ ok: true, data });
    } catch (e) {
      next(e);
    }
  },

  async getById(req, res, next) {
    try {
      const row = await inquiriesRepo.findById(req.params.id);
      if (!row) {
        return res.status(404).json({ ok: false, message: 'Обращение не найдено' });
      }
      if (!canViewInquiry(req, row)) {
        return res.status(403).json({ ok: false, message: 'Нет доступа' });
      }
      const [attachments, messages] = await Promise.all([
        inquiriesRepo.listAttachments(row.id),
        inquiriesRepo.listMessages(row.id),
      ]);
      res.json({ ok: true, data: { ...row, attachments, messages } });
    } catch (e) {
      next(e);
    }
  },

  async create(req, res, next) {
    const pendingDirId = req.inquiryPendingDir;
    try {
      const bodyText = String(req.body?.body ?? req.body?.body_text ?? '').trim();
      if (!bodyText && !(req.files?.length > 0)) {
        return res.status(400).json({ ok: false, message: 'Укажите текст или прикрепите файл' });
      }
      const kind = normalizeInquiryKind(req.body?.kind ?? req.body?.type);
      if (!KINDS.has(kind)) {
        return res.status(400).json({ ok: false, message: 'Некорректный тип обращения' });
      }
      const userRow = await usersRepo.findById(req.user.id);
      const profileId = await resolveEffectiveProfileId(req, userRow);
      if (profileId == null) {
        return res.status(400).json({
          ok: false,
          message:
            'Не удалось определить аккаунт для обращения. Укажите организацию в интерфейсе или попросите администратора привязать вашу учётную запись к аккаунту в «Настройки → Пользователи».',
        });
      }
      const authorUserId = req.user.id;
      const created = await inquiriesRepo.create({
        profileId,
        authorUserId,
        bodyText,
        kind,
        status: 'new',
      });
      await inquiriesRepo.addMessage({
        inquiryId: created.id,
        authorUserId,
        authorRole: 'user',
        bodyText,
        createdAt: created.created_at,
      });
      await movePendingFilesToInquiry(created.id, pendingDirId, req.files || []);
      for (const f of req.files || []) {
        await inquiriesRepo.addAttachment({
          inquiryId: created.id,
          storedName: f.filename,
          originalName: f.originalname,
          mimeType: f.mimetype,
        });
      }
      const full = await inquiriesRepo.findById(created.id);
      const [attachments, messages] = await Promise.all([
        inquiriesRepo.listAttachments(created.id),
        inquiriesRepo.listMessages(created.id),
      ]);
      res.status(201).json({ ok: true, data: { ...full, attachments, messages } });
      const authorLabel =
        full?.author_full_name ||
        full?.author_email ||
        userRow?.full_name ||
        userRow?.email ||
        String(authorUserId);
      import('../services/telegramNotify.service.js')
        .then((mod) =>
          mod.notifyPlatformInquiryCreated({
            id: created.id,
            kind: full?.kind || kind,
            bodyPreview: full?.body_text || bodyText,
            accountName: full?.profile_name || null,
            author: authorLabel,
            profileId,
            attachmentsCount: Array.isArray(attachments) ? attachments.length : 0,
          })
        )
        .catch((err) => logger?.warn?.('[Telegram] inquiry notify:', err?.message || err));
    } catch (e) {
      if (pendingDirId) {
        try {
          await fs.rm(path.join(UPLOADS_INQUIRIES, '_pending', pendingDirId), { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
      next(e);
    }
  },

  async updateStatus(req, res, next) {
    try {
      if (req.user.role !== 'admin') {
        return res.status(403).json({ ok: false, message: 'Только администратор продукта может менять статус' });
      }
      const status = req.body?.status;
      if (!STATUSES.has(status)) {
        return res.status(400).json({ ok: false, message: 'Недопустимый статус' });
      }
      const updated = await inquiriesRepo.updateStatus(req.params.id, status);
      if (!updated) {
        return res.status(404).json({ ok: false, message: 'Обращение не найдено' });
      }
      const full = await inquiriesRepo.findById(updated.id);
      res.json({ ok: true, data: full || updated });
    } catch (e) {
      next(e);
    }
  },

  /**
   * POST /api/inquiries/:id/reply — новое сообщение администратора в переписке.
   * Тело: { reply: string }. Пустая строка не допускается (история не затирается).
   * Опционально status; если не передан и обращение ещё «new» — статус станет «in_progress».
   */
  async reply(req, res, next) {
    try {
      if (req.user.role !== 'admin') {
        return res.status(403).json({ ok: false, message: 'Только администратор продукта может отвечать' });
      }
      const existing = await inquiriesRepo.findById(req.params.id);
      if (!existing) {
        return res.status(404).json({ ok: false, message: 'Обращение не найдено' });
      }

      const hasReply =
        Object.prototype.hasOwnProperty.call(req.body || {}, 'reply') ||
        Object.prototype.hasOwnProperty.call(req.body || {}, 'admin_reply') ||
        Object.prototype.hasOwnProperty.call(req.body || {}, 'body') ||
        Object.prototype.hasOwnProperty.call(req.body || {}, 'body_text');
      if (!hasReply) {
        return res.status(400).json({ ok: false, message: 'Укажите текст ответа (reply)' });
      }
      const replyRaw =
        req.body?.reply ?? req.body?.admin_reply ?? req.body?.body ?? req.body?.body_text;
      const replyText = String(replyRaw ?? '').trim();
      if (!replyText) {
        return res.status(400).json({
          ok: false,
          message: 'Пустой ответ не сохраняется. Напишите сообщение в переписку.',
        });
      }

      let nextStatus = null;
      if (req.body?.status != null && req.body.status !== '') {
        if (!STATUSES.has(req.body.status)) {
          return res.status(400).json({ ok: false, message: 'Недопустимый статус' });
        }
        nextStatus = req.body.status;
      } else if (existing.status === 'new') {
        nextStatus = 'in_progress';
      }

      await inquiriesRepo.addMessage({
        inquiryId: existing.id,
        authorUserId: req.user.id,
        authorRole: 'admin',
        bodyText: replyText,
      });
      await inquiriesRepo.syncAdminReplyFromMessages(existing.id);
      if (nextStatus) {
        await inquiriesRepo.updateStatus(existing.id, nextStatus);
      }

      const full = await inquiriesRepo.findById(existing.id);
      const [attachments, messages] = await Promise.all([
        inquiriesRepo.listAttachments(existing.id),
        inquiriesRepo.listMessages(existing.id),
      ]);
      const preview = replyText.length > 240 ? `${replyText.slice(0, 237)}…` : replyText;
      const authorId = Number(existing.author_user_id);
      const meta = { inquiry_id: existing.id };
      if (Number.isFinite(authorId) && authorId > 0) {
        meta.target_user_id = authorId;
      }
      await addRuntimeNotification({
        type: 'support_inquiry_reply',
        severity: 'info',
        source: 'support_inquiry_reply',
        title: 'Ответ на обращение в поддержку',
        message: `По обращению #${existing.id}: ${preview}`,
        profileId: existing.profile_id,
        dedupeKey: `support_inquiry_reply:${existing.id}:${messages?.[messages.length - 1]?.id || Date.now()}`,
        meta,
      }).catch(() => {});

      res.json({ ok: true, data: { ...full, attachments, messages } });
    } catch (e) {
      next(e);
    }
  },

  /**
   * POST /api/inquiries/:id/messages — сообщение пользователя в переписке (продолжение).
   */
  async addUserMessage(req, res, next) {
    try {
      const existing = await inquiriesRepo.findById(req.params.id);
      if (!existing) {
        return res.status(404).json({ ok: false, message: 'Обращение не найдено' });
      }
      if (!canViewInquiry(req, existing)) {
        return res.status(403).json({ ok: false, message: 'Нет доступа' });
      }
      if (req.user.role === 'admin') {
        return res.status(400).json({
          ok: false,
          message: 'Администратор отвечает через /reply',
        });
      }
      if (Number(existing.author_user_id) !== Number(req.user.id) && !req.user.isProfileAdmin) {
        return res.status(403).json({ ok: false, message: 'Нет доступа' });
      }
      if (existing.status === 'completed') {
        return res.status(400).json({
          ok: false,
          message: 'Обращение завершено — новое сообщение отправить нельзя',
        });
      }
      const bodyText = String(req.body?.body ?? req.body?.body_text ?? req.body?.reply ?? '').trim();
      if (!bodyText) {
        return res.status(400).json({ ok: false, message: 'Введите текст сообщения' });
      }
      await inquiriesRepo.addMessage({
        inquiryId: existing.id,
        authorUserId: req.user.id,
        authorRole: 'user',
        bodyText,
      });
      if (existing.status === 'new') {
        await inquiriesRepo.updateStatus(existing.id, 'in_progress');
      } else {
        await inquiriesRepo.touch(existing.id);
      }

      const full = await inquiriesRepo.findById(existing.id);
      const [attachments, messages] = await Promise.all([
        inquiriesRepo.listAttachments(existing.id),
        inquiriesRepo.listMessages(existing.id),
      ]);

      const authorLabel =
        full?.author_full_name || full?.author_email || String(req.user.id);
      import('../services/telegramNotify.service.js')
        .then((mod) =>
          mod.notifyPlatformInquiryCreated({
            id: existing.id,
            kind: full?.kind || existing.kind,
            bodyPreview: bodyText,
            accountName: full?.profile_name || null,
            author: authorLabel,
            profileId: existing.profile_id,
            attachmentsCount: 0,
            isFollowUp: true,
          })
        )
        .catch((err) => logger?.warn?.('[Telegram] inquiry message notify:', err?.message || err));

      res.status(201).json({ ok: true, data: { ...full, attachments, messages } });
    } catch (e) {
      next(e);
    }
  },

  async downloadAttachment(req, res, next) {
    try {
      const { id, attachmentId } = req.params;
      const inquiry = await inquiriesRepo.findById(id);
      if (!inquiry || !canViewInquiry(req, inquiry)) {
        return res.status(403).json({ ok: false, message: 'Нет доступа' });
      }
      const att = await inquiriesRepo.findAttachmentById(attachmentId);
      if (!att || Number(att.inquiry_id) !== Number(id)) {
        return res.status(404).json({ ok: false, message: 'Вложение не найдено' });
      }
      const filePath = path.join(UPLOADS_INQUIRIES, String(id), att.stored_name);
      try {
        await fs.access(filePath);
      } catch {
        return res.status(404).json({ ok: false, message: 'Файл не найден на диске' });
      }
      const downloadName = att.original_name || att.stored_name;
      const abs = path.resolve(filePath);
      res.setHeader('Content-Type', att.mime_type || 'application/octet-stream');
      res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(downloadName)}`);
      res.sendFile(abs, (err) => {
        if (err) next(err);
      });
    } catch (e) {
      next(e);
    }
  },
};
