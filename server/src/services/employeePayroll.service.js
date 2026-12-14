/**
 * Оклады и расчёт зарплаты сотрудников.
 */

import repositoryFactory from '../config/repository-factory.js';
import { query } from '../config/database.js';
import absencesRepo from '../repositories/employeeAbsences.repository.pg.js';
import {
  calculatePeriodSalary,
  currentYearMonth,
  DEFAULT_SHIFT_END,
  DEFAULT_SHIFT_START,
  formatIsoDate,
  isWorkingDay,
  monthBounds,
  normalizeShiftHm,
  parseMoney,
  parseYearMonth,
  shiftLengthHours,
} from '../utils/payrollMath.js';

const usersRepo = repositoryFactory.getUsersRepository();

function displayName(user) {
  const parts = [user?.last_name, user?.first_name, user?.middle_name]
    .map((x) => String(x || '').trim())
    .filter(Boolean);
  if (parts.length) return parts.join(' ');
  return String(user?.full_name || user?.phone || user?.email || `Пользователь #${user?.id || ''}`).trim();
}

/**
 * Принимает dateFrom/dateTo или yearMonth (целиком месяц).
 * @returns {{ dateFrom: string, dateTo: string }}
 */
export function normalizePayrollPeriod({ dateFrom, dateTo, yearMonth } = {}) {
  const from = formatIsoDate(dateFrom);
  const to = formatIsoDate(dateTo);
  if (from && to) {
    if (from > to) {
      const err = new Error('Дата «с» не может быть позже даты «по»');
      err.status = 400;
      throw err;
    }
    return { dateFrom: from, dateTo: to };
  }
  const ym = String(yearMonth || '').trim() || currentYearMonth();
  if (!parseYearMonth(ym)) {
    const err = new Error('Укажите период (dateFrom/dateTo) или месяц YYYY-MM');
    err.status = 400;
    throw err;
  }
  const bounds = monthBounds(ym);
  return { dateFrom: bounds.dateFrom, dateTo: bounds.dateTo };
}

function mapEmployeeRow(u, calc, schedule) {
  return {
    userId: Number(u.id),
    name: displayName(u),
    phone: u.phone || null,
    email: u.email || null,
    accountRole: u.account_role || null,
    baseSalary: calc.baseSalary,
    missedDays: calc.missedDays,
    workedDays: calc.workedDays,
    workingDaysCount: calc.workingDaysCount,
    monthWorkingDaysCount: calc.monthWorkingDaysCount,
    salary: calc.salary,
    absenceDates: calc.absenceDates,
    absences: calc.absences,
    payrollWarehouseId: schedule?.payrollWarehouseId ?? null,
    warehouseName: schedule?.warehouseName ?? null,
    shiftStart: calc.shiftStart,
    shiftEnd: calc.shiftEnd,
    dayHours: calc.dayHours,
    weekendDays: calc.weekendDays,
  };
}

function absenceInputs(rows) {
  const absenceDates = [];
  const absenceHours = {};
  for (const row of rows || []) {
    const day = row.absence_date;
    if (!day) continue;
    absenceDates.push(day);
    absenceHours[day] = row.hours_missed == null ? null : Number(row.hours_missed);
  }
  return { absenceDates, absenceHours };
}

function scheduleFromWarehouse(row) {
  if (!row) {
    return {
      payrollWarehouseId: null,
      warehouseName: null,
      weekendDays: null,
      shiftStart: DEFAULT_SHIFT_START,
      shiftEnd: DEFAULT_SHIFT_END,
      dayHours: shiftLengthHours(DEFAULT_SHIFT_START, DEFAULT_SHIFT_END),
    };
  }
  const shiftStart = normalizeShiftHm(row.shift_start, DEFAULT_SHIFT_START);
  const shiftEnd = normalizeShiftHm(row.shift_end, DEFAULT_SHIFT_END);
  const name = String(row.name || '').trim() || String(row.address || '').trim();
  return {
    payrollWarehouseId: Number(row.id),
    warehouseName: name || `Склад #${row.id}`,
    weekendDays: row.weekend_days ?? null,
    shiftStart,
    shiftEnd,
    dayHours: shiftLengthHours(shiftStart, shiftEnd),
  };
}

