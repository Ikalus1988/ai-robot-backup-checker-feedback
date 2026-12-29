import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import worker, { type Env } from "../src/index.ts";
import { sha256Hex } from "../src/auth-crypto.ts";
import { D1Memory } from "./d1-adapter.ts";
import {
  MIGRATIONS,
  applyMigrationsToSqlite,
} from "../scripts/d1-migrate.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ctx = { waitUntil() {} } as unknown as ExecutionContext;
const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";

// 「旧库」schema：2026-12-25 迁移之前的状态 ——
// 无 users / verification_codes / auth_tokens / auth_rate_limits，
// 无 feedbacks / feedback_screenshots，
// events 无 user_id / user_name / user_email。
const OLD_SCHEMA = `
CREATE TABLE events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id    TEXT NOT NULL DEFAULT '',
  device_id   TEXT NOT NULL,
  name        TEXT NOT NULL,
  tag         TEXT NOT NULL DEFAULT '',
  app_version TEXT NOT NULL DEFAULT '',
  os          TEXT NOT NULL DEFAULT '',
  ts          INTEGER NOT NULL,
  recv_ts     INTEGER NOT NULL,
  stale_exe   INTEGER NOT NULL DEFAULT 0,
  version_below_max INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX idx_events_event_id ON events(event_id) WHERE event_id <> '';
CREATE INDEX idx_events_name_ts ON events(name, ts);
CREATE INDEX idx_events_ts ON events(ts);
CREATE TABLE first_seen (
  device_id  TEXT PRIMARY KEY,
  first_ts   INTEGER NOT NULL
);
CREATE TABLE daily_rollup (
  day        TEXT NOT NULL,
  metric     TEXT NOT NULL,
  dim        TEXT NOT NULL DEFAULT '',
  value      INTEGER NOT NULL,
  PRIMARY KEY (day, metric, dim)
);
CREATE TABLE gate (
  day        TEXT PRIMARY KEY,
  req_count  INTEGER NOT NULL DEFAULT 0,
  evt_count  INTEGER NOT NULL DEFAULT 0,
  dropped    INTEGER NOT NULL DEFAULT 0,
  paused     INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE device_version (
  device_id   TEXT PRIMARY KEY,
  max_version TEXT NOT NULL DEFAULT '',
  updated_at  INTEGER NOT NULL DEFAULT 0
);
`;

const schema = fs.readFileSync(path.join(ROOT, "schema.sql"), "utf8");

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
    feedback_id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
    device_id: "abababab-abab-4bab-8bab-abababababab",
    kind: "bug",
    title: "迁移链反馈标题",
    description: "跑完迁移后带 Bearer 提交的反馈正文",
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

function eventEnvelope(over: Record<string, unknown> = {}) {
  return {
    type: "event",
    payload: {
      website: "robot-backup-checker",
      hostname: "app",
      name: "app_opened",
      id: "cdcdcdcd-cdcd-4cdc-8cdc-cdcdcdcdcdcd",
      event_id: "migration-chain-event-1",
      timestamp: Math.floor(Date.now() / 1000),
      data: { version: "6.37.0", os: "windows", tag: "" },
      ...over,
    },
  };
}

async function addUserWithToken(
  db: D1Memory,
  opts: { userId: string; email: string; token: string },
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  db.db.prepare(
    `INSERT INTO users (user_id, email, nickname, created_at, updated_at, banned)
     VALUES (?1, ?2, '', ?3, ?3, 0)`,
  ).run(opts.userId, opts.email, now);
  const hash = await sha256Hex(opts.token);
  db.db.prepare(
    `INSERT INTO auth_tokens (token_hash, user_id, device_id, created_at, expires_at, revoked)
     VALUES (?1, ?2, 'test-device', ?3, ?4, 0)`,
  ).run(hash, opts.userId, now, now + 3600);
}

function postFeedback(
  db: D1Memory,
  body: unknown,
  headers: Record<string, string> = {},
  envOver: Partial<Env> = {},
): Promise<Response> {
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

function postOtpSend(
  db: D1Memory,
  email: string,
  envOver: Partial<Env> = {},
): Promise<Response> {
  return worker.fetch(
    new Request("https://telemetry.example/api/auth/otp/send", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.10" },
      body: JSON.stringify({ channel: "email", target: email, device_id: "cdcdcdcd-cdcd-4cdc-8cdc-cdcdcdcdcdcd" }),
    }),
    makeEnv(db, envOver),
    ctx,
  );
}

