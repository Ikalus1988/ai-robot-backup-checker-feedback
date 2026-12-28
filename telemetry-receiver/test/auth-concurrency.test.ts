import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import worker, { type Env } from "../src/index.ts";
import { makeD1 } from "./d1-adapter.ts";
import type { EmailSender } from "../src/email.ts";

const schemaSql = fs.readFileSync(path.resolve("schema.sql"), "utf8");
const ctx = { waitUntil() {} } as unknown as ExecutionContext;
const DEVICE_ID = "12345678-1234-4123-8123-123456789abc";
const DEFAULT_IP = "203.0.113.10";

async function generateTestP256Jwk(): Promise<string> {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const privJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return JSON.stringify(privJwk);
}

class MockEmailSender implements EmailSender {
  sent: Array<{ to: string; code: string; expiresMinutes: number }> = [];
  shouldFail = false;

  async sendOtp(to: string, code: string, expiresMinutes: number) {
    if (this.shouldFail) return { ok: false, error: "mock_fail" };
    this.sent.push({ to, code, expiresMinutes });
    return { ok: true };
  }
}

async function setupEnv() {
  // 打开 interleave：每次 SQL 前让出宏任务，制造真实 await 交错
  const { db, asD1 } = makeD1(schemaSql, { interleave: true });
  const signingKeyJwk = await generateTestP256Jwk();
  const mailer = new MockEmailSender();
  const env: Env = {
    DB: asD1,
    WEBSITE_ID: "robot-backup-checker",
    GATE_REQ_DAY: "100000",
    GATE_EVT_DAY: "100000",
    GATE_RETENTION_BACKLOG_ROWS: "1000",
    RETENTION_DAYS: "90",
    DASHBOARD_TOKEN: "dash-secret",
    INGEST_KEY: "ingest-secret",
    RATE_LIMIT_PER_MIN: "1000",
    DEVICE_LIMIT_PER_HOUR: "1000",
    VERSION_DIMENSION_MODE: "by_device_max",
    FEEDBACK_RATE_LIMIT_PER_MIN: "1000",
    FEEDBACK_DEVICE_LIMIT_PER_HOUR: "1000",
    FEEDBACK_NO_DEVICE_LIMIT_PER_HOUR: "1000",
    FEEDBACK_GATE_PER_DAY: "1000",
    FEEDBACK_RETENTION_DAYS: "90",
    OTP_HMAC_SECRET: "test-otp-hmac-secret-32-bytes-ok",
    LEASE_SIGNING_KEY: signingKeyJwk,
    __EMAIL_SENDER: mailer,
  };
  return { db, env, mailer };
}

