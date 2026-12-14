/**
 * Расчёт зарплаты от оклада по рабочим дням.
 * Без склада — пн–пт, смена 09:00–18:00.
 * Со складом — выходные и длина смены берутся из режима склада.
 * Пропуск без часов = целый день. Часы делятся на длину смены.
 */

function toDateOnly(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
  }
  const s = String(value || '').trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const [y, m, d] = s.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function formatDateUtc(d) {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export const DEFAULT_SHIFT_START = '09:00';
export const DEFAULT_SHIFT_END = '18:00';

/** null/undefined → сб и вс. Пустой массив → выходных нет. */
export function payrollWeekendDays(weekendDays) {
  if (weekendDays == null) return [0, 6];
  const list = Array.isArray(weekendDays) ? weekendDays : [];
  return [...new Set(
    list
      .map((n) => Number(n))
      .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
  )].sort((a, b) => a - b);
}

export function parseShiftMinutes(value) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(value || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

export function normalizeShiftHm(value, fallback) {
  const mins = parseShiftMinutes(value);
  if (mins == null) return fallback;
  const h = Math.floor(mins / 60);
  const min = mins % 60;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

/** Длина смены в часах. Некорректный интервал → 9. */
export function shiftLengthHours(start, end) {
  const a = parseShiftMinutes(start ?? DEFAULT_SHIFT_START);
  const b = parseShiftMinutes(end ?? DEFAULT_SHIFT_END);
  if (a == null || b == null || b <= a) return 9;
  return Math.round(((b - a) / 60) * 100) / 100;
}

/**
 * Рабочий день.
 * weekendDays не передан или null — пн–пт. [] — все дни рабочие.
 */
export function isWorkingDay(dateLike, weekendDays) {
  const d = toDateOnly(dateLike);
  if (!d) return false;
  const off = weekendDays === undefined ? [0, 6] : payrollWeekendDays(weekendDays);
  return !off.includes(d.getUTCDay());
}

export function parseYearMonth(yearMonth) {
  const s = String(yearMonth || '').trim();
  const m = /^(\d{4})-(\d{2})$/.exec(s);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (!Number.isFinite(year) || month < 1 || month > 12) return null;
  return { year, month };
}

export function currentYearMonth(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

export function parseIsoDate(value) {
  return toDateOnly(value);
}

export function formatIsoDate(value) {
  const d = toDateOnly(value);
  return d ? formatDateUtc(d) : null;
}

/** Границы месяца YYYY-MM → { dateFrom, dateTo }. */
export function monthBounds(yearMonth) {
  const parsed = parseYearMonth(yearMonth);
  if (!parsed) return null;
  const { year, month } = parsed;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    dateFrom: `${yearMonth}-01`,
    dateTo: `${yearMonth}-${String(last).padStart(2, '0')}`,
  };
}

/** Список рабочих дней месяца (YYYY-MM-DD). */
export function listWorkingDaysInMonth(yearMonth, weekendDays) {
  const bounds = monthBounds(yearMonth);
  if (!bounds) return [];
  return listWorkingDaysInRange(bounds.dateFrom, bounds.dateTo, weekendDays);
}

/** Рабочие дни в диапазоне включительно. */
export function listWorkingDaysInRange(dateFrom, dateTo, weekendDays) {
  const from = toDateOnly(dateFrom);
  const to = toDateOnly(dateTo);
  if (!from || !to || from.getTime() > to.getTime()) return [];
  const days = [];
  for (let t = from.getTime(); t <= to.getTime(); t += 24 * 60 * 60 * 1000) {
    const d = new Date(t);
    if (isWorkingDay(d, weekendDays)) days.push(formatDateUtc(d));
  }
  return days;
}

/** Месяцы, пересекающие диапазон (YYYY-MM). */
export function listYearMonthsInRange(dateFrom, dateTo) {
  const from = toDateOnly(dateFrom);
  const to = toDateOnly(dateTo);
  if (!from || !to || from.getTime() > to.getTime()) return [];
  const out = [];
  let y = from.getUTCFullYear();
  let m = from.getUTCMonth();
  const endY = to.getUTCFullYear();
  const endM = to.getUTCMonth();
  while (y < endY || (y === endY && m <= endM)) {
    out.push(`${y}-${String(m + 1).padStart(2, '0')}`);
    m += 1;
    if (m > 11) {
      m = 0;
      y += 1;
    }
  }
  return out;
}

export function parseMoney(value) {
  if (value == null || value === '') return null;
  const n = Number(String(value).replace(',', '.').replace(/\s/g, ''));
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100) / 100;
}

function money(n) {
  return Math.round(n * 100) / 100;
}

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}

function absenceFraction(date, absenceAll, hoursMap, dayHours) {
  const listed = absenceAll.has(date);
  const hasHours = hoursMap && Object.prototype.hasOwnProperty.call(hoursMap, date);
  if (!listed && !hasHours) return 0;
  const raw = hasHours ? hoursMap[date] : null;
  if (raw == null || raw === '') return 1;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return listed ? 1 : 0;
  const cap = dayHours > 0 ? dayHours : 9;
  return Math.min(1, n / cap);
}

/**
 * Выплаты 10 и 25 числа — по половине месячного оклада, без пересчёта по числу дней.
 * 26-е прошлого месяца → 10-е, либо 11 → 25 того же месяца.
 * @returns {number|null} доля оклада (0.5) или null, если период обычный
 */
export function fixedInstallmentShare(dateFrom, dateTo) {
  const a = toDateOnly(dateFrom);
  const b = toDateOnly(dateTo);
  if (!a || !b) return null;
  const ad = a.getUTCDate();
  const bd = b.getUTCDate();
  const sameMonth = a.getUTCFullYear() === b.getUTCFullYear() && a.getUTCMonth() === b.getUTCMonth();
  if (sameMonth && ad === 11 && bd === 25) return 0.5;
  if (ad === 26 && bd === 10) {
    const next = new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth() + 1, 1));
    if (b.getUTCFullYear() === next.getUTCFullYear() && b.getUTCMonth() === next.getUTCMonth()) return 0.5;
  }
  return null;
}

