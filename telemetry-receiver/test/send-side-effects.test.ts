import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { type Env } from "../src/index.ts";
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
    RATE_LIMIT_PER_MIN: "100000",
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

let deviceSeq = 0;
function nextDeviceId(): string {
  deviceSeq += 1;
  return `a0000000-0000-4000-8000-${deviceSeq.toString(16).padStart(12, "0")}`;
}

function eventEnvelope(
  deviceId: string,
  over: {
    name?: string;
    tag?: string;
    version?: string;
    eventId?: string;
    timestamp?: number;
    data?: Record<string, unknown>;
  } = {},
) {
  const name = over.name ?? "feature_single";
  const tag = over.tag ?? "";
  return {
    type: "event",
    payload: {
      website: "robot-backup-checker",
      hostname: "app",
      name,
      id: deviceId,
      event_id: over.eventId ?? `${deviceId}-${name}-${tag}-${over.version ?? "6.1.0"}`,
      timestamp: over.timestamp ?? Math.floor(Date.now() / 1000),
      data: {
        version: over.version ?? "6.1.0",
        os: "windows",
        tag,
        ...over.data,
      },
    },
  };
}

async function send(
  db: D1Memory,
  envelope: unknown,
  envOver: Partial<Env> = {},
) {
  return worker.fetch(
    new Request("https://telemetry.example/api/send", {
      method: "POST",
      headers: { "content-type": "application/json", "x-ingest-key": "ingest-secret" },
      body: JSON.stringify(envelope),
    }),
    makeEnv(db, envOver),
    ctx,
  );
}

function countRows(db: D1Memory, table: string): number {
  return Number(
    (db.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c,
  );
}

function deviceVersionRows(db: D1Memory): Array<{ device_id: string; max_version: string }> {
  const rows = db.db
    .prepare("SELECT device_id, max_version FROM device_version ORDER BY device_id")
    .all() as Array<{ device_id: string; max_version: string }>;
  return rows.map((r) => ({ device_id: r.device_id, max_version: r.max_version }));
}

function eventRows(db: D1Memory): Array<{
  event_id: string;
  device_id: string;
  app_version: string;
  stale_exe: number;
  version_below_max: number;
}> {
  const rows = db.db
    .prepare(
      "SELECT event_id, device_id, app_version, stale_exe, version_below_max FROM events ORDER BY id",
    )
    .all() as Array<{
      event_id: string;
      device_id: string;
      app_version: string;
      stale_exe: number;
      version_below_max: number;
    }>;
  return rows.map((r) => ({
    event_id: r.event_id,
    device_id: r.device_id,
    app_version: r.app_version,
    stale_exe: r.stale_exe,
    version_below_max: r.version_below_max,
  }));
}

function todayUtc(): string {
  return new Date(Date.now()).toISOString().slice(0, 10);
}

function seedGate(
  db: D1Memory,
  row: { req_count?: number; evt_count?: number; dropped?: number; paused?: number },
): void {
  db.db
    .prepare(
      `INSERT INTO gate (day, req_count, evt_count, dropped, paused) VALUES (?1,?2,?3,?4,?5)
       ON CONFLICT(day) DO UPDATE SET
         req_count=excluded.req_count, evt_count=excluded.evt_count,
         dropped=excluded.dropped, paused=excluded.paused`,
    )
    .run(
      todayUtc(),
      row.req_count ?? 0,
      row.evt_count ?? 0,
      row.dropped ?? 0,
      row.paused ?? 0,
    );
}

// ── 旧码复现红：非法 tag / 闸门丢弃仍写 device_version ──────────────────

test("非法 tag（格式错误）返回 400 bad_tag 且零 D1 写（不写入 device_version/events）", async () => {
  const db = new D1Memory(schema);
  const deviceId = nextDeviceId();
  const res = await send(
    db,
    eventEnvelope(deviceId, { name: "feature_single", tag: "bad tag!" }),
  );
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "bad_tag" });
  assert.equal(countRows(db, "device_version"), 0, "非法 tag 不应写 device_version");
  assert.equal(countRows(db, "events"), 0, "非法 tag 不应写 events");
  assert.equal(countRows(db, "gate"), 0, "非法 tag 不应写 gate");
  db.close();
});