async function loadWarehouseRows(profileId, warehouseIds) {
  const ids = [...new Set((warehouseIds || []).map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0))];
  if (!ids.length || profileId == null) return new Map();
  const result = await query(
    `SELECT id, name, address, weekend_days, shift_start::text AS shift_start, shift_end::text AS shift_end
     FROM warehouses
     WHERE profile_id = $1 AND id = ANY($2::bigint[])`,
    [profileId, ids]
  );
  const map = new Map();
  for (const row of result.rows || []) map.set(Number(row.id), row);
  return map;
}

function scheduleForUser(user, warehouseById) {
  const wid = user?.payroll_warehouse_id == null ? null : Number(user.payroll_warehouse_id);
  if (!wid) return scheduleFromWarehouse(null);
  return scheduleFromWarehouse(warehouseById.get(wid) || null);
}

function calcForUser(user, period, rows, schedule) {
  const abs = absenceInputs(rows);
  return calculatePeriodSalary({
    baseSalary: user.base_salary,
    dateFrom: period.dateFrom,
    dateTo: period.dateTo,
    absenceDates: abs.absenceDates,
    absenceHours: abs.absenceHours,
    weekendDays: schedule.weekendDays,
    shiftStart: schedule.shiftStart,
    shiftEnd: schedule.shiftEnd,
  });
}

export async function normalizePayrollWarehouseId(profileId, raw) {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  const id = Number(raw);
  if (!Number.isFinite(id) || id <= 0) {
    const err = new Error('Укажите склад');
    err.status = 400;
    throw err;
  }
  const result = await query(
    `SELECT id FROM warehouses WHERE id = $1 AND profile_id = $2`,
    [id, profileId]
  );
  if (!result.rows[0]) {
    const err = new Error('Склад не найден');
    err.status = 400;
    throw err;
  }
  return id;
}

function parseAbsenceHours(raw, dayHours) {
  if (raw == null || raw === '') return null;
  const n = Number(String(raw).replace(',', '.'));
  if (!Number.isFinite(n) || n < 0) {
    const err = new Error('Часы пропуска должны быть числом');
    err.status = 400;
    throw err;
  }
  if (n === 0) return 'remove';
  const rounded = Math.round(n * 100) / 100;
  if (rounded >= Number(dayHours) - 0.001) return null;
  return rounded;
}

export async function getPayrollSummary({ profileId, dateFrom, dateTo, yearMonth }) {
  const period = normalizePayrollPeriod({ dateFrom, dateTo, yearMonth });
  const users = await usersRepo.findAll({ profileId });
  const absences = await absencesRepo.listForProfileRange(profileId, period.dateFrom, period.dateTo);
  const byUser = new Map();
  for (const row of absences) {
    const uid = Number(row.user_id);
    if (!byUser.has(uid)) byUser.set(uid, []);
    byUser.get(uid).push(row);
  }
  const warehouseById = await loadWarehouseRows(
    profileId,
    users.map((u) => u.payroll_warehouse_id)
  );

  const employees = users.map((u) => {
    const schedule = scheduleForUser(u, warehouseById);
    const calc = calcForUser(u, period, byUser.get(Number(u.id)) || [], schedule);
    return mapEmployeeRow(u, calc, schedule);
  });

  employees.sort((a, b) => String(a.name).localeCompare(String(b.name), 'ru'));

  const totalSalary = employees.reduce((sum, e) => sum + (e.salary != null ? Number(e.salary) : 0), 0);
  const emptyCalc = calculatePeriodSalary({
    baseSalary: null,
    dateFrom: period.dateFrom,
    dateTo: period.dateTo,
  });

  return {
    dateFrom: period.dateFrom,
    dateTo: period.dateTo,
    yearMonth: emptyCalc.yearMonth,
    workingDaysCount: emptyCalc.workingDaysCount,
    monthWorkingDaysCount: emptyCalc.monthWorkingDaysCount,
    employees,
    totals: {
      employees: employees.length,
      withSalary: employees.filter((e) => e.baseSalary != null).length,
      salary: Math.round(totalSalary * 100) / 100,
    },
  };
}

export async function getUserPayrollPeriod({ profileId, userId, dateFrom, dateTo, yearMonth }) {
  const period = normalizePayrollPeriod({ dateFrom, dateTo, yearMonth });
  const user = await usersRepo.findById(userId);
  if (!user || Number(user.profile_id) !== Number(profileId) || user.role === 'admin') {
    const err = new Error('Пользователь не найден');
    err.status = 404;
    throw err;
  }
  const absences = await absencesRepo.listForUserRange(userId, period.dateFrom, period.dateTo);
  const warehouseById = await loadWarehouseRows(profileId, [user.payroll_warehouse_id]);
  const schedule = scheduleForUser(user, warehouseById);
  const calc = calcForUser(user, period, absences, schedule);
  return {
    userId: Number(user.id),
    name: displayName(user),
    ...calc,
    payrollWarehouseId: schedule.payrollWarehouseId,
    warehouseName: schedule.warehouseName,
  };
}