function reqJson(
  urlPath: string,
  method: string,
  body: unknown,
  headers: Record<string, string> = {},
): Request {
  return new Request(`https://telemetry.misakanet.org${urlPath}`, {
    method,
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": DEFAULT_IP,
      origin: "https://tauri.localhost",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function postSend(env: Env, email: string, ip = DEFAULT_IP): Promise<Response> {
  return worker.fetch(
    reqJson(
      "/api/auth/otp/send",
      "POST",
      { channel: "email", target: email, device_id: DEVICE_ID },
      { "cf-connecting-ip": ip },
    ),
    env,
    ctx,
  );
}

function postVerify(env: Env, email: string, code: string, ip = DEFAULT_IP): Promise<Response> {
  return worker.fetch(
    reqJson(
      "/api/auth/otp/verify",
      "POST",
      { channel: "email", target: email, code, device_id: DEVICE_ID },
      { "cf-connecting-ip": ip },
    ),
    env,
    ctx,
  );
}

function getBucket(db: ReturnType<typeof makeD1>["db"], key: string) {
  return db.db
    .prepare("SELECT bucket_key, count, window_start FROM auth_rate_limits WHERE bucket_key = ?")
    .get(key) as { bucket_key: string; count: number; window_start: number } | undefined;
}

test("并发 8 个错码：attempts 原子累加到 5 并作废，随后正确码也被 TOO_MANY_ATTEMPTS 拒绝", async () => {
  const { db, env, mailer } = await setupEnv();
  try {
    const sendRes = await postSend(env, "race-wrong@example.com");
    assert.equal(sendRes.status, 200);
    assert.equal(mailer.sent.length, 1);
    const realCode = mailer.sent[0].code;
    const wrongCode = realCode === "000000" ? "111111" : "000000";

    const responses = await Promise.all(
      Array.from({ length: 8 }, () => postVerify(env, "race-wrong@example.com", wrongCode)),
    );
    const bodies = await Promise.all(
      responses.map((r) => r.json() as Promise<{ error_code: string }>),
    );
    for (const r of responses) assert.equal(r.status, 401);
    for (const b of bodies) {
      assert.ok(
        b.error_code === "INVALID_CODE" || b.error_code === "TOO_MANY_ATTEMPTS",
        `unexpected error_code=${b.error_code}`,
      );
    }
    assert.ok(
      bodies.some((b) => b.error_code === "TOO_MANY_ATTEMPTS"),
      "并发 8 次后必须出现 TOO_MANY_ATTEMPTS",
    );

    const row = db.db
      .prepare("SELECT id, attempts, consumed FROM verification_codes WHERE target = ?")
      .get("race-wrong@example.com") as { id: number; attempts: number; consumed: number };
    assert.equal(Number(row.attempts), 5, "attempts 必须精确停在 5");
    assert.equal(Number(row.consumed), 1, "达到上限后必须同步作废");
    assert.equal(
      Number((db.db.prepare("SELECT COUNT(*) AS n FROM verification_codes").get() as { n: number }).n),
      1,
    );
    assert.equal(
      Number((db.db.prepare("SELECT COUNT(*) AS n FROM auth_tokens").get() as { n: number }).n),
      0,
    );

    // 第 6 次即使输入正确验证码也必须被拒（TOO_MANY_ATTEMPTS）
    const correctRes = await postVerify(env, "race-wrong@example.com", realCode);
    assert.equal(correctRes.status, 401);
    assert.equal(
      (await correctRes.json() as { error_code: string }).error_code,
      "TOO_MANY_ATTEMPTS",
    );
    const afterRow = db.db
      .prepare("SELECT attempts, consumed FROM verification_codes WHERE id = ?")
      .get(row.id) as { attempts: number; consumed: number };
    assert.equal(Number(afterRow.attempts), 5);
    assert.equal(Number(afterRow.consumed), 1);
  } finally {
    db.close();
  }
});

test("并发 5 个同邮箱 otp/send：仅 1 个 200，其余 429 COOLDOWN，桶计数不超限", async () => {
  const { db, env, mailer } = await setupEnv();
  try {
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => postSend(env, "same-email@example.com")),
    );
    const bodies = await Promise.all(
      responses.map((r) => r.json() as Promise<{ ok?: boolean; error_code?: string; daily_remaining?: number }>),
    );
    const okBodies = responses.filter((r) => r.status === 200);
    assert.equal(okBodies.length, 1);
    assert.equal(responses.filter((r) => r.status === 429).length, 4);
    for (let i = 0; i < responses.length; i++) {
      if (responses[i].status === 200) {
        assert.equal(bodies[i].ok, true);
        assert.equal(bodies[i].daily_remaining, 4);
      } else {
        assert.equal(responses[i].status, 429);
        assert.equal(bodies[i].error_code, "COOLDOWN");
      }
    }
    assert.equal(mailer.sent.length, 1, "只应发出 1 封邮件");
    assert.equal(
      Number(
        (db.db.prepare("SELECT COUNT(*) AS n FROM verification_codes WHERE target = ?").get(
          "same-email@example.com",
        ) as { n: number }).n,
      ),
      1,
    );

    const nowSec = Math.floor(Date.now() / 1000);
    const dayWindow = Math.floor(nowSec / 86400) * 86400;
    const hourWindow = Math.floor(nowSec / 3600) * 3600;
    const day = new Date(dayWindow * 1000).toISOString().slice(0, 10);

    const emailDay = getBucket(db, `email_day:${day}:same-email@example.com`);
    const ipSend = getBucket(db, `ip_send_hr:${DEFAULT_IP}`);
    const globalDay = getBucket(db, `global_email_day:${day}`);
    assert.equal(Number(emailDay?.count), 1);
    assert.equal(Number(emailDay?.window_start), dayWindow);
    assert.equal(Number(ipSend?.count), 1);
    assert.equal(Number(ipSend?.window_start), hourWindow);
    assert.equal(Number(globalDay?.count), 1);
    assert.equal(Number(globalDay?.window_start), dayWindow);
  } finally {
    db.close();
  }
});

test("并发 95 个跨 IP 不同邮箱 otp/send：全局日配额精确 90 成功、5 个 429，失败请求不泄漏占额", async () => {
  const { db, env, mailer } = await setupEnv();
  try {
    const total = 95;
    const responses = await Promise.all(
      Array.from({ length: total }, (_, i) =>
        postSend(env, `global-${i}@example.com`, `203.0.113.${i + 1}`),
      ),
    );
    let okCount = 0;
    for (const r of responses) {
      if (r.status === 200) {
        okCount++;
      } else {
        assert.equal(r.status, 429);
        const body = await r.json() as { error_code: string; retry_after: number };
        assert.equal(body.error_code, "RATE_LIMITED");
        assert.ok(body.retry_after >= 1);
      }
    }
    assert.equal(okCount, 90);
    assert.equal(responses.filter((r) => r.status === 429).length, 5);
    assert.equal(mailer.sent.length, 90);

    assert.equal(
      Number((db.db.prepare("SELECT COUNT(*) AS n FROM verification_codes").get() as { n: number }).n),
      90,
    );
    assert.equal(
      Number(
        (db.db.prepare("SELECT COUNT(*) AS n FROM verification_codes WHERE consumed = 0").get() as {
          n: number;
        }).n,
      ),
      90,
    );

    const nowSec = Math.floor(Date.now() / 1000);
    const dayWindow = Math.floor(nowSec / 86400) * 86400;
    const day = new Date(dayWindow * 1000).toISOString().slice(0, 10);
    const globalRow = getBucket(db, `global_email_day:${day}`);
    assert.equal(Number(globalRow?.count), 90);
    assert.equal(Number(globalRow?.window_start), dayWindow);

    const rows = db.db
      .prepare("SELECT bucket_key, count FROM auth_rate_limits")
      .all() as Array<{ bucket_key: string; count: number }>;
    const emailDayRows = rows.filter((r) => r.bucket_key.startsWith("email_day:"));
    const ipRows = rows.filter((r) => r.bucket_key.startsWith("ip_send_hr:"));
    assert.equal(emailDayRows.filter((r) => Number(r.count) > 0).length, 90);
    assert.equal(ipRows.filter((r) => Number(r.count) > 0).length, 90);
    for (const r of emailDayRows) assert.ok(Number(r.count) <= 1, `${r.bucket_key} 计数=${r.count}`);
    for (const r of ipRows) assert.ok(Number(r.count) <= 1, `${r.bucket_key} 计数=${r.count}`);
  } finally {
    db.close();
  }
});

test("并发 5 个不同邮箱同 IP：IP 小时限 10 原子生效，失败请求补偿邮箱日桶并删除占位行", async () => {
  const { db, env, mailer } = await setupEnv();
  try {
    const ip = "198.51.100.20";
    const nowSec = Math.floor(Date.now() / 1000);
    const hourWindow = Math.floor(nowSec / 3600) * 3600;
    db.db
      .prepare(
        "INSERT OR REPLACE INTO auth_rate_limits (bucket_key, count, window_start, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run(`ip_send_hr:${ip}`, 9, hourWindow, nowSec);

    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, i) => postSend(env, `ip-limit-${i}@example.com`, ip)),
    );
    let okCount = 0;
    for (const r of responses) {
      if (r.status === 200) {
        okCount++;
      } else {
        assert.equal(r.status, 429);
        const body = await r.json() as { error_code: string };
        assert.equal(body.error_code, "RATE_LIMITED");
      }
    }
    assert.equal(okCount, 1);
    assert.equal(responses.filter((r) => r.status === 429).length, 4);
    assert.equal(mailer.sent.length, 1);

    const ipRow = getBucket(db, `ip_send_hr:${ip}`);
    assert.equal(Number(ipRow?.count), 10);
    assert.equal(Number(ipRow?.window_start), hourWindow);
    assert.equal(
      Number((db.db.prepare("SELECT COUNT(*) AS n FROM verification_codes").get() as { n: number }).n),
      1,
    );

    const rows = db.db
      .prepare("SELECT bucket_key, count FROM auth_rate_limits WHERE bucket_key LIKE 'email_day:%'")
      .all() as Array<{ bucket_key: string; count: number }>;
    assert.equal(rows.filter((r) => Number(r.count) > 0).length, 1);
    for (const r of rows) assert.ok(Number(r.count) <= 1, `${r.bucket_key} 计数=${r.count}`);
  } finally {
    db.close();
  }
});

