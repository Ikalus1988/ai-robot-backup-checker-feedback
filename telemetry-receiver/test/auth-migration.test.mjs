import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const authTablesSql = fs.readFileSync(path.resolve("migrations/2026-12-25-add-auth-tables.sql"), "utf8");
const userIdColsSql = fs.readFileSync(path.resolve("migrations/2026-12-25-add-user-id-columns.sql"), "utf8");
const schemaSql = fs.readFileSync(path.resolve("schema.sql"), "utf8");

test("账号底座迁移幂等建出 4 张表且重复执行不丢数据", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(authTablesSql);
    db.prepare(
      "INSERT INTO users (user_id, email, created_at, updated_at) VALUES ('u_112233445566', 'a@b.com', 100, 100)",
    ).run();
    // 再次执行必须幂等不报错且保留数据
    db.exec(authTablesSql);
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('users','verification_codes','auth_tokens','auth_rate_limits') ORDER BY name",
    ).all().map((r) => r.name);
    assert.deepEqual(tables, ["auth_rate_limits", "auth_tokens", "users", "verification_codes"]);
    const u = db.prepare("SELECT email FROM users WHERE user_id = 'u_112233445566'").get();
    assert.equal(u.email, "a@b.com");
  } finally {
    db.close();
  }
});

test("旧库补列迁移给 events 和 feedbacks 增加 user_id，且新库 schema 已内置", () => {
  const oldDb = new DatabaseSync(":memory:");
  try {
    oldDb.exec(`
      CREATE TABLE events (id INTEGER PRIMARY KEY, event_id TEXT, device_id TEXT, name TEXT, ts INTEGER, recv_ts INTEGER);
      CREATE TABLE feedbacks (feedback_id TEXT PRIMARY KEY, title TEXT, created_at INTEGER, updated_at INTEGER);
    `);
    oldDb.exec(userIdColsSql);
    const evCols = oldDb.prepare("PRAGMA table_info('events')").all().map((c) => c.name);
    const fbCols = oldDb.prepare("PRAGMA table_info('feedbacks')").all().map((c) => c.name);
    assert.ok(evCols.includes("user_id"));
    assert.ok(fbCols.includes("user_id"));
  } finally {
    oldDb.close();
  }

  const freshDb = new DatabaseSync(":memory:");
  try {
    freshDb.exec(schemaSql);
    const evCols = freshDb.prepare("PRAGMA table_info('events')").all().map((c) => c.name);
    const fbCols = freshDb.prepare("PRAGMA table_info('feedbacks')").all().map((c) => c.name);
    assert.ok(evCols.includes("user_id"));
    assert.ok(fbCols.includes("user_id"));
  } finally {
    freshDb.close();
  }
});
