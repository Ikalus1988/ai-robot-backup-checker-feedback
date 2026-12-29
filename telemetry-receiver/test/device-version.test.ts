import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, {
  cleanupDeviceVersion,
  resolveDeviceVersionRetentionDelete,
  type Env,
} from "../src/index.ts";
import { D1Memory } from "./d1-adapter.ts";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const ctx = { waitUntil() {} } as unknown as ExecutionContext;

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
    VERSION_DIMENSION_MODE: "raw",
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

async function getHealth(db: D1Memory, over: Partial<Env> = {}): Promise<Record<string, unknown>> {
  const res = await worker.fetch(
    new Request("https://telemetry.example/healthz"),
    makeEnv(db, over),
    ctx,
  );
  assert.equal(res.status, 200);
  return (await res.json()) as Record<string, unknown>;
}

// 模拟线上 D1：PRAGMA page_count/page_size 不可用（SQLITE_AUTH），强制走 estimated 估算分支。
function estimateOnlyD1(db: D1Memory): D1Database {
  return {
    prepare(sql: string) {
      if (/PRAGMA\s+page_(count|size)/i.test(sql)) {
        throw new Error("D1_ERROR: not authorized: SQLITE_AUTH");
      }
      return (db as unknown as D1Database).prepare(sql);
    },
    batch(statements: Parameters<D1Memory["batch"]>[0]) {
      return db.batch(statements);
    },
  } as unknown as D1Database;
}

function countDeviceVersion(db: D1Memory): number {
  return Number(
    (db.db.prepare("SELECT COUNT(*) AS c FROM device_version").get() as { c: number }).c,
  );
}

function deviceVersionIds(db: D1Memory): string[] {
  return (
    db.db.prepare("SELECT device_id FROM device_version ORDER BY device_id").all() as Array<{
      device_id: string;
    }>
  ).map((r) => r.device_id);
}

test("device_version dry-run：保留期候选计数准确（新行/旧行/边界/近期有事件的旧行受保护）", async () => {
  const db = new D1Memory(schema);
  const now = 1_800_000_000;
  const retention = 90;
  const cutoff = now - retention * 86400;
  db.db.exec(`
    INSERT INTO device_version (device_id, max_version, updated_at) VALUES
      ('old-idle', '6.1.0', ${cutoff - 1000}),
      ('old-expired-event', '6.2.0', ${cutoff - 500}),
      ('active-old', '6.3.0', ${cutoff - 5000}),
      ('boundary', '6.4.0', ${cutoff}),
      ('new', '6.5.0', ${cutoff + 1});
    INSERT INTO events (event_id, device_id, name, ts, recv_ts) VALUES
      ('evt-recent', 'active-old', 'app_opened', ${cutoff + 10}, ${cutoff + 10}),
      ('evt-old', 'old-expired-event', 'app_opened', ${cutoff - 1}, ${cutoff - 1});
  `);
  const env = makeEnv(db);

  assert.equal(resolveDeviceVersionRetentionDelete(env), false);
  assert.equal(resolveDeviceVersionRetentionDelete({ ...env, DEVICE_VERSION_RETENTION_DELETE: "0" }), false);
  assert.equal(resolveDeviceVersionRetentionDelete({ ...env, DEVICE_VERSION_RETENTION_DELETE: "1" }), true);

  const res = await cleanupDeviceVersion(env, { retentionDays: retention, dryRun: true, now });
  assert.equal(res.dry_run, true);
  assert.equal(res.deleted, 0);
  assert.equal(res.cutoff, cutoff);
  // 只有 old-idle 与 old-expired-event：boundary（==cutoff）、new、仍近期有事件的 active-old 都不算
  assert.equal(res.candidates, 2);
  assert.equal(res.oldest_updated_at, cutoff - 1000);
  assert.equal(countDeviceVersion(db), 5, "dry-run 绝不删除任何 device_version 行");
  db.close();
});

test("cron 默认只 dry-run 计数并保留 device_version；显式开启只删除安全候选（不破坏 by_device_max）", async () => {
  const db = new D1Memory(schema);
  const nowSec = Math.floor(Date.now() / 1000);
  const cutoff = nowSec - 90 * 86400;
  db.db.exec(`
    INSERT INTO device_version (device_id, max_version, updated_at) VALUES
      ('old-idle', '6.1.0', ${cutoff - 2 * 86400}),
      ('old-expired-event', '6.2.0', ${cutoff - 1000}),
      ('active-old', '6.3.0', ${cutoff - 5000}),
      ('new', '6.5.0', ${nowSec - 60});
    INSERT INTO events (event_id, device_id, name, ts, recv_ts) VALUES
      ('evt-recent', 'active-old', 'app_opened', ${nowSec - 60}, ${nowSec - 60}),
      ('evt-old', 'old-expired-event', 'app_opened', ${cutoff - 100}, ${cutoff - 100});
  `);

  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
  };
  try {
    await runScheduled(makeEnv(db));
  } finally {
    console.log = originalLog;
  }

  assert.equal(countDeviceVersion(db), 4, "默认运行 cron 后 device_version 行数不能减少");
  const dryLog = logs.find((line) => line.includes("[device-version-cleanup]"));
  assert.ok(dryLog, "cron 应写 device_version dry-run 日志");
  assert.match(dryLog, /dry-run（未删除）/);
  assert.match(dryLog, /candidates=2/);
  assert.match(dryLog, /deleted=0/);
  assert.match(dryLog, new RegExp(`oldest_updated_at=${cutoff - 2 * 86400}`));

  const before = await getHealth(db);
  assert.equal(before.device_version_cleanup_candidates, 2);
  assert.equal(before.device_version_oldest_updated_at, cutoff - 2 * 86400);
  assert.equal(before.device_version_cleanup_delete_enabled, false);
  assert.equal(before.device_version_retention_days, 90);

  await runScheduled(makeEnv(db, { DEVICE_VERSION_RETENTION_DELETE: "1" }));
  assert.deepEqual(deviceVersionIds(db), ["active-old", "new"], "只删超期且近期无事件的设备；活跃旧设备保留");
  db.close();
});

