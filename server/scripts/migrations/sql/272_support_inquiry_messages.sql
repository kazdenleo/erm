-- Migration: 272_support_inquiry_messages.sql
-- Переписка по обращению (история сообщений пользователя и админа).

CREATE TABLE IF NOT EXISTS support_inquiry_messages (
  id BIGSERIAL PRIMARY KEY,
  inquiry_id BIGINT NOT NULL REFERENCES support_inquiries(id) ON DELETE CASCADE,
  author_user_id BIGINT NULL REFERENCES users(id) ON DELETE SET NULL,
  author_role VARCHAR(16) NOT NULL,
  body_text TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT support_inquiry_messages_author_role_check
    CHECK (author_role IN ('user', 'admin'))
);

CREATE INDEX IF NOT EXISTS idx_support_inquiry_messages_inquiry_id
  ON support_inquiry_messages(inquiry_id, id ASC);

COMMENT ON TABLE support_inquiry_messages IS 'Сообщения в переписке по обращению в поддержку';
COMMENT ON COLUMN support_inquiry_messages.author_role IS 'user — автор обращения; admin — администратор продукта';

-- Первое сообщение пользователя из body_text (если ещё нет сообщений).
INSERT INTO support_inquiry_messages (inquiry_id, author_user_id, author_role, body_text, created_at)
SELECT
  si.id,
  si.author_user_id,
  'user',
  COALESCE(si.body_text, ''),
  si.created_at
FROM support_inquiries si
WHERE NOT EXISTS (
  SELECT 1 FROM support_inquiry_messages m WHERE m.inquiry_id = si.id
)
AND (
  TRIM(COALESCE(si.body_text, '')) <> ''
  OR EXISTS (
    SELECT 1 FROM support_inquiry_attachments a WHERE a.inquiry_id = si.id
  )
);

-- Ответ админа из legacy-поля admin_reply.
INSERT INTO support_inquiry_messages (inquiry_id, author_user_id, author_role, body_text, created_at)
SELECT
  si.id,
  si.admin_replied_by,
  'admin',
  TRIM(si.admin_reply),
  COALESCE(si.admin_replied_at, si.updated_at, si.created_at)
FROM support_inquiries si
WHERE si.admin_reply IS NOT NULL
  AND TRIM(si.admin_reply) <> ''
  AND NOT EXISTS (
    SELECT 1
    FROM support_inquiry_messages m
    WHERE m.inquiry_id = si.id
      AND m.author_role = 'admin'
      AND m.body_text = TRIM(si.admin_reply)
  );
