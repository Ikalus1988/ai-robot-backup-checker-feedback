import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { type Env } from "../src/index.ts";
import { D1Memory } from "./d1-adapter.ts";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");

const ctx = { waitUntil() {} } as unknown as ExecutionContext;

// 1×1 PNG（base64）——够用来验「截图真的能取回来」
const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";

function makeEnv(db: D1Memory): Env {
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

async function post(db: D1Memory, body: unknown, headers: Record<string, string> = {}) {
  return worker.fetch(
    new Request("https://telemetry.example/api/feedback", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    makeEnv(db),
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