test("tag 枚举不符返回 400 bad_tag_value 且零 D1 写", async () => {
  const db = new D1Memory(schema);
  const deviceId = nextDeviceId();
  const res = await send(
    db,
    eventEnvelope(deviceId, { name: "perf_batch", tag: "week" }),
  );
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "bad_tag_value" });
  assert.equal(countRows(db, "device_version"), 0, "非法枚举 tag 不应写 device_version");
  assert.equal(countRows(db, "events"), 0);
  assert.equal(countRows(db, "gate"), 0);
  db.close();
});

test("日闸门已满返回 204 且不新增 device_version/events", async () => {
  const db = new D1Memory(schema);
  seedGate(db, { req_count: 1, evt_count: 0, dropped: 0, paused: 0 });
  const deviceId = nextDeviceId();
  const res = await send(
    db,
    eventEnvelope(deviceId, { version: "6.1.0" }),
    { GATE_REQ_DAY: "1", GATE_EVT_DAY: "100" },
  );
  assert.equal(res.status, 204);
  assert.equal(countRows(db, "device_version"), 0, "204 丢弃不应写 device_version");
  assert.equal(countRows(db, "events"), 0, "204 丢弃不应写 events");
  db.close();
});

test("paused=1 返回 204 且不新增 device_version/events", async () => {
  const db = new D1Memory(schema);
  seedGate(db, { req_count: 0, evt_count: 0, dropped: 0, paused: 1 });
  const deviceId = nextDeviceId();
  const res = await send(db, eventEnvelope(deviceId, { version: "6.1.0" }));
  assert.equal(res.status, 204);
  assert.equal(countRows(db, "device_version"), 0, "paused 丢弃不应写 device_version");
  assert.equal(countRows(db, "events"), 0);
  db.close();
});

test("paused/overBudget 不更新已有设备的 device_version max_version", async () => {
  const db = new D1Memory(schema);
  const deviceId = nextDeviceId();
  const ok = await send(
    db,
    eventEnvelope(deviceId, { version: "6.1.0", eventId: `${deviceId}-ok` }),
  );
  assert.equal(ok.status, 200);
  assert.deepEqual(deviceVersionRows(db), [{ device_id: deviceId, max_version: "6.1.0" }]);

  seedGate(db, { req_count: 0, evt_count: 0, dropped: 0, paused: 1 });
  const paused = await send(
    db,
    eventEnvelope(deviceId, { version: "6.9.0", eventId: `${deviceId}-paused` }),
  );
  assert.equal(paused.status, 204);
  assert.deepEqual(deviceVersionRows(db), [{ device_id: deviceId, max_version: "6.1.0" }]);
  assert.equal(countRows(db, "events"), 1, "paused 请求不应写入事件");
  db.close();
});

test("单设备限流 429 不更新 device_version（已有设备高版本事件被拒）", async () => {
  const db = new D1Memory(schema);
  const deviceId = nextDeviceId();
  const envOver = { DEVICE_LIMIT_PER_HOUR: "1" };
  const first = await send(
    db,
    eventEnvelope(deviceId, { version: "6.1.0", eventId: `${deviceId}-first` }),
    envOver,
  );
  assert.equal(first.status, 200);
  assert.deepEqual(deviceVersionRows(db), [{ device_id: deviceId, max_version: "6.1.0" }]);

  const limited = await send(
    db,
    eventEnvelope(deviceId, { version: "6.9.0", eventId: `${deviceId}-limited` }),
    envOver,
  );
  assert.equal(limited.status, 429);
  const body = await limited.json() as Record<string, unknown>;
  assert.equal(body.scope, "per-device");
  assert.deepEqual(
    deviceVersionRows(db),
    [{ device_id: deviceId, max_version: "6.1.0" }],
    "429 不应把 device_version.max_version 改成被拒事件的高版本",
  );
  assert.equal(countRows(db, "events"), 1, "429 不应写入 events");
  db.close();
});

