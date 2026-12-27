import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { type Env } from "../src/index.ts";
import { D1Memory } from "./d1-adapter.ts";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const ctx = { waitUntil() {} } as unknown as ExecutionContext;
const TOKEN = "dash-secret-query-test";
// 用明显不可能是真实口令的标记串，验证日志/响应头/正文绝不回显它
const WRONG_TOKEN = "wrong-token-should-never-leak";

function makeEnv(db: D1Memory): Env {
  return {
    DB: db as unknown as D1Database,
    WEBSITE_ID: "robot-backup-checker",
    GATE_REQ_DAY: "100000",
    GATE_EVT_DAY: "100000",
    GATE_RETENTION_BACKLOG_ROWS: "1000",
    RETENTION_DAYS: "90",
    DASHBOARD_TOKEN: TOKEN,
    INGEST_KEY: "ingest-secret",
    RATE_LIMIT_PER_MIN: "1000",
    DEVICE_LIMIT_PER_HOUR: "1000",
    VERSION_DIMENSION_MODE: "raw",
    FEEDBACK_RATE_LIMIT_PER_MIN: "1000",
    FEEDBACK_DEVICE_LIMIT_PER_HOUR: "1000",
    FEEDBACK_NO_DEVICE_LIMIT_PER_HOUR: "1000",
    FEEDBACK_GATE_PER_DAY: "1000",
    FEEDBACK_RETENTION_DAYS: "90",
  };
}

async function captureWarns<T>(fn: () => Promise<T>): Promise<{ result: T; warns: string[] }> {
  const original = console.warn;
  const warns: string[] = [];
  console.warn = (...args: unknown[]) => {
    warns.push(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
  };
  try {
    const result = await fn();
    return { result, warns };
  } finally {
    console.warn = original;
  }
}

async function withFixedNow<T>(now: number, fn: () => Promise<T>): Promise<T> {
  const original = Date.now;
  Date.now = () => now;
  try {
    return await fn();
  } finally {
    Date.now = original;
  }
}

function request(db: D1Memory, path: string, headers: Record<string, string> = {}) {
  return worker.fetch(new Request(`https://telemetry.example${path}`, { headers }), makeEnv(db), ctx);
}

function assertDeprecatedHeaders(res: Response) {
  const warning = res.headers.get("warning");
  assert.ok(warning, "?token= 成功响应必须带 Warning 头");
  assert.match(warning, /^299\b/, "Warning 头必须是 299 弃用告警");
  assert.equal(res.headers.get("deprecation"), "true", "?token= 成功响应必须带 Deprecation: true");
}

test("Bearer 成功路径不带 Warning/Deprecation，也不触发 query 弃用告警", async () => {
  const db = new D1Memory(schema);
  const now = Date.now() + 1_000_000;
  const { result, warns } = await withFixedNow(now, () =>
    captureWarns(async () => {
      const dash = await request(db, "/dashboard", { authorization: `Bearer ${TOKEN}` });
      assert.equal(dash.status, 200);
      const api = await request(db, "/api/feedbacks", { authorization: `Bearer ${TOKEN}` });
      assert.equal(api.status, 200);
      return { dash, api };
    }),
  );
  for (const res of [result.dash, result.api]) {
    assert.equal(res.headers.get("warning"), null);
    assert.equal(res.headers.get("deprecation"), null);
  }
  assert.equal(warns.length, 0);
  db.close();
});

test("?token= 成功访问看板：响应正常 + Warning 299 + Deprecation: true + 限频告警且不含口令", async () => {
  const db = new D1Memory(schema);
  const now = Date.now() + 2_000_000;
  const { result: res, warns } = await withFixedNow(now, () =>
    captureWarns(() => request(db, `/dashboard?token=${TOKEN}`)),
  );
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /用户身份与使用明细/);
  assert.ok(!html.includes(TOKEN), "响应正文不得包含口令");
  assertDeprecatedHeaders(res);
  const allHeaders = [...res.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n");
  assert.ok(!allHeaders.includes(TOKEN), "响应头不得包含口令");
  assert.equal(warns.length, 1, "首次 query 成功应打一条弃用告警");
  assert.ok(!warns[0].includes(TOKEN), "告警日志不得包含口令明文");
  assert.match(warns[0], /query/i);
  db.close();
});

test("?token= 成功访问管理 API：同样带弃用响应头且响应正常", async () => {
  const db = new D1Memory(schema);
  const now = Date.now() + 3_000_000;
  const { result: res, warns } = await withFixedNow(now, () =>
    captureWarns(() => request(db, `/api/feedbacks?token=${TOKEN}`)),
  );
  assert.equal(res.status, 200);
  const body = await res.json() as Record<string, unknown>;
  assert.equal(body.ok, true);
  assert.ok(Array.isArray(body.items));
  assertDeprecatedHeaders(res);
  assert.equal(warns.length, 1);
  assert.ok(!warns[0].includes(TOKEN));
  db.close();
});

test("?token= 成功告警按时间窗口限频：连续多次只打 1 条，窗口过后再打", async () => {
  const db = new D1Memory(schema);
  const base = Date.now() + 4_000_000;
  const warns: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warns.push(args.map((a) => String(a)).join(" "));
  };
  try {
    await withFixedNow(base, async () => {
      for (let i = 0; i < 8; i++) {
        const res = await request(db, `/api/feedbacks?token=${TOKEN}`);
        assert.equal(res.status, 200);
        assertDeprecatedHeaders(res);
      }
    });
    assert.equal(warns.length, 1, "同一时间窗口内 8 次请求只应打 1 条告警");
    for (const line of warns) assert.ok(!line.includes(TOKEN));
    await withFixedNow(base + 61_000, async () => {
      const res = await request(db, `/api/feedbacks?token=${TOKEN}`);
      assert.equal(res.status, 200);
      assertDeprecatedHeaders(res);
    });
    assert.equal(warns.length, 2, "窗口结束后再出现 query 成功请求应再次告警");
    for (const line of warns) assert.ok(!line.includes(TOKEN));
  } finally {
    console.warn = original;
  }
  db.close();
});

