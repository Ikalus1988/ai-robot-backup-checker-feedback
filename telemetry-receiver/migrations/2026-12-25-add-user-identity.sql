-- 登录身份独立字段（方案 B，2026-12-25）
-- 现有 D1 库部署新 Worker 前执行一次；新库直接执行 schema.sql 即可。
-- 注意：SQLite 的 ADD COLUMN 不支持 IF NOT EXISTS，重复执行会报 duplicate column；
-- 现有库请用迁移助手 `node scripts/d1-migrate.mjs --remote --config wrangler.local.toml --db DB`
-- 按 README 固定顺序执行（助手会先查 pragma_table_info，已有列则跳过）。

ALTER TABLE events ADD COLUMN user_name TEXT NOT NULL DEFAULT '';
ALTER TABLE events ADD COLUMN user_email TEXT NOT NULL DEFAULT '';
