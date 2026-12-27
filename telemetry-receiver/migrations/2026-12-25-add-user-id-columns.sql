-- v6.37.0 既有表补列：events 与 feedbacks 补 user_id
-- 注意：SQLite ALTER TABLE ADD COLUMN 非幂等，执行前请先用 pragma_table_info 核对是否已有 user_id 列。
-- 用法：npx wrangler d1 execute DB --remote --config wrangler.local.toml --file migrations/2026-12-25-add-user-id-columns.sql

ALTER TABLE events ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
ALTER TABLE feedbacks ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
