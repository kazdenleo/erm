import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateMonthlySalary,
  calculatePeriodSalary,
  isWorkingDay,
  listWorkingDaysInMonth,
  listWorkingDaysInRange,
  shiftLengthHours,
} from '../src/utils/payrollMath.js';

test('isWorkingDay: weekends are not working', () => {
  assert.equal(isWorkingDay('2026-11-23'), true); // пн
  assert.equal(isWorkingDay('2026-11-28'), false); // сб
  assert.equal(isWorkingDay('2026-11-29'), false); // вс
});

test('listWorkingDaysInMonth counts weekdays only', () => {
  const days = listWorkingDaysInMonth('2026-11');
  assert.equal(days.length, 21);
  assert.ok(days.includes('2026-11-02'));
  assert.ok(!days.includes('2026-11-01')); // вс
});

test('calculateMonthlySalary prorates by missed working days', () => {
  const calc = calculateMonthlySalary({
    baseSalary: 100000,
    yearMonth: '2026-11',
    absenceDates: ['2026-11-02', '2026-11-03', '2026-11-01'], // вс игнорируется
  });
  assert.equal(calc.workingDaysCount, 21);
  assert.equal(calc.missedDays, 2);
  assert.equal(calc.workedDays, 19);
  assert.equal(calc.salary, Math.round(((100000 * 19) / 21) * 100) / 100);
});

test('listWorkingDaysInRange: half month', () => {
  const days = listWorkingDaysInRange('2026-11-01', '2026-11-15');
  // 2–6, 9–13 = 10 рабочих
  assert.equal(days.length, 10);
});

test('calculatePeriodSalary: partial month uses full-month denominator', () => {
  // 1–15 ноября 2026: 10 рабочих, без пропусков
  // оклад 100000, месяц 21 рабочий → 100000 * 10 / 21
  const calc = calculatePeriodSalary({
    baseSalary: 100000,
    dateFrom: '2026-11-01',
    dateTo: '2026-11-15',
    absenceDates: [],
  });
  assert.equal(calc.workingDaysCount, 10);
  assert.equal(calc.monthWorkingDaysCount, 21);
  assert.equal(calc.missedDays, 0);
  assert.equal(calc.workedDays, 10);
  assert.equal(calc.salary, Math.round(((100000 * 10) / 21) * 100) / 100);
});

test('calculatePeriodSalary: misses in range reduce pay', () => {
  const calc = calculatePeriodSalary({
    baseSalary: 100000,
    dateFrom: '2026-11-01',
    dateTo: '2026-11-15',
    absenceDates: ['2026-11-02', '2026-11-03'],
  });
  assert.equal(calc.workingDaysCount, 10);
  assert.equal(calc.missedDays, 2);
  assert.equal(calc.workedDays, 8);
  assert.equal(calc.salary, Math.round(((100000 * 8) / 21) * 100) / 100);
});

test('calculatePeriodSalary: spans two months', () => {
  // 16 ноя – 15 дек 2026
  // ноя: рабочие 16–20, 23–27, 30 = 11 дней, месяц 21
  // дек: 1–4, 7–11, 14–15 = 11 дней, месяц 23 (дек 2026)
  const novDays = listWorkingDaysInRange('2026-11-16', '2026-11-30');
  const decDays = listWorkingDaysInRange('2026-12-01', '2026-12-15');
  const novMonth = listWorkingDaysInMonth('2026-11').length;
  const decMonth = listWorkingDaysInMonth('2026-12').length;

  const calc = calculatePeriodSalary({
    baseSalary: 100000,
    dateFrom: '2026-11-16',
    dateTo: '2026-12-15',
    absenceDates: [],
  });

  assert.equal(calc.workingDaysCount, novDays.length + decDays.length);
  assert.equal(calc.months.length, 2);
  const expected =
    Math.round(((100000 * novDays.length) / novMonth) * 100) / 100 +
    Math.round(((100000 * decDays.length) / decMonth) * 100) / 100;
  assert.equal(calc.salary, Math.round(expected * 100) / 100);
});

test('pay half 26→10 is half the salary, not a share of working days', () => {
  // 26.11–10.12.2026: 3 рабочих в ноябре (21) и 8 в декабре (23).
  // Доля дней даёт 49068.32, выплата 10-го — ровно половина оклада.
  const calc = calculatePeriodSalary({
    baseSalary: 100000,
    dateFrom: '2026-11-26',
    dateTo: '2026-12-10',
    absenceDates: [],
  });
  assert.equal(calc.workingDaysCount, 11);
  assert.equal(calc.missedDays, 0);
  assert.equal(calc.salary, 50000);
});

test('pay half 11→25 is half the salary', () => {
  const calc = calculatePeriodSalary({
    baseSalary: 100000,
    dateFrom: '2026-12-11',
    dateTo: '2026-12-25',
    absenceDates: [],
  });
  assert.equal(calc.salary, 50000);
});

test('absence in a pay half is deducted at that month daily rate', () => {
  const decDenom = listWorkingDaysInMonth('2026-12').length;
  const calc = calculatePeriodSalary({
    baseSalary: 100000,
    dateFrom: '2026-11-26',
    dateTo: '2026-12-10',
    absenceDates: ['2026-12-01'],
  });
  const deduction = Math.round((100000 / decDenom) * 100) / 100;
  assert.equal(calc.missedDays, 1);
  assert.equal(calc.salary, Math.round((50000 - deduction) * 100) / 100);
});

test('partial hours are a fraction of the shift', () => {
  const decDenom = listWorkingDaysInMonth('2026-12').length;
  assert.equal(shiftLengthHours('09:00', '18:00'), 9);
  const calc = calculatePeriodSalary({
    baseSalary: 100000,
    dateFrom: '2026-11-26',
    dateTo: '2026-12-10',
    absenceDates: ['2026-12-01'],
    absenceHours: { '2026-12-01': 4.5 },
    shiftStart: '09:00',
    shiftEnd: '18:00',
  });
  const deduction = Math.round(((100000 * 0.5) / decDenom) * 100) / 100;
  assert.equal(calc.dayHours, 9);
  assert.equal(calc.missedDays, 0.5);
  assert.equal(calc.absences[0].hours, 4.5);
  assert.equal(calc.salary, Math.round((50000 - deduction) * 100) / 100);
});

test('warehouse without sunday off counts saturday', () => {
  assert.equal(isWorkingDay('2026-11-28'), false);
  assert.equal(isWorkingDay('2026-11-28', [0]), true);
  const days = listWorkingDaysInRange('2026-11-01', '2026-11-15', [0]);
  assert.ok(days.includes('2026-11-07'));
  assert.ok(!days.includes('2026-11-01'));
});