/**
 * Зарплата за период.
 * Полный месяц и произвольный диапазон: оклад × отработанные дни периода / рабочие дни месяца.
 * Выплаты 26 → 10 и 11 → 25: ровно половина оклада. Пропуск вычитается отдельно:
 * оклад / рабочие дни того месяца, в котором день пропуска. Оклад от длины месяца не зависит.
 *
 * @param {{
 *   baseSalary: number|null,
 *   dateFrom: string,
 *   dateTo: string,
 *   absenceDates?: string[],
 *   absenceHours?: Record<string, number|null>,
 *   weekendDays?: number[]|null,
 *   shiftStart?: string|null,
 *   shiftEnd?: string|null,
 * }} input
 */
export function calculatePeriodSalary(input) {
  const dateFrom = formatIsoDate(input?.dateFrom);
  const dateTo = formatIsoDate(input?.dateTo);
  const baseSalary = parseMoney(input?.baseSalary);
  const absenceAll = new Set(
    (input?.absenceDates || []).map((d) => String(d || '').slice(0, 10)).filter(Boolean)
  );
  const hoursMap = {};
  if (input?.absenceHours && typeof input.absenceHours === 'object') {
    for (const [key, value] of Object.entries(input.absenceHours)) {
      const day = String(key || '').slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(day)) hoursMap[day] = value;
    }
  }
  const offDays = Object.prototype.hasOwnProperty.call(input || {}, 'weekendDays')
    ? payrollWeekendDays(input.weekendDays)
    : [0, 6];
  const shiftStart = normalizeShiftHm(input?.shiftStart, DEFAULT_SHIFT_START);
  const shiftEnd = normalizeShiftHm(input?.shiftEnd, DEFAULT_SHIFT_END);
  const dayHours = shiftLengthHours(shiftStart, shiftEnd);

  const scheduleFields = {
    weekendDays: offDays,
    shiftStart,
    shiftEnd,
    dayHours,
  };

  if (!dateFrom || !dateTo) {
    return {
      dateFrom: dateFrom || null,
      dateTo: dateTo || null,
      yearMonth: null,
      baseSalary,
      workingDaysCount: 0,
      monthWorkingDaysCount: 0,
      missedDays: 0,
      workedDays: 0,
      salary: baseSalary == null ? null : 0,
      workingDays: [],
      absenceDates: [],
      absences: [],
      months: [],
      ...scheduleFields,
    };
  }

  const months = [];
  let salarySum = 0;
  let workingDays = [];
  let missedDays = 0;
  let workedDays = 0;
  let monthWorkingDaysCount = 0;

  for (const ym of listYearMonthsInRange(dateFrom, dateTo)) {
    const bounds = monthBounds(ym);
    const monthWorking = listWorkingDaysInMonth(ym, offDays);
    const fromCmp = dateFrom > bounds.dateFrom ? dateFrom : bounds.dateFrom;
    const toCmp = dateTo < bounds.dateTo ? dateTo : bounds.dateTo;
    const periodWorking = listWorkingDaysInRange(fromCmp, toCmp, offDays);
    const missedExact = periodWorking.reduce(
      (sum, d) => sum + absenceFraction(d, absenceAll, hoursMap, dayHours),
      0
    );
    const workedExact = periodWorking.length - missedExact;
    const monthDenom = monthWorking.length;
    let monthSalary = null;
    if (baseSalary != null && monthDenom > 0) {
      monthSalary = Math.round(((baseSalary * workedExact) / monthDenom) * 100) / 100;
      salarySum += monthSalary;
    } else if (baseSalary != null) {
      monthSalary = 0;
    }

    months.push({
      yearMonth: ym,
      workingDaysCount: periodWorking.length,
      monthWorkingDaysCount: monthDenom,
      missedDays: round2(missedExact),
      workedDays: round2(workedExact),
      missedExact,
      salary: monthSalary,
    });

    workingDays = workingDays.concat(periodWorking);
    missedDays += missedExact;
    workedDays += workedExact;
    monthWorkingDaysCount += monthDenom;
  }

  const share = fixedInstallmentShare(dateFrom, dateTo);
  if (share != null && baseSalary != null && months.length) {
    const basePart = money(baseSalary * share);
    let deduction = 0;
    for (const month of months) {
      const denom = month.monthWorkingDaysCount;
      if (denom > 0 && month.missedExact > 0) {
        deduction = money(deduction + (baseSalary * month.missedExact) / denom);
      }
    }
    salarySum = money(Math.max(0, basePart - deduction));
    months.forEach((month, i) => {
      month.salary = i === months.length - 1 ? salarySum : 0;
    });
  }

  const absenceDates = workingDays
    .filter((d) => absenceFraction(d, absenceAll, hoursMap, dayHours) > 0)
    .sort();
  const absences = absenceDates.map((date) => {
    const raw = Object.prototype.hasOwnProperty.call(hoursMap, date) ? hoursMap[date] : null;
    const n = raw == null || raw === '' ? null : Number(raw);
    const full = n == null || !Number.isFinite(n) || n <= 0 || n >= dayHours - 0.001;
    return { date, hours: full ? null : round2(n) };
  });

  return {
    dateFrom,
    dateTo,
    yearMonth: months.length === 1 ? months[0].yearMonth : null,
    baseSalary,
    workingDaysCount: workingDays.length,
    monthWorkingDaysCount,
    missedDays: round2(missedDays),
    workedDays: round2(workedDays),
    salary: baseSalary == null ? null : Math.round(salarySum * 100) / 100,
    workingDays,
    absenceDates,
    absences,
    months: months.map(({ missedExact, ...month }) => month),
    ...scheduleFields,
  };
}

/**
 * @param {{ baseSalary: number|null, yearMonth: string, absenceDates?: string[] }} input
 */
export function calculateMonthlySalary(input) {
  const yearMonth = String(input?.yearMonth || '').trim();
  const bounds = monthBounds(yearMonth);
  if (!bounds) {
    return calculatePeriodSalary({
      baseSalary: input?.baseSalary,
      dateFrom: null,
      dateTo: null,
      absenceDates: input?.absenceDates,
    });
  }
  const calc = calculatePeriodSalary({
    baseSalary: input?.baseSalary,
    dateFrom: bounds.dateFrom,
    dateTo: bounds.dateTo,
    absenceDates: input?.absenceDates,
    absenceHours: input?.absenceHours,
    weekendDays: input?.weekendDays,
    shiftStart: input?.shiftStart,
    shiftEnd: input?.shiftEnd,
  });
  return { ...calc, yearMonth };
}
