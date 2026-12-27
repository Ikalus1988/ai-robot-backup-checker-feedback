import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { type Env } from "../src/index.ts";
import { D1Memory } from "./d1-adapter.ts";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");

function makeEnv(db: D1Memory, over: Partial<Env> = {}): Env {
  return {
    DB: db as unknown as D1Database,
    WEBSITE_ID: "robot-backup-checker",
    GATE_REQ_DAY: "100000",
    GATE_EVT_DAY: "100000",
    GATE_RETENTION_BACKLOG_ROWS: "1000",
    RETENTION_DAYS: "90",
    DASHBOARD_TOKEN: "dash-secret",
    INGEST_KEY: "ingest-secret",
    RATE_LIMIT_PER_MIN: "1000",
    DEVICE_LIMIT_PER_HOUR: "1000",
    VERSION_DIMENSION_MODE: "by_device_max",
    FEEDBACK_RATE_LIMIT_PER_MIN: "1000",
    FEEDBACK_DEVICE_LIMIT_PER_HOUR: "1000",
    FEEDBACK_NO_DEVICE_LIMIT_PER_HOUR: "1000",
    FEEDBACK_GATE_PER_DAY: "1000",
    FEEDBACK_RETENTION_DAYS: "90",
    ...over,
  };
}

async function runScheduled(env: Env): Promise<void> {
  const tasks: Array<Promise<unknown>> = [];
  const schedCtx = {
    waitUntil(p: Promise<unknown>) {
      tasks.push(p);
    },
  } as unknown as ExecutionContext;
  worker.scheduled({} as ScheduledEvent, env, schedCtx);
  await Promise.all(tasks);
}

function isoDay(tsSec: number): string {
  return new Date(tsSec * 1000).toISOString().slice(0, 10);
}

function rollupRows(db: D1Memory, day?: string): Array<{ day: string; metric: string; dim: string; value: number }> {
  const sql =
    "SELECT day, metric, dim, value FROM daily_rollup" +
    (day ? " WHERE day = ?1" : "") +
    " ORDER BY day, metric, dim";
  return (day
    ? db.db.prepare(sql).all(day)
    : db.db.prepare(sql).all()) as Array<{ day: string; metric: string; dim: string; value: number }>;
}

test("C6 复现：by_device_max 设备升级后重跑 cron，同一天 version 只保留新版本桶（不残留幽灵行）", async () => {
  const db = new D1Memory(schema);
  const now = Math.floor(Date.now() / 1000);
  const yesterday = now - 86400;
  const yday = isoDay(yesterday);
  db.db.exec(`
    INSERT INTO device_version (device_id, max_version, updated_at)
    VALUES ('d-upgrade', '6.1.0', ${yesterday});
    INSERT INTO events (event_id, device_id, name, tag, app_version, ts, recv_ts)
    VALUES ('evt-upgrade-1', 'd-upgrade', 'app_opened', '', '6.1.0', ${yesterday}, ${yesterday});
  `);

  await runScheduled(makeEnv(db));
  let versionRows = rollupRows(db, yday).filter((r) => r.metric === "version");
  assert.deepEqual(versionRows.map((r) => [r.dim, r.value]), [["6.1.0", 1]], "首次 cron 应只有 6.1.0=1");

  db.db.exec(`UPDATE device_version SET max_version = '6.2.0' WHERE device_id = 'd-upgrade'`);
  await runScheduled(makeEnv(db));
  versionRows = rollupRows(db, yday).filter((r) => r.metric === "version");
  assert.deepEqual(
    versionRows.map((r) => [r.dim, r.value]),
    [["6.2.0", 1]],
    "升级后重跑 cron 只能有 6.2.0=1，旧 6.1.0 幽灵行必须被清掉",
  );
  assert.equal(versionRows.reduce((sum, r) => sum + r.value, 0), 1, "version 指标 SUM 应等于去重设备数 1");
  db.close();
});

