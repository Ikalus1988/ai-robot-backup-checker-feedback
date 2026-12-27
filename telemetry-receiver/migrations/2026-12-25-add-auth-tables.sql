-- v6.37.0 账号底座表迁移（完全幂等：全部 CREATE ... IF NOT EXISTS）
-- 用法：npx wrangler d1 execute DB --remote --config wrangler.local.toml --file migrations/2026-12-25-add-auth-tables.sql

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
