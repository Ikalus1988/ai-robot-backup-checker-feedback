-- /healthz 观测缓存表迁移（幂等：CREATE TABLE IF NOT EXISTS）
-- 用法：npx wrangler d1 execute DB --remote --config wrangler.local.toml --file migrations/2026-12-29-add-health-cache.sql
-- 旧库未迁移时 Worker 仍可运行：cron 写缓存失败只记一次告警，/healthz 返回降级默认值，不 500。

CREATE TABLE IF NOT EXISTS health_cache (
  key        TEXT PRIMARY KEY,
  payload    TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