test("/healthz 暴露 device_version dry-run 字段，store_mb 估算包含 device_version 体积且原有字段不变", async () => {
  const db = new D1Memory(schema);
  const dbForEstimate = estimateOnlyD1(db);
  // 新契约：/healthz 只读 cron 写入的 health_cache，先跑一次 cron 生成快照
  await runScheduled(makeEnv(db, { DB: dbForEstimate }));
  const before = await getHealth(db, { DB: dbForEstimate });
  assert.equal(before.ok, true);
  assert.equal(before.store_mb_source, "estimated");
  assert.equal(before.device_version_cleanup_candidates, 0);
  assert.equal(before.device_version_oldest_updated_at, null);
  assert.equal(before.device_version_cleanup_delete_enabled, false);
  assert.equal(before.device_version_retention_days, 90);
  // 原有字段不回归
  for (const key of [
    "day",
    "req_count",
    "evt_count",
    "dropped",
    "paused",
    "over_budget",
    "retention_days",
    "backlog_rows",
    "store_mb",
    "store_mb_source",
    "feedback_total",
    "feedback_cleanup_delete_enabled",
    "version_dimension_mode",
  ]) {
    assert.ok(key in before, `原有 /healthz 字段 ${key} 不应消失`);
  }
  const beforeMb = Number(before.store_mb);

  const nowSec = Math.floor(Date.now() / 1000);
  const oldUpdatedAt = nowSec - 100 * 86400;
  const big = "6.9.0-" + "v".repeat(500_000);
  db.db
    .prepare("INSERT INTO device_version (device_id, max_version, updated_at) VALUES (?1, ?2, ?3)")
    .run("old-big-device", big, oldUpdatedAt);

  await runScheduled(makeEnv(db, { DB: dbForEstimate }));
  const after = await getHealth(db, { DB: dbForEstimate });
  const afterMb = Number(after.store_mb);
  assert.ok(afterMb > beforeMb, `device_version 体积应纳入 store_mb（${beforeMb} → ${afterMb}）`);
  assert.equal(after.store_mb_source, "estimated");
  assert.equal(after.device_version_cleanup_candidates, 1);
  assert.equal(after.device_version_oldest_updated_at, oldUpdatedAt);
  assert.equal(after.device_version_cleanup_delete_enabled, false);
  assert.equal(after.retention_days, 90);
  db.close();
});

test("默认 cron 不回归：events/first_seen/身份维度 rollup 照常清理，device_version 保留", async () => {
  const db = new D1Memory(schema);
  const nowSec = Math.floor(Date.now() / 1000);
  const oldTs = nowSec - 100 * 86400;
  const oldDay = new Date(oldTs * 1000).toISOString().slice(0, 10);
  db.db.exec(`
    INSERT INTO events (event_id, device_id, name, user_name, user_email, ts, recv_ts)
    VALUES ('old-evt', 'd1', 'app_opened', '张伟', 'z@example.com', ${oldTs}, ${oldTs});
    INSERT INTO first_seen (device_id, first_ts) VALUES ('d1', ${oldTs});
    INSERT INTO daily_rollup (day, metric, dim, value)
    VALUES ('${oldDay}', 'user_name', '张伟', 1), ('${oldDay}', 'dau', '', 1);
    INSERT INTO device_version (device_id, max_version, updated_at)
    VALUES ('old-idle', '6.1.0', ${oldTs});
  `);

  await runScheduled(makeEnv(db));
  const eventCount = Number(
    (db.db.prepare("SELECT COUNT(*) AS c FROM events").get() as { c: number }).c,
  );
  const firstSeenCount = Number(
    (db.db.prepare("SELECT COUNT(*) AS c FROM first_seen").get() as { c: number }).c,
  );
  const identityRollup = Number(
    (
      db.db
        .prepare("SELECT COUNT(*) AS c FROM daily_rollup WHERE metric='user_name'")
        .get() as { c: number }
    ).c,
  );
  const dauRollup = Number(
    (
      db.db
        .prepare(`SELECT COUNT(*) AS c FROM daily_rollup WHERE metric='dau' AND day='${oldDay}'`)
        .get() as { c: number }
    ).c,
  );
  assert.equal(eventCount, 0, "超期 events 仍按原逻辑清理");
  assert.equal(firstSeenCount, 0, "超期 first_seen 仍按原逻辑清理");
  assert.equal(identityRollup, 0, "超期明文身份维度仍按原逻辑清理");
  assert.equal(dauRollup, 1, "非身份聚合指标不受影响");
  assert.equal(countDeviceVersion(db), 1, "默认 dry-run 保留 device_version");

  const health = await getHealth(db);
  assert.equal(health.device_version_cleanup_candidates, 1);
  assert.equal(health.device_version_cleanup_delete_enabled, false);
  assert.equal(health.device_version_oldest_updated_at, oldTs);
  db.close();
});
