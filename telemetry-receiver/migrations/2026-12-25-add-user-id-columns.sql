-- v6.37.0 既有表补列：events 与 feedbacks 补 user_id
--
-- ⚠️ SQLite 的 ALTER TABLE ADD COLUMN 不支持 IF NOT EXISTS，直接 `wrangler d1 execute --file`
--    重复执行会在第一条已存在列上报 duplicate column，并可能阻断同文件后续表的补列。
--    因此本文件必须通过迁移助手执行：它会在每条 ALTER 前对**对应表**查 `pragma_table_info`，
--    列已存在则跳过（不报错、不阻断另一张表），缺列才执行 ALTER。
--    用法（README「现有 D1 的迁移与上线顺序」固定顺序第 4 条）：
--      node scripts/d1-migrate.mjs --remote --config wrangler.local.toml --db DB --file migrations/2026-12-25-add-user-id-columns.sql
--    测试库用 --config wrangler.test.toml，参数必须是绑定名 DB（不要写库名 telemetry-db）。

ALTER TABLE events ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
ALTER TABLE feedbacks ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
