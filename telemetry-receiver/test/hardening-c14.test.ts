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
    RATE_LIMIT_PER_MIN: "100000",
    DEVICE_LIMIT_PER_HOUR: "100000",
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

function eventEnvelope(deviceId: string, version: string, eventId: string) {
  return {
    type: "event",
    payload: {
      website: "robot-backup-checker",
      hostname: "app",
      name: "feature_single",
      id: deviceId,
      event_id: eventId,
      timestamp: Math.floor(Date.now() / 1000),
      data: { version, os: "windows", tag: "" },
    },
  };
}

async function send(db: D1Database, envelope: unknown): Promise<Response> {
  return worker.fetch(
    new Request("https://telemetry.example/api/send", {
      method: "POST",
      headers: { "content-type": "application/json", "x-ingest-key": "ingest-secret" },
      body: JSON.stringify(envelope),
    }),
    makeEnv(db),
    ctx,
  );
}

/**
 * 并发交错控制器：让两个并发请求都先完成 SELECT max_version，再强制高版本写先于低版本写，
 * 稳定复现「读-改-写」竞态（旧代码低版本无条件覆盖高版本）。
 */
function makeRaceD1(
  mem: D1Memory,
  opts: { lowVersion: string; highVersion: string },
): D1Database {
  let selects = 0;
  let releaseSelects!: () => void;
  const selectBarrier = new Promise<void>((resolve) => {
    releaseSelects = resolve;
  });
  let highWriteDone!: () => void;
  const highDone = new Promise<void>((resolve) => {
    highWriteDone = resolve;
  });

  return {
    prepare(sql: string) {
      const stmt = mem.prepare(sql);
      let bound: unknown[] = [];
      const originalBind = stmt.bind.bind(stmt);
      const originalFirst = stmt.first.bind(stmt);
      const originalRun = stmt.run.bind(stmt);

      (stmt as unknown as { bind: (...values: unknown[]) => unknown }).bind = (
        ...values: unknown[]
      ) => {
        bound = values;
        return originalBind(...values);
      };

      if (/SELECT\s+max_version\s+FROM\s+device_version/i.test(sql)) {
        (stmt as unknown as { first: () => Promise<unknown> }).first = async () => {
          const row = await originalFirst();
          if (selects < 2) {
            selects += 1;
            if (selects === 2) releaseSelects();
            await selectBarrier;
          }
          return row;
        };
      }

      if (/^\s*(INSERT\s+INTO|UPDATE)\s+device_version/i.test(sql)) {
        (stmt as unknown as { run: () => Promise<unknown> }).run = async () => {
          const version = String(bound[1] ?? "");
          if (version === opts.lowVersion) await highDone;
          const res = await originalRun();
          if (version === opts.highVersion) highWriteDone();
          return res;
        };
      }
      return stmt;
    },
    batch(statements: Parameters<D1Memory["batch"]>[0]) {
      return mem.batch(statements);
    },
  } as unknown as D1Database;
}

function deviceMaxVersion(mem: D1Memory, deviceId: string): string {
  const row = mem.db
    .prepare("SELECT max_version FROM device_version WHERE device_id = ?1")
    .get(deviceId) as { max_version: string };
  return row.max_version;
}

function eventVersions(mem: D1Memory, eventIds: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const id of eventIds) {
    const row = mem.db
      .prepare("SELECT version_below_max FROM events WHERE event_id = ?1")
      .get(id) as { version_below_max: number };
    out[id] = Number(row.version_below_max);
  }
  return out;
}

// ── C14.2 resolveStaleExe 并发降级竞态 ───────────────────────────