/** @deprecated alias */
export async function getUserPayrollMonth(args) {
  return getUserPayrollPeriod(args);
}

export async function setUserAbsencesMonth({
  profileId,
  userId,
  yearMonth,
  dates,
  createdByUserId = null,
  dateFrom = null,
  dateTo = null,
}) {
  const ym = String(yearMonth || '').trim() || (dateFrom ? String(dateFrom).slice(0, 7) : currentYearMonth());
  if (!parseYearMonth(ym)) {
    const err = new Error('Укажите месяц в формате YYYY-MM');
    err.status = 400;
    throw err;
  }
  const user = await usersRepo.findById(userId);
  if (!user || Number(user.profile_id) !== Number(profileId) || user.role === 'admin') {
    const err = new Error('Пользователь не найден');
    err.status = 404;
    throw err;
  }
  const warehouseById = await loadWarehouseRows(profileId, [user.payroll_warehouse_id]);
  const schedule = scheduleForUser(user, warehouseById);
  const filtered = (dates || [])
    .map((d) => String(d || '').slice(0, 10))
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && d.startsWith(`${ym}-`) && isWorkingDay(d, schedule.weekendDays));

  await absencesRepo.replaceMonthDays({
    profileId,
    userId,
    yearMonth: ym,
    dates: filtered,
    createdByUserId,
  });

  return getUserPayrollPeriod({
    profileId,
    userId,
    dateFrom,
    dateTo,
    yearMonth: dateFrom && dateTo ? undefined : ym,
  });
}

export async function toggleUserAbsenceDay({
  profileId,
  userId,
  date,
  present = null,
  hours = undefined,
  hasHours = false,
  createdByUserId = null,
  dateFrom = null,
  dateTo = null,
}) {
  const day = String(date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    const err = new Error('Укажите дату в формате YYYY-MM-DD');
    err.status = 400;
    throw err;
  }
  const user = await usersRepo.findById(userId);
  if (!user || Number(user.profile_id) !== Number(profileId) || user.role === 'admin') {
    const err = new Error('Пользователь не найден');
    err.status = 404;
    throw err;
  }
  const warehouseById = await loadWarehouseRows(profileId, [user.payroll_warehouse_id]);
  const schedule = scheduleForUser(user, warehouseById);
  if (!isWorkingDay(day, schedule.weekendDays)) {
    const err = new Error(
      schedule.payrollWarehouseId
        ? 'Этот день выходной по режиму склада'
        : 'Отмечать можно только рабочие дни (пн–пт)'
    );
    err.status = 400;
    throw err;
  }

  const ym = day.slice(0, 7);
  const existing = await absencesRepo.listForUserMonth(userId, ym);
  const has = existing.some((a) => a.absence_date === day);
  const markPresent = present === true || present === 'true';

  if (markPresent) {
    if (has) await absencesRepo.removeDay(userId, day);
  } else if (hasHours) {
    const parsed = parseAbsenceHours(hours, schedule.dayHours);
    if (parsed === 'remove') {
      if (has) await absencesRepo.removeDay(userId, day);
    } else {
      await absencesRepo.addDay({
        profileId,
        userId,
        absenceDate: day,
        hoursMissed: parsed,
        createdByUserId,
      });
    }
  } else {
    const shouldAbsent = present == null ? !has : !present;
    if (shouldAbsent && !has) {
      await absencesRepo.addDay({
        profileId,
        userId,
        absenceDate: day,
        createdByUserId,
      });
    } else if (!shouldAbsent && has) {
      await absencesRepo.removeDay(userId, day);
    }
  }

  const period =
    dateFrom && dateTo
      ? { dateFrom, dateTo }
      : normalizePayrollPeriod({ yearMonth: ym });

  return getUserPayrollPeriod({
    profileId,
    userId,
    ...period,
  });
}

export function parseBaseSalaryInput(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const n = parseMoney(value);
  if (n == null) {
    const err = new Error('Оклад должен быть числом ≥ 0');
    err.status = 400;
    throw err;
  }
  return n;
}
