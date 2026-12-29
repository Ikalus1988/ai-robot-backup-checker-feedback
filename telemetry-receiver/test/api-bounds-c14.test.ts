import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { type Env } from "../src/index.ts";
import { D1Memory } from "./d1-adapter.ts";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const ctx = { waitUntil() {} } as unknown as ExecutionContext;
const PATCH_LIMIT = 64 * 1024;
const EXPORT_LIMIT = 5000;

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

function addFeedback(mem: D1Memory, id: string, createdAt = 1_800_000_000): void {
  mem.db
    .prepare(
      `INSERT INTO feedbacks (feedback_id, device_id, kind, title, description, status, admin_note, created_at, updated_at)
       VALUES (?1, 'd-c14', 'bug', ?2, '描述', 'open', '', ?3, ?3)`,
    )
    .run(id, `标题 ${id}`, createdAt);
}

function patchBodyWithBytes(totalBytes: number): string {
  const prefix = '{"admin_note":"ok","padding":"';
  const suffix = '"}';
  const padLen = totalBytes - Buffer.byteLength(prefix + suffix);
  assert.ok(padLen >= 0);
  return prefix + "a".repeat(padLen) + suffix;
}

function patchFeedback(env: Env, id: string, body: string): Promise<Response> {
  return worker.fetch(
    new Request(`https://telemetry.example/api/feedbacks/${id}`, {
      method: "PATCH",
      headers: {
        authorization: "Bearer dash-secret",
        "content-type": "application/json",
      },
      body,
    }),
    env,
    ctx,
  );
}

test("C14.4a PATCH 请求体 64KB 边界：<=64KB 可更新，>64KB 返回 413 且不改库，非法 JSON 仍 400 bad_json", async () => {
  const mem = new D1Memory(schema);
  const env = makeEnv(mem as unknown as D1Database);
  addFeedback(mem, "fb-patch-limit");

  // 恰好 64KB：允许
  const exactRes = await patchFeedback(env, "fb-patch-limit", patchBodyWithBytes(PATCH_LIMIT));
  assert.equal(exactRes.status, 200);
  const exactJson = await exactRes.json() as { ok: boolean; item: { admin_note: string } };
  assert.equal(exactJson.ok, true);
  assert.equal(exactJson.item.admin_note, "ok");
  const noteAfterExact = (mem.db
    .prepare("SELECT admin_note FROM feedbacks WHERE feedback_id = 'fb-patch-limit'")
    .get() as { admin_note: string }).admin_note;
  assert.equal(noteAfterExact, "ok");

  // 超过 64KB 1 字节：413 too_large，且不修改数据库
  const tooLargeRes = await patchFeedback(env, "fb-patch-limit", patchBodyWithBytes(PATCH_LIMIT + 1));
  assert.equal(tooLargeRes.status, 413);
  const tooLargeJson = await tooLargeRes.json() as { ok: boolean; error: string };
  assert.equal(tooLargeJson.ok, false);
  assert.equal(tooLargeJson.error, "too_large");
  const noteAfterLarge = (mem.db
    .prepare("SELECT admin_note FROM feedbacks WHERE feedback_id = 'fb-patch-limit'")
    .get() as { admin_note: string }).admin_note;
  assert.equal(noteAfterLarge, "ok", "超限请求不应更新反馈");

  // 非法 JSON：保持现有 400 bad_json
  const badJsonRes = await patchFeedback(env, "fb-patch-limit", "{not-json");
  assert.equal(badJsonRes.status, 400);
  assert.deepEqual(await badJsonRes.json(), {
    ok: false,
    error: "bad_json",
    message: "请求体不是合法 JSON。",
  });
  mem.close();
});