test("单设备限流 429（新设备经 204 消耗令牌后）：device_version 始终为 0 行", async () => {
  const db = new D1Memory(schema);
  seedGate(db, { req_count: 1, evt_count: 0, dropped: 0, paused: 0 });
  const deviceId = nextDeviceId();
  const envOver = { GATE_REQ_DAY: "1", GATE_EVT_DAY: "100", DEVICE_LIMIT_PER_HOUR: "1" };
  const first = await send(
    db,
    eventEnvelope(deviceId, { version: "6.1.0", eventId: `${deviceId}-first` }),
    envOver,
  );
  assert.equal(first.status, 204);
  const second = await send(
    db,
    eventEnvelope(deviceId, { version: "6.2.0", eventId: `${deviceId}-second` }),
    envOver,
  );
  assert.equal(second.status, 429);
  assert.equal(countRows(db, "device_version"), 0, "204 与 429 均不应写 device_version");
  assert.equal(countRows(db, "events"), 0);
  db.close();
});

// ── 正向：合法首见/升级/降级仍正确写 device_version 与 version_below_max ──

test("合法首见/升级/降级：device_version 跟踪最高版本，version_below_max 语义保持", async () => {
  const db = new D1Memory(schema);
  const deviceId = nextDeviceId();

  const first = await send(
    db,
    eventEnvelope(deviceId, { version: "6.1.0", eventId: `${deviceId}-e1` }),
  );
  assert.equal(first.status, 200);
  assert.deepEqual(deviceVersionRows(db), [{ device_id: deviceId, max_version: "6.1.0" }]);

  const upgrade = await send(
    db,
    eventEnvelope(deviceId, { version: "6.2.0", eventId: `${deviceId}-e2` }),
  );
  assert.equal(upgrade.status, 200);
  assert.deepEqual(deviceVersionRows(db), [{ device_id: deviceId, max_version: "6.2.0" }]);

  const lower = await send(
    db,
    eventEnvelope(deviceId, { version: "6.1.5", eventId: `${deviceId}-e3` }),
  );
  assert.equal(lower.status, 200);
  assert.deepEqual(deviceVersionRows(db), [{ device_id: deviceId, max_version: "6.2.0" }]);

  const rows = eventRows(db);
  assert.equal(rows.length, 3);
  assert.deepEqual(
    rows.map((r) => [r.app_version, r.version_below_max]),
    [
      ["6.1.0", 0],
      ["6.2.0", 0],
      ["6.1.5", 1],
    ],
  );
  assert.deepEqual(rows.map((r) => r.device_id), [deviceId, deviceId, deviceId]);
  db.close();
});

// ── 并发风暴：不产生写放大（无效请求零 device_version 行） ──────────────

test("并发非法 tag 风暴：全部 400 且 device_version 零行", async () => {
  const db = new D1Memory(schema, { interleave: true });
  const devices = Array.from({ length: 20 }, () => nextDeviceId());
  const responses = await Promise.all(
    devices.map((id) =>
      send(db, eventEnvelope(id, { tag: "包含 空格", version: "6.1.0" })),
    ),
  );
  assert.deepEqual(responses.map((r) => r.status), devices.map(() => 400));
  assert.equal(countRows(db, "device_version"), 0);
  assert.equal(countRows(db, "events"), 0);
  db.close();
});

test("并发 overBudget 风暴：全部 204 且 device_version 零行、events 零行", async () => {
  const db = new D1Memory(schema, { interleave: true });
  seedGate(db, { req_count: 1, evt_count: 0, dropped: 0, paused: 0 });
  const devices = Array.from({ length: 20 }, () => nextDeviceId());
  const envOver = { GATE_REQ_DAY: "1", GATE_EVT_DAY: "100" };
  const responses = await Promise.all(
    devices.map((id) =>
      send(db, eventEnvelope(id, { version: "6.1.0" }), envOver),
    ),
  );
  assert.deepEqual(responses.map((r) => r.status), devices.map(() => 204));
  assert.equal(countRows(db, "device_version"), 0);
  assert.equal(countRows(db, "events"), 0);
  db.close();
});
