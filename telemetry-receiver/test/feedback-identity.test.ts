import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { type Env } from "../src/index.ts";
import { D1Memory } from "./d1-adapter.ts";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const ctx = { waitUntil() {} } as unknown as ExecutionContext;
const DEVICE_A = "11111111-1111-4111-8111-111111111111";
const DEVICE_B = "22222222-2222-4222-8222-222222222222";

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
    FEEDBACK_NO_DEVICE_LIMIT_PER_HOUR: "1000",
    FEEDBACK_GATE_PER_DAY: "1000",
    FEEDBACK_RETENTION_DAYS: "90",
  };
}

function addEvent(
  db: D1Memory,
  eventId: string,
  identity: { userId: string; name: string; email: string },
  deviceId = DEVICE_A,
): void {
  // 看板身份明细只统计最近 90 天 events，测试事件必须落在时间窗内。
  const ts = Math.floor(Date.now() / 1000) - 60;
  db.db.prepare(
    `INSERT INTO events (event_id, device_id, name, app_version, os, ts, recv_ts, user_id, user_name, user_email)
     VALUES (?1,?2,'user_login','6.37.0','windows',?3,?3,?4,?5,?6)`,
  ).run(eventId, deviceId, ts, identity.userId, identity.name, identity.email);
}

function addFeedback(
  db: D1Memory,
  feedbackId: string,
  identity: { userId: string; name: string; email: string },
): void {
  db.db.prepare(
    `INSERT INTO feedbacks (feedback_id, device_id, kind, title, description, user_id, user_name, user_email, created_at, updated_at)
     VALUES (?1,?2,'bug','测试反馈','测试反馈正文',?3,?4,?5,1766685000,1766685000)`,
  ).run(feedbackId, DEVICE_A, identity.userId, identity.name, identity.email);
}

function tableRows(html: string): string[][] {
  return Array.from(html.matchAll(/<tr>([\s\S]*?)<\/tr>/g)).map((row) =>
    Array.from(row[1].matchAll(/<td>([\s\S]*?)<\/td>/g)).map((cell) => cell[1].trim()),
  );
}

/** 在「已登录用户一览」里找姓名+邮箱对应行的「反馈数」列（最后一列）。 */
function feedbackCounts(html: string, name: string, email: string): number[] {
  return tableRows(html)
    .filter((cells) => cells[0] === name && cells[1] === email)
    .map((row) => Number(row[row.length - 1]));
}

function feedbackCount(html: string, name: string, email: string): number {
  const counts = feedbackCounts(html, name, email);
  assert.equal(counts.length, 1, `看板应有且仅有一行 ${name} / ${email}`);
  return counts[0];
}

async function renderDashboard(db: D1Memory): Promise<string> {
  const res = await worker.fetch(
    new Request("https://telemetry.example/dashboard", {
      headers: { authorization: "Bearer dash-secret" },
    }),
    makeEnv(db),
    ctx,
  );
  assert.equal(res.status, 200);
  return res.text();
}

test("同一用户同时有 name+email 只计 1（旧码按邮箱+姓名相加会虚高成 2）", async () => {
  const db = new D1Memory(schema);
  addEvent(db, "e-same", { userId: "u_111111111111", name: "张伟", email: "zhangwei@example.com" });
  addFeedback(db, "fb-same", { userId: "u_111111111111", name: "张伟", email: "zhangwei@example.com" });
  const html = await renderDashboard(db);
  assert.equal(feedbackCount(html, "张伟", "zhangwei@example.com"), 1);
  db.close();
});

test("同名不同邮箱/不同 user_id 不串（各自只计自己的反馈）", async () => {
  const db = new D1Memory(schema);
  addEvent(db, "e-a", { userId: "u_aaaaaaaaaaaa", name: "张伟", email: "a@example.com" }, DEVICE_A);
  addEvent(db, "e-b", { userId: "u_bbbbbbbbbbbb", name: "张伟", email: "b@example.com" }, DEVICE_B);
  addFeedback(db, "fb-a1", { userId: "u_aaaaaaaaaaaa", name: "张伟", email: "a@example.com" });
  addFeedback(db, "fb-b1", { userId: "u_bbbbbbbbbbbb", name: "张伟", email: "b@example.com" });
  addFeedback(db, "fb-b2", { userId: "u_bbbbbbbbbbbb", name: "张伟", email: "b@example.com" });
  const html = await renderDashboard(db);
  assert.equal(feedbackCount(html, "张伟", "a@example.com"), 1);
  assert.equal(feedbackCount(html, "张伟", "b@example.com"), 2);
  db.close();
});

test("无 user_id 的旧事件/旧反馈仍按邮箱或姓名兜底关联且不重复计数", async () => {
  const db = new D1Memory(schema);
  addEvent(db, "e-legacy-email", { userId: "", name: "李雷", email: "lilei@example.com" });
  addFeedback(db, "fb-legacy-email", { userId: "", name: "李雷", email: "lilei@example.com" });
  addEvent(db, "e-legacy-name", { userId: "", name: "王芳", email: "" }, DEVICE_B);
  addFeedback(db, "fb-legacy-name", { userId: "", name: "王芳", email: "" });
  const html = await renderDashboard(db);
  assert.equal(feedbackCount(html, "李雷", "lilei@example.com"), 1);
  assert.equal(feedbackCount(html, "王芳", "（未填邮箱）"), 1);
  db.close();
});

test("姓名邮箱相同但 user_id 不同仍是两个人，不合并计数", async () => {
  const db = new D1Memory(schema);
  addEvent(db, "e-x", { userId: "u_dddddddddddd", name: "张伟", email: "same@example.com" }, DEVICE_A);
  addEvent(db, "e-y", { userId: "u_eeeeeeeeeeee", name: "张伟", email: "same@example.com" }, DEVICE_B);
  addFeedback(db, "fb-x", { userId: "u_dddddddddddd", name: "张伟", email: "same@example.com" });
  addFeedback(db, "fb-y", { userId: "u_eeeeeeeeeeee", name: "张伟", email: "same@example.com" });
  const html = await renderDashboard(db);
  assert.deepEqual(feedbackCounts(html, "张伟", "same@example.com").sort(), [1, 1]);
  db.close();
});

test("身份信息变更后仍按稳定 user_id 关联反馈", async () => {
  const db = new D1Memory(schema);
  addEvent(db, "e-uid-only", { userId: "u_cccccccccccc", name: "张伟", email: "old@example.com" });
  addFeedback(db, "fb-uid-renamed", { userId: "u_cccccccccccc", name: "张伟新", email: "new@example.com" });
  const html = await renderDashboard(db);
  assert.equal(feedbackCount(html, "张伟", "old@example.com"), 1);
  db.close();
});