test("并发 35 次校验同 IP：IP 小时校验桶 30 上限精确，超出返回 429", async () => {
  const { db, env } = await setupEnv();
  try {
    const ip = "198.51.100.40";
    const responses = await Promise.all(
      Array.from({ length: 35 }, () =>
        postVerify(env, "verify-limit@example.com", "000000", ip),
      ),
    );
    assert.equal(responses.filter((r) => r.status === 401).length, 30);
    assert.equal(responses.filter((r) => r.status === 429).length, 5);
    for (const r of responses) {
      if (r.status === 429) {
        assert.equal((await r.json() as { error_code: string }).error_code, "RATE_LIMITED");
      }
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const hourWindow = Math.floor(nowSec / 3600) * 3600;
    const row = getBucket(db, `ip_verify_hr:${ip}`);
    assert.equal(Number(row?.count), 30);
    assert.equal(Number(row?.window_start), hourWindow);
  } finally {
    db.close();
  }
});

test("串行正常发码/校验仍 200；发信失败回滚占位与配额，不产生永久冷却", async () => {
  const { db, env, mailer } = await setupEnv();
  try {
    mailer.shouldFail = true;
    const failRes = await postSend(env, "serial@example.com");
    assert.equal(failRes.status, 500);
    assert.equal((await failRes.json() as { error_code: string }).error_code, "EMAIL_SEND_FAILED");
    assert.equal(mailer.sent.length, 0);
    assert.equal(
      Number((db.db.prepare("SELECT COUNT(*) AS n FROM verification_codes").get() as { n: number }).n),
      0,
      "发信失败必须删除冷却占位行",
    );
    const sumAfterFail = db.db
      .prepare("SELECT COALESCE(SUM(count), 0) AS total FROM auth_rate_limits")
      .get() as { total: number };
    assert.equal(Number(sumAfterFail.total), 0, "发信失败必须补偿全部已占配额");

    mailer.shouldFail = false;
    const okRes = await postSend(env, "serial@example.com");
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json() as { ok: boolean; daily_remaining: number };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.daily_remaining, 4);
    assert.equal(mailer.sent.length, 1);
    const code = mailer.sent[0].code;

    const vcRow = db.db
      .prepare("SELECT attempts, consumed FROM verification_codes WHERE target = ?")
      .get("serial@example.com") as { attempts: number; consumed: number };
    assert.equal(Number(vcRow.attempts), 0);
    assert.equal(Number(vcRow.consumed), 0);

    const nowSec = Math.floor(Date.now() / 1000);
    const dayWindow = Math.floor(nowSec / 86400) * 86400;
    const hourWindow = Math.floor(nowSec / 3600) * 3600;
    const day = new Date(dayWindow * 1000).toISOString().slice(0, 10);
    assert.equal(Number(getBucket(db, `email_day:${day}:serial@example.com`)?.count), 1);
    assert.equal(Number(getBucket(db, `ip_send_hr:${DEFAULT_IP}`)?.count), 1);
    assert.equal(Number(getBucket(db, `global_email_day:${day}`)?.count), 1);

    // 成功后立即再次发送 → 60s 冷却计时正确
    const cdRes = await postSend(env, "serial@example.com");
    assert.equal(cdRes.status, 429);
    const cdBody = await cdRes.json() as { error_code: string; retry_after: number };
    assert.equal(cdBody.error_code, "COOLDOWN");
    assert.ok(cdBody.retry_after >= 1 && cdBody.retry_after <= 60);
    assert.equal(mailer.sent.length, 1);
    assert.equal(Number(getBucket(db, `email_day:${day}:serial@example.com`)?.count), 1);

    // 串行正确验证仍 200，重放仍被拒
    const verifyRes = await postVerify(env, "serial@example.com", code);
    assert.equal(verifyRes.status, 200);
    const verifyJson = await verifyRes.json() as { ok: boolean; access_token: string };
    assert.equal(verifyJson.ok, true);
    assert.equal(verifyJson.access_token.length, 64);
    const replayRes = await postVerify(env, "serial@example.com", code);
    assert.equal(replayRes.status, 401);
    assert.equal((await replayRes.json() as { error_code: string }).error_code, "INVALID_CODE");
  } finally {
    db.close();
  }
});

