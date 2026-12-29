import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { type Env } from "../src/index.ts";
import {
  loadIdentity,
  renderIdentityHtml,
} from "../src/dashboard.ts";
import { D1Memory } from "./d1-adapter.ts";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const ctx = { waitUntil() {} } as unknown as ExecutionContext;
const IDENTITY_WINDOW_DAYS = 90;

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

function addEvent(
  db: D1Memory,
  opts: {
    eventId: string;
    userId: string;
    name: string;
    email: string;
    ts: number;
    deviceId?: string;
    appVersion?: string;
    eventName?: string;
  },
): void {
  db.db.prepare(
    `INSERT INTO events (event_id, device_id, name, app_version, os, ts, recv_ts, user_id, user_name, user_email)
     VALUES (?1,?2,?3,?4,'windows',?5,?5,?6,?7,?8)`,
  ).run(
    opts.eventId,
    opts.deviceId ?? "11111111-1111-4111-8111-111111111111",
    opts.eventName ?? "user_login",
    opts.appVersion ?? "6.37.0",
    opts.ts,
    opts.userId,
    opts.name,
    opts.email,
  );
}

interface RecordedQuery {
  sql: string;
  values: unknown[];
}

function recordingD1(db: D1Memory, queries: RecordedQuery[]): D1Database {
  return {
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      const record: RecordedQuery = { sql, values: [] };
      queries.push(record);
      const originalBind = stmt.bind.bind(stmt);
      stmt.bind = (...values: unknown[]) => {
        record.values = values;
        return originalBind(...values);
      };
      return stmt;
    },
    batch(statements: Parameters<D1Memory["batch"]>[0]) {
      return db.batch(statements);
    },
  } as unknown as D1Database;
}

test("loadIdentity 4 条身份聚合查询都带 90 天时间窗（可走 idx_events_ts），旧事件不计入看板", async () => {
  const db = new D1Memory(schema);
  const now = Math.floor(Date.now() / 1000);
  const oldTs = now - (IDENTITY_WINDOW_DAYS + 5) * 86400;
  addEvent(db, {
    eventId: "e-recent",
    userId: "u_recent",
    name: "近期用户",
    email: "recent@example.com",
    ts: now - 120,
    eventName: "feature_single",
  });
  addEvent(db, {
    eventId: "e-old",
    userId: "u_old",
    name: "超窗旧用户",
    email: "old@example.com",
    ts: oldTs,
    eventName: "feature_single",
  });

  const queries: RecordedQuery[] = [];
  const { users } = await loadIdentity({ DB: recordingD1(db, queries) }, new Map());

  const identityQueries = queries.filter((q) =>
    /FROM\s+events/i.test(q.sql) &&
    /GROUP\s+BY\s+ukey/i.test(q.sql)
  );
  // combos / devices / versions / features 共 4 条身份聚合查询
  assert.equal(identityQueries.length, 4, "loadIdentity 应执行 4 条身份聚合查询");
  const expectedCutoff = now - IDENTITY_WINDOW_DAYS * 86400;
  for (const q of identityQueries) {
    assert.match(q.sql, /\bts\s*>=\s*\?1\b/i, `身份查询缺时间窗：${q.sql}`);
    assert.equal(q.values.length, 1, `身份查询应绑定 1 个时间窗参数：${q.sql}`);
    const bound = Number(q.values[0]);
    assert.ok(
      Math.abs(bound - expectedCutoff) < 30,
      `时间窗应为约 90 天前（期望≈${expectedCutoff}，实际 ${bound}）`,
    );
  }
  const html = renderIdentityHtml(users, []);
  assert.match(html, /近期用户/);
  assert.doesNotMatch(html, /超窗旧用户/, "超过 90 天的身份事件不应进入看板用户一览");
  assert.deepEqual(users.map((u) => u.key), ["u:u_recent"]);
  db.close();
});

