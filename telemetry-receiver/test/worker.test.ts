import test from "node:test";
import assert from "node:assert/strict";
import worker, { type Env } from "../src/index.ts";

interface BoundStatement {
  sql: string;
  values: unknown[];
}

class FakeStatement {
  values: unknown[] = [];
  constructor(readonly sql: string, readonly db: FakeD1) {}
  bind(...values: unknown[]) {
    this.values = values;
    return this;
  }
  async first<T>() {
    if (this.sql.includes("max_version FROM device_version")) return null as T;
    if (this.sql.includes("FROM gate WHERE day")) return null as T;
    return null as T;
  }
  async run() {
    this.db.runs.push({ sql: this.sql, values: this.values });
    return { success: true, meta: { changes: 1 } };
  }
  async all<T>() {
    this.db.queries.push({ sql: this.sql, values: this.values });
    const match = this.db.dashboardRows.find((entry) => this.sql.includes(entry.sqlPart));
    const results = match?.rows ?? [];
    return { results: results as T[] };
  }
}

class FakeD1 {
  runs: BoundStatement[] = [];
  queries: BoundStatement[] = [];
  batches: BoundStatement[][] = [];
  dashboardRows: Array<{ sqlPart: string; rows: unknown[] }> = [];
  prepare(sql: string) { return new FakeStatement(sql, this); }
  async batch(statements: FakeStatement[]) {
    this.batches.push(statements.map((s) => ({ sql: s.sql, values: s.values })));
    return statements.map(() => ({ success: true }));
  }
}

function makeEnv(db: FakeD1): Env {
  return {
    DB: db as unknown as D1Database,
    WEBSITE_ID: "site-1",
    GATE_REQ_DAY: "100000",
    GATE_EVT_DAY: "100000",
    GATE_RETENTION_BACKLOG_ROWS: "1000",
    RETENTION_DAYS: "90",
    DASHBOARD_TOKEN: "dash-secret",
    INGEST_KEY: "ingest-secret",
    RATE_LIMIT_PER_MIN: "1000",
    DEVICE_LIMIT_PER_HOUR: "1000",
    VERSION_DIMENSION_MODE: "by_device_max",
  };
}

const ctx = { waitUntil() {} } as unknown as ExecutionContext;
const DEVICE_ID = "12345678-1234-4123-8123-123456789abc";

function eventEnvelope(name: string, data: Record<string, unknown> = {}) {
  return {
    type: "event",
    payload: {
      website: "site-1",
      hostname: "app",
      name,
      id: DEVICE_ID,
      event_id: `${name}-event-1`,
      timestamp: Math.floor(Date.now() / 1000),
      data: { version: "6.35.5", os: "windows", tag: "", ...data },
    },
  };
}

async function send(db: FakeD1, envelope: unknown) {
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

function eventInsert(db: FakeD1): BoundStatement {
  const statement = db.batches.flat().find((s) => s.sql.includes("INSERT OR IGNORE INTO events"));
  assert.ok(statement, "应执行 events INSERT");
  return statement;
}

test("user_login 带中文姓名和邮箱时返回 200 并独立落库", async () => {
  const db = new FakeD1();
  const response = await send(db, eventEnvelope("user_login", {
    user_name: "张伟",
    user_email: "zhangwei@example.com",
  }));
  assert.equal(response.status, 200);
  const insert = eventInsert(db);
  assert.match(insert.sql, /user_name, user_email/);
  assert.equal(insert.values.at(-2), "张伟");
  assert.equal(insert.values.at(-1), "zhangwei@example.com");
});

test("未登录的既有生命周期事件仍返回 200，身份落为空串", async () => {
  const db = new FakeD1();
  const response = await send(db, eventEnvelope("app_opened"));
  assert.equal(response.status, 200);
  const insert = eventInsert(db);
  assert.equal(insert.values.at(-2), "");
  assert.equal(insert.values.at(-1), "");
});

test("既有使用事件可携带登录身份", async () => {
  const db = new FakeD1();
  const response = await send(db, eventEnvelope("feature_single", { user_name: "张伟" }));
  assert.equal(response.status, 200);
  const insert = eventInsert(db);
  assert.equal(insert.values.at(-2), "张伟");
  assert.equal(insert.values.at(-1), "");
});

test("user_login 缺身份、非法类型或超长身份返回 400", async () => {
  for (const data of [
    {},
    { user_name: 123 },
    { user_name: "张".repeat(25) },
    { user_email: ["x"] },
  ]) {
    const response = await send(new FakeD1(), eventEnvelope("user_login", data));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "bad_user_identity" });
  }
});

test("未列入白名单的事件仍返回 400 bad_name", async () => {
  const response = await send(new FakeD1(), eventEnvelope("unknown_event"));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "bad_name" });
});

test("看板输出 user_login、姓名和邮箱维度，并转义身份 HTML", async () => {
  const db = new FakeD1();
  db.dashboardRows = [
    { sqlPart: "SELECT 'user_login' AS metric", rows: [{ metric: "user_login", dim: "", value: 1 }] },
    { sqlPart: "SELECT 'user_name' AS metric", rows: [{ metric: "user_name", dim: "<张伟>", value: 1 }] },
    { sqlPart: "SELECT 'user_email' AS metric", rows: [{ metric: "user_email", dim: "z@example.com", value: 1 }] },
  ];
  const response = await worker.fetch(
    new Request("https://telemetry.example/dashboard", { headers: { authorization: "Bearer dash-secret" } }),
    makeEnv(db),
    ctx,
  );
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /user_login/);
  assert.match(html, /&lt;张伟&gt;/);
  assert.match(html, /z@example\.com/);
  assert.doesNotMatch(html, /<张伟>/);
});