function postSendEvent(db: D1Memory, body: unknown): Promise<Response> {
  return worker.fetch(
    new Request("https://telemetry.example/api/send", {
      method: "POST",
      headers: { "content-type": "application/json", "x-ingest-key": "ingest-secret" },
      body: JSON.stringify(body),
    }),
    makeEnv(db),
    ctx,
  );
}

async function withConsoleErrorCapture<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; errors: string[] }> {
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : String(a))).join(" "));
  };
  try {
    return { result: await fn(), errors };
  } finally {
    console.error = original;
  }
}

function columns(db: D1Memory, table: string): string[] {
  return (db.db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map((c) => c.name);
}

test("旧 schema 按文档顺序跑完全部迁移：Bearer 反馈入库 user_id、列表 200、OTP send 配置错误/成功均非缺表 503", async () => {
  const db = new D1Memory(OLD_SCHEMA);
  try {
    // 先核对旧基础：没有 auth / feedbacks，events 没有新列
    assert.ok(!columns(db, "events").includes("user_id"));
    assert.deepEqual(columns(db, "feedbacks"), []);

    const outcomes = applyMigrationsToSqlite(db.db, MIGRATIONS, ROOT);
    assert.deepEqual(
      outcomes.map((o) => o.file),
      MIGRATIONS,
      "迁移必须按 README 固定顺序执行",
    );
    assert.ok(columns(db, "events").includes("user_name"));
    assert.ok(columns(db, "events").includes("user_email"));
    assert.ok(columns(db, "events").includes("user_id"));
    assert.ok(columns(db, "feedbacks").includes("user_id"));
    assert.ok(columns(db, "health_cache").includes("payload"), "迁移链应建出 /healthz 缓存表 health_cache");

    await addUserWithToken(db, {
      userId: "u_chain_user",
      email: "chain@example.com",
      token: "chain-valid-token",
    });

    // 1) POST /api/feedback 带合法 Bearer 成功入库 user_id（含截图写入）
    const fbRes = await postFeedback(
      db,
      feedbackBody({ feedback_id: "chain-fb-1" }),
      { authorization: "Bearer chain-valid-token" },
    );
    assert.equal(fbRes.status, 201, `feedback 应 201，实际 ${fbRes.status}`);
    const fbRow = db.db
      .prepare("SELECT user_id, title, description, screenshot_cnt FROM feedbacks WHERE feedback_id = ?")
      .get("chain-fb-1") as Record<string, unknown> | undefined;
    assert.ok(fbRow, "feedbacks 应有刚写入的行");
    assert.equal(fbRow.user_id, "u_chain_user");
    assert.equal(fbRow.title, "迁移链反馈标题");
    assert.equal(fbRow.description, "跑完迁移后带 Bearer 提交的反馈正文");
    assert.equal(Number(fbRow.screenshot_cnt), 1);
    const shotCount = db.db
      .prepare("SELECT COUNT(*) AS c FROM feedback_screenshots WHERE feedback_id = ?")
      .get("chain-fb-1") as { c: number };
    assert.equal(Number(shotCount.c), 1);

    // 2) GET /api/feedbacks 200 且返回带 user_id 的记录
    const listRes = await worker.fetch(
      new Request("https://telemetry.example/api/feedbacks", {
        headers: { authorization: "Bearer dash-secret" },
      }),
      makeEnv(db),
      ctx,
    );
    assert.equal(listRes.status, 200);
    const list = await listRes.json() as {
      ok: boolean;
      total: number;
      items: Array<Record<string, unknown>>;
    };
    assert.equal(list.ok, true);
    assert.equal(list.total, 1);
    assert.equal(list.items[0].feedback_id, "chain-fb-1");
    assert.equal(list.items[0].user_id, "u_chain_user");

    // 3) /api/auth/otp/send：配置缺失路径（500 EMAIL_NOT_CONFIGURED，而不是缺表 503）
    const cfgRes = await postOtpSend(db, "chain@example.com");
    assert.equal(cfgRes.status, 500);
    const cfgBody = await cfgRes.json() as { error_code?: string };
    assert.equal(cfgBody.error_code, "EMAIL_NOT_CONFIGURED");

    // 4) /api/auth/otp/send：成功路径（真实写 verification_codes / auth_rate_limits，非缺表 503）
    const okRes = await postOtpSend(db, "chain@example.com", {
      OTP_HMAC_SECRET: "test-otp-hmac-secret-32-bytes-ok",
      DEV_OTP_ECHO: "1",
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json() as { ok?: boolean; dev_otp?: string };
    assert.equal(okBody.ok, true);
    assert.match(okBody.dev_otp ?? "", /^\d{6}$/);
    const vcCount = db.db
      .prepare("SELECT COUNT(*) AS c FROM verification_codes WHERE target = ?")
      .get("chain@example.com") as { c: number };
    assert.equal(Number(vcCount.c), 1);
    const bucketCount = db.db
      .prepare("SELECT COUNT(*) AS c FROM auth_rate_limits")
      .get() as { c: number };
    assert.ok(Number(bucketCount.c) >= 1);

    // 5) 重复执行全部迁移（含两条 ALTER 补列）不报错、不丢数据
    const beforeFeedback = JSON.stringify(
      db.db.prepare("SELECT * FROM feedbacks WHERE feedback_id = ?").get("chain-fb-1"),
    );
    const rerun = applyMigrationsToSqlite(db.db, MIGRATIONS, ROOT);
    for (const outcome of rerun) {
      assert.deepEqual(outcome.applied, [], `${outcome.file} 重跑不应再新增列`);
    }
    assert.ok(
      rerun
        .find((o) => o.file.endsWith("add-user-id-columns.sql"))
        ?.skipped.includes("events.user_id"),
      "events.user_id 已存在时应跳过",
    );
    assert.equal(
      JSON.stringify(db.db.prepare("SELECT * FROM feedbacks WHERE feedback_id = ?").get("chain-fb-1")),
      beforeFeedback,
      "重复迁移不应丢/改已有反馈数据",
    );
    const userCount = db.db.prepare("SELECT COUNT(*) AS c FROM users").get() as { c: number };
    assert.equal(Number(userCount.c), 1);
  } finally {
    db.close();
  }
});

test("旧库已跑过缺 user_id 的旧版 add-feedback：全量迁移补齐 feedbacks.user_id 且可重复执行", async () => {
  const db = new D1Memory(OLD_SCHEMA);
  try {
    // 模拟 2026-12-27 修复前跑过旧版 add-feedback.sql 的库：feedbacks 已存在但没有 user_id 列
    db.db.exec(`
      CREATE TABLE feedbacks (
        feedback_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'question',
        title TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        contact TEXT NOT NULL DEFAULT '',
        reporter TEXT NOT NULL DEFAULT '',
        user_name TEXT NOT NULL DEFAULT '',
        user_email TEXT NOT NULL DEFAULT '',
        app_version TEXT NOT NULL DEFAULT '',
        os_info TEXT NOT NULL DEFAULT '',
        page TEXT NOT NULL DEFAULT '',
        last_error TEXT NOT NULL DEFAULT '',
        screenshot_cnt INTEGER NOT NULL DEFAULT 0,
        screenshot_note TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open',
        admin_note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE feedback_screenshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        feedback_id TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        content_type TEXT NOT NULL DEFAULT 'image/png',
        data_base64 TEXT NOT NULL DEFAULT '',
        size_bytes INTEGER NOT NULL DEFAULT 0,
        storage TEXT NOT NULL DEFAULT 'd1',
        object_key TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      INSERT INTO feedbacks (feedback_id, title, description, created_at, updated_at)
      VALUES ('old-fb-1', '旧反馈', '旧库既有数据', 1, 1);
    `);
    assert.ok(!columns(db, "feedbacks").includes("user_id"));

    const first = applyMigrationsToSqlite(db.db, MIGRATIONS, ROOT);
    const colsResult = first.find((o) => o.file.endsWith("add-user-id-columns.sql"));
    assert.ok(colsResult.applied.includes("feedbacks.user_id"));
    assert.ok(columns(db, "feedbacks").includes("user_id"));
    const oldRow = db.db
      .prepare("SELECT user_id, title FROM feedbacks WHERE feedback_id = 'old-fb-1'")
      .get() as { user_id: string; title: string };
    assert.equal(oldRow.user_id, "", "旧反馈行的新列默认空串");
    assert.equal(oldRow.title, "旧反馈");

    // 重复执行不报错、不阻断、不丢旧数据
    const second = applyMigrationsToSqlite(db.db, MIGRATIONS, ROOT);
    for (const outcome of second) assert.deepEqual(outcome.applied, []);
    assert.equal(
      (db.db.prepare("SELECT title FROM feedbacks WHERE feedback_id = 'old-fb-1'").get() as { title: string }).title,
      "旧反馈",
    );

    // 补齐后 Worker 带 Bearer 提交反馈真实入库 user_id 成功
    await addUserWithToken(db, {
      userId: "u_old_db_user",
      email: "olddb@example.com",
      token: "old-db-token",
    });
    const res = await postFeedback(
      db,
      feedbackBody({ feedback_id: "old-db-new-fb" }),
      { authorization: "Bearer old-db-token" },
    );
    assert.equal(res.status, 201);
    const row = db.db
      .prepare("SELECT user_id FROM feedbacks WHERE feedback_id = 'old-db-new-fb'")
      .get() as { user_id: string };
    assert.equal(row.user_id, "u_old_db_user");
  } finally {
    db.close();
  }
});

test("新库只跑 schema.sql（不跑迁移）也满足同一套 Worker 行为", async () => {
  const db = new D1Memory(schema);
  try {
    await addUserWithToken(db, {
      userId: "u_fresh_user",
      email: "fresh@example.com",
      token: "fresh-valid-token",
    });
    const fbRes = await postFeedback(
      db,
      feedbackBody({ feedback_id: "fresh-fb-1" }),
      { authorization: "Bearer fresh-valid-token" },
    );
    assert.equal(fbRes.status, 201);
    const row = db.db
      .prepare("SELECT user_id FROM feedbacks WHERE feedback_id = ?")
      .get("fresh-fb-1") as { user_id: string };
    assert.equal(row.user_id, "u_fresh_user");

    const listRes = await worker.fetch(
      new Request("https://telemetry.example/api/feedbacks", {
        headers: { authorization: "Bearer dash-secret" },
      }),
      makeEnv(db),
      ctx,
    );
    assert.equal(listRes.status, 200);

    const otpRes = await postOtpSend(db, "fresh@example.com", {
      OTP_HMAC_SECRET: "test-otp-hmac-secret-32-bytes-ok",
      DEV_OTP_ECHO: "1",
    });
    assert.equal(otpRes.status, 200);
  } finally {
    db.close();
  }
});

test("漏跑 add-auth-tables：Bearer 关联失败且 otp/send 缺表给出清晰 503", async () => {
  const db = new D1Memory(OLD_SCHEMA);
  try {
    applyMigrationsToSqlite(
      db.db,
      MIGRATIONS.filter((f) => !f.includes("add-auth-tables")),
      ROOT,
    );
    // 没有 users/auth_tokens 表：带 Bearer 的反馈仍 201，但 user_id 关联不到（静默变空串）
    const fbRes = await postFeedback(
      db,
      feedbackBody({ feedback_id: "no-auth-fb" }),
      { authorization: "Bearer any-token" },
    );
    assert.equal(fbRes.status, 201);
    const row = db.db
      .prepare("SELECT user_id FROM feedbacks WHERE feedback_id = ?")
      .get("no-auth-fb") as { user_id: string };
    assert.equal(row.user_id, "", "缺 auth 表时无法解析 Bearer → user_id 丢失");

    // 配置齐全的 otp/send 打到缺表，返回 503 且错误日志明确指向缺失的 verification_codes
    const { result, errors } = await withConsoleErrorCapture(() =>
      postOtpSend(db, "no-auth@example.com", {
        OTP_HMAC_SECRET: "test-otp-hmac-secret-32-bytes-ok",
        DEV_OTP_ECHO: "1",
      }),
    );
    assert.equal(result.status, 503);
    assert.match(errors.join("\n"), /verification_codes/i);
  } finally {
    db.close();
  }
});

test("漏跑 add-user-identity：/api/send 写入 user_name/user_email 缺列，503 且日志清晰", async () => {
  const db = new D1Memory(OLD_SCHEMA);
  try {
    applyMigrationsToSqlite(
      db.db,
      MIGRATIONS.filter((f) => !f.includes("add-user-identity")),
      ROOT,
    );
    const { result, errors } = await withConsoleErrorCapture(() =>
      postSendEvent(db, eventEnvelope()),
    );
    assert.equal(result.status, 503);
    assert.match(errors.join("\n"), /user_name/i);
  } finally {
    db.close();
  }
});

test("漏跑 add-feedback：迁移顺序检查直接报错；不跑反馈迁移时 /api/feedback 缺表 503", async () => {
  // 1) 按固定顺序应用时，缺 add-feedback 会让后续 add-user-id-columns 找不到 feedbacks 表
  const chainDb = new D1Memory(OLD_SCHEMA);
  try {
    const withoutFeedback = MIGRATIONS.filter((f) => !f.includes("add-feedback"));
    assert.throws(
      () => applyMigrationsToSqlite(chainDb.db, withoutFeedback, ROOT),
      /feedbacks.*不存在|表 feedbacks/i,
      "缺 add-feedback 时迁移助手应给出清晰错误（而不是裸 duplicate/no such table）",
    );
  } finally {
    chainDb.close();
  }

  // 2) 只跑 auth + identity（没有 feedbacks 表）：配好的 otp/send 可用，
  //    但 POST /api/feedback 会明确因缺 feedbacks 表返回 503
  const db = new D1Memory(OLD_SCHEMA);
  try {
    applyMigrationsToSqlite(
      db.db,
      MIGRATIONS.filter((f) => f.includes("add-auth-tables") || f.includes("add-user-identity")),
      ROOT,
    );
    const otpRes = await postOtpSend(db, "no-fb@example.com", {
      OTP_HMAC_SECRET: "test-otp-hmac-secret-32-bytes-ok",
      DEV_OTP_ECHO: "1",
    });
    assert.equal(otpRes.status, 200);

    const { result, errors } = await withConsoleErrorCapture(() =>
      postFeedback(db, feedbackBody({ feedback_id: "no-fb-table" })),
    );
    assert.equal(result.status, 503);
    assert.match(errors.join("\n"), /feedbacks/i);
  } finally {
    db.close();
  }
});

test("漏跑 add-user-id-columns：events 缺 user_id，/api/send 503 且日志清晰", async () => {
  const db = new D1Memory(OLD_SCHEMA);
  try {
    applyMigrationsToSqlite(
      db.db,
      MIGRATIONS.filter((f) => !f.includes("add-user-id-columns")),
      ROOT,
    );
    const { result, errors } = await withConsoleErrorCapture(() =>
      postSendEvent(db, eventEnvelope()),
    );
    assert.equal(result.status, 503);
    assert.match(errors.join("\n"), /user_id/i);
  } finally {
    db.close();
  }
});

test("文档固化迁移顺序/绑定名 DB/测试配置，且不再指导用库名 telemetry-db 执行迁移", () => {
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  const handoff = fs.readFileSync(
    path.join(ROOT, "..", "docs", "telemetry-handoff.md"),
    "utf8",
  );
  const names = MIGRATIONS.map((f) => path.basename(f));

  for (const [label, doc] of [["README.md", readme], ["docs/telemetry-handoff.md", handoff]] as const) {
    for (const name of names) {
      assert.ok(doc.includes(name), `${label} 必须引用迁移文件 ${name}`);
    }
    const positions = names.map((name) => doc.indexOf(name));
    assert.ok(positions.every((p) => p >= 0));
    assert.deepEqual(
      [...positions].sort((a, b) => a - b),
      positions,
      `${label} 中迁移文件首次出现顺序必须是 add-auth-tables → add-user-identity → add-feedback → add-user-id-columns`,
    );
    assert.doesNotMatch(
      doc,
      /d1\s+execute\s+telemetry-db/,
      `${label} 不得再出现用库名 telemetry-db 执行迁移的示例`,
    );
    assert.match(doc, /--db\s+DB/, `${label} 迁移命令应使用绑定名 DB`);
  }

  assert.match(readme, /wrangler\.test\.toml/, "README 必须注明测试环境配置 wrangler.test.toml");
  assert.match(readme, /scripts\/d1-migrate\.mjs/, "README 应说明迁移助手用法");
  assert.match(
    readme,
    /d1\s+execute\s+DB\b/,
    "README 示例用绑定名 DB 的 wrangler d1 execute",
  );
  assert.match(handoff, /scripts\/d1-migrate\.mjs|--db\s+DB/);

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  assert.match(
    pkg.scripts.test,
    /test\/migration-chain\.test\.ts/,
    "package.json test 必须纳入新增迁移链集成测试",
  );
});

test("迁移助手 CLI 拒绝数据库名 telemetry-db / 未指定 remote-local", () => {
  const script = path.join(ROOT, "scripts", "d1-migrate.mjs");
  const badDb = spawnSync(process.execPath, [script, "--remote", "--db", "telemetry-db"], {
    encoding: "utf8",
  });
  assert.notEqual(badDb.status, 0);
  assert.match(badDb.stderr, /绑定名\s*DB|telemetry-db/);

  const noTarget = spawnSync(process.execPath, [script, "--db", "DB"], { encoding: "utf8" });
  assert.notEqual(noTarget.status, 0);
  assert.match(noTarget.stderr, /--remote.*--local/);
});
