-- Кандидаты «с FBS на склад FBO». По умолчанию выключено.
-- Включается суперадминистратором и действует только для аккаунта «Автолюбитель».

ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS fbs_to_fbo_enabled boolean NOT NULL DEFAULT false;

UPDATE profiles
SET fbs_to_fbo_enabled = true
WHERE lower(trim(name)) = 'автолюбитель';
