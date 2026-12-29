import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { type Env } from "../src/index.ts";
import { D1Memory } from "./d1-adapter.ts";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const ctx = { waitUntil() {} } as unknown as ExecutionContext;

function makeEnv(db: D1Database, over: Partial<Env> = {}): Env {
  return {
    DB: db,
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

async function getHealth(db: D1Database): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await worker.fetch(
    new Request("https://telemetry.example/healthz"),
    makeEnv(db),
    ctx,
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

function wrapD1(db: D1Memory, onPrepare?: (sql: string) => void): D1Database {
  return {
    prepare(sql: string) {
      onPrepare?.(sql);
      return db.prepare(sql);
    },
    batch(statements: Parameters<D1Memory["batch"]>[0]) {
      return db.batch(statements);
    },
  } as unknown as D1Database;
}

// 注意：本文件第一个用例会触发 PRAGMA 不可用并让 isolate 记住该状态（后续用例统一走 estimated 估算分支）。

test("PRAGMA 探测失败只尝试一次、只告警一次（isolate 记忆）", async () => {
  const mem = new D1Memory(schema);
  let pragmaAttempts = 0;
  const db = {
    prepare(sql: string) {
      if (/^\s*PRAGMA\b/i.test(sql)) {
        pragmaAttempts += 1;
        throw new Error("D1_ERROR: not authorized: SQLITE_AUTH");
      }
      return mem.prepare(sql);
    },
    batch(statements: Parameters<D1Memory["batch"]>[0]) {
      return mem.batch(statements);
    },
  } as unknown as D1Database;

  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(" "));
  };
  try {
    const env = makeEnv(db);
    await runScheduled(env);
    await runScheduled(env);
  } finally {
    console.warn = originalWarn;
  }

  assert.equal(pragmaAttempts, 1, "PRAGMA 失败后本 isolate 不应再次探测");
  const pragmaWarnings = warnings.filter((line) => /PRAGMA/i.test(line));
  assert.equal(pragmaWarnings.length, 1, "PRAGMA 不可用只应告警一次");
  mem.close();
});

test("/healthz 热路径只读 health_cache：不执行 events SUM 全表扫 / NOT IN / PRAGMA / 聚合查询", async () => {
  const mem = new D1Memory(schema);
  const envDb = wrapD1(mem);
  await runScheduled(makeEnv(envDb));

  const seenSql: string[] = [];
  const recording = wrapD1(mem, (sql) => seenSql.push(sql));
  const res = await getHealth(recording);
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);

  assert.ok(seenSql.some((sql) => /health_cache/i.test(sql)), "/healthz 应读取 health_cache");
  for (const sql of seenSql) {
    assert.doesNotMatch(sql, /PRAGMA/i, `/healthz 不应探测 PRAGMA：${sql}`);
    assert.doesNotMatch(sql, /FROM\s+events/i, `/healthz 不应扫描 events：${sql}`);
    assert.doesNotMatch(sql, /NOT\s+IN/i, `/healthz 不应做 NOT IN 子查询：${sql}`);
    assert.doesNotMatch(sql, /SUM\s*\(/i, `/healthz 不应执行 SUM 全表统计：${sql}`);
    assert.doesNotMatch(sql, /FROM\s+feedbacks/i, `/healthz 不应聚合 feedbacks：${sql}`);
    assert.doesNotMatch(sql, /FROM\s+device_version/i, `/healthz 不应统计 device_version：${sql}`);
  }
  mem.close();
});

test("cron 写入 health_cache，/healthz 只读缓存；下一次 cron 后 store_mb 与反馈计数更新", async () => {
  const mem = new D1Memory(schema);
  const db = wrapD1(mem);
  const env = makeEnv(db);

  await runScheduled(env);
  const before = await getHealth(db);
  assert.equal(before.status, 200);
  assert.equal(before.body.store_mb_source, "estimated");
  assert.equal(before.body.health_cache_stale, false);
  assert.equal(typeof before.body.health_cache_updated_at, "number");
  const beforeMb = Number(before.body.store_mb);
  const beforeCacheTime = Number(before.body.health_cache_updated_at);
  const cacheRows = mem.db.prepare("SELECT COUNT(*) AS c FROM health_cache WHERE key='healthz'").get() as { c: number };
  assert.equal(Number(cacheRows.c), 1, "cron 应写入 health_cache 单行快照");

  const now = Math.floor(Date.now() / 1000);
  mem.db.exec(`
    INSERT INTO feedbacks (feedback_id, device_id, kind, title, description, status, created_at, updated_at)
    VALUES ('cache-fb-1', 'd-cache', 'bug', '缓存测试', '${"描".repeat(500_000)}', 'open', ${now}, ${now});
    INSERT INTO users (user_id, email, nickname, avatar_data, created_at, updated_at)
    VALUES ('u-cache', 'cache@example.com', 'cache', '${"A".repeat(150_000)}', ${now}, ${now});
  `);

  // 新数据写入后、下一次 cron 前：/healthz 必须仍只读旧缓存（不是实时重算）
  const withoutCron = await getHealth(db);
  assert.equal(withoutCron.status, 200);
  assert.equal(Number(withoutCron.body.store_mb), beforeMb, "未跑 cron 时 store_mb 不应实时变化");
  assert.equal(Number(withoutCron.body.feedback_total), Number(before.body.feedback_total));
  assert.equal(Number(withoutCron.body.health_cache_updated_at), beforeCacheTime);

  await runScheduled(env);
  const after = await getHealth(db);
  assert.equal(after.status, 200);
  assert.equal(after.body.health_cache_stale, false);
  assert.ok(
    Number(after.body.store_mb) > beforeMb,
    `cron 后缓存 store_mb 应更新上升（${beforeMb} → ${String(after.body.store_mb)}）`,
  );
  assert.equal(Number(after.body.feedback_total), 1);
  assert.equal(Number(after.body.feedback_today), 1);
  assert.equal(Number(after.body.feedback_open), 1);
  mem.close();
});

test("store_mb 估算覆盖 events.user_id、users 头像、gate、auth_tokens、verification_codes、auth_rate_limits", async () => {
  const mem = new D1Memory(schema);
  const db = wrapD1(mem);
  const env = makeEnv(db);
  const now = Math.floor(Date.now() / 1000);

  await runScheduled(env);
  let previousMb = Number((await getHealth(db)).body.store_mb);
  assert.equal(typeof previousMb, "number");

  const expectRise = async (label: string) => {
    await runScheduled(env);
    const health = await getHealth(db);
    assert.equal(health.status, 200);
    assert.equal(health.body.store_mb_source, "estimated");
    const current = Number(health.body.store_mb);
    assert.ok(current > previousMb, `${label} 应计入 store_mb（${previousMb} → ${current}）`);
    previousMb = current;
  };

  // events.user_id（旧估算漏掉这一列）
  mem.db
    .prepare(
      `INSERT INTO events (event_id, device_id, name, tag, app_version, os, ts, recv_ts, user_name, user_email, user_id)
       VALUES (?1, ?2, 'app_opened', '', '6.39.0', 'windows', ?3, ?3, '', '', ?4)`,
    )
    .run("cache-userid-event", "d-cache-userid", now, "u".repeat(300_000));
  await expectRise("events.user_id");

  // users 头像（最大 150KB 左右，必须纳入估算）
  mem.db
    .prepare(
      `INSERT INTO users (user_id, email, nickname, avatar_data, avatar_type, created_at, updated_at)
       VALUES ('u-avatar', 'avatar@example.com', 'avatar', ?1, 'image/png', ?2, ?2)`,
    )
    .run("A".repeat(150_000), now);
  await expectRise("users.avatar_data");

  // gate 表（含大 day 值，避免只靠固定整数列误判）
  mem.db
    .prepare(`INSERT INTO gate (day, req_count, evt_count, dropped, paused) VALUES (?1, 0, 0, 0, 0)`)
    .run("gate-".concat("g".repeat(300_000)));
  await expectRise("gate");

  mem.db
    .prepare(
      `INSERT INTO auth_tokens (token_hash, user_id, device_id, created_at, expires_at, revoked)
       VALUES (?1, 'u-avatar', 'd-cache-userid', ?2, ?3, 0)`,
    )
    .run("t".repeat(300_000), now, now + 3600);
  await expectRise("auth_tokens");

  mem.db
    .prepare(
      `INSERT INTO verification_codes (channel, target, code_hash, expires_at, created_at, ip)
       VALUES ('email', 'target@example.com', ?1, ?2, ?3, ?4)`,
    )
    .run("h".repeat(300_000), now + 300, now, "ip".repeat(10_000));
  await expectRise("verification_codes");

  mem.db
    .prepare(
      `INSERT INTO auth_rate_limits (bucket_key, count, window_start, updated_at)
       VALUES (?1, 1, ?2, ?2)`,
    )
    .run("b".repeat(300_000), now);
  await expectRise("auth_rate_limits");

  mem.close();
});

test("缺失新表时 store_mb 估算容错（跳过缺失表仍 estimated，不让 cron 崩溃）", async () => {
  const mem = new D1Memory(schema);
  const db = wrapD1(mem);
  const env = makeEnv(db);
  mem.db.exec(`
    DROP TABLE users;
    DROP TABLE auth_tokens;
    DROP TABLE verification_codes;
    DROP TABLE auth_rate_limits;
  `);

  await runScheduled(env);
  const health = await getHealth(db);
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);
  assert.equal(health.body.store_mb_source, "estimated");
  assert.equal(typeof health.body.store_mb, "number");
  assert.equal(health.body.health_cache_stale, false);
  mem.close();
});

