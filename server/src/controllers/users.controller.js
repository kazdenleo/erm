/**
 * Users Controller
 * Управление пользователями
 */

import bcrypt from 'bcrypt';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import repositoryFactory from '../config/repository-factory.js';
import { parseUserNotificationPrefs } from '../utils/notificationSettings.js';
import { buildFullName, normalizeUserNameFields } from '../utils/userName.js';
import {
  loadUserAccessGrants,
  replaceUserAccessGrants,
  isAccountAdminLike,
} from '../utils/userAccessScope.js';
import { ensurePhoneAvailable, preparePhoneFields, requirePhoneFields } from '../utils/userPhone.js';
import { parseBirthDate } from '../utils/userBirthDate.js';
import { ensureEmailAvailable, parseRequiredEmail } from '../utils/userEmail.js';
import { normalizeAccountRoleKey } from '../utils/userNavSections.js';
import {
  getPayrollSummary,
  getUserPayrollPeriod,
  normalizePayrollWarehouseId,
  parseBaseSalaryInput,
  setUserAbsencesMonth,
  toggleUserAbsenceDay,
} from '../services/employeePayroll.service.js';

const usersRepo = repositoryFactory.getUsersRepository();
const profilesRepo = repositoryFactory.getProfilesRepository();
const AVATARS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../uploads/avatars');

function avatarPublicUrl(avatarPath) {
  const name = avatarPath != null ? path.basename(String(avatarPath)) : '';
  if (!name || name === '.' || name === '..') return null;
  return `/uploads/avatars/${name}`;
}

function removeAvatarFile(avatarPath) {
  const name = avatarPath != null ? path.basename(String(avatarPath)) : '';
  if (!name) return;
  const full = path.join(AVATARS_DIR, name);
  fs.unlink(full, () => {});
}

function resolveTenantProfileId(req) {
  if (req.user?.role === 'admin') {
    const raw = req.query?.profile_id ?? req.query?.profileId ?? req.body?.profileId ?? req.body?.profile_id;
    if (raw != null && raw !== '') {
      const n = Number(raw);
      return Number.isFinite(n) && n > 0 ? n : null;
    }
    return null;
  }
  const n = Number(req.user?.profileId);
  return Number.isFinite(n) && n > 0 ? n : null;
}

const SALT_ROUNDS = 10;

async function normalizeAccountRoleForProfile(v, profileId) {
  if (profileId == null || profileId === '') {
    return normalizeAccountRoleKey(v);
  }
  const profile = await profilesRepo.findById(profileId);
  return normalizeAccountRoleKey(v, profile?.role_nav_sections ?? null);
}

function isAccountAdmin(user) {
  return isAccountAdminLike(user);
}

function uniqueConstraintMessage(err, fallback = 'Такая запись уже существует') {
  const detail = String(err?.detail || err?.constraint || '');
  if (/phone/i.test(detail)) {
    return 'Пользователь с таким телефоном уже существует';
  }
  if (/email/i.test(detail)) {
    return 'Пользователь с таким email уже существует';
  }
  return fallback;
}

function applyBirthDateToUpdates(updates, birthValue) {
  const parsed = parseBirthDate(birthValue);
  if (parsed.error) {
    const err = new Error(parsed.error);
    err.status = 400;
    err.statusCode = 400;
    throw err;
  }
  updates.birth_date = parsed.value;
  return parsed;
}

function safeUserRow(row) {
  if (!row) return null;
  const { password_hash, phone_normalized, ...rest } = row;
  return {
    ...rest,
    avatar_url: avatarPublicUrl(rest.avatar_path),
    notification_prefs: parseUserNotificationPrefs(rest.notification_prefs),
  };
}

async function withAccess(row) {
  if (!row) return null;
  const safe = safeUserRow(row);
  const grants = await loadUserAccessGrants(safe.id);
  return {
    ...safe,
    organization_ids: grants.organizationIds,
    warehouse_ids: grants.warehouseIds,
  };
}

function accessPayloadFromBody(body) {
  if (!body || typeof body !== 'object') return null;
  const hasOrgs =
    body.organizationIds !== undefined ||
    body.organization_ids !== undefined;
  const hasWh =
    body.warehouseIds !== undefined ||
    body.warehouse_ids !== undefined;
  if (!hasOrgs && !hasWh) return null;
  return {
    organizationIds: body.organizationIds ?? body.organization_ids,
    warehouseIds: body.warehouseIds ?? body.warehouse_ids,
  };
}

