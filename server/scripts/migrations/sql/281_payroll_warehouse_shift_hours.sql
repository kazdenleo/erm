-- Migration: 281_payroll_warehouse_shift_hours.sql
-- Смена склада, склад сотрудника для зарплаты и пропуск в часах.

BEGIN;

ALTER TABLE warehouses
  ADD COLUMN IF NOT EXISTS shift_start TIME,
  ADD COLUMN IF NOT EXISTS shift_end TIME;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS payroll_warehouse_id BIGINT REFERENCES warehouses(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_users_payroll_warehouse
  ON users (payroll_warehouse_id);

ALTER TABLE employee_absence_days
  ADD COLUMN IF NOT EXISTS hours_missed NUMERIC(4, 2);

COMMIT;
