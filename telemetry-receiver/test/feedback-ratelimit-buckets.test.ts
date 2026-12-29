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

let feedbackSeq = 0;
function feedbackBody(over: Record<string, unknown> = {}) {
  feedbackSeq += 1;
  return {
    website: "robot-backup-checker",
    feedback_id: `rl-fb-${feedbackSeq}`,
    device_id: "22222222-2222-4222-8222-222222222222",
    kind: "bug",
    title: "限流桶测试",
    description: "限流桶测试正文",
    app_version: "6.39.0",
    os_info: "Windows 11",
    page: "反馈",
    last_error: "",
    screenshots: [],
    ...over,
  };
}

function post(env: Env, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return worker.fetch(
    new Request("https://telemetry.example/api/feedback", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
    env,
    ctx,
  );
}

function feedbackCount(mem: D1Memory): number {
  return Number(
    (mem.db.prepare("SELECT COUNT(*) AS c FROM feedbacks").get() as { c: number }).c,
  );
}

function feedbackGateCount(mem: D1Memory): number {
  const day = new Date().toISOString().slice(0, 10);
  const row = mem.db
    .prepare("SELECT req_count FROM gate WHERE day = ?1")
    .get(`feedback:${day}`) as { req_count: number } | undefined;
  return Number(row?.req_count ?? 0);
}

test("C14.5 轮换不同非法 device_id 仍受同一来源 IP 桶限流（429 no-device，不绕过）", async () => {
  const mem = new D1Memory(schema);
  const env = makeEnv(mem as unknown as D1Database, {
    FEEDBACK_NO_DEVICE_LIMIT_PER_HOUR: "2",
    FEEDBACK_DEVICE_LIMIT_PER_HOUR: "1000",
  });
  const headers = { "cf-connecting-ip": "198.51.100.41" };

  const r1 = await post(env, feedbackBody({ device_id: "not-a-uuid-1" }), headers);
  const r2 = await post(env, feedbackBody({ device_id: "随便填的设备标识-2" }), headers);
  const r3 = await post(env, feedbackBody({ device_id: "x".repeat(64) }), headers);
  assert.equal(r1.status, 201);
  assert.equal(r2.status, 201);
  assert.equal(r3.status, 429);
  const json = await r3.json() as Record<string, unknown>;
  assert.equal(json.ok, false);
  assert.equal(json.error, "rate_limited");
  assert.equal(json.scope, "no-device");
  assert.ok(Number(json.retry_after) > 0);
  assert.equal(feedbackCount(mem), 2, "第三次应被限流，不入库");
  assert.equal(feedbackGateCount(mem), 2, "被限流的请求应释放日闸门占额");
  mem.close();
});

test("C14.5 合法 UUID device_id 保持既有 per-device 限额/响应；大小写归一同一桶；不强制 IP", async () => {
  const mem = new D1Memory(schema);
  const env = makeEnv(mem as unknown as D1Database, {
    FEEDBACK_DEVICE_LIMIT_PER_HOUR: "2",
    FEEDBACK_NO_DEVICE_LIMIT_PER_HOUR: "1",
  });
  const headers = { "cf-connecting-ip": "198.51.100.42" };
  const devA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa001";

  const a1 = await post(env, feedbackBody({ device_id: devA }), headers);
  const a2 = await post(env, feedbackBody({ device_id: devA }), headers);
  const a3 = await post(env, feedbackBody({ device_id: devA }), headers);
  assert.equal(a1.status, 201);
  assert.equal(a2.status, 201);
  assert.equal(a3.status, 429);
  const limited = await a3.json() as Record<string, unknown>;
  assert.equal(limited.ok, false);
  assert.equal(limited.error, "rate_limited");
  assert.equal(limited.message, "该设备提交反馈过于频繁，请稍后再试。");
  assert.ok(Number(limited.retry_after) > 0);
  assert.equal("scope" in limited, false, "合法设备 429 响应结构保持既有（不新增 scope）");

  // 同一 IP 的另一个合法设备不受 A 的 per-device 桶影响
  const devB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbb002";
  const b1 = await post(env, feedbackBody({ device_id: devB }), headers);
  assert.equal(b1.status, 201);

  // 合法 UUID 即使缺 cf-connecting-ip 也仍走 per-device 桶，行为不回归
  const devC = "cccccccc-cccc-4ccc-8ccc-cccccccccc03";
  const c1 = await post(env, feedbackBody({ device_id: devC }));
  const c2 = await post(env, feedbackBody({ device_id: devC }));
  assert.equal(c1.status, 201);
  assert.equal(c2.status, 201);

  // UUID 大小写不敏感：同一设备只换大小写不能绕过桶
  const envOne = makeEnv(mem as unknown as D1Database, {
    FEEDBACK_DEVICE_LIMIT_PER_HOUR: "1",
    FEEDBACK_NO_DEVICE_LIMIT_PER_HOUR: "1000",
  });
  const devD = "dddddddd-dddd-4ddd-8ddd-dddddddddd04";
  const lower = await post(envOne, feedbackBody({ device_id: devD }));
  const upper = await post(envOne, feedbackBody({ device_id: devD.toUpperCase() }));
  assert.equal(lower.status, 201);
  assert.equal(upper.status, 429, "大小写不同的同一 UUID 应共享同一 per-device 桶");
  mem.close();
});

test("C14.5 非法/缺失 device_id 且缺 cf-connecting-ip 时直接拒绝（不落 unknown 共享桶、不占日名额）", async () => {
  const mem = new D1Memory(schema);
  const env = makeEnv(mem as unknown as D1Database, {
    FEEDBACK_DEVICE_LIMIT_PER_HOUR: "1000",
    FEEDBACK_NO_DEVICE_LIMIT_PER_HOUR: "1000",
  });

  for (const deviceId of ["", "not-a-uuid", "=2+2"]) {
    const res = await post(env, feedbackBody({ device_id: deviceId }));
    assert.equal(res.status, 400, `device_id=${JSON.stringify(deviceId)} 且缺 IP 应被拒绝（不 2xx）`);
    const json = await res.json() as Record<string, unknown>;
    assert.equal(json.ok, false);
    assert.equal(json.error, "missing_rate_limit_key");
  }
  assert.equal(feedbackCount(mem), 0, "被拒绝的请求不得入库");
  assert.equal(feedbackGateCount(mem), 0, "被拒绝的请求必须释放日闸门占额");
  mem.close();
});