test("缓存缺失 / 过期 / 表缺失 / 坏 JSON 均安全降级不 500，字段类型不变", async () => {
  const mem = new D1Memory(schema);
  const db = wrapD1(mem);
  const env = makeEnv(db);

  // 1) 缓存缺失（尚未跑 cron）
  const missing = await getHealth(db);
  assert.equal(missing.status, 200);
  assert.equal(missing.body.ok, true);
  assert.equal(missing.body.store_mb, null);
  assert.equal(missing.body.store_mb_source, "unavailable");
  assert.equal(typeof missing.body.backlog_rows, "number");
  assert.equal(missing.body.backlog_rows, 0);
  assert.equal(typeof missing.body.feedback_today, "number");
  assert.equal(typeof missing.body.feedback_total, "number");
  assert.equal(typeof missing.body.feedback_open, "number");
  assert.equal(typeof missing.body.device_version_cleanup_candidates, "number");
  assert.equal(missing.body.device_version_cleanup_candidates, 0);
  assert.equal(missing.body.device_version_oldest_updated_at, null);
  assert.equal(missing.body.health_cache_stale, true);
  assert.equal(missing.body.health_cache_updated_at, null);

  // 2) 缓存过期（超过 48h TTL）
  const now = Math.floor(Date.now() / 1000);
  const oldTs = now - 3 * 86400;
  const payload = JSON.stringify({
    store_mb: 123.45,
    store_mb_source: "estimated",
    backlog_rows: 7,
    feedback_today: 2,
    feedback_total: 5,
    feedback_open: 3,
    device_version_cleanup_candidates: 4,
    device_version_oldest_updated_at: 1700000000,
  });
  mem.db
    .prepare("INSERT INTO health_cache (key, payload, updated_at) VALUES ('healthz', ?1, ?2)")
    .run(payload, oldTs);
  const stale = await getHealth(db);
  assert.equal(stale.status, 200);
  assert.equal(stale.body.store_mb, null);
  assert.equal(stale.body.store_mb_source, "unavailable");
  assert.equal(stale.body.backlog_rows, 0);
  assert.equal(stale.body.feedback_total, 0);
  assert.equal(stale.body.device_version_cleanup_candidates, 0);
  assert.equal(stale.body.device_version_oldest_updated_at, null);
  assert.equal(stale.body.health_cache_stale, true);
  assert.equal(stale.body.health_cache_updated_at, oldTs);

  // 3) 新鲜缓存：正确读出缓存值且 stale=false
  mem.db.prepare("UPDATE health_cache SET updated_at = ?1 WHERE key = 'healthz'").run(now);
  const fresh = await getHealth(db);
  assert.equal(fresh.status, 200);
  assert.equal(fresh.body.store_mb, 123.45);
  assert.equal(fresh.body.store_mb_source, "estimated");
  assert.equal(fresh.body.backlog_rows, 7);
  assert.equal(fresh.body.feedback_today, 2);
  assert.equal(fresh.body.feedback_total, 5);
  assert.equal(fresh.body.feedback_open, 3);
  assert.equal(fresh.body.device_version_cleanup_candidates, 4);
  assert.equal(fresh.body.device_version_oldest_updated_at, 1700000000);
  assert.equal(fresh.body.health_cache_stale, false);

  // 4) 坏 JSON 降级
  mem.db.prepare("UPDATE health_cache SET payload = '{bad json' WHERE key = 'healthz'").run();
  const badJson = await getHealth(db);
  assert.equal(badJson.status, 200);
  assert.equal(badJson.body.store_mb, null);
  assert.equal(badJson.body.store_mb_source, "unavailable");
  assert.equal(badJson.body.health_cache_stale, true);

  // 5) 表缺失：/healthz 与 cron 都不 500/不崩溃
  mem.db.exec("DROP TABLE health_cache");
  const tableMissing = await getHealth(db);
  assert.equal(tableMissing.status, 200);
  assert.equal(tableMissing.body.store_mb, null);
  assert.equal(tableMissing.body.store_mb_source, "unavailable");
  assert.equal(tableMissing.body.health_cache_stale, true);
  await runScheduled(env);
  const afterCron = await getHealth(db);
  assert.equal(afterCron.status, 200);
  assert.equal(afterCron.body.health_cache_stale, true);
  mem.close();
});
