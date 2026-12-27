import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { type Env } from "../src/index.ts";
import { sha256Hex } from "../src/auth-crypto.ts";
import { D1Memory } from "./d1-adapter.ts";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const ctx = { waitUntil() {} } as unknown as ExecutionContext;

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
    feedback_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    device_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    kind: "bug",
    title: "反馈正文标题",
    description: "反馈正文内容，匿名也要保留。",
    user_name: "张伟",
    user_email: "zhangwei@example.com",
    app_version: "6.37.0",
    os_info: "Windows 11",
    page: "设置",
    last_error: "",
    created_at: "2026-12-27T10:00:00Z",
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
      body: JSON.stringify(body),
    }),
    makeEnv(db, envOver),
    ctx,
  );
}

function readFeedback(db: D1Memory, feedbackId: string): Record<string, unknown> | undefined {
  return db.db.prepare("SELECT * FROM feedbacks WHERE feedback_id=?").get(feedbackId) as
    | Record<string, unknown>
    | undefined;
}

async function addUserWithToken(
  db: D1Memory,
  opts: { userId: string; token: string; revoked?: boolean; expiresAt?: number; banned?: boolean },
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  db.db.prepare(
    `INSERT OR IGNORE INTO users (user_id, email, nickname, created_at, updated_at, banned)
     VALUES (?1, ?2, '', ?3, ?3, ?4)`,
  ).run(opts.userId, `${opts.userId}@example.com`, now, opts.banned ? 1 : 0);
  const hash = await sha256Hex(opts.token);
  db.db.prepare(
    `INSERT INTO auth_tokens (token_hash, user_id, device_id, created_at, expires_at, revoked)
     VALUES (?1, ?2, 'test-device', ?3, ?4, ?5)`,
  ).run(hash, opts.userId, now, opts.expiresAt ?? now + 3600, opts.revoked ? 1 : 0);
}

test("匿名反馈即使 body 带 user_id 也不信任：入库 user_id 为空串且仍 201", async () => {
  const db = new D1Memory(schema);
  try {
    const res = await post(db, feedbackBody({
      feedback_id: "anon-spoof-1",
      user_id: "u_victim_spoofed",
    }));
    assert.equal(res.status, 201);
    const json = await res.json() as Record<string, unknown>;
    assert.equal(json.created, undefined); // 响应契约不变
    assert.equal(json.ok, true);
    const row = readFeedback(db, "anon-spoof-1");
    assert.ok(row);
    assert.equal(row.user_id, "");
    assert.equal(row.title, "反馈正文标题");
    assert.equal(row.description, "反馈正文内容，匿名也要保留。");
  } finally {
    db.close();
  }
});

test("有效 Bearer 正常自动关联，且 body 自带不同 user_id 时以 token 用户为准", async () => {
  const db = new D1Memory(schema);
  try {
    const token = "valid-bearer-token-auto";
    await addUserWithToken(db, { userId: "u_real_token_user", token });
    const headers = { authorization: `Bearer ${token}` };

    const auto = await post(db, feedbackBody({
      feedback_id: "bearer-auto-1",
      device_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
      // 不带 user_id
    }), headers);
    assert.equal(auto.status, 201);
    assert.equal(readFeedback(db, "bearer-auto-1")?.user_id, "u_real_token_user");

    const mismatch = await post(db, feedbackBody({
      feedback_id: "bearer-mismatch-1",
      device_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2",
      user_id: "u_spoofed_body_user",
    }), headers);
    assert.equal(mismatch.status, 201);
    const row = readFeedback(db, "bearer-mismatch-1");
    assert.equal(row?.user_id, "u_real_token_user");
    assert.equal(row?.description, "反馈正文内容，匿名也要保留。");
  } finally {
    db.close();
  }
});

test("无效/吊销/过期/封禁 token 不关联且不阻断反馈：入库 user_id 为空串并仍 201", async () => {
  const db = new D1Memory(schema);
  try {
    const now = Math.floor(Date.now() / 1000);
    await addUserWithToken(db, { userId: "u_revoked", token: "revoked-token", revoked: true });
    await addUserWithToken(db, { userId: "u_expired", token: "expired-token", expiresAt: now - 60 });
    await addUserWithToken(db, { userId: "u_banned", token: "banned-token", banned: true });

    const cases: Array<{ id: string; token: string; device: string }> = [
      { id: "bad-token-missing", token: "no-such-token", device: "cccccccc-cccc-4ccc-8ccc-ccccccccccc1" },
      { id: "bad-token-revoked", token: "revoked-token", device: "cccccccc-cccc-4ccc-8ccc-ccccccccccc2" },
      { id: "bad-token-expired", token: "expired-token", device: "cccccccc-cccc-4ccc-8ccc-ccccccccccc3" },
      { id: "bad-token-banned", token: "banned-token", device: "cccccccc-cccc-4ccc-8ccc-ccccccccccc4" },
    ];
    for (const c of cases) {
      const res = await post(db, feedbackBody({
        feedback_id: c.id,
        device_id: c.device,
        user_id: "u_spoofed_with_bad_token",
      }), { authorization: `Bearer ${c.token}` });
      assert.equal(res.status, 201, `${c.id} 不应因 token 无效被拒`);
      const row = readFeedback(db, c.id);
      assert.ok(row);
      assert.equal(row.user_id, "", `${c.id} 不得关联任何 user_id`);
      assert.equal(row.description, "反馈正文内容，匿名也要保留。");
    }
  } finally {
    db.close();
  }
});
