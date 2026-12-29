import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { type Env } from "../src/index.ts";
import { cleanupFeedback, resolveFeedbackRetentionDelete } from "../src/feedback.ts";
import { D1Memory } from "./d1-adapter.ts";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");

const ctx = { waitUntil() {} } as unknown as ExecutionContext;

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

// 1×1 PNG（base64）——够用来验「截图真的能取回来」
const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";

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

function feedbackBody(over: Record<string, unknown> = {}) {
  return {
    website: "robot-backup-checker",
    feedback_id: "11111111-1111-4111-8111-111111111111",
    device_id: "22222222-2222-4222-8222-222222222222",
    kind: "bug",
    title: "批量转换时崩溃",
    description: "选 200 个 TP 时闪退，重试也一样。",
    contact: "zhangwei@example.com",
    reporter: "张伟（zhangwei@example.com）",
    user_name: "张伟",
    user_email: "zhangwei@example.com",
    app_version: "6.36.0",
    os_info: "Windows 11 家庭中文版 10.0.26300",
    page: "批量转换",
    last_error: "thread panicked at 'index out of bounds'",
    created_at: "2026-12-25T10:00:00Z",
    screenshots: [{ name: "shot.png", content_type: "image/png", data_base64: PNG_1PX }],
    ...over,
  };
}