test("C14.2 已有设备并发升级/低版本事件：交错下 max_version 保持高版本，低版本事件标 below_max", async () => {
  const mem = new D1Memory(schema);
  const deviceId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const now = Math.floor(Date.now() / 1000);
  mem.db
    .prepare("INSERT INTO device_version (device_id, max_version, updated_at) VALUES (?1, '6.1.0', ?2)")
    .run(deviceId, now - 10);
  const db = makeRaceD1(mem, { lowVersion: "6.2.0", highVersion: "6.3.0" });

  const [lowRes, highRes] = await Promise.all([
    send(db, eventEnvelope(deviceId, "6.2.0", `${deviceId}-low`)),
    send(db, eventEnvelope(deviceId, "6.3.0", `${deviceId}-high`)),
  ]);
  assert.equal(lowRes.status, 200);
  assert.equal(highRes.status, 200);
  assert.equal(
    deviceMaxVersion(mem, deviceId),
    "6.3.0",
    "并发交错后不得被低版本 6.2.0 覆盖",
  );
  assert.deepEqual(
    eventVersions(mem, [`${deviceId}-low`, `${deviceId}-high`]),
    { [`${deviceId}-low`]: 1, [`${deviceId}-high`]: 0 },
    "低版本事件应正确标 version_below_max=1，高版本为 0",
  );
  mem.close();
});

test("C14.2 新设备并发高/低版本首见：ON CONFLICT 不用低版本覆盖高版本，低版本事件标 below_max", async () => {
  const mem = new D1Memory(schema);
  const deviceId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const db = makeRaceD1(mem, { lowVersion: "6.1.0", highVersion: "6.2.0" });

  const [lowRes, highRes] = await Promise.all([
    send(db, eventEnvelope(deviceId, "6.1.0", `${deviceId}-low`)),
    send(db, eventEnvelope(deviceId, "6.2.0", `${deviceId}-high`)),
  ]);
  assert.equal(lowRes.status, 200);
  assert.equal(highRes.status, 200);
  assert.equal(
    deviceMaxVersion(mem, deviceId),
    "6.2.0",
    "新设备并发首见不得最终落成低版本 6.1.0",
  );
  assert.deepEqual(
    eventVersions(mem, [`${deviceId}-low`, `${deviceId}-high`]),
    { [`${deviceId}-low`]: 1, [`${deviceId}-high`]: 0 },
  );
  mem.close();
});

test("C14.2 语义化版本比较保持：6.9 vs 6.9.0 视为相等，6.10.0 高于 6.9.0", async () => {
  const mem = new D1Memory(schema);
  const db = mem as unknown as D1Database;
  const deviceId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

  // 首见 6.9.0 → max=6.9.0
  assert.equal((await send(db, eventEnvelope(deviceId, "6.9.0", "sem-1"))).status, 200);
  // 6.9 与 6.9.0 语义相等 → belowMax=0，不降级
  assert.equal((await send(db, eventEnvelope(deviceId, "6.9", "sem-2"))).status, 200);
  // 6.10.0 语义高于 6.9.0（字符串比较会判反）→ 升级
  assert.equal((await send(db, eventEnvelope(deviceId, "6.10.0", "sem-3"))).status, 200);
  assert.equal(deviceMaxVersion(mem, deviceId), "6.10.0");

  assert.deepEqual(eventVersions(mem, ["sem-1", "sem-2", "sem-3"]), {
    "sem-1": 0,
    "sem-2": 0,
    "sem-3": 0,
  });
  mem.close();
});

// ── C14.3 markVersionBelowMax LIMIT 5000 饥饿 ─────────────────────