test("C14.4b CSV 导出上限 5000：5000 条正常导出，5001 条返回 413 export_too_large（不静默截断）", async () => {
  const mem = new D1Memory(schema);
  const env = makeEnv(mem as unknown as D1Database);
  const ins = mem.db.prepare(
    `INSERT INTO feedbacks (feedback_id, device_id, kind, title, description, status, created_at, updated_at)
     VALUES (?1, 'd-export', 'bug', ?2, '导出描述', 'open', ?3, ?3)`,
  );
  mem.db.exec("BEGIN");
  for (let i = 1; i <= EXPORT_LIMIT; i++) {
    ins.run(`exp-${String(i).padStart(4, "0")}`, `导出标题 ${i}`, 1_800_000_000 + i);
  }
  mem.db.exec("COMMIT");

  const okRes = await worker.fetch(
    new Request("https://telemetry.example/api/export/feedbacks", {
      headers: { authorization: "Bearer dash-secret" },
    }),
    env,
    ctx,
  );
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get("x-feedback-export-rows"), String(EXPORT_LIMIT));
  assert.equal(okRes.headers.get("x-feedback-export-max-rows"), String(EXPORT_LIMIT));
  assert.equal(okRes.headers.get("x-feedback-export-total"), String(EXPORT_LIMIT));
  assert.equal(okRes.headers.get("x-feedback-export-truncated"), "false");
  assert.match(okRes.headers.get("cache-control") ?? "", /private, no-store/);
  const csv = await okRes.text();
  const lines = csv.trimEnd().split("\r\n");
  assert.equal(lines.length, EXPORT_LIMIT + 1, "CSV 应为 1 行表头 + 5000 行数据");
  assert.match(lines[0], /反馈ID/);
  assert.match(lines[1], /exp-5000/, "按 created_at DESC 最新在前");

  // 追加第 5001 条 → 超过硬上限，明确报错而不是静默截断
  addFeedback(mem, "exp-5001", 1_800_000_000 + EXPORT_LIMIT + 1);
  const overRes = await worker.fetch(
    new Request("https://telemetry.example/api/export/feedbacks", {
      headers: { authorization: "Bearer dash-secret" },
    }),
    env,
    ctx,
  );
  assert.equal(overRes.status, 413);
  assert.equal(overRes.headers.get("x-feedback-export-max-rows"), String(EXPORT_LIMIT));
  assert.equal(overRes.headers.get("x-feedback-export-total"), String(EXPORT_LIMIT + 1));
  const overJson = await overRes.json() as {
    ok: boolean; error: string; total: number; max_rows: number;
  };
  assert.equal(overJson.ok, false);
  assert.equal(overJson.error, "export_too_large");
  assert.equal(overJson.total, EXPORT_LIMIT + 1);
  assert.equal(overJson.max_rows, EXPORT_LIMIT);
  mem.close();
});

test("C14.4c 截图/PATCH 路径含非法 URL 编码（%E0%A4%A）返回 400 bad_path，不落 503", async () => {
  const mem = new D1Memory(schema);
  const env = makeEnv(mem as unknown as D1Database);
  addFeedback(mem, "fb-valid");

  const shotRes = await worker.fetch(
    new Request("https://telemetry.example/api/feedbacks/%E0%A4%A/screenshots/%E0%A4%A", {
      headers: { authorization: "Bearer dash-secret" },
    }),
    env,
    ctx,
  );
  assert.equal(shotRes.status, 400, `非法编码应返回 400，实际 ${shotRes.status}`);
  const shotJson = await shotRes.json() as { ok: boolean; error: string };
  assert.equal(shotJson.ok, false);
  assert.equal(shotJson.error, "bad_path");

  const patchRes = await worker.fetch(
    new Request("https://telemetry.example/api/feedbacks/%E0%A4%A", {
      method: "PATCH",
      headers: {
        authorization: "Bearer dash-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({ admin_note: "x" }),
    }),
    env,
    ctx,
  );
  assert.equal(patchRes.status, 400, `非法编码 PATCH 应返回 400，实际 ${patchRes.status}`);
  assert.equal((await patchRes.json() as { error: string }).error, "bad_path");
  mem.close();
});

test("C14.8 README / .dev.vars.example / wrangler 模板补齐认证 secrets 配置说明", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const devVars = readFileSync(new URL("../.dev.vars.example", import.meta.url), "utf8");
  const wrangler = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  const wranglerExample = readFileSync(new URL("../wrangler.toml.example", import.meta.url), "utf8");
  const secrets = ["OTP_HMAC_SECRET", "LEASE_SIGNING_KEY", "RESEND_API_KEY", "DEV_OTP_ECHO"];

  for (const [label, text] of [
    ["README.md", readme],
    [".dev.vars.example", devVars],
    ["wrangler.toml", wrangler],
    ["wrangler.toml.example", wranglerExample],
  ] as const) {
    for (const secret of secrets) {
      assert.ok(text.includes(secret), `${label} 缺少 ${secret} 的配置说明`);
    }
  }

  // README 需说明 JWK 格式、DEV_OTP_ECHO 仅本地、缺配置 500 行为与 healthz auth_enabled 口径
  assert.match(readme, /P-256 私钥.*JWK|单行 JSON JWK/i);
  assert.match(readme, /kty=EC/);
  assert.match(readme, /crv=P-256/);
  assert.match(readme, /DEV_OTP_ECHO=1 仅限本地/);
  assert.match(readme, /生产严禁/);
  assert.match(readme, /EMAIL_NOT_CONFIGURED/);
  assert.match(readme, /auth_enabled/);
  assert.match(readme, /RESEND_API_KEY/);

  assert.match(devVars, /P-256/);
  assert.match(devVars, /JWK/);
  assert.match(devVars, /仅限本地|生产严禁/);
  assert.match(wrangler, /P-256/);
  assert.match(wrangler, /JWK/);
  assert.match(wranglerExample, /P-256/);
  assert.match(wranglerExample, /JWK/);
});