async function post(
  db: D1Memory,
  body: unknown,
  headers: Record<string, string> = {},
  envOver: Partial<Env> = {},
) {
  return worker.fetch(
    new Request("https://telemetry.example/api/feedback", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    makeEnv(db, envOver),
    ctx,
  );
}

test("普通用户不带任何 token 就能提交反馈（零配置路径）", async () => {
  const db = new D1Memory(schema);
  const res = await post(db, feedbackBody());
  assert.equal(res.status, 201);
  const json = await res.json() as Record<string, unknown>;
  assert.equal(json.ok, true);
  assert.equal(json.feedback_id, "11111111-1111-4111-8111-111111111111");
  assert.equal(json.status, "created");
  assert.equal(json.screenshot_count, 1);
  assert.equal(typeof json.created_at, "number");

  const row = db.db.prepare("SELECT * FROM feedbacks WHERE feedback_id=?").get("11111111-1111-4111-8111-111111111111") as Record<string, unknown>;
  assert.equal(row.user_name, "张伟");
  assert.equal(row.user_email, "zhangwei@example.com");
  assert.equal(row.kind, "bug");
  assert.equal(row.status, "open");
  assert.equal(row.screenshot_cnt, 1);

  const shots = db.db.prepare("SELECT * FROM feedback_screenshots WHERE feedback_id=?").all("11111111-1111-4111-8111-111111111111");
  assert.equal(shots.length, 1);
  assert.equal((shots[0] as Record<string, unknown>).content_type, "image/png");
  db.close();
});

test("带正确的 X-Ingest-Key 同样放行", async () => {
  const db = new D1Memory(schema);
  const res = await post(db, feedbackBody({ feedback_id: "33333333-3333-4333-8333-333333333333" }), {
    "x-ingest-key": "ingest-secret",
  });
  assert.equal(res.status, 201);
  db.close();
});

test("带错的 X-Ingest-Key 返回 401（配置错误要看得见）", async () => {
  const db = new D1Memory(schema);
  const res = await post(db, feedbackBody({ feedback_id: "44444444-4444-4444-8444-444444444444" }), {
    "x-ingest-key": "wrong-key",
  });
  assert.equal(res.status, 401);
  const json = await res.json() as Record<string, unknown>;
  assert.equal(json.ok, false);
  assert.equal(json.error, "unauthorized");
  const count = db.db.prepare("SELECT COUNT(*) AS c FROM feedbacks").get() as { c: number };
  assert.equal(Number(count.c), 0);
  db.close();
});

test("同一 feedback_id 幂等重提：仍是 200 且不重复入库", async () => {
  const db = new D1Memory(schema);
  const first = await post(db, feedbackBody());
  assert.equal(first.status, 201);
  const second = await post(db, feedbackBody());
  assert.equal(second.status, 200);
  const json = await second.json() as Record<string, unknown>;
  assert.equal(json.ok, true);
  assert.equal(json.screenshot_count, 1);
  const count = db.db.prepare("SELECT COUNT(*) AS c FROM feedbacks").get() as { c: number };
  assert.equal(Number(count.c), 1);
  const shots = db.db.prepare("SELECT COUNT(*) AS c FROM feedback_screenshots").get() as { c: number };
  assert.equal(Number(shots.c), 1);
  db.close();
});

test("缺 title / description、非法 kind、超长字段一律 400", async () => {
  const db = new D1Memory(schema);
  const cases = [
    feedbackBody({ title: "" }),
    feedbackBody({ description: "   " }),
    feedbackBody({ kind: "feature" }),
    feedbackBody({ title: "标".repeat(81) }),
    feedbackBody({ description: "描".repeat(4001) }),
    feedbackBody({ user_name: "名".repeat(25) }),
    feedbackBody({ website: "someone-else" }),
  ];
  for (const body of cases) {
    const res = await post(db, body);
    assert.equal(res.status, 400, `应 400：${JSON.stringify(body).slice(0, 80)}`);
    const json = await res.json() as Record<string, unknown>;
    assert.equal(json.ok, false);
  }
  const count = db.db.prepare("SELECT COUNT(*) AS c FROM feedbacks").get() as { c: number };
  assert.equal(Number(count.c), 0);
  db.close();
});

test("超过 4MB 的请求体被拒（400 too_large），不建任何反馈", async () => {
  const db = new D1Memory(schema);
  const huge = "x".repeat(4 * 1024 * 1024 + 1024);
  const res = await post(db, feedbackBody({ description: huge }));
  assert.equal(res.status, 400);
  const json = await res.json() as Record<string, unknown>;
  assert.equal(json.error, "too_large");
  const count = db.db.prepare("SELECT COUNT(*) AS c FROM feedbacks").get() as { c: number };
  assert.equal(Number(count.c), 0);
  db.close();
});

test("单张截图超限：只跳过那一张图，反馈正文 100% 保留", async () => {
  const db = new D1Memory(schema);
  const big = "A".repeat(800_000); // 合法 base64 字符但超单张 750KB 上限
  const res = await post(db, feedbackBody({
    feedback_id: "55555555-5555-4555-8555-555555555555",
    screenshots: [{ name: "huge.png", content_type: "image/png", data_base64: big }],
  }));
  assert.equal(res.status, 201);
  const json = await res.json() as Record<string, unknown>;
  assert.equal(json.screenshot_count, 0);
  const row = db.db.prepare("SELECT * FROM feedbacks WHERE feedback_id=?").get("55555555-5555-4555-8555-555555555555") as Record<string, unknown>;
  assert.equal(row.title, "批量转换时崩溃");
  assert.equal(row.screenshot_cnt, 0);
  assert.match(String(row.screenshot_note), /超过单张/);
  db.close();
});

test("反馈列表 / 状态更新 / 截图读取 / CSV 导出 都要看板口令", async () => {
  const db = new D1Memory(schema);
  await post(db, feedbackBody());

  const noAuth = await worker.fetch(
    new Request("https://telemetry.example/api/feedbacks"),
    makeEnv(db),
    ctx,
  );
  assert.equal(noAuth.status, 401);

  const listRes = await worker.fetch(
    new Request("https://telemetry.example/api/feedbacks?status=open&kind=bug", {
      headers: { authorization: "Bearer dash-secret" },
    }),
    makeEnv(db),
    ctx,
  );
  assert.equal(listRes.status, 200);
  const list = await listRes.json() as { ok: boolean; total: number; items: Array<Record<string, unknown>> };
  assert.equal(list.ok, true);
  assert.equal(list.total, 1);
  assert.equal(list.items[0].title, "批量转换时崩溃");
  assert.equal(list.items[0].user_name, "张伟");
  assert.equal((list.items[0].screenshots as unknown[]).length, 1);

  // 状态更新
  const patchRes = await worker.fetch(
    new Request("https://telemetry.example/api/feedbacks/11111111-1111-4111-8111-111111111111", {
      method: "PATCH",
      headers: { authorization: "Bearer dash-secret", "content-type": "application/json" },
      body: JSON.stringify({ status: "in_progress", admin_note: "已复现" }),
    }),
    makeEnv(db),
    ctx,
  );
  assert.equal(patchRes.status, 200);
  const patched = await patchRes.json() as { ok: boolean; item: Record<string, unknown> };
  assert.equal(patched.item.status, "in_progress");
  assert.equal(patched.item.admin_note, "已复现");

  const badPatch = await worker.fetch(
    new Request("https://telemetry.example/api/feedbacks/11111111-1111-4111-8111-111111111111", {
      method: "PATCH",
      headers: { authorization: "Bearer dash-secret", "content-type": "application/json" },
      body: JSON.stringify({ status: "closed" }),
    }),
    makeEnv(db),
    ctx,
  );
  assert.equal(badPatch.status, 400);

  // 截图二进制
  const shotId = (list.items[0].screenshots as Array<{ sid: number }>)[0].sid;
  const shotRes = await worker.fetch(
    new Request(`https://telemetry.example/api/feedbacks/11111111-1111-4111-8111-111111111111/screenshots/${shotId}`, {
      headers: { authorization: "Bearer dash-secret" },
    }),
    makeEnv(db),
    ctx,
  );
  assert.equal(shotRes.status, 200);
  assert.equal(shotRes.headers.get("content-type"), "image/png");
  assert.match(shotRes.headers.get("cache-control") ?? "", /private/);
  const bytes = new Uint8Array(await shotRes.arrayBuffer());
  assert.equal(bytes.length, Buffer.from(PNG_1PX, "base64").length);
  assert.equal(Buffer.from(bytes).toString("base64"), PNG_1PX);

  // CSV 导出
  const csvRes = await worker.fetch(
    new Request("https://telemetry.example/api/export/feedbacks", {
      headers: { authorization: "Bearer dash-secret" },
    }),
    makeEnv(db),
    ctx,
  );
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers.get("content-type") ?? "", /text\/csv/);
  // ⚠️ 必须看**原始字节**判 BOM：Response.text() 会按规范吃掉前导 BOM，
  //    拿 text() 的第一个字符去判会误判成「没有 BOM」。
  const csvBytes = new Uint8Array(await csvRes.clone().arrayBuffer());
  assert.deepEqual(Array.from(csvBytes.slice(0, 3)), [0xef, 0xbb, 0xbf], "CSV 必须带 UTF-8 BOM（否则 Excel 中文乱码）");
  const csv = await csvRes.text();
  assert.match(csv, /提交人姓名/);
  assert.match(csv, /张伟/);
  db.close();
});