test("C14.3 >5000 条语义相等/更高干扰行不会饿死真正的低于 max 行；重复运行幂等", async () => {
  const mem = new D1Memory(schema);
  const now = Math.floor(Date.now() / 1000);
  const deviceId = "d-starvation";
  mem.db
    .prepare("INSERT INTO device_version (device_id, max_version, updated_at) VALUES (?1, '6.9', ?2)")
    .run(deviceId, now - 100);

  const ins = mem.db.prepare(
    `INSERT INTO events (device_id, name, app_version, ts, recv_ts, version_below_max)
     VALUES (?1, 'app_opened', ?2, ?3, ?3, 0)`,
  );
  mem.db.exec("BEGIN");
  // 5005 条干扰行：字符串都不等于 max_version '6.9'，但语义上相等（6.9.0）或更高（7.0.0），
  // 旧实现 LIMIT 5000 会被它们占满，永远轮不到后面的真实低版本行。
  for (let i = 0; i < 3000; i++) ins.run(deviceId, "6.9.0", now);
  for (let i = 0; i < 2005; i++) ins.run(deviceId, "7.0.0", now);
  // 真正的低于 max 行放在最后（id 最大）
  const real = ins.run(deviceId, "6.8.0", now);
  const realId = Number(real.lastInsertRowid);
  mem.db.exec("COMMIT");

  const env = makeEnv(mem as unknown as D1Database);
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map((a) => String(a)).join(" "));
  };
  try {
    await runScheduled(env);
  } finally {
    console.log = originalLog;
  }

  const realRow = mem.db
    .prepare("SELECT version_below_max FROM events WHERE id = ?1")
    .get(realId) as { version_below_max: number };
  assert.equal(Number(realRow.version_below_max), 1, "id 最大的真实低版本行必须被补标");
  const interferenceMarked = Number(
    (
      mem.db
        .prepare(
          "SELECT COUNT(*) AS c FROM events WHERE version_below_max = 1 AND id <> ?1",
        )
        .get(realId) as { c: number }
    ).c,
  );
  assert.equal(interferenceMarked, 0, "语义相等/更高版本干扰行不应被误标");
  assert.ok(
    logs.some((line) => line.includes("[below_max]") && line.includes("补标 1 条")),
    "首轮 cron 应补标 1 条",
  );

  // 幂等：再跑一次不重复补标、状态不变
  const logsSecond: string[] = [];
  const originalLog2 = console.log;
  console.log = (...args: unknown[]) => {
    logsSecond.push(args.map((a) => String(a)).join(" "));
  };
  try {
    await runScheduled(env);
  } finally {
    console.log = originalLog2;
  }
  assert.equal(
    Number(
      (
        mem.db.prepare("SELECT version_below_max FROM events WHERE id = ?1").get(realId) as {
          version_below_max: number;
        }
      ).version_below_max,
    ),
    1,
  );
  assert.ok(
    !logsSecond.some((line) => line.includes("[below_max]")),
    "重复运行不应再补标",
  );
  mem.close();
});

// ── C14.6 响应头加固 ─────────────────────────────────────────────

test("C14.6 全站响应带 X-Content-Type-Options: nosniff；/dashboard 与 /api/feedbacks 带 Cache-Control: private, no-store", async () => {
  const mem = new D1Memory(schema);
  const db = mem as unknown as D1Database;
  const env = makeEnv(db);

  const privacy = await worker.fetch(new Request("https://telemetry.example/privacy"), env, ctx);
  assert.equal(privacy.status, 200);
  assert.equal(privacy.headers.get("x-content-type-options"), "nosniff");
  assert.match(privacy.headers.get("cache-control") ?? "", /public/);

  const notFound = await worker.fetch(new Request("https://telemetry.example/nope"), env, ctx);
  assert.equal(notFound.status, 404);
  assert.equal(notFound.headers.get("x-content-type-options"), "nosniff");

  const dashboard = await worker.fetch(
    new Request("https://telemetry.example/dashboard", {
      headers: { authorization: "Bearer dash-secret" },
    }),
    env,
    ctx,
  );
  assert.equal(dashboard.status, 200);
  assert.equal(dashboard.headers.get("x-content-type-options"), "nosniff");
  assert.equal(dashboard.headers.get("cache-control"), "private, no-store");

  const feedbacks = await worker.fetch(
    new Request("https://telemetry.example/api/feedbacks", {
      headers: { authorization: "Bearer dash-secret" },
    }),
    env,
    ctx,
  );
  assert.equal(feedbacks.status, 200);
  assert.equal(feedbacks.headers.get("x-content-type-options"), "nosniff");
  assert.equal(feedbacks.headers.get("cache-control"), "private, no-store");

  // 未授权响应同样加 nosniff 与 no-store（不泄露缓存）
  const unauthorized = await worker.fetch(
    new Request("https://telemetry.example/api/feedbacks"),
    env,
    ctx,
  );
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get("x-content-type-options"), "nosniff");
  assert.equal(unauthorized.headers.get("cache-control"), "private, no-store");

  // 既有 CSV 导出响应头保持
  const csv = await worker.fetch(
    new Request("https://telemetry.example/api/export/feedbacks", {
      headers: { authorization: "Bearer dash-secret" },
    }),
    env,
    ctx,
  );
  assert.equal(csv.status, 200);
  assert.equal(csv.headers.get("x-content-type-options"), "nosniff");
  assert.match(csv.headers.get("cache-control") ?? "", /private, no-store/);
  mem.close();
});
