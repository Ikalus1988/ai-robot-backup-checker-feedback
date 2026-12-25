-- 登录身份独立字段（方案 B，2026-12-25）
-- 现有 D1 库部署新 Worker 前执行一次；新库直接执行 schema.sql 即可。
-- 注意：SQLite 的 ADD COLUMN 不支持 IF NOT EXISTS，重复执行会报 duplicate column。

ALTER TABLE events ADD COLUMN user_name TEXT NOT NULL DEFAULT '';
ALTER TABLE events ADD COLUMN user_email TEXT NOT NULL DEFAULT '';
