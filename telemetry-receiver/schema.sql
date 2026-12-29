-- 遥测接收端 · D1 schema
-- 口径见 docs/telemetry-launch-plan.md v3.1（时间统一为 UTC 自然日）

-- 明细：保留 RETENTION_DAYS 天（Cron 分批清理；删除同样计入写额度）
CREATE TABLE IF NOT EXISTS events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id    TEXT NOT NULL DEFAULT '',   -- 幂等键（客户端给或服务端派生）
  device_id   TEXT NOT NULL,
  name        TEXT NOT NULL,
  tag         TEXT NOT NULL DEFAULT '',
  app_version TEXT NOT NULL DEFAULT '',
  os          TEXT NOT NULL DEFAULT '',
  ts          INTEGER NOT NULL,           -- 事件发生时间（优先取客户端 timestamp）
  recv_ts     INTEGER NOT NULL,            -- 服务端接收时间（回退统计用）
  stale_exe   INTEGER NOT NULL DEFAULT 0,  -- 客户端标记：该事件来自一个**更旧的 exe 副本**（客户端判定，创建时定格）
  version_below_max INTEGER NOT NULL DEFAULT 0,  -- 服务端推断：本事件版本**低于该设备见过的最高版本**
  user_name   TEXT NOT NULL DEFAULT '',     -- 登录姓名（方案 B：明文独立字段；未登录为空）
  user_email  TEXT NOT NULL DEFAULT '',     -- 登录邮箱（方案 B：明文独立字段；未登录为空）
  user_id     TEXT NOT NULL DEFAULT ''      -- 账号系统 user_id（v6.37.0；未登录为空）
);
-- 幂等：部分唯一索引，补发风暴重放不会重复计数、也不重复计费
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_event_id ON events(event_id) WHERE event_id <> '';
-- 看板聚合用
CREATE INDEX IF NOT EXISTS idx_events_name_ts ON events(name, ts);
-- 时间索引：看板的「今日实时算」按 ts 过滤，没有它会全表扫。
-- 实测（2026-10-28，50 万行跨 90 天分布、今日占 1.1%）：
--   有此索引 → rows_read=5,670 / 3.9ms；无 → rows_read=500,171 / 36.8ms（88 倍差距）。
-- 代价：每条 INSERT 多 1 行写（写额度 +1 行/事件）。
--   写侧代价 ≈ 3M 行/月（D1 付费档 50M/月包含额度的 6%），
--   读侧收益是看板从 O(全表) 降到 O(当日量) —— 量越大越划算，故建。
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
-- 刻意不建 idx_events_device：看板的设备去重改走 rollup 聚合表，
--   不在明细上做 COUNT(DISTINCT)（否则每次开看板都是全表去重）

-- 新用户口径依据：只由 app_installed 建立
CREATE TABLE IF NOT EXISTS first_seen (
  device_id  TEXT PRIMARY KEY,
  first_ts   INTEGER NOT NULL
);

-- 看板唯一读源：日粒度聚合（行数极小，读延迟与成本都低）
CREATE TABLE IF NOT EXISTS daily_rollup (
  day        TEXT NOT NULL,   -- UTC 自然日 YYYY-MM-DD
  metric     TEXT NOT NULL,   -- dau / new_users / events / feature_* / version
  dim        TEXT NOT NULL DEFAULT '',
  value      INTEGER NOT NULL,
  PRIMARY KEY (day, metric, dim)
);

-- 成本闸门状态：每天一行
CREATE TABLE IF NOT EXISTS gate (
  day        TEXT PRIMARY KEY,
  req_count  INTEGER NOT NULL DEFAULT 0,
  evt_count  INTEGER NOT NULL DEFAULT 0,
  dropped    INTEGER NOT NULL DEFAULT 0,
  paused     INTEGER NOT NULL DEFAULT 0   -- 存储闸门：清理跟不上写入时置 1
);

-- 每台设备在本库见过的**最高 app_version**（服务端推断的依据）。
-- 由服务端维护：事件到达时点查，比高则更新。写只发生在首见/版本升级时。
CREATE TABLE IF NOT EXISTS device_version (
  device_id   TEXT PRIMARY KEY,
  max_version TEXT NOT NULL DEFAULT '',
  updated_at  INTEGER NOT NULL DEFAULT 0
);