test("C6 正向：窗口内 rollup 覆盖重建对升级/身份维度变化生效且连续重跑幂等；其它 metric 不回归", async () => {
  const db = new D1Memory(schema);
  const now = Math.floor(Date.now() / 1000);
  const yesterday = now - 86400;
  const yday = isoDay(yesterday);
  db.db.exec(`
    INSERT INTO device_version (device_id, max_version, updated_at)
    VALUES ('d-1', '6.1.0', ${yesterday});
    INSERT INTO events (event_id, device_id, name, tag, app_version, ts, recv_ts, user_name, user_email)
    VALUES
      ('evt-open', 'd-1', 'app_opened', '', '6.1.0', ${yesterday}, ${yesterday}, 'Alice', 'alice@example.com'),
      ('evt-feat', 'd-1', 'feature_single', 'ok', '6.1.0', ${yesterday + 10}, ${yesterday + 10}, 'Alice', 'alice@example.com');
  `);

  const env = makeEnv(db);
  await runScheduled(env);
  const first = rollupRows(db, yday);
  const metricValue = (metric: string, dim: string) =>
    first.find((r) => r.metric === metric && r.dim === dim)?.value;
  assert.equal(metricValue("dau", ""), 1);
  assert.equal(metricValue("events", ""), 2);
  assert.equal(metricValue("feature_single", ""), 1);
  assert.equal(metricValue("version", "6.1.0"), 1);
  assert.equal(metricValue("user_name", "Alice"), 1);
  assert.equal(metricValue("user_email", "alice@example.com"), 1);

  // 连续重跑同一输入：结果行集合逐行一致
  await runScheduled(env);
  assert.deepEqual(rollupRows(db, yday), first, "连续重跑 cron 必须幂等");

  // 设备升级 + 身份姓名变更：旧 version/旧姓名维度都应消失，其它 metric 不受影响
  db.db.exec(`
    UPDATE device_version SET max_version = '6.2.0' WHERE device_id = 'd-1';
    UPDATE events SET user_name = 'Bob' WHERE device_id = 'd-1';
  `);
  await runScheduled(env);
  const after = rollupRows(db, yday);
  assert.deepEqual(
    after.filter((r) => r.metric === "version").map((r) => [r.dim, r.value]),
    [["6.2.0", 1]],
    "版本桶只留新版本",
  );
  assert.deepEqual(
    after.filter((r) => r.metric === "user_name").map((r) => [r.dim, r.value]),
    [["Bob", 1]],
    "身份维度消失的旧桶也要清除",
  );
  assert.equal(after.find((r) => r.metric === "dau" && r.dim === "")?.value, 1);
  assert.equal(after.find((r) => r.metric === "events" && r.dim === "")?.value, 2);
  assert.equal(after.find((r) => r.metric === "feature_single" && r.dim === "")?.value, 1);
  assert.equal(after.find((r) => r.metric === "user_email" && r.dim === "alice@example.com")?.value, 1);

  // 更新后的输入再重跑仍幂等
  const afterSnapshot = rollupRows(db, yday);
  await runScheduled(env);
  assert.deepEqual(rollupRows(db, yday), afterSnapshot, "升级后连续重跑仍幂等");
  db.close();
});

test("C6 反向：窗口外旧日期 rollup 不被删除；raw 口径仍按事件 app_version 分桶", async () => {
  const db = new D1Memory(schema);
  const now = Math.floor(Date.now() / 1000);
  const yesterday = now - 86400;
  const yday = isoDay(yesterday);
  const oldDay = isoDay(now - 30 * 86400);
  db.db.exec(`
    INSERT INTO device_version (device_id, max_version, updated_at)
    VALUES ('d-raw', '6.2.0', ${yesterday});
    INSERT INTO events (event_id, device_id, name, tag, app_version, ts, recv_ts)
    VALUES ('evt-raw', 'd-raw', 'app_opened', '', '6.1.0', ${yesterday}, ${yesterday});
    INSERT INTO daily_rollup (day, metric, dim, value) VALUES
      ('${oldDay}', 'dau', '', 9),
      ('${oldDay}', 'events', '', 9),
      ('${oldDay}', 'feature_old', '', 9),
      ('${oldDay}', 'version', '5.0.0', 9),
      ('${oldDay}', 'user_name', '旧姓名', 9);
  `);

  await runScheduled(makeEnv(db, { VERSION_DIMENSION_MODE: "raw" }));
  await runScheduled(makeEnv(db, { VERSION_DIMENSION_MODE: "raw" }));

  const oldRows = rollupRows(db, oldDay);
  assert.deepEqual(
    oldRows.map((r) => [r.metric, r.dim, r.value]),
    [
      ["dau", "", 9],
      ["events", "", 9],
      ["feature_old", "", 9],
      ["user_name", "旧姓名", 9],
      ["version", "5.0.0", 9],
    ],
    "窗口外（>8 天）历史 rollup 必须原样保留，不能被删除",
  );
  assert.deepEqual(
    rollupRows(db, yday)
      .filter((r) => r.metric === "version")
      .map((r) => [r.dim, r.value]),
    [["6.1.0", 1]],
    "raw 口径仍应按事件自带 app_version 分桶，不采用 device_version 最大值",
  );
  db.close();
});
