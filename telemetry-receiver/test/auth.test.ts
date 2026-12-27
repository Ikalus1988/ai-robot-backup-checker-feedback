import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import worker, { type Env } from "../src/index.ts";
import { makeD1 } from "./d1-adapter.ts";
import {
  base64UrlDecode,
  deriveLeasePublicKeyB64Url,
  verifyOfflineLease,
} from "../src/auth-crypto.ts";
import type { EmailSender } from "../src/email.ts";

const schemaSql = fs.readFileSync(path.resolve("schema.sql"), "utf8");
const ctx = { waitUntil() {} } as unknown as ExecutionContext;
const DEVICE_ID = "12345678-1234-4123-8123-123456789abc";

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

async function setupEnv(overrides: Partial<Env> = {}) {
  const { db, asD1 } = makeD1(schemaSql);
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
    ...overrides,
  };
  return { db, env, mailer, signingKeyJwk };
}

function reqJson(
  urlPath: string,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Request {
  return new Request(`https://telemetry.misakanet.org${urlPath}`, {
    method,
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": "203.0.113.10",
      origin: "https://tauri.localhost",
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test("CORS preflight 与 Tauri WebView2 Origin 兼容", async () => {
  const { db, env } = await setupEnv();
  try {
    const pre = await worker.fetch(
      new Request("https://telemetry.misakanet.org/api/auth/otp/send", {
        method: "OPTIONS",
        headers: { origin: "https://tauri.localhost" },
      }),
      env,
      ctx,
    );
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get("access-control-allow-origin"), "https://tauri.localhost");
    assert.match(pre.headers.get("access-control-allow-headers") ?? "", /Authorization/);
  } finally {
    db.close();
  }
});

test("OTP 完整登录/注册流程 + 真实 P-256 离线许可签发与验签 + /healthz 公钥一致", async () => {
  const { db, env, mailer, signingKeyJwk } = await setupEnv();
  try {
    // 1. /healthz 暴露 auth_enabled 与 65 字节 SEC1 公钥，不含私钥
    const healthResp = await worker.fetch(
      new Request("https://telemetry.misakanet.org/healthz"),
      env,
      ctx,
    );
    assert.equal(healthResp.status, 200);
    const health = await healthResp.json() as Record<string, unknown>;
    assert.equal(health.auth_enabled, true);
    assert.equal(typeof health.lease_pubkey, "string");
    const pubBytes = base64UrlDecode(health.lease_pubkey as string);
    assert.equal(pubBytes.length, 65);
    assert.equal(pubBytes[0], 0x04);
    assert.equal(health.lease_pubkey, deriveLeasePublicKeyB64Url(signingKeyJwk));
    assert.ok(!JSON.stringify(health).includes('"d"'));

    // 2. SMS 通道返回 400 SMS_NOT_CONFIGURED
    const smsResp = await worker.fetch(
      reqJson("/api/auth/otp/send", "POST", { channel: "sms", target: "13800138000", device_id: DEVICE_ID }),
      env,
      ctx,
    );
    assert.equal(smsResp.status, 400);
    assert.equal((await smsResp.json() as { error_code: string }).error_code, "SMS_NOT_CONFIGURED");

    // 3. 发送邮箱验证码（无需 X-Ingest-Key）
    const sendResp = await worker.fetch(
      reqJson("/api/auth/otp/send", "POST", { channel: "email", target: "Alice@Example.com", device_id: DEVICE_ID }),
      env,
      ctx,
    );
    assert.equal(sendResp.status, 200);
    assert.equal(sendResp.headers.get("access-control-allow-origin"), "https://tauri.localhost");
    const sendJson = await sendResp.json() as Record<string, unknown>;
    assert.equal(sendJson.ok, true);
    assert.equal(sendJson.masked_target, "al***@example.com");
    assert.equal(sendJson.expires_in, 300);
    assert.equal(sendJson.cooldown_seconds, 60);
    assert.equal(sendJson.daily_remaining, 4);
    assert.equal(mailer.sent.length, 1);
    const code = mailer.sent[0].code;
    assert.match(code, /^\d{6}$/);

    // 确认 D1 中绝不存明文验证码
    const vcRow = db.db.prepare("SELECT code_hash FROM verification_codes LIMIT 1").get() as { code_hash: string };
    assert.notEqual(vcRow.code_hash, code);
    assert.equal(vcRow.code_hash.length, 64);

    // 4. 校验验证码并登录/注册合一
    const verifyResp = await worker.fetch(
      reqJson("/api/auth/otp/verify", "POST", {
        channel: "email",
        target: "alice@example.com",
        code,
        device_id: DEVICE_ID,
        device_name: "app",
        nickname: "",
      }),
      env,
      ctx,
    );
    assert.equal(verifyResp.status, 200);
    const verifyJson = await verifyResp.json() as {
      ok: boolean;
      access_token: string;
      token_expires_at: number;
      user: { user_id: string; email: string; nickname: string; has_avatar: boolean };
      offline_lease: string;
      lease_expires_at: number;
      server_time: number;
      is_new_user: boolean;
    };
    assert.equal(verifyJson.ok, true);
    assert.equal(verifyJson.is_new_user, true);
    assert.match(verifyJson.user.user_id, /^u_[0-9a-f]{12}$/);
    assert.equal(verifyJson.user.email, "alice@example.com");
    assert.equal(verifyJson.user.nickname, "alice");
    assert.equal(verifyJson.user.has_avatar, false);
    assert.equal(verifyJson.access_token.length, 64);

    // 确认 D1 auth_tokens 不存明文 token
    const tokRow = db.db.prepare("SELECT token_hash FROM auth_tokens LIMIT 1").get() as { token_hash: string };
    assert.notEqual(tokRow.token_hash, verifyJson.access_token);
    assert.equal(tokRow.token_hash.length, 64);

    // 5. 使用 /healthz 公钥对 offline_lease 进行真实 ECDSA P-256 验签
    const verified = await verifyOfflineLease(verifyJson.offline_lease, health.lease_pubkey as string);
    assert.equal(verified.valid, true);
    if (verified.valid) {
      assert.equal(verified.payload.v, 1);
      assert.equal(verified.payload.kid, "k1");
      assert.equal(verified.payload.uid, verifyJson.user.user_id);
      assert.equal(verified.payload.email, "alice@example.com");
      assert.equal(verified.payload.did, DEVICE_ID);
      assert.equal(verified.payload.grace_days, 14);
      assert.equal(verified.payload.exp, verifyJson.lease_expires_at);
    }

    // 篡改 payload 后验签必须失败
    const [pPart, sPart] = verifyJson.offline_lease.split(".");
    const tampered = await verifyOfflineLease(`${pPart}A.${sPart}`, health.lease_pubkey as string);
    assert.equal(tampered.valid, false);

    // 6. 重放同一验证码必须被原子消费挡住
    const replayResp = await worker.fetch(
      reqJson("/api/auth/otp/verify", "POST", {
        channel: "email",
        target: "alice@example.com",
        code,
        device_id: DEVICE_ID,
      }),
      env,
      ctx,
    );
    assert.equal(replayResp.status, 401);
    assert.equal((await replayResp.json() as { error_code: string }).error_code, "INVALID_CODE");
  } finally {
    db.close();
  }
});

test("D1 持久化限流：60s 冷却、同邮箱日限 5 条、单 IP 小时限 10 次、全局 90 封熔断", async () => {
  const { db, env } = await setupEnv();
  try {
    // 1. 冷却检查：连续发两次触发 COOLDOWN
    const r1 = await worker.fetch(
      reqJson("/api/auth/otp/send", "POST", { channel: "email", target: "bob@example.com", device_id: DEVICE_ID }),
      env,
      ctx,
    );
    assert.equal(r1.status, 200);
    const r2 = await worker.fetch(
      reqJson("/api/auth/otp/send", "POST", { channel: "email", target: "bob@example.com", device_id: DEVICE_ID }),
      env,
      ctx,
    );
    assert.equal(r2.status, 429);
    const j2 = await r2.json() as { error_code: string; retry_after: number };
    assert.equal(j2.error_code, "COOLDOWN");
    assert.ok(j2.retry_after >= 1 && j2.retry_after <= 60);

    // 2. 同邮箱日限 5 条：把时间往前拨过冷却期并把 email_day 计数置 5
    const nowSec = Math.floor(Date.now() / 1000);
    const dayWindow = Math.floor(nowSec / 86400) * 86400;
    const day = new Date(dayWindow * 1000).toISOString().slice(0, 10);
    db.db.prepare("UPDATE verification_codes SET created_at = ? WHERE target = 'bob@example.com'").run(nowSec - 120);
    db.db.prepare("UPDATE auth_rate_limits SET count = 5 WHERE bucket_key = ?").run(`email_day:${day}:bob@example.com`);
    const rDay = await worker.fetch(
      reqJson("/api/auth/otp/send", "POST", { channel: "email", target: "bob@example.com", device_id: DEVICE_ID }),
      env,
      ctx,
    );
    assert.equal(rDay.status, 429);
    assert.equal((await rDay.json() as { error_code: string }).error_code, "DAILY_LIMIT");

    // 3. 单 IP 小时限 10 次
    const hourWindow = Math.floor(nowSec / 3600) * 3600;
    db.db.prepare(
      "INSERT OR REPLACE INTO auth_rate_limits (bucket_key, count, window_start, updated_at) VALUES (?, 10, ?, ?)",
    ).run("ip_send_hr:203.0.113.10", hourWindow, nowSec);
    const rIp = await worker.fetch(
      reqJson("/api/auth/otp/send", "POST", { channel: "email", target: "carol@example.com", device_id: DEVICE_ID }),
      env,
      ctx,
    );
    assert.equal(rIp.status, 429);
    assert.equal((await rIp.json() as { error_code: string }).error_code, "RATE_LIMITED");

    // 4. 全局日配额 90 封熔断（换新 IP 和新邮箱仍被挡）
    db.db.prepare(
      "INSERT OR REPLACE INTO auth_rate_limits (bucket_key, count, window_start, updated_at) VALUES (?, 90, ?, ?)",
    ).run(`global_email_day:${day}`, dayWindow, nowSec);
    const rGlobal = await worker.fetch(
      reqJson(
        "/api/auth/otp/send",
        "POST",
        { channel: "email", target: "dave@example.com", device_id: DEVICE_ID },
        { "cf-connecting-ip": "198.51.100.77" },
      ),
      env,
      ctx,
    );
    assert.equal(rGlobal.status, 429);
    assert.equal((await rGlobal.json() as { error_code: string }).error_code, "RATE_LIMITED");
  } finally {
    db.close();
  }
});

test("OTP 错 5 次立即作废 + 过期返回 CODE_EXPIRED + 未配 RESEND_API_KEY 返回 EMAIL_NOT_CONFIGURED", async () => {
  const { db, env, mailer } = await setupEnv();
  try {
    // 未配 RESEND_API_KEY 且无注入发送器 → 500 EMAIL_NOT_CONFIGURED
    const noMailEnv: Env = { ...env, __EMAIL_SENDER: undefined, RESEND_API_KEY: undefined, DEV_OTP_ECHO: undefined };
    const noMailResp = await worker.fetch(
      reqJson("/api/auth/otp/send", "POST", { channel: "email", target: "x@example.com", device_id: DEVICE_ID }),
      noMailEnv,
      ctx,
    );
    assert.equal(noMailResp.status, 500);
    assert.equal((await noMailResp.json() as { error_code: string }).error_code, "EMAIL_NOT_CONFIGURED");

    // 发码后错 5 次作废
    await worker.fetch(
      reqJson("/api/auth/otp/send", "POST", { channel: "email", target: "err5@example.com", device_id: DEVICE_ID }),
      env,
      ctx,
    );
    const realCode = mailer.sent.at(-1)!.code;
    const wrongCode = realCode === "000000" ? "111111" : "000000";
    for (let i = 1; i <= 4; i++) {
      const r = await worker.fetch(
        reqJson("/api/auth/otp/verify", "POST", {
          channel: "email",
          target: "err5@example.com",
          code: wrongCode,
          device_id: DEVICE_ID,
        }),
        env,
        ctx,
      );
      assert.equal(r.status, 401);
      assert.equal((await r.json() as { error_code: string }).error_code, "INVALID_CODE");
    }
    const r5 = await worker.fetch(
      reqJson("/api/auth/otp/verify", "POST", {
        channel: "email",
        target: "err5@example.com",
        code: wrongCode,
        device_id: DEVICE_ID,
      }),
      env,
      ctx,
    );
    assert.equal(r5.status, 401);
    assert.equal((await r5.json() as { error_code: string }).error_code, "TOO_MANY_ATTEMPTS");

    // 即使随后输入正确验证码也被拒
    const rAfter = await worker.fetch(
      reqJson("/api/auth/otp/verify", "POST", {
        channel: "email",
        target: "err5@example.com",
        code: realCode,
        device_id: DEVICE_ID,
      }),
      env,
      ctx,
    );
    assert.equal(rAfter.status, 401);

    // 过期验证码 → CODE_EXPIRED
    await worker.fetch(
      reqJson("/api/auth/otp/send", "POST", { channel: "email", target: "exp@example.com", device_id: DEVICE_ID }),
      env,
      ctx,
    );
    const expCode = mailer.sent.at(-1)!.code;
    db.db.prepare("UPDATE verification_codes SET expires_at = 1 WHERE target = 'exp@example.com'").run();
    const rExp = await worker.fetch(
      reqJson("/api/auth/otp/verify", "POST", {
        channel: "email",
        target: "exp@example.com",
        code: expCode,
        device_id: DEVICE_ID,
      }),
      env,
      ctx,
    );
    assert.equal(rExp.status, 401);
    assert.equal((await rExp.json() as { error_code: string }).error_code, "CODE_EXPIRED");
  } finally {
    db.close();
  }
});

test("Refresh / Logout / Profile / Avatar (300KB & 150KB & MIME 校验) / Privacy / 关联 send & feedback", async () => {
  const { db, env, mailer } = await setupEnv();
  try {
    // 登录拿到 token
    await worker.fetch(
      reqJson("/api/auth/otp/send", "POST", { channel: "email", target: "pro@example.com", device_id: DEVICE_ID }),
      env,
      ctx,
    );
    const code = mailer.sent[0].code;
    const vResp = await worker.fetch(
      reqJson("/api/auth/otp/verify", "POST", {
        channel: "email",
        target: "pro@example.com",
        code,
        device_id: DEVICE_ID,
      }),
      env,
      ctx,
    );
    const { access_token: token, user } = await vResp.json() as {
      access_token: string;
      user: { user_id: string };
    };
    const authHeader = { authorization: `Bearer ${token}` };

    // GET /api/me
    const meResp = await worker.fetch(reqJson("/api/me", "GET", undefined, authHeader), env, ctx);
    assert.equal(meResp.status, 200);
    assert.equal((await meResp.json() as { user: { user_id: string } }).user.user_id, user.user_id);

    // PATCH /api/me/profile
    const profResp = await worker.fetch(
      reqJson("/api/me/profile", "PATCH", { nickname: "机器人工程师", phone: "13900001111" }, authHeader),
      env,
      ctx,
    );
    assert.equal(profResp.status, 200);
    const profJson = await profResp.json() as { user: { nickname: string; phone: string } };
    assert.equal(profJson.user.nickname, "机器人工程师");
    assert.equal(profJson.user.phone, "13900001111");

    // GET /api/me/avatar 未设置返回 404
    const noAv = await worker.fetch(reqJson("/api/me/avatar", "GET", undefined, authHeader), env, ctx);
    assert.equal(noAv.status, 404);

    // PUT /api/me/avatar 非法 MIME 拒收
    const badMime = await worker.fetch(
      reqJson("/api/me/avatar", "PUT", { content_type: "image/svg+xml", data_base64: "PHN2Zz48L3N2Zz4=", remove: false }, authHeader),
      env,
      ctx,
    );
    assert.equal(badMime.status, 400);
    assert.equal((await badMime.json() as { error_code: string }).error_code, "INVALID_MIME");

    // PUT /api/me/avatar 解码超 150KB 拒收（160KB raw ≈ 213KB base64 < 300KB body）
    const over150k = Buffer.alloc(160 * 1024, 0x42).toString("base64");
    const rOver150 = await worker.fetch(
      reqJson("/api/me/avatar", "PUT", { content_type: "image/png", data_base64: over150k, remove: false }, authHeader),
      env,
      ctx,
    );
    assert.equal(rOver150.status, 413);
    assert.equal((await rOver150.json() as { error_code: string }).error_code, "AVATAR_TOO_LARGE");

    // PUT /api/me/avatar 请求体超 300KB 拒收
    const over300k = "A".repeat(310 * 1024);
    const rOver300 = await worker.fetch(
      reqJson("/api/me/avatar", "PUT", { content_type: "image/png", data_base64: over300k, remove: false }, authHeader),
      env,
      ctx,
    );
    assert.equal(rOver300.status, 413);
    assert.equal((await rOver300.json() as { error_code: string }).error_code, "PAYLOAD_TOO_LARGE");

    // PUT /api/me/avatar 正常上传 + GET 读取 + remove 删除
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const okAv = await worker.fetch(
      reqJson("/api/me/avatar", "PUT", { content_type: "image/png", data_base64: pngBytes.toString("base64"), remove: false }, authHeader),
      env,
      ctx,
    );
    assert.equal(okAv.status, 200);
    assert.equal((await okAv.json() as { has_avatar: boolean }).has_avatar, true);

    const getAv = await worker.fetch(reqJson("/api/me/avatar", "GET", undefined, authHeader), env, ctx);
    assert.equal(getAv.status, 200);
    assert.equal(getAv.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await getAv.arrayBuffer()), pngBytes);

    const rmAv = await worker.fetch(
      reqJson("/api/me/avatar", "PUT", { remove: true }, authHeader),
      env,
      ctx,
    );
    assert.equal(rmAv.status, 200);
    assert.equal((await rmAv.json() as { has_avatar: boolean }).has_avatar, false);
    assert.equal((await worker.fetch(reqJson("/api/me/avatar", "GET", undefined, authHeader), env, ctx)).status, 404);

    // /api/send 写入 events.user_id
    const sendEvt = await worker.fetch(
      new Request("https://telemetry.misakanet.org/api/send", {
        method: "POST",
        headers: { "content-type": "application/json", "x-ingest-key": "ingest-secret" },
        body: JSON.stringify({
          type: "event",
          payload: {
            website: "robot-backup-checker",
            hostname: "app",
            name: "app_opened",
            id: DEVICE_ID,
            event_id: "evt-uid-1",
            timestamp: Math.floor(Date.now() / 1000),
            data: { version: "6.37.0", os: "windows", tag: "", user_id: user.user_id },
          },
        }),
      }),
      env,
      ctx,
    );
    assert.equal(sendEvt.status, 200);
    const evtRow = db.db.prepare("SELECT user_id FROM events WHERE event_id = 'evt-uid-1'").get() as { user_id: string };
    assert.equal(evtRow.user_id, user.user_id);

    // /api/feedback 带 Bearer 自动关联 user_id；不带 Bearer 仍然完全放行
    const fbAuth = await worker.fetch(
      reqJson(
        "/api/feedback",
        "POST",
        {
          website: "robot-backup-checker",
          feedback_id: "fb-with-auth",
          kind: "suggestion",
          title: "带登录态反馈",
          description: "自动关联 user_id",
        },
        authHeader,
      ),
      env,
      ctx,
    );
    assert.equal(fbAuth.status, 201);
    const fbAuthRow = db.db.prepare("SELECT user_id FROM feedbacks WHERE feedback_id = 'fb-with-auth'").get() as { user_id: string };
    assert.equal(fbAuthRow.user_id, user.user_id);

    const fbAnon = await worker.fetch(
      reqJson("/api/feedback", "POST", {
        website: "robot-backup-checker",
        feedback_id: "fb-anon",
        kind: "bug",
        title: "匿名反馈",
        description: "未登录依然放行",
      }),
      env,
      ctx,
    );
    assert.equal(fbAnon.status, 201);
    const fbAnonRow = db.db.prepare("SELECT user_id FROM feedbacks WHERE feedback_id = 'fb-anon'").get() as { user_id: string };
    assert.equal(fbAnonRow.user_id, "");

    // POST /api/auth/refresh 续期
    const refResp = await worker.fetch(
      reqJson("/api/auth/refresh", "POST", { device_id: DEVICE_ID }, authHeader),
      env,
      ctx,
    );
    assert.equal(refResp.status, 200);
    const refJson = await refResp.json() as { ok: boolean; offline_lease: string };
    assert.equal(refJson.ok, true);
    assert.ok(refJson.offline_lease.includes("."));

    // POST /api/auth/logout 吊销 token 后失效
    const outResp = await worker.fetch(
      reqJson("/api/auth/logout", "POST", { device_id: DEVICE_ID }, authHeader),
      env,
      ctx,
    );
    assert.equal(outResp.status, 200);
    const afterOut = await worker.fetch(reqJson("/api/me", "GET", undefined, authHeader), env, ctx);
    assert.equal(afterOut.status, 401);
    assert.equal((await afterOut.json() as { error_code: string }).error_code, "TOKEN_REVOKED");

    // GET /privacy 返回中文隐私政策 HTML
    const privResp = await worker.fetch(new Request("https://telemetry.misakanet.org/privacy"), env, ctx);
    assert.equal(privResp.status, 200);
    assert.match(privResp.headers.get("content-type") ?? "", /text\/html/);
    const privHtml = await privResp.text();
    assert.match(privHtml, /隐私政策/);
    assert.match(privHtml, /14 天/);
    assert.match(privHtml, /退出登录/);
  } finally {
    db.close();
  }
});

test("验证码邮件发信地址：env.MAIL_FROM / MAIL_REPLY_TO 透传到 Resend 请求体", async () => {
  const { db, env } = await setupEnv();
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  // 不注入 __EMAIL_SENDER → 走真实 ResendEmailSender；只把出站 fetch 换成内存桩，不发真邮件
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return new Response(JSON.stringify({ id: "stub" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    // 1) 未配置 MAIL_FROM / MAIL_REPLY_TO → 缺省 no-reply 根域，不带 reply_to
    const r1 = await worker.fetch(
      reqJson("/api/auth/otp/send", "POST", { channel: "email", target: "dflt@example.com", device_id: DEVICE_ID }),
      { ...env, __EMAIL_SENDER: undefined, RESEND_API_KEY: "test-key" },
      ctx,
    );
    assert.equal(r1.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.resend.com/emails");
    assert.equal(calls[0].body.from, "机器人程序检查&转换工具 <noreply@misakanet.org>");
    assert.ok(!("reply_to" in calls[0].body));

    // 2) 配置后 → from / reply_to 用配置值
    const r2 = await worker.fetch(
      reqJson("/api/auth/otp/send", "POST", { channel: "email", target: "cfg@example.com", device_id: DEVICE_ID }),
      {
        ...env,
        __EMAIL_SENDER: undefined,
        RESEND_API_KEY: "test-key",
        MAIL_FROM: "机器人程序检查&转换工具 <login@mail.misakanet.org>",
        MAIL_REPLY_TO: "support@misakanet.org",
      },
      ctx,
    );
    assert.equal(r2.status, 200);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].body.from, "机器人程序检查&转换工具 <login@mail.misakanet.org>");
    assert.equal(calls[1].body.reply_to, "support@misakanet.org");
  } finally {
    globalThis.fetch = originalFetch;
    db.close();
  }
});