test("看板含用户身份明细与用户反馈页签", async () => {
  const db = new D1Memory(schema);
  db.db.exec(
    `INSERT INTO events (event_id, device_id, name, app_version, os, ts, recv_ts, user_name, user_email)
     VALUES ('e1','33333333-3333-4333-8333-333333333333','user_login','6.36.0','windows',1766685000,1766685000,'张伟','zhangwei@example.com')`,
  );
  await post(db, feedbackBody());
  const res = await worker.fetch(
    new Request("https://telemetry.example/dashboard", {
      headers: { authorization: "Bearer dash-secret" },
    }),
    makeEnv(db),
    ctx,
  );
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /用户身份与使用明细/);
  assert.match(html, /已登录用户一览/);
  assert.match(html, /用户反馈/);
  assert.match(html, /张伟/);
  assert.match(html, /zhangwei@example\.com/);
  assert.match(html, /最近事件明细/);
  // 截图端点不能把口令写进 URL
  assert.doesNotMatch(html, /screenshots\/[^\"]*token/);
  db.close();
});


// ── 反馈通道闸门 / 无设备严桶 / 健康度 / 清理 ──────────────────

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function feedbackGateCount(db: D1Memory): number {
  const row = db.db.prepare("SELECT req_count FROM gate WHERE day=?").get(`feedback:${todayUtc()}`) as
    | { req_count: number }
    | undefined;
  return Number(row?.req_count ?? 0);
}

test("反馈通道独立日闸门：超过 FEEDBACK_GATE_PER_DAY 后 429 daily-gate，且计入 gate 独立行", async () => {
  const db = new D1Memory(schema);
  const envOver = { FEEDBACK_GATE_PER_DAY: "1" };
  const first = await post(db, feedbackBody({
    feedback_id: "gate-1",
    device_id: "22222222-2222-4222-8222-222222222201",
  }), {}, envOver);
  assert.equal(first.status, 201);
  assert.equal(feedbackGateCount(db), 1);

  const second = await post(db, feedbackBody({
    feedback_id: "gate-2",
    device_id: "22222222-2222-4222-8222-222222222202",
  }), {}, envOver);
  assert.equal(second.status, 429);
  const json = await second.json() as Record<string, unknown>;
  assert.equal(json.ok, false);
  assert.equal(json.error, "rate_limited");
  assert.equal(json.scope, "daily-gate");
  assert.ok(Number(json.retry_after) > 0);
  assert.ok(second.headers.get("retry-after"));
  assert.equal(feedbackGateCount(db), 1);

  const count = db.db.prepare("SELECT COUNT(*) AS c FROM feedbacks").get() as { c: number };
  assert.equal(Number(count.c), 1);
  db.close();
});

test("反馈通道 paused 检查：存储闸门 paused=1 时拒收（503 gate_paused）且不写库", async () => {
  const db = new D1Memory(schema);
  db.db.prepare(
    "INSERT INTO gate (day, req_count, evt_count, dropped, paused) VALUES (?,0,0,0,1)",
  ).run(todayUtc());
  const res = await post(db, feedbackBody({ feedback_id: "paused-1" }));
  assert.equal(res.status, 503);
  const json = await res.json() as Record<string, unknown>;
  assert.equal(json.error, "gate_paused");
  const count = db.db.prepare("SELECT COUNT(*) AS c FROM feedbacks").get() as { c: number };
  assert.equal(Number(count.c), 0);
  assert.equal(feedbackGateCount(db), 0);
  db.close();
});

test("反馈总开关 FEEDBACK_ENABLED=false 时拒收（503 feedback_disabled）", async () => {
  const db = new D1Memory(schema);
  const res = await post(db, feedbackBody({ feedback_id: "disabled-1" }), {}, { FEEDBACK_ENABLED: "false" });
  assert.equal(res.status, 503);
  const json = await res.json() as Record<string, unknown>;
  assert.equal(json.error, "feedback_disabled");
  const count = db.db.prepare("SELECT COUNT(*) AS c FROM feedbacks").get() as { c: number };
  assert.equal(Number(count.c), 0);
  db.close();
});

test("缺 device_id 不再跳过限流：按来源 IP 走更严的桶（429 no-device）", async () => {
  const db = new D1Memory(schema);
  const envOver = {
    FEEDBACK_NO_DEVICE_LIMIT_PER_HOUR: "2",
    FEEDBACK_DEVICE_LIMIT_PER_HOUR: "1000",
  };
  const ip = "203.0.113.77";
  const headers = { "cf-connecting-ip": ip };
  const base = { device_id: "" };
  const r1 = await post(db, feedbackBody({ ...base, feedback_id: "nodev-1" }), headers, envOver);
  const r2 = await post(db, feedbackBody({ ...base, feedback_id: "nodev-2" }), headers, envOver);
  const r3 = await post(db, feedbackBody({ ...base, feedback_id: "nodev-3" }), headers, envOver);
  assert.equal(r1.status, 201);
  assert.equal(r2.status, 201);
  assert.equal(r3.status, 429);
  const json = await r3.json() as Record<string, unknown>;
  assert.equal(json.error, "rate_limited");
  assert.equal(json.scope, "no-device");
  assert.ok(Number(json.retry_after) > 0);

  // 换一个来源 IP 是另一只桶；带 device_id 的请求也不受无设备桶影响
  const otherIp = await post(db, feedbackBody({ ...base, feedback_id: "nodev-4" }), {
    "cf-connecting-ip": "203.0.113.78",
  }, envOver);
  assert.equal(otherIp.status, 201);
  const withDevice = await post(db, feedbackBody({
    device_id: "22222222-2222-4222-8222-222222222299",
    feedback_id: "nodev-5",
  }), headers, envOver);
  assert.equal(withDevice.status, 201);
  db.close();
});

test("/healthz 的 store_mb 估算纳入反馈正文与截图，并暴露反馈指标", async () => {
  const db = new D1Memory(schema);
  const env = makeEnv(db);
  // 强制走 estimated 分支：包一层让 PRAGMA page_count/page_size 抛错（模拟 D1 真实行为）
  const estimateOnly = {
    prepare(sql: string) {
      if (sql.trim().startsWith("PRAGMA")) {
        return { async first() { throw new Error("D1_ERROR: not authorized: SQLITE_AUTH"); } };
      }
      return db.prepare(sql);
    },
    batch(statements: Parameters<D1Memory["batch"]>[0]) {
      return db.batch(statements);
    },
  } as unknown as D1Database;

  const healthEnv = { ...env, DB: estimateOnly };
  const health = async () => {
    // 新契约：/healthz 只读 cron 写入的 health_cache，先跑 cron 刷新快照
    await runScheduled(healthEnv);
    const res = await worker.fetch(
      new Request("https://telemetry.example/healthz"),
      healthEnv,
      ctx,
    );
    assert.equal(res.status, 200);
    return await res.json() as Record<string, unknown>;
  };

  const before = await health();
  assert.equal(before.store_mb_source, "estimated");
  const beforeMb = Number(before.store_mb);

  const res = await post(db, feedbackBody({
    feedback_id: "health-1",
    device_id: "22222222-2222-4222-8222-222222222288",
    description: "描".repeat(4000),
    screenshots: [{ name: "big.png", content_type: "image/png", data_base64: "A".repeat(20000) }],
  }));
  assert.equal(res.status, 201);

  const after = await health();
  assert.equal(after.store_mb_source, "estimated");
  assert.ok(Number(after.store_mb) > beforeMb, `反馈占用应纳入 store_mb（${beforeMb} → ${after.store_mb}）`);
  assert.equal(after.feedback_enabled, true);
  assert.equal(after.feedback_total, 1);
  assert.equal(after.feedback_today, 1);
  assert.equal(after.feedback_open, 1);
  assert.equal(after.feedback_gate_count, 1);
  assert.equal(after.feedback_gate_limit, 1000);
  assert.equal(after.feedback_gate_paused, false);
  assert.equal(after.feedback_retention_days, 90);
  assert.equal(after.feedback_cleanup_delete_enabled, false);
  db.close();
});

test("反馈保留期清理：dry-run 只计数不删除，显式删除只清超期行与截图", async () => {
  const db = new D1Memory(schema);
  const now = Math.floor(Date.now() / 1000);
  const oldTs = now - 100 * 86400;
  const newTs = now - 1 * 86400;
  db.db.exec(`
    INSERT INTO feedbacks (feedback_id, device_id, kind, title, description, user_name, user_email, created_at, updated_at)
    VALUES
      ('old-fb', 'd1', 'bug', '旧反馈', '旧正文', '旧用户', 'old@example.com', ${oldTs}, ${oldTs}),
      ('new-fb', 'd2', 'bug', '新反馈', '新正文', '新用户', 'new@example.com', ${newTs}, ${newTs});
    INSERT INTO feedback_screenshots (feedback_id, name, content_type, data_base64, size_bytes, storage, object_key, created_at)
    VALUES
      ('old-fb', 'old.png', 'image/png', 'AAAA', 3, 'd1', '', ${oldTs}),
      ('new-fb', 'new.png', 'image/png', 'BBBB', 3, 'd1', '', ${newTs});
  `);
  const env = { DB: db as unknown as D1Database, WEBSITE_ID: "robot-backup-checker", DASHBOARD_TOKEN: "x" };
  assert.equal(resolveFeedbackRetentionDelete(env as unknown as Env), false);
  assert.equal(resolveFeedbackRetentionDelete({ ...env, FEEDBACK_RETENTION_DELETE: "1" } as unknown as Env), true);

  // 默认 dry-run（env 未开删除）：只给计数
  const dry = await cleanupFeedback(env, { retentionDays: 90, now, dryRun: true });
  assert.equal(dry.dry_run, true);
  assert.equal(dry.feedbacks, 1);
  assert.equal(dry.screenshots, 1);
  assert.equal((db.db.prepare("SELECT COUNT(*) AS c FROM feedbacks").get() as { c: number }).c, 2);
  assert.equal((db.db.prepare("SELECT COUNT(*) AS c FROM feedback_screenshots").get() as { c: number }).c, 2);

  // 显式真删：只删除超期反馈与其截图，新反馈保留
  const real = await cleanupFeedback(env, { retentionDays: 90, now, dryRun: false });
  assert.equal(real.dry_run, false);
  assert.equal(real.feedbacks, 1);
  assert.equal(real.screenshots, 1);
  const fbs = db.db.prepare("SELECT feedback_id FROM feedbacks ORDER BY feedback_id").all() as Array<{ feedback_id: string }>;
  assert.deepEqual(fbs.map((r) => r.feedback_id), ["new-fb"]);
  const shots = db.db.prepare("SELECT feedback_id FROM feedback_screenshots ORDER BY feedback_id").all() as Array<{ feedback_id: string }>;
  assert.deepEqual(shots.map((r) => r.feedback_id), ["new-fb"]);
  db.close();
});

test("cron scheduled 接线：默认 dry-run 保留超期反馈，FEEDBACK_RETENTION_DELETE=1 才真正删除", async () => {
  const db = new D1Memory(schema);
  const oldTs = Math.floor(Date.now() / 1000) - 100 * 86400;
  db.db.exec(`
    INSERT INTO feedbacks (feedback_id, device_id, kind, title, description, created_at, updated_at)
    VALUES ('cron-old', 'd1', 'bug', '旧反馈', '旧正文', ${oldTs}, ${oldTs});
  `);
  const runScheduled = async (env: Env) => {
    const tasks: Array<Promise<unknown>> = [];
    const schedCtx = {
      waitUntil(p: Promise<unknown>) { tasks.push(p); },
    } as unknown as ExecutionContext;
    worker.scheduled({} as ScheduledEvent, env, schedCtx);
    await Promise.all(tasks);
  };
  const countFeedbacks = () =>
    Number((db.db.prepare("SELECT COUNT(*) AS c FROM feedbacks").get() as { c: number }).c);

  await runScheduled(makeEnv(db));
  assert.equal(countFeedbacks(), 1, "默认 dry-run 不应删除生产反馈");

  await runScheduled(makeEnv(db, { FEEDBACK_RETENTION_DELETE: "1" }));
  assert.equal(countFeedbacks(), 0, "显式启用后 cron 应清理超期反馈");
  db.close();
});

// ── C8：畸形截图元素只跳图，不丢正文 ──────────────────────────

test("畸形截图元素（null/字符串/数字/数组/缺字段/字段类型错）返回 201，正文入库并记录备注", async () => {
  const db = new D1Memory(schema);
  const badCases: Array<{ label: string; screenshots: unknown[] }> = [
    { label: "null", screenshots: [null] },
    { label: "string", screenshots: ["not-an-object"] },
    { label: "number", screenshots: [1] },
    { label: "array", screenshots: [[]] },
    { label: "missing-fields", screenshots: [{}] },
    { label: "wrong-field-types", screenshots: [{ name: 123, content_type: [], data_base64: {} }] },
  ];
  for (let i = 0; i < badCases.length; i++) {
    const id = `badshot-${i}`;
    const title = `坏图正文保留-${i}`;
    const description = `坏图不应丢正文-${i}`;
    const res = await post(db, feedbackBody({
      feedback_id: id,
      title,
      description,
      screenshots: badCases[i].screenshots,
    }));
    assert.equal(res.status, 201, `${badCases[i].label} 应返回 201（而不是 503）`);
    const json = await res.json() as Record<string, unknown>;
    assert.equal(json.ok, true);
    assert.equal(json.screenshot_count, 0);

    const row = db.db.prepare("SELECT * FROM feedbacks WHERE feedback_id=?").get(id) as Record<string, unknown> | undefined;
    assert.ok(row, `${badCases[i].label}：反馈正文必须入库`);
    assert.equal(row.title, title);
    assert.equal(row.description, description);
    assert.equal(Number(row.screenshot_cnt), 0);
    assert.match(String(row.screenshot_note), /跳过/, `${badCases[i].label}：应记录跳过原因`);
    const shots = db.db.prepare("SELECT COUNT(*) AS c FROM feedback_screenshots WHERE feedback_id=?").get(id) as { c: number };
    assert.equal(Number(shots.c), 0);
  }
  db.close();
});

test("坏图与好图混合：只保存合法截图，正文与合法图都保留且可读取", async () => {
  const db = new D1Memory(schema);
  const good = { name: "good.png", content_type: "image/png", data_base64: PNG_1PX };
  const res = await post(db, feedbackBody({
    feedback_id: "mixed-shot-1",
    title: "混合截图正文",
    description: "坏图跳过，好图保留。",
    screenshots: [null, good, "bad-element", { name: 7, content_type: "image/png", data_base64: PNG_1PX }],
  }));
  assert.equal(res.status, 201);
  const json = await res.json() as Record<string, unknown>;
  assert.equal(json.ok, true);
  assert.equal(json.screenshot_count, 1);

  const row = db.db.prepare("SELECT * FROM feedbacks WHERE feedback_id=?").get("mixed-shot-1") as Record<string, unknown>;
  assert.equal(row.title, "混合截图正文");
  assert.equal(row.description, "坏图跳过，好图保留。");
  assert.equal(Number(row.screenshot_cnt), 1);
  assert.match(String(row.screenshot_note), /跳过/);
  const shots = db.db.prepare("SELECT id, name FROM feedback_screenshots WHERE feedback_id=?").all("mixed-shot-1") as Array<{ id: number; name: string }>;
  assert.equal(shots.length, 1);
  assert.equal(shots[0].name, "good.png");

  const shotRes = await worker.fetch(
    new Request(`https://telemetry.example/api/feedbacks/mixed-shot-1/screenshots/${shots[0].id}`, {
      headers: { authorization: "Bearer dash-secret" },
    }),
    makeEnv(db),
    ctx,
  );
  assert.equal(shotRes.status, 200);
  const shotBytes = new Uint8Array(await shotRes.arrayBuffer());
  assert.equal(Buffer.from(shotBytes).toString("base64"), PNG_1PX);
  db.close();
});

// ── C9：CSV 导出公式注入中和 ──────────────────────────────────

function parseCsv(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < csv.length; i++) {
    const ch = csv[i];
    if (inQuotes) {
      if (ch === '"') {
        if (csv[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" && csv[i + 1] === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i++;
    } else {
      cell += ch;
    }
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

async function exportCsv(db: D1Memory) {
  const res = await worker.fetch(
    new Request("https://telemetry.example/api/export/feedbacks", {
      headers: { authorization: "Bearer dash-secret" },
    }),
    makeEnv(db),
    ctx,
  );
  assert.equal(res.status, 200);
  const bytes = new Uint8Array(await res.clone().arrayBuffer());
  assert.deepEqual(Array.from(bytes.slice(0, 3)), [0xef, 0xbb, 0xbf], "CSV 仍必须带 UTF-8 BOM");
  const text = await res.text();
  assert.ok(text.endsWith("\r\n"), "CSV 仍使用 CRLF 行尾");
  return { text, rows: parseCsv(text) };
}

test("CSV 导出中和公式注入前缀，覆盖标题/描述/姓名/邮箱/联系人/报错/管理员备注等全部字段", async () => {
  const db = new D1Memory(schema);
  const dangerousId = "csv-danger-1";
  const dangerous = {
    title: "=cmd|' /C calc'!A0",
    description: "+1+1\n第二行,含逗号与 \"引号\"",
    user_name: "-2+3+cmd|' /C calc'!A0",
    user_email: "@SUM(A1:A2)",
    contact: "@cmd|' /C calc'!A0",
    page: "=1+1",
    last_error: '=HYPERLINK("http://evil.example","点我")',
    device_id: "=2+2",
    app_version: "+3+3",
    os_info: "-4+4",
  };
  const created = await post(db, feedbackBody({
    feedback_id: dangerousId,
    ...dangerous,
    screenshots: [],
  }), { "cf-connecting-ip": "203.0.113.88" });
  assert.equal(created.status, 201);

  const note = "=4+4 @SUM(A1:A2)";
  const patchRes = await worker.fetch(
    new Request(`https://telemetry.example/api/feedbacks/${dangerousId}`, {
      method: "PATCH",
      headers: { authorization: "Bearer dash-secret", "content-type": "application/json" },
      body: JSON.stringify({ admin_note: note }),
    }),
    makeEnv(db),
    ctx,
  );
  assert.equal(patchRes.status, 200);

  const normal = {
    title: "批量转换时崩溃：正常标题",
    description: '第一行,含"引号"\n第二行普通文本',
    user_name: "张伟",
    user_email: "zhangwei@example.com",
    contact: "zhangwei@example.com",
    page: "批量转换",
    last_error: "thread panicked at 'index out of bounds'",
    device_id: "22222222-2222-4222-8222-222222222222",
    app_version: "6.36.0",
    os_info: "Windows 11 家庭中文版",
  };
  const normalRes = await post(db, feedbackBody({
    feedback_id: "csv-normal-1",
    ...normal,
    screenshots: [],
  }));
  assert.equal(normalRes.status, 201);

  const { rows } = await exportCsv(db);
  const header = rows[0];
  assert.equal(header[0], "反馈ID");
  assert.equal(header[3], "标题");
  assert.equal(header[13], "描述");
  assert.equal(header[14], "最近报错");
  assert.equal(header[15], "管理员备注");

  const byId = new Map(rows.slice(1).map((r) => [r[0], r]));
  const dr = byId.get(dangerousId);
  assert.ok(dr, "应导出危险字段反馈行");
  assert.deepEqual(dr, [
    dangerousId,
    "bug",
    "open",
    "'" + dangerous.title,
    "'" + dangerous.user_name,
    "'" + dangerous.user_email,
    "'" + dangerous.contact,
    "'" + dangerous.app_version,
    "'" + dangerous.os_info,
    "'" + dangerous.page,
    "0",
    dr[11],
    dr[12],
    "'" + dangerous.description,
    "'" + dangerous.last_error,
    "'" + note,
    "'" + dangerous.device_id,
  ]);
  for (const cell of dr) {
    assert.equal(/^[=+\-@\t\r\n]/.test(cell), false, `导出单元格不应以裸公式/控制前缀开头：${JSON.stringify(cell)}`);
  }
  assert.equal(dr[3].slice(1), dangerous.title);
  assert.equal(dr[13].slice(1), dangerous.description);
  assert.equal(dr[15].slice(1), note);
  assert.match(dr[11], /^\d{4}-\d{2}-\d{2}T/);

  const nr = byId.get("csv-normal-1");
  assert.ok(nr, "应导出正常文本反馈行");
  assert.equal(nr[3], normal.title);
  assert.equal(nr[4], normal.user_name);
  assert.equal(nr[5], normal.user_email);
  assert.equal(nr[6], normal.contact);
  assert.equal(nr[7], normal.app_version);
  assert.equal(nr[8], normal.os_info);
  assert.equal(nr[9], normal.page);
  assert.equal(nr[10], "0");
  assert.equal(nr[13], normal.description);
  assert.equal(nr[14], normal.last_error);
  assert.equal(nr[15], "");
  assert.equal(nr[16], normal.device_id);
  db.close();
});

test("CSV 导出中和前导空白/换行/tab 后的公式向量，普通前导空格文本保持原样", async () => {
  const db = new D1Memory(schema);
  const ts = Math.floor(Date.now() / 1000);
  const leading = {
    title: "  =1+1",
    description: "\t+2+2",
    user_name: "\r\n-3+3",
    user_email: "\n@SUM(1,2)",
    contact: "\u3000=4+4",
    last_error: " 普通前导空格保留",
  };
  db.db.prepare(
    `INSERT INTO feedbacks (feedback_id, device_id, kind, title, description, contact, reporter, user_name, user_email, user_id, app_version, os_info, page, last_error, screenshot_cnt, screenshot_note, status, admin_note, created_at, updated_at)
     VALUES (?1,?2,'bug',?3,?4,?5,'',?6,?7,'','6.36.0','Windows','页',?8,0,'','open','=5+5',?9,?9)`,
  ).run(
    "csv-leading-1",
    "-9+9",
    leading.title,
    leading.description,
    leading.contact,
    leading.user_name,
    leading.user_email,
    leading.last_error,
    ts,
  );
  db.db.prepare(
    `INSERT INTO feedbacks (feedback_id, device_id, kind, title, description, contact, reporter, user_name, user_email, user_id, app_version, os_info, page, last_error, screenshot_cnt, screenshot_note, status, admin_note, created_at, updated_at)
     VALUES (?1,'d','bug','正常标题','正常描述','','','正常姓名','a@example.com','','1.0','os','p','',1,'','open','',?2,?2)`,
  ).run("-2+3", ts);

  const { rows } = await exportCsv(db);
  const row = rows.find((r) => r[0] === "csv-leading-1");
  assert.ok(row, "应导出前导空白测试行");
  assert.equal(row[3], "'" + leading.title);
  assert.equal(row[4], "'" + leading.user_name);
  assert.equal(row[5], "'" + leading.user_email);
  assert.equal(row[6], "'" + leading.contact);
  assert.equal(row[13], "'" + leading.description);
  assert.equal(row[14], leading.last_error, "普通前导空格文本不应被改写");
  assert.equal(row[15], "'=5+5");
  assert.equal(row[16], "'-9+9");
  assert.equal(row[3].slice(1), leading.title);
  assert.equal(row[4].slice(1), leading.user_name);
  assert.equal(row[5].slice(1), leading.user_email);
  assert.equal(row[6].slice(1), leading.contact);
  assert.equal(row[13].slice(1), leading.description);

  const negIdRow = rows.find((r) => r[3] === "正常标题");
  assert.ok(negIdRow, "应导出特征为正常标题的行");
  assert.equal(negIdRow[0], "'-2+3", "以 - 开头的 feedback_id 也要中和");
  assert.equal(negIdRow[10], "1", "普通数字单元格不应被改写");
  db.close();
});
