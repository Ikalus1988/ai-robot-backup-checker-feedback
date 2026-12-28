-- 应用内反馈表（免用户 API Key 的直收通道，2026-12-25）
--
-- ⚠️ 这份迁移是**幂等**的：全部 CREATE TABLE / CREATE INDEX 都带 IF NOT EXISTS，
--    重复执行不会报错、不会丢数据（不像 events 的 ADD COLUMN 那样不支持 IF NOT EXISTS）。
--
-- 旧库升级顺序（README「现有 D1 的迁移与上线顺序」）：
--   add-auth-tables → add-user-identity → add-feedback（本文件）→ add-user-id-columns。
-- 本文件建出的 feedbacks 已含 user_id；但若旧库此前已经跑过旧版 add-feedback
-- （CREATE TABLE IF NOT EXISTS 不会给既有表补列），必须继续跑 add-user-id-columns，
-- 由迁移助手先查 pragma_table_info 再幂等补列。
--
-- 部署顺序：先跑本迁移（建表），再部署 Worker —— 反过来也能跑通（看板与 healthz 对
-- 「表还不存在」已做兜底），但那样这段时间提交上来的反馈会因表缺失而 500，先建表更稳。

-- 反馈主表：一条一行。
CREATE TABLE IF NOT EXISTS feedbacks (
  feedback_id   TEXT PRIMARY KEY,              -- 客户端生成的 UUID v4（幂等键：离线重试不重复）
  device_id     TEXT NOT NULL DEFAULT '',
  kind          TEXT NOT NULL DEFAULT 'question',  -- bug / suggestion / question
  title         TEXT NOT NULL DEFAULT '',
  description   TEXT NOT NULL DEFAULT '',
  contact       TEXT NOT NULL DEFAULT '',       -- 联系方式（选填）
  reporter      TEXT NOT NULL DEFAULT '',       -- 提交人展示串（选填）
  user_name     TEXT NOT NULL DEFAULT '',       -- 已登录时的姓名（选填）
  user_email    TEXT NOT NULL DEFAULT '',       -- 已登录时的邮箱（选填）
  user_id       TEXT NOT NULL DEFAULT '',       -- 登录态 user_id（只取有效 Bearer 解析结果；未登录为空串）
  app_version   TEXT NOT NULL DEFAULT '',
  os_info       TEXT NOT NULL DEFAULT '',
  page          TEXT NOT NULL DEFAULT '',
  last_error    TEXT NOT NULL DEFAULT '',
  screenshot_cnt INTEGER NOT NULL DEFAULT 0,    -- 实际入库的截图张数
  screenshot_note TEXT NOT NULL DEFAULT '',     -- 被跳过的截图及原因（反馈正文仍 100% 保留）
  status        TEXT NOT NULL DEFAULT 'open',   -- open / in_progress / resolved
  admin_note    TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL,               -- 服务端接收时间（秒）
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feedbacks_created ON feedbacks(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_feedbacks_status ON feedbacks(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_feedbacks_kind ON feedbacks(kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_feedbacks_email ON feedbacks(user_email);

-- 截图表：元数据永远在这里（看板要靠它列截图、给 sid），二进制按 storage 决定在哪：
--   storage='d1' → data_base64 里是 base64（默认路径）
--   storage='r2' → 二进制在 R2（object_key 指向），D1 只留元数据
CREATE TABLE IF NOT EXISTS feedback_screenshots (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  feedback_id TEXT NOT NULL,
  name        TEXT NOT NULL DEFAULT '',
  content_type TEXT NOT NULL DEFAULT 'image/png',
  data_base64 TEXT NOT NULL DEFAULT '',
  size_bytes  INTEGER NOT NULL DEFAULT 0,
  storage     TEXT NOT NULL DEFAULT 'd1',
  object_key  TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  FOREIGN KEY (feedback_id) REFERENCES feedbacks(feedback_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_feedback_shots_feedback ON feedback_screenshots(feedback_id);