test("同一 ukey 多变体：显式取事件数最多的组；事件数相同取最近活跃组", async () => {
  const db = new D1Memory(schema);
  const now = Math.floor(Date.now() / 1000);

  // u_multi：A 组 1 条（按 SQL 分组顺序在前），Z 组 6 条（应被选中）
  addEvent(db, {
    eventId: "m-a-1", userId: "u_multi", name: "A-旧名", email: "a-old@example.com",
    ts: now - 500, appVersion: "6.1.0",
  });
  for (let i = 1; i <= 6; i++) {
    addEvent(db, {
      eventId: `m-z-${i}`, userId: "u_multi", name: "Z-新名", email: "z-new@example.com",
      ts: now - 100 + i, appVersion: "6.39.0",
      eventName: i === 1 ? "feature_single" : "user_login",
    });
  }

  // u_tie：A 组 2 条但更旧；Z 组 2 条但更近 → 应选 Z
  for (let i = 1; i <= 2; i++) {
    addEvent(db, {
      eventId: `t-a-${i}`, userId: "u_tie", name: "A-旧样本", email: "tie-a@example.com",
      ts: now - 800 + i, appVersion: "6.20.0",
    });
    addEvent(db, {
      eventId: `t-b-${i}`, userId: "u_tie", name: "Z-新样本", email: "tie-z@example.com",
      ts: now - 60 + i, appVersion: "6.21.0",
    });
  }

  const { users } = await loadIdentity({ DB: db as unknown as D1Database }, new Map());
  const multi = users.find((u) => u.key === "u:u_multi");
  assert.ok(multi, "应聚合出 u_multi");
  assert.equal(multi.name, "Z-新名");
  assert.equal(multi.email, "z-new@example.com");
  assert.equal(multi.events, 7, "累计事件数应是所有变体组之和");
  assert.equal(multi.firstTs, now - 500, "首次活跃取所有组最小值");
  assert.equal(multi.lastTs, now - 94, "最近活跃取所有组最大值");
  assert.equal(multi.maxVersion, "6.39.0");
  assert.deepEqual(multi.topFeatures, ["feature_single×1"]);

  const tie = users.find((u) => u.key === "u:u_tie");
  assert.ok(tie, "应聚合出 u_tie");
  assert.equal(tie.name, "Z-新样本", "事件数相同应取 last_ts 更近的一组");
  assert.equal(tie.email, "tie-z@example.com");
  assert.equal(tie.events, 4);

  const html = renderIdentityHtml(users, []);
  assert.match(html, /Z-新名/);
  assert.doesNotMatch(html, /A-旧名/);
  assert.match(html, /Z-新样本/);
  db.close();
});

test("反馈列表返回全量 total 与分组 stats；offset=200 可取到第 201 条及以后；看板使用服务端 total 并分页", async () => {
  const db = new D1Memory(schema);
  const base = 1_800_000_000;
  const statuses = ["open", "in_progress", "resolved"];
  const kinds = ["bug", "suggestion", "question"];
  const expectedByStatus: Record<string, number> = { open: 0, in_progress: 0, resolved: 0 };
  const expectedByKind: Record<string, number> = { bug: 0, suggestion: 0, question: 0 };
  const ins = db.db.prepare(
    `INSERT INTO feedbacks (feedback_id, device_id, kind, title, description, status, created_at, updated_at)
     VALUES (?1, 'd-c13', ?2, ?3, 'desc', ?4, ?5, ?5)`,
  );
  for (let i = 1; i <= 205; i++) {
    const status = statuses[i % 3];
    const kind = kinds[i % 3];
    expectedByStatus[status] += 1;
    expectedByKind[kind] += 1;
    ins.run(`fb-${String(i).padStart(3, "0")}`, kind, `标题 ${i}`, status, base + i);
  }
  const dbCount = Number(
    (db.db.prepare("SELECT COUNT(*) AS c FROM feedbacks").get() as { c: number }).c,
  );
  assert.equal(dbCount, 205);

  const env = makeEnv(db as unknown as D1Database);
  const listUrl = (limit: number, offset: number, extra = "") =>
    new Request(`https://telemetry.example/api/feedbacks?limit=${limit}&offset=${offset}${extra}`, {
      headers: { authorization: "Bearer dash-secret" },
    });

  const page1Res = await worker.fetch(listUrl(200, 0), env, ctx);
  assert.equal(page1Res.status, 200);
  const page1 = await page1Res.json() as {
    ok: boolean; total: number; limit: number; offset: number;
    stats: { by_status: Record<string, number>; by_kind: Record<string, number> };
    items: Array<{ feedback_id: string }>;
  };
  assert.equal(page1.ok, true);
  assert.equal(page1.total, 205, "total 必须是全量条数而不是当前页 200 条");
  assert.equal(page1.limit, 200);
  assert.equal(page1.offset, 0);
  assert.equal(page1.items.length, 200);
  assert.equal(page1.items[0].feedback_id, "fb-205", "按 created_at DESC 最新在前");
  assert.deepEqual(page1.stats.by_status, expectedByStatus);
  assert.deepEqual(page1.stats.by_kind, expectedByKind);
  assert.equal(
    Object.values(page1.stats.by_status).reduce((a, b) => a + b, 0),
    dbCount,
    "状态分组计数之和应等于 DB 全量总数",
  );

  const page2Res = await worker.fetch(listUrl(200, 200), env, ctx);
  assert.equal(page2Res.status, 200);
  const page2 = await page2Res.json() as {
    total: number; limit: number; offset: number;
    stats: { by_status: Record<string, number>; by_kind: Record<string, number> };
    items: Array<{ feedback_id: string }>;
  };
  assert.equal(page2.total, 205, "翻页后 total 仍为全量 205");
  assert.equal(page2.offset, 200);
  assert.equal(page2.items.length, 5);
  assert.deepEqual(
    page2.items.map((it) => it.feedback_id),
    ["fb-005", "fb-004", "fb-003", "fb-002", "fb-001"],
    "offset=200 应拿到全量排序中的第 201 条及以后（第 201 条为 fb-005）",
  );
  assert.deepEqual(page2.stats.by_status, expectedByStatus);
  assert.deepEqual(page2.stats.by_kind, expectedByKind);

  // 过滤条件下的 total/stats 也应是全量而非当前页
  const openRes = await worker.fetch(listUrl(50, 0, "&status=open"), env, ctx);
  assert.equal(openRes.status, 200);
  const openJson = await openRes.json() as {
    total: number; stats: { by_status: Record<string, number> };
    items: Array<{ feedback_id: string }>;
  };
  assert.equal(openJson.total, expectedByStatus.open);
  assert.equal(openJson.items.length, Math.min(50, expectedByStatus.open));
  assert.equal(openJson.stats.by_status.open, expectedByStatus.open);

  // 看板 UI：统计卡用服务端 total/stats、请求带 offset、有上下页按钮
  const dashRes = await worker.fetch(
    new Request("https://telemetry.example/dashboard", {
      headers: { authorization: "Bearer dash-secret" },
    }),
    env,
    ctx,
  );
  assert.equal(dashRes.status, 200);
  const html = await dashRes.text();
  assert.match(html, /id="fbStats"/);
  assert.match(html, /id="fbPrev"/);
  assert.match(html, /id="fbNext"/);
  assert.match(html, /"\/api\/feedbacks\?limit="\s*\+\s*FB_PAGE_SIZE\s*\+\s*"&offset="\s*\+\s*fbOffset/);
  assert.match(html, /stats\.by_status/);
  assert.match(html, /stats\.by_kind/);
  assert.match(html, /\["总数",\s*Number\(data\.total \|\| 0\)\]/);
  assert.doesNotMatch(html, /\["总数",\s*items\.length\]/, "总数卡不能再按当前页 items.length 统计");
  assert.doesNotMatch(html, /renderStats\(data\.items\)/, "统计卡应使用服务端 total/stats");
  db.close();
});