test("401 / 错误路径行为不变：仍 401，不加弃用头，日志与响应不泄露口令", async () => {
  const db = new D1Memory(schema);
  const now = Date.now() + 5_000_000;
  const { result, warns } = await withFixedNow(now, () =>
    captureWarns(async () => {
      const missingDash = await request(db, "/dashboard");
      const wrongDash = await request(db, `/dashboard?token=${WRONG_TOKEN}`);
      const missingApi = await request(db, "/api/feedbacks");
      const wrongApi = await request(db, `/api/feedbacks?token=${WRONG_TOKEN}`);
      return { missingDash, wrongDash, missingApi, wrongApi };
    }),
  );
  assert.equal(result.missingDash.status, 401);
  assert.match(await result.missingDash.text(), /401 · 未授权（缺少口令）/);
  assert.equal(result.wrongDash.status, 401);
  const wrongDashBody = await result.wrongDash.text();
  assert.match(wrongDashBody, /401 · 未授权（口令不正确）/);
  assert.ok(!wrongDashBody.includes(WRONG_TOKEN));

  assert.equal(result.missingApi.status, 401);
  assert.deepEqual(await result.missingApi.json(), {
    ok: false,
    error: "unauthorized",
    message: "缺少或错误的看板口令。请用 `Authorization: Bearer <口令>` 头（兼容 ?token=）。",
  });
  assert.equal(result.wrongApi.status, 401);
  assert.deepEqual(await result.wrongApi.json(), {
    ok: false,
    error: "unauthorized",
    message: "缺少或错误的看板口令。请用 `Authorization: Bearer <口令>` 头（兼容 ?token=）。",
  });

  for (const res of [result.missingDash, result.wrongDash, result.missingApi, result.wrongApi]) {
    assert.equal(res.headers.get("warning"), null, "401 不得带弃用 Warning 头");
    assert.equal(res.headers.get("deprecation"), null, "401 不得带 Deprecation 头");
  }
  for (const line of warns) {
    assert.ok(!line.includes(WRONG_TOKEN), "错误路径日志不得包含口令明文");
  }
  db.close();
});
