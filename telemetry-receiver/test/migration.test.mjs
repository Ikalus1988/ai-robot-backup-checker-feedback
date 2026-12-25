import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const migration = readFileSync(new URL("../migrations/2026-12-25-add-user-identity.sql", import.meta.url), "utf8");

function columns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
}

test("新库 schema 直接包含登录身份两列", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(schema);
  const names = columns(db, "events");
  assert.ok(names.includes("user_name"));
  assert.ok(names.includes("user_email"));
  db.close();
});

test("旧库执行迁移后获得身份列，旧事件读出空串", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL DEFAULT '',
      device_id TEXT NOT NULL,
      name TEXT NOT NULL,
      tag TEXT NOT NULL DEFAULT '',
      app_version TEXT NOT NULL DEFAULT '',
      os TEXT NOT NULL DEFAULT '',
      ts INTEGER NOT NULL,
      recv_ts INTEGER NOT NULL,
      stale_exe INTEGER NOT NULL DEFAULT 0,
      version_below_max INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO events (event_id, device_id, name, ts, recv_ts)
    VALUES ('legacy-1', 'device-1', 'app_opened', 1, 1);
  `);
  db.exec(migration);
  const names = columns(db, "events");
  assert.ok(names.includes("user_name"));
  assert.ok(names.includes("user_email"));
  const row = db.prepare("SELECT user_name, user_email FROM events WHERE event_id='legacy-1'").get();
  assert.equal(row.user_name, "");
  assert.equal(row.user_email, "");
  db.close();
});

test("身份聚合 90 天清理只删明文身份维度，保留登录计数", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(schema);
  db.exec(`
    INSERT INTO daily_rollup (day, metric, dim, value) VALUES
      ('2026-01-01', 'user_name', '旧姓名', 1),
      ('2026-01-01', 'user_email', 'old@example.com', 1),
      ('2026-01-01', 'user_login', '', 3),
      ('2099-01-01', 'user_name', '新姓名', 1);
  `);
  db.prepare(
    "DELETE FROM daily_rollup WHERE metric IN ('user_name', 'user_email') AND day < date('now', ?1)",
  ).run("-90 days");
  const rows = db.prepare("SELECT metric, dim FROM daily_rollup ORDER BY metric, dim").all();
  assert.deepEqual(rows.map((r) => `${r.metric}:${r.dim}`), [
    "user_login:",
    "user_name:新姓名",
  ]);
  db.close();
});