test("C14.7 README /healthz 字段表补齐实现字段，并写明 auth_enabled 只看哪些 env", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const start = readme.indexOf("## `/healthz` 字段");
  assert.ok(start >= 0, "README 应有 /healthz 字段表章节");
  const end = readme.indexOf("\n### ", start);
  const section = readme.slice(start, end > 0 ? end : undefined);
  for (const field of [
    "ok",
    "day",
    "req_count",
    "evt_count",
    "dropped",
    "paused",
    "over_budget",
    "pending_dropped",
    "req_limit",
    "evt_limit",
    "retention_days",
    "rate_limit_per_min",
    "rate_limit_scope",
    "backlog_limit_rows",
    "backlog_limit_source",
    "backlog_rows",
    "store_mb",
    "store_mb_source",
    "health_cache_updated_at",
    "health_cache_stale",
    "feedback_enabled",
    "feedback_today",
    "feedback_total",
    "feedback_open",
    "feedback_gate_count",
    "feedback_gate_limit",
    "feedback_gate_paused",
    "feedback_retention_days",
    "feedback_cleanup_delete_enabled",
    "device_version_retention_days",
    "device_version_cleanup_candidates",
    "device_version_oldest_updated_at",
    "device_version_cleanup_delete_enabled",
    "identity_retention_days",
    "identity_fields",
    "auth_enabled",
    "lease_pubkey",
    "device_limit_per_hour",
    "device_limit_scope",
    "version_dimension_mode",
    "effective_req",
    "effective_evt",
  ]) {
    assert.ok(
      section.includes(`\`${field}\``),
      `README /healthz 字段表缺实现字段 ${field}`,
    );
  }
  const authLine = section.split("\n").find((line) => line.includes("`auth_enabled`"));
  assert.ok(authLine, "README 应有 auth_enabled 字段说明");
  assert.match(authLine, /OTP_HMAC_SECRET/);
  assert.match(authLine, /LEASE_SIGNING_KEY/);
  assert.match(authLine, /不反映 `RESEND_API_KEY`/, "应明确 auth_enabled 不反映发信配置缺失");
});