-- ── 应用内反馈（免用户 API Key，2026-12-25）────────────────────
-- 一条反馈一行；feedback_id 是客户端生成的幂等键（离线重试不重复入库）。
CREATE TABLE IF NOT EXISTS feedbacks (
  feedback_id   TEXT PRIMARY KEY,
  device_id     TEXT NOT NULL DEFAULT '',
  kind          TEXT NOT NULL DEFAULT 'question',
  title         TEXT NOT NULL DEFAULT '',
  description   TEXT NOT NULL DEFAULT '',
  contact       TEXT NOT NULL DEFAULT '',
  reporter      TEXT NOT NULL DEFAULT '',
  user_name     TEXT NOT NULL DEFAULT '',
  user_email    TEXT NOT NULL DEFAULT '',
  user_id       TEXT NOT NULL DEFAULT '',
  app_version   TEXT NOT NULL DEFAULT '',
  os_info       TEXT NOT NULL DEFAULT '',
  page          TEXT NOT NULL DEFAULT '',
  last_error    TEXT NOT NULL DEFAULT '',
  screenshot_cnt INTEGER NOT NULL DEFAULT 0,
  screenshot_note TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'open',
  admin_note    TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feedbacks_created ON feedbacks(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_feedbacks_status ON feedbacks(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_feedbacks_kind ON feedbacks(kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_feedbacks_email ON feedbacks(user_email);

-- 截图表：元数据永远在 D1，二进制按 storage 决定在 D1(base64) 还是 R2(object_key)。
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

-- ── 已有库的迁移（v3.9 / v3.11）────────────────────────────────
-- 第一次加上 stale_exe 列时执行过：
--   ALTER TABLE events ADD COLUMN stale_exe INTEGER NOT NULL DEFAULT 0;
-- 后来发现**服务端推断不能写进 stale_exe**（两种语义不同，见列注释），
-- 于是拆分出另一列（2026-11-11 已在远端执行）：
--   ALTER TABLE events ADD COLUMN version_below_max INTEGER NOT NULL DEFAULT 0;
--
-- 回填（可选）：把窗口内「版本低于本设备最高版本」的事件标上 version_below_max。
-- ⚠️ **版本号必须语义化比较**（'6.9.0' > '6.26.0' 按字符串比是反的），
--    所以这条**不能**写成一条纯 SQL；实际实现是「SQL 筛出候选行 + JS 里语义化比较 + 按 id 批量 UPDATE」
--    （见 src/index.ts 的 markVersionBelowMax，cron 每次跑都会自动补）。
-- ⚠️ events 表**刻意没建 device_id 索引**（看板去重走 rollup），这条回填会**全表扫**，
--    行数大时慎用（只在新版本上线后的短期窗口内跑）。
--
-- 登录身份迁移（2026-12-25）：现有库必须在部署新 Worker 前执行。
--   ALTER TABLE events ADD COLUMN user_name TEXT NOT NULL DEFAULT '';
--   ALTER TABLE events ADD COLUMN user_email TEXT NOT NULL DEFAULT '';
-- 也可执行 migrations/2026-12-25-add-user-identity.sql；不能只跑本文件的 CREATE TABLE IF NOT EXISTS。
--
-- 反馈表迁移（2026-12-25）：migrations/2026-12-25-add-feedback.sql
--   —— **幂等**（全是 CREATE ... IF NOT EXISTS），可重复执行，不会报错也不会丢数据。

-- ── 账号系统底座（v6.37.0，2026-12-25）─────────────────────────
CREATE TABLE IF NOT EXISTS users (
  user_id           TEXT PRIMARY KEY,
  email             TEXT UNIQUE NOT NULL,
  phone             TEXT NOT NULL DEFAULT '',
  nickname          TEXT NOT NULL DEFAULT '',
  avatar_data       TEXT NOT NULL DEFAULT '',
  avatar_type       TEXT NOT NULL DEFAULT '',
  avatar_updated_at INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  banned            INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS verification_codes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  channel    TEXT NOT NULL,
  target     TEXT NOT NULL,
  code_hash  TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  consumed   INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  ip         TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_vc_channel_target ON verification_codes(channel, target, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_vc_expires ON verification_codes(expires_at);

CREATE TABLE IF NOT EXISTS auth_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  device_id  TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_user ON auth_tokens(user_id);

CREATE TABLE IF NOT EXISTS auth_rate_limits (
  bucket_key   TEXT PRIMARY KEY,
  count        INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

-- /healthz 观测缓存（单行 key='healthz'）：由每日 cron 写入重统计结果
-- （store_mb / 超期 backlog / 反馈计数 / device_version 清理候选），
-- 公开 /healthz 只读这一行，不在热路径做全表扫；缓存缺失/过期/表缺失时安全降级。
CREATE TABLE IF NOT EXISTS health_cache (
  key        TEXT PRIMARY KEY,
  payload    TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