export const usersController = {
  /** Текущий пользователь (свой профиль) */
  async getMe(req, res, next) {
    try {
      const item = await usersRepo.findById(req.user.id);
      if (!item) {
        return res.status(404).json({ ok: false, message: 'Пользователь не найден' });
      }
      res.json({ ok: true, data: safeUserRow(item) });
    } catch (error) {
      next(error);
    }
  },

  async updateMe(req, res, next) {
    try {
      const { fullName, phone, email, birthDate, birth_date: birthDateSnake } = req.body || {};
      const names = normalizeUserNameFields(req.body || {});
      const updates = {};
      if (
        fullName !== undefined ||
        names.lastName !== null ||
        names.firstName !== null ||
        names.middleName !== null ||
        req.body?.lastName !== undefined ||
        req.body?.firstName !== undefined ||
        req.body?.middleName !== undefined
      ) {
        updates.last_name = names.lastName;
        updates.first_name = names.firstName;
        updates.middle_name = names.middleName;
        updates.full_name = buildFullName(names);
      }
      if (phone !== undefined) {
        const fields = requirePhoneFields(phone);
        if (fields.error) {
          return res.status(400).json({ ok: false, message: fields.error });
        }
        updates.phone = fields.phone;
        updates.phone_normalized = fields.phone_normalized;
        await ensurePhoneAvailable(usersRepo, fields.phone_normalized, req.user.id);
      }
      if (email !== undefined) {
        const emailParsed = parseRequiredEmail(email);
        if (emailParsed.error) {
          return res.status(400).json({ ok: false, message: emailParsed.error });
        }
        await ensureEmailAvailable(usersRepo, emailParsed.value, req.user.id);
        updates.email = emailParsed.value;
      }
      if (birthDate !== undefined || birthDateSnake !== undefined) {
        applyBirthDateToUpdates(updates, birthDate ?? birthDateSnake);
      }
      const prefsRaw = req.body?.notificationPrefs ?? req.body?.notification_prefs;
      if (prefsRaw !== undefined) {
        updates.notification_prefs = parseUserNotificationPrefs(prefsRaw);
      }
      if (Object.keys(updates).length === 0) {
        const cur = await usersRepo.findById(req.user.id);
        return res.json({ ok: true, data: safeUserRow(cur) });
      }
      const item = await usersRepo.update(req.user.id, updates);
      res.json({ ok: true, data: safeUserRow(item) });
    } catch (error) {
      if (error?.status === 400 || error?.statusCode === 400) {
        return res.status(400).json({ ok: false, message: error.message });
      }
      if (error?.code === '23505') {
        return res.status(400).json({ ok: false, message: uniqueConstraintMessage(error) });
      }
      next(error);
    }
  },

  async uploadAvatar(req, res, next) {
    try {
      const file = req.file;
      if (!file) {
        return res.status(400).json({ ok: false, message: 'Выберите изображение' });
      }
      const current = await usersRepo.findById(req.user.id);
      if (!current) {
        removeAvatarFile(file.filename);
        return res.status(404).json({ ok: false, message: 'Пользователь не найден' });
      }
      if (current.avatar_path && current.avatar_path !== file.filename) {
        removeAvatarFile(current.avatar_path);
      }
      const item = await usersRepo.update(req.user.id, { avatar_path: file.filename });
      res.json({ ok: true, data: safeUserRow(item) });
    } catch (error) {
      if (req.file?.filename) removeAvatarFile(req.file.filename);
      next(error);
    }
  },

  async deleteAvatar(req, res, next) {
    try {
      const current = await usersRepo.findById(req.user.id);
      if (!current) {
        return res.status(404).json({ ok: false, message: 'Пользователь не найден' });
      }
      if (current.avatar_path) removeAvatarFile(current.avatar_path);
      const item = await usersRepo.update(req.user.id, { avatar_path: null });
      res.json({ ok: true, data: safeUserRow(item) });
    } catch (error) {
      next(error);
    }
  },

  async getAll(req, res, next) {
    try {
      const canManage = isAccountAdmin(req.user);
      if (!canManage) {
        return res.status(403).json({ ok: false, message: 'Управление пользователями доступно только администратору аккаунта или системы' });
      }
      const scope = String(req.query?.scope || '').trim().toLowerCase();
      const wantPlatformAdmins =
        scope === 'platform_admins' ||
        scope === 'system_admins' ||
        String(req.query?.role || '').trim().toLowerCase() === 'admin';
      if (wantPlatformAdmins) {
        if (req.user.role !== 'admin') {
          return res.status(403).json({ ok: false, message: 'Список администраторов продукта доступен только суперадмину' });
        }
        const list = await usersRepo.findAll({ platformAdminsOnly: true });
        const withGrants = await Promise.all((list || []).map((row) => withAccess(row)));
        return res.json({ ok: true, data: withGrants });
      }
      const profileId = req.query.profile_id != null ? Number(req.query.profile_id) : undefined;
      if (req.user.role !== 'admin' && profileId != null && profileId !== req.user.profileId) {
        return res.status(403).json({ ok: false, message: 'Нет доступа к этому профилю' });
      }
      const filter = req.user.role === 'admin' ? { profileId } : { profileId: req.user.profileId };
      const list = await usersRepo.findAll(filter);
      const withGrants = await Promise.all((list || []).map((row) => withAccess(row)));
      res.json({ ok: true, data: withGrants });
    } catch (error) {
      next(error);
    }
  },

  /**
   * Список пользователей для выбора в UI (например, приглашение в общую приёмку).
   * В отличие от getAll — доступен любому пользователю с привязкой к профилю.
   */
  async getInviteCandidates(req, res, next) {
    try {
      if (!req.user) {
        return res.status(401).json({ ok: false, message: 'Требуется авторизация' });
      }
      if (req.user.profileId == null || req.user.profileId === '') {
        return res.status(403).json({ ok: false, message: 'Действие доступно только пользователям с привязкой к аккаунту (профилю)' });
      }
      const list = await usersRepo.findAll({ profileId: req.user.profileId });
      const safe = (Array.isArray(list) ? list : []).map((u) => ({
        id: u.id,
        email: u.email,
        phone: u.phone,
        full_name: u.full_name,
        last_name: u.last_name,
        first_name: u.first_name,
        middle_name: u.middle_name,
        role: u.role,
        account_role: u.account_role,
      }));
      return res.json({ ok: true, data: safe });
    } catch (error) {
      next(error);
    }
  },

  async getById(req, res, next) {
    try {
      const canManage = isAccountAdmin(req.user);
      if (!canManage) {
        return res.status(403).json({ ok: false, message: 'Просмотр пользователя доступен только администратору профиля или системе' });
      }
      const { id } = req.params;
      const item = await usersRepo.findById(id);
      if (!item) {
        return res.status(404).json({ ok: false, message: 'Пользователь не найден' });
      }
      if (req.user.role !== 'admin' && Number(item.profile_id) !== req.user.profileId) {
        return res.status(403).json({ ok: false, message: 'Нет доступа' });
      }
      if (req.user.role !== 'admin' && item.role === 'admin') {
        return res.status(403).json({ ok: false, message: 'Нет доступа' });
      }
      const { password_hash, ...safe } = item;
      const data = await withAccess(safe);
      res.json({ ok: true, data });
    } catch (error) {
      next(error);
    }
  },

  async create(req, res, next) {
    try {
      const canManage = isAccountAdmin(req.user);
      if (!canManage) {
        return res.status(403).json({ ok: false, message: 'Добавлять пользователей может только администратор профиля или системы' });
      }
      const {
        email,
        password,
        phone,
        birthDate,
        birth_date: birthDateSnake,
        baseSalary,
        base_salary: baseSalarySnake,
        role = 'user',
        profileId,
        isProfileAdmin,
        accountRole,
      } = req.body || {};
      const names = normalizeUserNameFields(req.body || {});
      if (!password) {
        return res.status(400).json({ ok: false, message: 'Укажите пароль' });
      }
      let effectiveBaseSalary = null;
      if (baseSalary !== undefined || baseSalarySnake !== undefined) {
        effectiveBaseSalary = parseBaseSalaryInput(baseSalary ?? baseSalarySnake);
      }
      const emailParsed = parseRequiredEmail(email);
      if (emailParsed.error) {
        return res.status(400).json({ ok: false, message: emailParsed.error });
      }
      // Для администратора аккаунта (не system admin) запрещаем создавать system admin и выбирать profileId,
      // но безопасно игнорируем входящие поля (фронт/кэш мог присылать profileId по старой логике).
      const requestedRole = req.user.role === 'admin' ? role : 'user';
      const requestedProfileId = req.user.role === 'admin' ? profileId : undefined;
      let effectiveRole = req.user.role === 'admin' ? (requestedRole || 'user') : 'user';
      let effectiveProfileId =
        req.user.role === 'admin'
          ? (requestedProfileId != null && requestedProfileId !== '' ? Number(requestedProfileId) : null)
          : req.user.profileId;
      const targetAccountRole =
        (await normalizeAccountRoleForProfile(accountRole, effectiveProfileId)) ||
        (isProfileAdmin ? 'admin' : 'editor');
      let effectiveIsProfileAdmin =
        req.user.role === 'admin'
          ? !!isProfileAdmin
          : req.user.isProfileAdmin
            ? !!isProfileAdmin
            : false;
      let effectiveAccountRole =
        effectiveRole === 'admin' ? null : targetAccountRole;
      if (effectiveRole === 'admin') {
        effectiveProfileId = null;
        effectiveIsProfileAdmin = false;
        effectiveAccountRole = null;
      } else if (effectiveProfileId != null && effectiveProfileId !== '') {
        effectiveRole = 'user';
      }
      if (effectiveRole !== 'admin') {
        // account_role governs tenant permissions; keep legacy flag in sync for now
        effectiveIsProfileAdmin = effectiveAccountRole === 'admin';
      }
      if (effectiveRole === 'admin' && effectiveProfileId != null) {
        return res.status(400).json({
          ok: false,
          message: 'Администратор системы не привязывается к аккаунту',
        });
      }
      if (effectiveProfileId != null) {
        const { assertPlanAllowsCreate } = await import('../utils/planLimits.js');
        await assertPlanAllowsCreate(effectiveProfileId, 'users');
      }
      const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
      const phoneFields =
        effectiveRole === 'admin' ? preparePhoneFields(phone) : requirePhoneFields(phone);
      if (phoneFields.error) {
        return res.status(400).json({ ok: false, message: phoneFields.error });
      }
      await ensurePhoneAvailable(usersRepo, phoneFields.phone_normalized);
      await ensureEmailAvailable(usersRepo, emailParsed.value);
      const birthParsed = parseBirthDate(birthDate ?? birthDateSnake);
      if (birthParsed.error) {
        return res.status(400).json({ ok: false, message: birthParsed.error });
      }
      const item = await usersRepo.create({
        email: emailParsed.value,
        passwordHash,
        fullName: buildFullName(names),
        lastName: names.lastName,
        firstName: names.firstName,
        middleName: names.middleName,
        phone: phoneFields.phone,
        phoneNormalized: phoneFields.phone_normalized,
        birthDate: birthParsed.value,
        baseSalary: effectiveBaseSalary,
        role: effectiveRole,
        profileId: effectiveProfileId,
        isProfileAdmin: effectiveIsProfileAdmin,
        accountRole: effectiveAccountRole,
      });
      const access = accessPayloadFromBody(req.body);
      if (access && effectiveProfileId != null && !effectiveIsProfileAdmin && effectiveAccountRole !== 'admin') {
        try {
          await replaceUserAccessGrants(item.id, {
            ...access,
            profileId: effectiveProfileId,
          });
        } catch (e) {
          if (e?.status === 400) {
            return res.status(400).json({ ok: false, message: e.message });
          }
          throw e;
        }
      }
      res.status(201).json({ ok: true, data: await withAccess(item) });
    } catch (error) {
      if (error?.status === 400 || error?.statusCode === 400) {
        return res.status(400).json({ ok: false, message: error.message });
      }
      if (error?.code === '23505') {
        return res.status(400).json({ ok: false, message: uniqueConstraintMessage(error) });
      }
      next(error);
    }
  },

  async update(req, res, next) {
    try {
      const canManage = isAccountAdmin(req.user);
      if (!canManage) {
        return res.status(403).json({ ok: false, message: 'Редактировать пользователей может только администратор профиля или системы' });
      }
      const { id } = req.params;
      const existing = await usersRepo.findById(id);
      if (!existing) {
        return res.status(404).json({ ok: false, message: 'Пользователь не найден' });
      }
      if (req.user.role !== 'admin' && Number(existing.profile_id) !== req.user.profileId) {
        return res.status(403).json({ ok: false, message: 'Нет доступа' });
      }
      if (req.user.role !== 'admin' && existing.role === 'admin') {
        return res.status(403).json({ ok: false, message: 'Редактирование администратора системы недоступно' });
      }
      const updates = { ...req.body };
      delete updates.id;
      if (req.body?.email !== undefined) {
        const emailParsed = parseRequiredEmail(req.body.email);
        if (emailParsed.error) {
          return res.status(400).json({ ok: false, message: emailParsed.error });
        }
        await ensureEmailAvailable(usersRepo, emailParsed.value, id);
        updates.email = emailParsed.value;
      }
      if (
        updates.fullName !== undefined ||
        updates.lastName !== undefined ||
        updates.firstName !== undefined ||
        updates.middleName !== undefined
      ) {
        const names = normalizeUserNameFields(updates);
        updates.last_name = names.lastName;
        updates.first_name = names.firstName;
        updates.middle_name = names.middleName;
        updates.full_name = buildFullName(names);
        delete updates.fullName;
      }
      delete updates.lastName;
      delete updates.firstName;
      delete updates.middleName;
      if (updates.isProfileAdmin !== undefined) {
        updates.is_profile_admin = updates.isProfileAdmin;
        delete updates.isProfileAdmin;
      }
      if (updates.accountRole !== undefined && updates.account_role === undefined) {
        const profileForRole =
          updates.profile_id !== undefined ? updates.profile_id : existing.profile_id;
        updates.account_role = await normalizeAccountRoleForProfile(
          updates.accountRole,
          profileForRole ?? req.user.profileId
        );
        delete updates.accountRole;
      }
      delete updates.navSections;
      delete updates.phone_normalized;
      if (updates.phone !== undefined) {
        const isTenant = (updates.role !== undefined ? updates.role : existing.role) !== 'admin';
        const fields = isTenant ? requirePhoneFields(updates.phone) : preparePhoneFields(updates.phone);
        if (fields.error) {
          return res.status(400).json({ ok: false, message: fields.error });
        }
        updates.phone = fields.phone;
        updates.phone_normalized = fields.phone_normalized;
        await ensurePhoneAvailable(usersRepo, fields.phone_normalized, id);
      }
      if (updates.birthDate !== undefined || updates.birth_date !== undefined) {
        applyBirthDateToUpdates(updates, updates.birthDate ?? updates.birth_date);
        delete updates.birthDate;
      }
      if (updates.baseSalary !== undefined || updates.base_salary !== undefined) {
        updates.base_salary = parseBaseSalaryInput(updates.baseSalary ?? updates.base_salary);
        delete updates.baseSalary;
      }
      if (updates.payrollWarehouseId !== undefined || updates.payroll_warehouse_id !== undefined) {
        const profileForWarehouse =
          updates.profile_id !== undefined ? updates.profile_id : existing.profile_id;
        updates.payroll_warehouse_id = await normalizePayrollWarehouseId(
          profileForWarehouse,
          updates.payrollWarehouseId ?? updates.payroll_warehouse_id
        );
        delete updates.payrollWarehouseId;
      }
      let passwordChanged = false;
      if (updates.password) {
        updates.password_hash = await bcrypt.hash(updates.password, SALT_ROUNDS);
        delete updates.password;
        passwordChanged = true;
      }
      if (
        updates.is_profile_admin !== undefined &&
        req.user.role !== 'admin' &&
        !req.user.isProfileAdmin
      ) {
        delete updates.is_profile_admin;
      }
      if (
        updates.account_role !== undefined &&
        req.user.role !== 'admin' &&
        !req.user.isProfileAdmin
      ) {
        delete updates.account_role;
      }
      if (req.user.role !== 'admin') {
        delete updates.profile_id;
        if (updates.role !== undefined && updates.role !== 'user') {
          updates.role = 'user';
        }
      } else if (updates.profileId !== undefined && updates.profile_id === undefined) {
        updates.profile_id =
          updates.profileId === null || updates.profileId === '' ? null : Number(updates.profileId);
        delete updates.profileId;
      }

      if (req.user.role === 'admin') {
        const mergedRole = updates.role !== undefined ? updates.role : existing.role;
        const mergedProfileRaw =
          updates.profile_id !== undefined ? updates.profile_id : existing.profile_id;
        const mergedProfile =
          mergedProfileRaw === null || mergedProfileRaw === '' || mergedProfileRaw === undefined
            ? null
            : Number(mergedProfileRaw);

        if (mergedRole === 'admin' && mergedProfile != null) {
          return res.status(400).json({
            ok: false,
            message: 'Администратор системы не привязывается к аккаунту',
          });
        }
        if (mergedRole === 'admin') {
          updates.profile_id = null;
          updates.is_profile_admin = false;
          updates.account_role = null;
          const emailVal =
            updates.email !== undefined ? updates.email : existing.email;
          if (!emailVal || String(emailVal).trim() === '') {
            return res.status(400).json({
              ok: false,
              message: 'Укажите email администратора системы',
            });
          }
        } else if (existing.role === 'admin' && mergedRole !== 'admin') {
          const adminsLeft = await usersRepo.countPlatformAdmins();
          if (adminsLeft <= 1) {
            return res.status(400).json({
              ok: false,
              message: 'Нельзя снять права с последнего администратора продукта',
            });
          }
          if (Number(existing.id) === Number(req.user.id)) {
            return res.status(400).json({
              ok: false,
              message: 'Нельзя снять с себя права администратора продукта',
            });
          }
        } else if (mergedProfile != null) {
          updates.role = 'user';
        }
      }
      if (updates.account_role !== undefined && updates.is_profile_admin === undefined) {
        updates.is_profile_admin = updates.account_role === 'admin';
      }

      // Поля доступа обрабатываем отдельно (не колонки users)
      const access = accessPayloadFromBody(updates);
      delete updates.organizationIds;
      delete updates.organization_ids;
      delete updates.warehouseIds;
      delete updates.warehouse_ids;

      const item = await usersRepo.update(id, updates);
      if (passwordChanged) {
        // Смена пароля админом/коллегой — выкидываем все активные сессии пользователя.
        await usersRepo.bumpSessionVersion(id);
      }
      const mergedAccountRole =
        updates.account_role !== undefined ? updates.account_role : existing.account_role;
      const mergedIsAdmin =
        updates.is_profile_admin !== undefined
          ? !!updates.is_profile_admin
          : !!existing.is_profile_admin;
      const isFullAccessUser =
        mergedIsAdmin || normalizeAccountRoleKey(mergedAccountRole) === 'admin';
      const targetProfileId =
        updates.profile_id !== undefined ? updates.profile_id : existing.profile_id;

      if (isFullAccessUser) {
        await replaceUserAccessGrants(id, {
          organizationIds: [],
          warehouseIds: [],
          profileId: targetProfileId,
        });
      } else if (access) {
        try {
          await replaceUserAccessGrants(id, {
            ...access,
            profileId: targetProfileId,
          });
        } catch (e) {
          if (e?.status === 400) {
            return res.status(400).json({ ok: false, message: e.message });
          }
          throw e;
        }
      }

      res.json({ ok: true, data: await withAccess(item) });
    } catch (error) {
      if (error?.status === 400 || error?.statusCode === 400) {
        return res.status(400).json({ ok: false, message: error.message });
      }
      if (error?.code === '23505') {
        return res.status(400).json({ ok: false, message: uniqueConstraintMessage(error) });
      }
      next(error);
    }
  },

  /** Сводка зарплат сотрудников за период (dateFrom/dateTo или yearMonth) */
  async getPayroll(req, res, next) {
    try {
      const profileId = resolveTenantProfileId(req);
      if (!profileId) {
        return res.status(400).json({ ok: false, message: 'Укажите профиль' });
      }
      const data = await getPayrollSummary({
        profileId,
        dateFrom: req.query?.dateFrom ?? req.query?.from,
        dateTo: req.query?.dateTo ?? req.query?.to,
        yearMonth: req.query?.yearMonth ?? req.query?.month,
      });
      res.json({ ok: true, data });
    } catch (error) {
      if (error?.status === 400 || error?.statusCode === 400) {
        return res.status(400).json({ ok: false, message: error.message });
      }
      next(error);
    }
  },

  async getUserPayroll(req, res, next) {
    try {
      const profileId = resolveTenantProfileId(req);
      if (!profileId) {
        return res.status(400).json({ ok: false, message: 'Укажите профиль' });
      }
      const data = await getUserPayrollPeriod({
        profileId,
        userId: req.params.id,
        dateFrom: req.query?.dateFrom ?? req.query?.from,
        dateTo: req.query?.dateTo ?? req.query?.to,
        yearMonth: req.query?.yearMonth ?? req.query?.month,
      });
      res.json({ ok: true, data });
    } catch (error) {
      if (error?.status === 400 || error?.status === 404) {
        return res.status(error.status).json({ ok: false, message: error.message });
      }
      next(error);
    }
  },

  async replaceUserAbsences(req, res, next) {
    try {
      const profileId = resolveTenantProfileId(req);
      if (!profileId) {
        return res.status(400).json({ ok: false, message: 'Укажите профиль' });
      }
      const data = await setUserAbsencesMonth({
        profileId,
        userId: req.params.id,
        yearMonth: req.body?.yearMonth ?? req.body?.month,
        dates: req.body?.dates ?? req.body?.absenceDates ?? [],
        createdByUserId: req.user.id,
        dateFrom: req.body?.dateFrom ?? req.body?.from,
        dateTo: req.body?.dateTo ?? req.body?.to,
      });
      res.json({ ok: true, data });
    } catch (error) {
      if (error?.status === 400 || error?.status === 404) {
        return res.status(error.status).json({ ok: false, message: error.message });
      }
      next(error);
    }
  },

  async toggleUserAbsence(req, res, next) {
    try {
      const profileId = resolveTenantProfileId(req);
      if (!profileId) {
        return res.status(400).json({ ok: false, message: 'Укажите профиль' });
      }
      const body = req.body || {};
      const data = await toggleUserAbsenceDay({
        profileId,
        userId: req.params.id,
        date: body.date ?? body.absenceDate,
        present: body.present,
        hours: body.hours,
        hasHours: Object.prototype.hasOwnProperty.call(body, 'hours'),
        createdByUserId: req.user.id,
        dateFrom: body.dateFrom ?? body.from,
        dateTo: body.dateTo ?? body.to,
      });
      res.json({ ok: true, data });
    } catch (error) {
      if (error?.status === 400 || error?.status === 404) {
        return res.status(error.status).json({ ok: false, message: error.message });
      }
      next(error);
    }
  },

  async delete(req, res, next) {
    try {
      const canManage = isAccountAdmin(req.user);
      if (!canManage) {
        return res.status(403).json({ ok: false, message: 'Удалять пользователей может только администратор профиля или системы' });
      }
      const { id } = req.params;
      if (Number(id) === Number(req.user.id)) {
        return res.status(400).json({ ok: false, message: 'Нельзя удалить свою учётную запись' });
      }
      const existing = await usersRepo.findById(id);
      if (!existing) {
        return res.status(404).json({ ok: false, message: 'Пользователь не найден' });
      }
      if (req.user.role !== 'admin' && Number(existing.profile_id) !== req.user.profileId) {
        return res.status(403).json({ ok: false, message: 'Нет доступа' });
      }
      if (req.user.role !== 'admin' && existing.role === 'admin') {
        return res.status(403).json({ ok: false, message: 'Удаление администратора системы недоступно' });
      }
      if (existing.role === 'admin' && existing.profile_id == null) {
        const adminsLeft = await usersRepo.countPlatformAdmins();
        if (adminsLeft <= 1) {
          return res.status(400).json({
            ok: false,
            message: 'Нельзя удалить последнего администратора продукта',
          });
        }
      }
      const deleted = await usersRepo.delete(id);
      if (!deleted) {
        return res.status(404).json({ ok: false, message: 'Пользователь не найден' });
      }
      res.json({ ok: true, message: 'Пользователь удалён' });
    } catch (error) {
      if (error?.code === '23503') {
        return res.status(400).json({
          ok: false,
          message: 'Нельзя удалить пользователя: на него ссылаются другие данные в системе',
        });
      }
      next(error);
    }
  },
};