test("跨小时/日窗口重置正确；邮箱日限 5 次边界精确（实际计数 4→5 后第 6 次 429）", async () => {
  const { db, env, mailer } = await setupEnv();
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const dayWindow = Math.floor(nowSec / 86400) * 86400;
    const hourWindow = Math.floor(nowSec / 3600) * 3600;
    const day = new Date(dayWindow * 1000).toISOString().slice(0, 10);
    const prevDayWindow = dayWindow - 86400;
    const prevDay = new Date(prevDayWindow * 1000).toISOString().slice(0, 10);
    const prevHourWindow = hourWindow - 3600;

    // 旧窗口的桶：同 key 旧 window_start（应重置为 1）；旧日 key（不应影响新日）
    const ip = "198.51.100.30";
    db.db
      .prepare(
        "INSERT OR REPLACE INTO auth_rate_limits (bucket_key, count, window_start, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run(`ip_send_hr:${ip}`, 10, prevHourWindow, nowSec);
    db.db
      .prepare(
        "INSERT OR REPLACE INTO auth_rate_limits (bucket_key, count, window_start, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run(`email_day:${day}:window-reset@example.com`, 5, prevDayWindow, nowSec);
    db.db
      .prepare(
        "INSERT OR REPLACE INTO auth_rate_limits (bucket_key, count, window_start, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run(`global_email_day:${prevDay}`, 90, prevDayWindow, nowSec);

    const resetRes = await postSend(env, "window-reset@example.com", ip);
    assert.equal(resetRes.status, 200);
    assert.equal(mailer.sent.length, 1);
    assert.equal(Number(getBucket(db, `ip_send_hr:${ip}`)?.count), 1);
    assert.equal(Number(getBucket(db, `ip_send_hr:${ip}`)?.window_start), hourWindow);
    assert.equal(Number(getBucket(db, `email_day:${day}:window-reset@example.com`)?.count), 1);
    assert.equal(Number(getBucket(db, `email_day:${day}:window-reset@example.com`)?.window_start), dayWindow);
    assert.equal(Number(getBucket(db, `global_email_day:${day}`)?.count), 1);
    assert.equal(Number(getBucket(db, `global_email_day:${day}`)?.window_start), dayWindow);
    assert.equal(Number(getBucket(db, `global_email_day:${prevDay}`)?.count), 90);

    // 日限边界：已有 4 条，串行成功 1 条到 5；跨过冷却后再发应 429 DAILY_LIMIT 且计数不再增加
    const email2 = "daily-boundary@example.com";
    const dayKey2 = `email_day:${day}:${email2}`;
    db.db
      .prepare(
        "INSERT OR REPLACE INTO auth_rate_limits (bucket_key, count, window_start, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run(dayKey2, 4, dayWindow, nowSec);

    const fifthRes = await postSend(env, email2, "198.51.100.31");
    assert.equal(fifthRes.status, 200);
    assert.equal((await fifthRes.json() as { daily_remaining: number }).daily_remaining, 0);
    assert.equal(Number(getBucket(db, dayKey2)?.count), 5);
    assert.equal(mailer.sent.filter((m) => m.to === email2).length, 1);

    db.db
      .prepare("UPDATE verification_codes SET created_at = ? WHERE target = ?")
      .run(nowSec - 120, email2);
    const sixthRes = await postSend(env, email2, "198.51.100.31");
    assert.equal(sixthRes.status, 429);
    assert.equal((await sixthRes.json() as { error_code: string }).error_code, "DAILY_LIMIT");
    assert.equal(Number(getBucket(db, dayKey2)?.count), 5);
    assert.equal(mailer.sent.filter((m) => m.to === email2).length, 1);
  } finally {
    db.close();
  }
});
