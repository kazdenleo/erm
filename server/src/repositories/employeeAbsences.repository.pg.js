/**
 * Пропуски сотрудников (employee_absence_days).
 */

import { query } from '../config/database.js';

function dateText(v) {
  if (v == null) return null;
  if (v instanceof Date) {
    return v.toISOString().slice(0, 10);
  }
  return String(v).slice(0, 10);
}

const ABSENCE_SELECT =
  'id, profile_id, user_id, absence_date::text AS absence_date, hours_missed, note, created_by_user_id, created_at';

function mapAbsence(row) {
  if (!row) return null;
  const hours = row.hours_missed == null || row.hours_missed === '' ? null : Number(row.hours_missed);
  return {
    ...row,
    absence_date: dateText(row.absence_date),
    hours_missed: Number.isFinite(hours) ? hours : null,
  };
}

class EmployeeAbsencesRepositoryPG {
  async listForUserMonth(userId, yearMonth) {
    const ym = String(yearMonth || '').trim();
    if (!/^\d{4}-\d{2}$/.test(ym)) return [];
    const result = await query(
      `SELECT ${ABSENCE_SELECT}
       FROM employee_absence_days
       WHERE user_id = $1
         AND absence_date >= ($2 || '-01')::date
         AND absence_date < (($2 || '-01')::date + INTERVAL '1 month')
       ORDER BY absence_date ASC`,
      [userId, ym]
    );
    return (result.rows || []).map(mapAbsence);
  }

  async listForProfileMonth(profileId, yearMonth) {
    const ym = String(yearMonth || '').trim();
    if (!/^\d{4}-\d{2}$/.test(ym)) return [];
    const result = await query(
      `SELECT ${ABSENCE_SELECT}
       FROM employee_absence_days
       WHERE profile_id = $1
         AND absence_date >= ($2 || '-01')::date
         AND absence_date < (($2 || '-01')::date + INTERVAL '1 month')
       ORDER BY user_id ASC, absence_date ASC`,
      [profileId, ym]
    );
    return (result.rows || []).map(mapAbsence);
  }

  async listForUserRange(userId, dateFrom, dateTo) {
    const from = String(dateFrom || '').slice(0, 10);
    const to = String(dateTo || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return [];
    const result = await query(
      `SELECT ${ABSENCE_SELECT}
       FROM employee_absence_days
       WHERE user_id = $1
         AND absence_date >= $2::date
         AND absence_date <= $3::date
       ORDER BY absence_date ASC`,
      [userId, from, to]
    );
    return (result.rows || []).map(mapAbsence);
  }

  async listForProfileRange(profileId, dateFrom, dateTo) {
    const from = String(dateFrom || '').slice(0, 10);
    const to = String(dateTo || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return [];
    const result = await query(
      `SELECT ${ABSENCE_SELECT}
       FROM employee_absence_days
       WHERE profile_id = $1
         AND absence_date >= $2::date
         AND absence_date <= $3::date
       ORDER BY user_id ASC, absence_date ASC`,
      [profileId, from, to]
    );
    return (result.rows || []).map(mapAbsence);
  }

  async addDay({ profileId, userId, absenceDate, note = null, createdByUserId = null, hoursMissed = null }) {
    const hours = hoursMissed == null || hoursMissed === '' ? null : Number(hoursMissed);
    const result = await query(
      `INSERT INTO employee_absence_days (profile_id, user_id, absence_date, hours_missed, note, created_by_user_id)
       VALUES ($1, $2, $3::date, $4, $5, $6)
       ON CONFLICT (user_id, absence_date) DO UPDATE
         SET hours_missed = EXCLUDED.hours_missed,
             note = COALESCE(EXCLUDED.note, employee_absence_days.note)
       RETURNING ${ABSENCE_SELECT}`,
      [profileId, userId, absenceDate, Number.isFinite(hours) ? hours : null, note, createdByUserId]
    );
    return mapAbsence(result.rows[0]);
  }

  async removeDay(userId, absenceDate) {
    const result = await query(
      `DELETE FROM employee_absence_days
       WHERE user_id = $1 AND absence_date = $2::date
       RETURNING id`,
      [userId, absenceDate]
    );
    return result.rows.length > 0;
  }

  async replaceMonthDays({ profileId, userId, yearMonth, dates, createdByUserId = null }) {
    const ym = String(yearMonth || '').trim();
    if (!/^\d{4}-\d{2}$/.test(ym)) {
      const err = new Error('Укажите месяц в формате YYYY-MM');
      err.status = 400;
      throw err;
    }
    const unique = [
      ...new Set(
        (dates || [])
          .map((d) => String(d || '').slice(0, 10))
          .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && d.startsWith(`${ym}-`))
      ),
    ].sort();

    await query(
      `DELETE FROM employee_absence_days
       WHERE user_id = $1
         AND absence_date >= ($2 || '-01')::date
         AND absence_date < (($2 || '-01')::date + INTERVAL '1 month')`,
      [userId, ym]
    );

    for (const day of unique) {
      await query(
        `INSERT INTO employee_absence_days (profile_id, user_id, absence_date, created_by_user_id)
         VALUES ($1, $2, $3::date, $4)
         ON CONFLICT (user_id, absence_date) DO NOTHING`,
        [profileId, userId, day, createdByUserId]
      );
    }

    return this.listForUserMonth(userId, ym);
  }
}

export default new EmployeeAbsencesRepositoryPG();
