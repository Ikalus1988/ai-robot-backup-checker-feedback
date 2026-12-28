/**
 * v6.37.0 账号认证、离线许可与个人中心接口
 *
 * 原则：
 *   - 零 Node 依赖（纯 WebCrypto + fetch）
 *   - /api/auth/* 与 /api/me* 不校验 X-Ingest-Key
 *   - CORS 兼容桌面端 Tauri WebView2 (https://tauri.localhost) 与无 Origin 请求
 *   - 验证码与 Access Token 在 D1 中只存哈希，绝不存明文
 *   - 限流状态持久化到 D1 auth_rate_limits 表（跨 isolate 生效）
 */

import { charLength, clampChars, readBodyLimited, timingSafeEqual } from "./util.ts";
import {
  deriveLeasePublicKeyB64Url,
  generateOtpCode,
  generateUserId,
  hmacSha256Hex,
  randomHex,
  sha256Hex,
  signOfflineLease,
} from "./auth-crypto.ts";
import { ResendEmailSender, type EmailSender } from "./email.ts";

export interface AuthEnv {
  DB: D1Database;
  RESEND_API_KEY?: string;
  OTP_HMAC_SECRET?: string;
  LEASE_SIGNING_KEY?: string;
  /** 发件人（可选，[vars]，非 secret）。不配 = email.ts 的 DEFAULT_FROM（no-reply 根域，现状）。
   *  ⚠️ 切换到发信子域前必须先配好该子域的 SPF/DKIM/DMARC 并在 Resend 验证，否则验证码邮件全量拒发。 */
  MAIL_FROM?: string;
  /** 回信地址（可选，[vars]，非 secret）。配置后验证码邮件带 reply_to，收件人可直接回信 */
  MAIL_REPLY_TO?: string;
  /** 仅限本地测试开启（DEV_OTP_ECHO=1），生产严禁配置 */
  DEV_OTP_ECHO?: string;
  /** 测试注入自定义邮件发送器（生产不传，默认 ResendEmailSender） */
  __EMAIL_SENDER?: EmailSender;
}

export interface PublicUser {
  user_id: string;
  email: string;
  phone: string;
  nickname: string;
  has_avatar: boolean;
  avatar_updated_at: number;
  created_at: number;
}

const DAY_SEC = 86_400;
const HOUR_SEC = 3_600;
const OTP_EXPIRES_SEC = 300;
const OTP_COOLDOWN_SEC = 60;
const OTP_EMAIL_DAILY_LIMIT = 5;
const OTP_IP_HOURLY_SEND_LIMIT = 10;
const OTP_GLOBAL_DAILY_LIMIT = 90;
const OTP_IP_HOURLY_VERIFY_LIMIT = 30;
const OTP_MAX_ATTEMPTS = 5;
const TOKEN_TTL_SEC = 90 * DAY_SEC;
const LEASE_GRACE_DAYS = 14;
const LEASE_TTL_SEC = LEASE_GRACE_DAYS * DAY_SEC;

const AUTH_JSON_MAX_BODY = 16 * 1024;
const AVATAR_MAX_BODY = 300 * 1024;
const AVATAR_MAX_DECODED_BYTES = 150 * 1024;
const ALLOWED_AVATAR_MIME = new Set(["image/webp", "image/png", "image/jpeg"]);
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"']+@[^\s@<>()[\]\\,;:"']+\.[^\s@<>()[\]\\,;:"']{2,}$/;
const OTP_CODE_RE = /^\d{6}$/;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

// ── CORS ──────────────────────────────────────────────────────
export function corsHeadersFor(req: Request): Record<string, string> {
  const origin = req.headers.get("origin");
  const allowOrigin = origin && isAllowedOrigin(origin) ? origin : "*";
  return {
    "access-control-allow-origin": allowOrigin,
    "access-control-allow-methods": "GET, POST, PATCH, PUT, OPTIONS",
    "access-control-allow-headers": "Content-Type, Authorization, X-Ingest-Key",
    "access-control-max-age": "86400",
    "vary": "Origin",
  };
}

function isAllowedOrigin(origin: string): boolean {
  if (origin === "https://tauri.localhost" || origin === "http://tauri.localhost" || origin === "tauri://localhost") {
    return true;
  }
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
    return true;
  }
  return false;
}

export function handleCorsPreflight(req: Request): Response {
  return new Response(null, {
    status: 204,
    headers: corsHeadersFor(req),
  });
}

function authJson(
  req: Request,
  status: number,
  obj: unknown,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...corsHeadersFor(req),
      ...extraHeaders,
    },
  });
}

// ── 工具函数 ──────────────────────────────────────────────────
function getClientIp(req: Request): string {
  const cfIp = req.headers.get("cf-connecting-ip");
  if (cfIp && cfIp.trim()) return cfIp.trim().slice(0, 64);
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first.slice(0, 64);
  }
  return "unknown";
}

function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  if (!email || email.length > 128 || !EMAIL_RE.test(email)) return null;
  return email;
}

export function maskEmail(email: string): string {
  const at = email.indexOf("@");
  if (at <= 0) return "***";
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const visible = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${visible}***@${domain}`;
}

function cleanSingleLine(value: unknown, maxChars: number): string | null {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") return null;
  if (/[\u0000-\u001f\u007f-\u009f]/.test(value)) return null;
  const trimmed = value.trim();
  return clampChars(trimmed, maxChars);
}

function defaultNicknameFromEmail(email: string): string {
  const local = email.split("@")[0] ?? "user";
  const chars = Array.from(local).slice(0, 24).join("").trim();
  return chars || "user";
}

function toPublicUser(row: {
  user_id: string;
  email: string;
  phone: string;
  nickname: string;
  avatar_type: string;
  avatar_updated_at: number;
  created_at: number;
}): PublicUser {
  return {
    user_id: row.user_id,
    email: row.email,
    phone: row.phone,
    nickname: row.nickname,
    has_avatar: Boolean(row.avatar_type && row.avatar_updated_at > 0),
    avatar_updated_at: Number(row.avatar_updated_at ?? 0),
    created_at: Number(row.created_at),
  };
}

function utcDayWindow(nowSec: number): { day: string; windowStart: number; retryAfter: number } {
  const windowStart = Math.floor(nowSec / DAY_SEC) * DAY_SEC;
  const day = new Date(windowStart * 1000).toISOString().slice(0, 10);
  const retryAfter = Math.max(1, windowStart + DAY_SEC - nowSec);
  return { day, windowStart, retryAfter };
}

function utcHourWindow(nowSec: number): { windowStart: number; retryAfter: number } {
  const windowStart = Math.floor(nowSec / HOUR_SEC) * HOUR_SEC;
  const retryAfter = Math.max(1, windowStart + HOUR_SEC - nowSec);
  return { windowStart, retryAfter };
}

// ── D1 持久化限流桶 ──────────────────────────────────────────
async function readRateCount(db: D1Database, bucketKey: string, windowStart: number): Promise<number> {
  const row = await db.prepare(
    `SELECT count, window_start FROM auth_rate_limits WHERE bucket_key = ?1`,
  ).bind(bucketKey).first<{ count: number; window_start: number }>();
  if (!row || Number(row.window_start) !== windowStart) return 0;
  return Number(row.count);
}

/**
 * 原子「检查并占用」限流桶：单条 INSERT ... ON CONFLICT DO UPDATE ... WHERE 条件写。
 * - 新桶：插入 count=1
 * - 同窗口且 count < limit：count+1
 * - 同窗口且 count >= limit：WHERE 为假 → 不更新，meta.changes=0
 * - 跨窗口（hour/day 滚动）：重置 count=1、window_start=新窗口
 * D1 不支持交互式事务，原子性由单条 SQL 保证；调用方在后续步骤失败时补偿释放。
 */
async function reserveRateBucket(
  db: D1Database,
  bucketKey: string,
  windowStart: number,
  nowSec: number,
  limit: number,
): Promise<{ ok: boolean; count: number }> {
  const res = await db.prepare(
    `INSERT INTO auth_rate_limits (bucket_key, count, window_start, updated_at)
     VALUES (?1, 1, ?2, ?3)
     ON CONFLICT(bucket_key) DO UPDATE SET
       count = CASE WHEN auth_rate_limits.window_start = excluded.window_start THEN auth_rate_limits.count + 1 ELSE 1 END,
       window_start = excluded.window_start,
       updated_at = excluded.updated_at
     WHERE auth_rate_limits.window_start <> excluded.window_start
        OR auth_rate_limits.count < ?4`,
  ).bind(bucketKey, windowStart, nowSec, limit).run();
  if ((res.meta?.changes ?? 0) !== 1) {
    return { ok: false, count: limit };
  }
  const count = await readRateCount(db, bucketKey, windowStart);
  return { ok: true, count };
}

/** 补偿释放已成功占用的限流桶（仅当仍是同窗口，避免误减新窗口计数）。 */
async function releaseRateBucket(
  db: D1Database,
  bucketKey: string,
  windowStart: number,
  nowSec: number,
): Promise<void> {
  await db.prepare(
    `UPDATE auth_rate_limits
        SET count = CASE WHEN count > 0 THEN count - 1 ELSE 0 END,
            updated_at = ?3
      WHERE bucket_key = ?1 AND window_start = ?2`,
  ).bind(bucketKey, windowStart, nowSec).run();
}

// ── 健康检查辅助（绝不暴露私钥）────────────────────────────────
export function getAuthHealthInfo(env: AuthEnv): { auth_enabled: boolean; lease_pubkey: string | null } {
  if (!env.OTP_HMAC_SECRET || !env.LEASE_SIGNING_KEY) {
    return { auth_enabled: false, lease_pubkey: null };
  }
  try {
    const pubkey = deriveLeasePublicKeyB64Url(env.LEASE_SIGNING_KEY);
    return { auth_enabled: true, lease_pubkey: pubkey };
  } catch (err) {
    console.error("[auth] LEASE_SIGNING_KEY 解析失败：", err);
    return { auth_enabled: false, lease_pubkey: null };
  }
}

// ── Bearer 鉴权 ──────────────────────────────────────────────
interface AuthSession {
  tokenHash: string;
  deviceId: string;
  user: PublicUser;
}

function extractBearerToken(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (!auth) return null;
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!m) return null;
  const token = m[1].trim();
  return token ? token : null;
}

async function authenticateBearer(
  req: Request,
  env: AuthEnv,
): Promise<{ ok: true; session: AuthSession } | { ok: false; response: Response }> {
  const token = extractBearerToken(req);
  if (!token) {
    return {
      ok: false,
      response: authJson(req, 401, {
        ok: false,
        error_code: "TOKEN_REVOKED",
        message: "缺少登录凭证，请重新登录",
      }),
    };
  }
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT t.token_hash, t.user_id, t.device_id, t.expires_at, t.revoked,
            u.email, u.phone, u.nickname, u.avatar_type, u.avatar_updated_at, u.created_at, u.banned
       FROM auth_tokens t
       JOIN users u ON u.user_id = t.user_id
      WHERE t.token_hash = ?1`,
  ).bind(tokenHash).first<{
    token_hash: string;
    user_id: string;
    device_id: string;
    expires_at: number;
    revoked: number;
    email: string;
    phone: string;
    nickname: string;
    avatar_type: string;
    avatar_updated_at: number;
    created_at: number;
    banned: number;
  }>();

  if (!row || Number(row.revoked) === 1) {
    return {
      ok: false,
      response: authJson(req, 401, {
        ok: false,
        error_code: "TOKEN_REVOKED",
        message: "登录凭证无效或已退出，请重新登录",
      }),
    };
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (Number(row.expires_at) < nowSec) {
    return {
      ok: false,
      response: authJson(req, 401, {
        ok: false,
        error_code: "TOKEN_EXPIRED",
        message: "登录凭证已过期，请重新登录",
      }),
    };
  }
  if (Number(row.banned) === 1) {
    return {
      ok: false,
      response: authJson(req, 403, {
        ok: false,
        error_code: "ACCOUNT_BANNED",
        message: "当前账号已被禁用，请联系管理员",
      }),
    };
  }

  return {
    ok: true,
    session: {
      tokenHash: row.token_hash,
      deviceId: row.device_id,
      user: toPublicUser(row),
    },
  };
}

/**
 * 供 /api/feedback 可选关联登录态使用：未登录或凭证无效时返回空串，绝不拦截反馈提交。
 */
export async function resolveOptionalBearerUserId(req: Request, db: D1Database): Promise<string> {
  const token = extractBearerToken(req);
  if (!token) return "";
  try {
    const tokenHash = await sha256Hex(token);
    const nowSec = Math.floor(Date.now() / 1000);
    const row = await db.prepare(
      `SELECT t.user_id, t.expires_at, t.revoked, u.banned
         FROM auth_tokens t
         JOIN users u ON u.user_id = t.user_id
        WHERE t.token_hash = ?1`,
    ).bind(tokenHash).first<{ user_id: string; expires_at: number; revoked: number; banned: number }>();
    if (!row || Number(row.revoked) === 1 || Number(row.banned) === 1 || Number(row.expires_at) < nowSec) {
      return "";
    }
    return row.user_id;
  } catch {
    return "";
  }
}

async function readJsonBody(
  req: Request,
  limit: number,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; status: number; errorCode: string; message: string }> {
  const read = await readBodyLimited(req, limit);
  if (!read.ok) {
    return {
      ok: false,
      status: 413,
      errorCode: "PAYLOAD_TOO_LARGE",
      message: `请求体超过 ${Math.floor(limit / 1024)}KB 上限`,
    };
  }
  let parsed: unknown;
  try {
    parsed = read.text ? JSON.parse(read.text) : {};
  } catch {
    return { ok: false, status: 400, errorCode: "INVALID_INPUT", message: "请求体不是合法 JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: 400, errorCode: "INVALID_INPUT", message: "请求体必须是 JSON 对象" };
  }
  return { ok: true, body: parsed as Record<string, unknown> };
}

// ── POST /api/auth/otp/send ──────────────────────────────────
export async function handleOtpSend(req: Request, env: AuthEnv): Promise<Response> {
  const parsed = await readJsonBody(req, AUTH_JSON_MAX_BODY);
  if (!parsed.ok) {
    return authJson(req, parsed.status, { ok: false, error_code: parsed.errorCode, message: parsed.message });
  }
  const b = parsed.body;
  const channel = typeof b.channel === "string" ? b.channel.trim().toLowerCase() : "";

  if (channel === "sms") {
    return authJson(req, 400, {
      ok: false,
      error_code: "SMS_NOT_CONFIGURED",
      message: "手机号短信验证码暂未开通，请使用邮箱登录",
    });
  }
  if (channel !== "email") {
    return authJson(req, 400, {
      ok: false,
      error_code: "INVALID_EMAIL",
      message: "仅支持邮箱验证码登录",
    });
  }

  const email = normalizeEmail(b.target);
  if (!email) {
    return authJson(req, 400, {
      ok: false,
      error_code: "INVALID_EMAIL",
      message: "请输入有效的邮箱地址",
    });
  }

  if (!env.OTP_HMAC_SECRET) {
    console.error("[auth] OTP_HMAC_SECRET 未配置 → fail closed");
    return authJson(req, 500, {
      ok: false,
      error_code: "EMAIL_NOT_CONFIGURED",
      message: "服务端认证密钥未配置，暂无法发送验证码",
    });
  }

  const devEcho = env.DEV_OTP_ECHO === "1";
  const sender: EmailSender | null = env.__EMAIL_SENDER
    ? env.__EMAIL_SENDER
    : env.RESEND_API_KEY
      ? new ResendEmailSender(env.RESEND_API_KEY, env.MAIL_FROM, env.MAIL_REPLY_TO)
      : null;

  if (!sender && !devEcho) {
    console.error("[auth] RESEND_API_KEY 未配置 → EMAIL_NOT_CONFIGURED");
    return authJson(req, 500, {
      ok: false,
      error_code: "EMAIL_NOT_CONFIGURED",
      message: "服务端邮件发送服务尚未配置，请联系管理员",
    });
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const ip = getClientIp(req);
  const { day, windowStart: dayWindow, retryAfter: dayRetryAfter } = utcDayWindow(nowSec);
  const { windowStart: hourWindow, retryAfter: hourRetryAfter } = utcHourWindow(nowSec);

  // 生成 6 位验证码与 HMAC-SHA256 哈希（先算哈希，冷却占位行需要落 code_hash）
  const code = generateOtpCode();
  const codeHash = await hmacSha256Hex(env.OTP_HMAC_SECRET, `email:${email}:${code}`);
  const expiresAt = nowSec + OTP_EXPIRES_SEC;

  const emailDayKey = `email_day:${day}:${email}`;
  const ipSendKey = `ip_send_hr:${ip}`;
  const globalDayKey = `global_email_day:${day}`;

  // 1) 同邮箱 60s 冷却：原子条件插入占位行（consumed=1 表示预留中，发信成功后才置 0）。
  //    NOT EXISTS 在同一 INSERT ... SELECT 里由 SQLite/D1 串行执行，并发只有一个能插入。
  const cooldownRes = await env.DB.prepare(
    `INSERT INTO verification_codes (channel, target, code_hash, expires_at, attempts, consumed, created_at, ip)
     SELECT 'email', ?1, ?2, ?3, 0, 1, ?4, ?5
      WHERE NOT EXISTS (
        SELECT 1 FROM verification_codes
         WHERE channel = 'email' AND target = ?1 AND created_at > ?6
      )`,
  ).bind(email, codeHash, expiresAt, nowSec, ip, nowSec - OTP_COOLDOWN_SEC).run();
  if ((cooldownRes.meta?.changes ?? 0) !== 1) {
    const latest = await env.DB.prepare(
      `SELECT created_at FROM verification_codes
        WHERE channel = 'email' AND target = ?1
        ORDER BY id DESC LIMIT 1`,
    ).bind(email).first<{ created_at: number }>();
    let retryAfter = OTP_COOLDOWN_SEC;
    if (latest) {
      const elapsed = nowSec - Number(latest.created_at);
      retryAfter = Math.max(1, Math.min(OTP_COOLDOWN_SEC, OTP_COOLDOWN_SEC - elapsed));
    }
    return authJson(
      req,
      429,
      {
        ok: false,
        error_code: "COOLDOWN",
        message: `发送过于频繁，请 ${retryAfter} 秒后重试`,
        retry_after: retryAfter,
      },
      { "retry-after": String(retryAfter) },
    );
  }

  // 后续任一配额失败 / 发信失败都要删除占位行并补偿已占配额，避免永久占额。
  const deleteReservedCode = async () => {
    await env.DB.prepare(
      `DELETE FROM verification_codes
        WHERE channel = 'email' AND target = ?1 AND code_hash = ?2 AND created_at = ?3 AND consumed = 1`,
    ).bind(email, codeHash, nowSec).run();
  };
  const releasedBuckets: Array<{ key: string; windowStart: number }> = [];
  const releaseReservedBuckets = async () => {
    for (const b of releasedBuckets.reverse()) {
      await releaseRateBucket(env.DB, b.key, b.windowStart, nowSec);
    }
  };

  // 2) 同邮箱日限 5 条：原子条件占用
  const emailDayRes = await reserveRateBucket(
    env.DB,
    emailDayKey,
    dayWindow,
    nowSec,
    OTP_EMAIL_DAILY_LIMIT,
  );
  if (!emailDayRes.ok) {
    await deleteReservedCode();
    return authJson(
      req,
      429,
      {
        ok: false,
        error_code: "DAILY_LIMIT",
        message: "该邮箱今日验证码发送次数已达上限（5 次/天），请明日再试",
        retry_after: dayRetryAfter,
      },
      { "retry-after": String(dayRetryAfter) },
    );
  }
  releasedBuckets.push({ key: emailDayKey, windowStart: dayWindow });

  // 3) 单 IP 小时限 10 次发码：原子条件占用
  const ipSendRes = await reserveRateBucket(
    env.DB,
    ipSendKey,
    hourWindow,
    nowSec,
    OTP_IP_HOURLY_SEND_LIMIT,
  );
  if (!ipSendRes.ok) {
    await releaseReservedBuckets();
    await deleteReservedCode();
    return authJson(
      req,
      429,
      {
        ok: false,
        error_code: "RATE_LIMITED",
        message: "当前网络发送验证码过于频繁，请稍后再试",
        retry_after: hourRetryAfter,
      },
      { "retry-after": String(hourRetryAfter) },
    );
  }
  releasedBuckets.push({ key: ipSendKey, windowStart: hourWindow });

  // 4) 全局日配额熔断（90 封/天，防刷爆 Resend 免费 100/天额度）：原子条件占用
  const globalDayRes = await reserveRateBucket(
    env.DB,
    globalDayKey,
    dayWindow,
    nowSec,
    OTP_GLOBAL_DAILY_LIMIT,
  );
  if (!globalDayRes.ok) {
    const globalDayCount = await readRateCount(env.DB, globalDayKey, dayWindow);
    console.error(`[auth] 全局邮件日配额熔断触发（${Math.max(globalDayCount, OTP_GLOBAL_DAILY_LIMIT)}/${OTP_GLOBAL_DAILY_LIMIT}）`);
    await releaseReservedBuckets();
    await deleteReservedCode();
    return authJson(
      req,
      429,
      {
        ok: false,
        error_code: "RATE_LIMITED",
        message: "今日系统邮件验证码配额已达上限，请明日再试",
        retry_after: dayRetryAfter,
      },
      { "retry-after": String(dayRetryAfter) },
    );
  }
  releasedBuckets.push({ key: globalDayKey, windowStart: dayWindow });

  // 发送邮件（若配置了发送器）；失败则删除占位行并补偿全部已占配额
  if (sender) {
    const sendRes = await sender.sendOtp(email, code, Math.floor(OTP_EXPIRES_SEC / 60));
    if (!sendRes.ok) {
      await releaseReservedBuckets();
      await deleteReservedCode();
      return authJson(req, 500, {
        ok: false,
        error_code: "EMAIL_SEND_FAILED",
        message: "验证码邮件发送失败，请稍后重试",
      });
    }
  }

  // 激活预留的验证码行（consumed 1 → 0），使其可被校验消费
  const activateRes = await env.DB.prepare(
    `UPDATE verification_codes SET consumed = 0
      WHERE channel = 'email' AND target = ?1 AND code_hash = ?2 AND created_at = ?3 AND consumed = 1`,
  ).bind(email, codeHash, nowSec).run();
  if ((activateRes.meta?.changes ?? 0) !== 1) {
    console.error("[auth] 验证码预留行激活失败");
    await releaseReservedBuckets();
    await deleteReservedCode();
    return authJson(req, 500, {
      ok: false,
      error_code: "EMAIL_SEND_FAILED",
      message: "验证码发送失败，请稍后重试",
    });
  }

  const newEmailDayCount = emailDayRes.count;

  const respBody: Record<string, unknown> = {
    ok: true,
    channel: "email",
    masked_target: maskEmail(email),
    expires_in: OTP_EXPIRES_SEC,
    cooldown_seconds: OTP_COOLDOWN_SEC,
    daily_remaining: Math.max(0, OTP_EMAIL_DAILY_LIMIT - newEmailDayCount),
  };
  if (devEcho) {
    respBody.dev_otp = code;
  }
  return authJson(req, 200, respBody);
}

// ── POST /api/auth/otp/verify ────────────────────────────────
export async function handleOtpVerify(req: Request, env: AuthEnv): Promise<Response> {
  const parsed = await readJsonBody(req, AUTH_JSON_MAX_BODY);
  if (!parsed.ok) {
    return authJson(req, parsed.status, { ok: false, error_code: parsed.errorCode, message: parsed.message });
  }
  const b = parsed.body;
  const channel = typeof b.channel === "string" ? b.channel.trim().toLowerCase() : "";

  if (channel === "sms") {
    return authJson(req, 400, {
      ok: false,
      error_code: "SMS_NOT_CONFIGURED",
      message: "手机号短信验证码暂未开通，请使用邮箱登录",
    });
  }
  if (channel !== "email") {
    return authJson(req, 400, {
      ok: false,
      error_code: "INVALID_INPUT",
      message: "不支持的验证通道",
    });
  }

  const email = normalizeEmail(b.target);
  const code = typeof b.code === "string" ? b.code.trim() : "";
  const deviceId = cleanSingleLine(b.device_id, 64);
  const reqNickname = cleanSingleLine(b.nickname, 24);

  if (!email || !OTP_CODE_RE.test(code) || !deviceId) {
    return authJson(req, 400, {
      ok: false,
      error_code: "INVALID_INPUT",
      message: "请提供有效的邮箱、6 位数字验证码与设备标识",
    });
  }

  if (!env.OTP_HMAC_SECRET || !env.LEASE_SIGNING_KEY) {
    console.error("[auth] OTP_HMAC_SECRET 或 LEASE_SIGNING_KEY 未配置 → fail closed");
    return authJson(req, 500, {
      ok: false,
      error_code: "INVALID_INPUT",
      message: "服务端认证配置未就绪，请联系管理员",
    });
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const ip = getClientIp(req);
  const { windowStart: hourWindow, retryAfter: hourRetryAfter } = utcHourWindow(nowSec);

  // 单 IP 小时限 30 次校验：原子条件占用（校验请求无论验证码对错都计数，不补偿）
  const ipVerifyKey = `ip_verify_hr:${ip}`;
  const ipVerifyRes = await reserveRateBucket(
    env.DB,
    ipVerifyKey,
    hourWindow,
    nowSec,
    OTP_IP_HOURLY_VERIFY_LIMIT,
  );
  if (!ipVerifyRes.ok) {
    return authJson(
      req,
      429,
      {
        ok: false,
        error_code: "RATE_LIMITED",
        message: "校验尝试过于频繁，请稍后再试",
        retry_after: hourRetryAfter,
      },
      { "retry-after": String(hourRetryAfter) },
    );
  }

  // 查找最新验证码（包含已消费/已作废行，用于区分 TOO_MANY_ATTEMPTS 与已使用）
  const vc = await env.DB.prepare(
    `SELECT id, code_hash, expires_at, attempts, consumed
       FROM verification_codes
      WHERE channel = 'email' AND target = ?1
      ORDER BY id DESC LIMIT 1`,
  ).bind(email).first<{
    id: number;
    code_hash: string;
    expires_at: number;
    attempts: number;
    consumed: number;
  }>();

  if (!vc) {
    return authJson(req, 401, {
      ok: false,
      error_code: "INVALID_CODE",
      message: "验证码无效或已使用，请重新获取",
    });
  }

  if (Number(vc.attempts) >= OTP_MAX_ATTEMPTS) {
    if (Number(vc.consumed) !== 1) {
      await env.DB.prepare(`UPDATE verification_codes SET consumed = 1 WHERE id = ?1 AND consumed = 0`).bind(vc.id).run();
    }
    return authJson(req, 401, {
      ok: false,
      error_code: "TOO_MANY_ATTEMPTS",
      message: "验证码错误次数过多已失效，请重新获取",
    });
  }

  if (Number(vc.consumed) !== 0) {
    return authJson(req, 401, {
      ok: false,
      error_code: "INVALID_CODE",
      message: "验证码无效或已使用，请重新获取",
    });
  }

  if (Number(vc.expires_at) < nowSec) {
    return authJson(req, 401, {
      ok: false,
      error_code: "CODE_EXPIRED",
      message: "验证码已过期，请重新获取",
    });
  }

  const expectedHash = await hmacSha256Hex(env.OTP_HMAC_SECRET, `email:${email}:${code}`);
  if (!timingSafeEqual(expectedHash, vc.code_hash)) {
    // 原子累加 attempts；达到上限的同一条 UPDATE 内同步置 consumed=1（不会覆盖旧快照）
    const upd = await env.DB.prepare(
      `UPDATE verification_codes
          SET attempts = attempts + 1,
              consumed = CASE WHEN attempts + 1 >= ?2 THEN 1 ELSE consumed END
        WHERE id = ?1 AND consumed = 0 AND attempts < ?2`,
    ).bind(vc.id, OTP_MAX_ATTEMPTS).run();
    const row = await env.DB.prepare(
      `SELECT attempts, consumed FROM verification_codes WHERE id = ?1`,
    ).bind(vc.id).first<{ attempts: number; consumed: number }>();
    if (Number(row?.attempts ?? OTP_MAX_ATTEMPTS) >= OTP_MAX_ATTEMPTS) {
      return authJson(req, 401, {
        ok: false,
        error_code: "TOO_MANY_ATTEMPTS",
        message: "验证码错误次数过多已失效，请重新获取",
      });
    }
    if ((upd.meta?.changes ?? 0) !== 1 || Number(row?.consumed ?? 0) !== 0) {
      return authJson(req, 401, {
        ok: false,
        error_code: "INVALID_CODE",
        message: "验证码无效或已使用，请重新获取",
      });
    }
    return authJson(req, 401, {
      ok: false,
      error_code: "INVALID_CODE",
      message: "验证码错误，请重试",
    });
  }

  // 原子单次消费：防并发重放；只有未消费且未达错误上限的码才能消费
  const consumed = await env.DB.prepare(
    `UPDATE verification_codes SET consumed = 1 WHERE id = ?1 AND consumed = 0 AND attempts < ?2`,
  ).bind(vc.id, OTP_MAX_ATTEMPTS).run();
  if ((consumed.meta?.changes ?? 0) !== 1) {
    const row = await env.DB.prepare(
      `SELECT attempts, consumed FROM verification_codes WHERE id = ?1`,
    ).bind(vc.id).first<{ attempts: number; consumed: number }>();
    if (row && Number(row.attempts) >= OTP_MAX_ATTEMPTS) {
      if (Number(row.consumed) !== 1) {
        await env.DB.prepare(`UPDATE verification_codes SET consumed = 1 WHERE id = ?1 AND consumed = 0`).bind(vc.id).run();
      }
      return authJson(req, 401, {
        ok: false,
        error_code: "TOO_MANY_ATTEMPTS",
        message: "验证码错误次数过多已失效，请重新获取",
      });
    }
    return authJson(req, 401, {
      ok: false,
      error_code: "INVALID_CODE",
      message: "验证码已被使用，请重新获取",
    });
  }

  // 登录/注册合一
  let isNewUser = false;
  let userRow = await env.DB.prepare(
    `SELECT user_id, email, phone, nickname, avatar_type, avatar_updated_at, created_at, banned
       FROM users WHERE email = ?1`,
  ).bind(email).first<{
    user_id: string;
    email: string;
    phone: string;
    nickname: string;
    avatar_type: string;
    avatar_updated_at: number;
    created_at: number;
    banned: number;
  }>();

  if (userRow && Number(userRow.banned) === 1) {
    return authJson(req, 403, {
      ok: false,
      error_code: "ACCOUNT_BANNED",
      message: "当前账号已被禁用，请联系管理员",
    });
  }

  if (!userRow) {
    isNewUser = true;
    const userId = generateUserId();
    const nickname = reqNickname && reqNickname.length > 0 ? reqNickname : defaultNicknameFromEmail(email);
    await env.DB.prepare(
      `INSERT INTO users
         (user_id, email, phone, nickname, avatar_data, avatar_type, avatar_updated_at, created_at, updated_at, banned)
       VALUES (?1, ?2, '', ?3, '', '', 0, ?4, ?4, 0)`,
    ).bind(userId, email, nickname, nowSec).run();
    userRow = {
      user_id: userId,
      email,
      phone: "",
      nickname,
      avatar_type: "",
      avatar_updated_at: 0,
      created_at: nowSec,
      banned: 0,
    };
  }

  const publicUser = toPublicUser(userRow);

  // 签发 access_token（32 字节随机 hex，D1 只存 SHA-256，90 天有效）
  const accessToken = randomHex(32);
  const tokenHash = await sha256Hex(accessToken);
  const tokenExpiresAt = nowSec + TOKEN_TTL_SEC;
  await env.DB.prepare(
    `INSERT INTO auth_tokens (token_hash, user_id, device_id, created_at, expires_at, revoked)
     VALUES (?1, ?2, ?3, ?4, ?5, 0)`,
  ).bind(tokenHash, publicUser.user_id, deviceId, nowSec, tokenExpiresAt).run();

  // 签发 14 天离线许可 offline_lease
  const leaseExpiresAt = nowSec + LEASE_TTL_SEC;
  const offlineLease = await signOfflineLease(env.LEASE_SIGNING_KEY, {
    v: 1,
    kid: "k1",
    uid: publicUser.user_id,
    email: publicUser.email,
    did: deviceId,
    iat: nowSec,
    exp: leaseExpiresAt,
    grace_days: LEASE_GRACE_DAYS,
  });

  return authJson(req, 200, {
    ok: true,
    access_token: accessToken,
    token_expires_at: tokenExpiresAt,
    user: publicUser,
    offline_lease: offlineLease,
    lease_expires_at: leaseExpiresAt,
    server_time: nowSec,
    is_new_user: isNewUser,
  });
}

// ── POST /api/auth/refresh ───────────────────────────────────
export async function handleAuthRefresh(req: Request, env: AuthEnv): Promise<Response> {
  const auth = await authenticateBearer(req, env);
  if (!auth.ok) return auth.response;

  const parsed = await readJsonBody(req, AUTH_JSON_MAX_BODY);
  if (!parsed.ok) {
    return authJson(req, parsed.status, { ok: false, error_code: parsed.errorCode, message: parsed.message });
  }
  const deviceId = cleanSingleLine(parsed.body.device_id, 64);
  if (!deviceId) {
    return authJson(req, 400, {
      ok: false,
      error_code: "INVALID_INPUT",
      message: "缺少有效的 device_id",
    });
  }
  if (auth.session.deviceId && auth.session.deviceId !== deviceId) {
    return authJson(req, 401, {
      ok: false,
      error_code: "TOKEN_REVOKED",
      message: "设备标识与登录凭证不匹配，请重新登录",
    });
  }

  if (!env.LEASE_SIGNING_KEY) {
    return authJson(req, 500, {
      ok: false,
      error_code: "INVALID_INPUT",
      message: "服务端签名密钥未配置",
    });
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const tokenExpiresAt = nowSec + TOKEN_TTL_SEC;
  await env.DB.prepare(
    `UPDATE auth_tokens SET expires_at = ?2 WHERE token_hash = ?1`,
  ).bind(auth.session.tokenHash, tokenExpiresAt).run();

  const leaseExpiresAt = nowSec + LEASE_TTL_SEC;
  const offlineLease = await signOfflineLease(env.LEASE_SIGNING_KEY, {
    v: 1,
    kid: "k1",
    uid: auth.session.user.user_id,
    email: auth.session.user.email,
    did: deviceId,
    iat: nowSec,
    exp: leaseExpiresAt,
    grace_days: LEASE_GRACE_DAYS,
  });

  return authJson(req, 200, {
    ok: true,
    user: auth.session.user,
    offline_lease: offlineLease,
    lease_expires_at: leaseExpiresAt,
    server_time: nowSec,
    token_expires_at: tokenExpiresAt,
  });
}

// ── POST /api/auth/logout ────────────────────────────────────
export async function handleAuthLogout(req: Request, env: AuthEnv): Promise<Response> {
  const auth = await authenticateBearer(req, env);
  if (!auth.ok) return auth.response;

  await env.DB.prepare(
    `UPDATE auth_tokens SET revoked = 1 WHERE token_hash = ?1`,
  ).bind(auth.session.tokenHash).run();

  return authJson(req, 200, { ok: true });
}

// ── GET /api/me ──────────────────────────────────────────────
export async function handleMeGet(req: Request, env: AuthEnv): Promise<Response> {
  const auth = await authenticateBearer(req, env);
  if (!auth.ok) return auth.response;
  const nowSec = Math.floor(Date.now() / 1000);
  return authJson(req, 200, {
    ok: true,
    user: auth.session.user,
    server_time: nowSec,
  });
}

// ── PATCH /api/me/profile ────────────────────────────────────
export async function handleMeProfilePatch(req: Request, env: AuthEnv): Promise<Response> {
  const auth = await authenticateBearer(req, env);
  if (!auth.ok) return auth.response;

  const parsed = await readJsonBody(req, AUTH_JSON_MAX_BODY);
  if (!parsed.ok) {
    return authJson(req, parsed.status, { ok: false, error_code: parsed.errorCode, message: parsed.message });
  }
  const b = parsed.body;
  let nextNickname = auth.session.user.nickname;
  let nextPhone = auth.session.user.phone;

  if (b.nickname !== undefined) {
    const cleaned = cleanSingleLine(b.nickname, 24);
    if (cleaned === null || charLength(cleaned) < 1) {
      return authJson(req, 400, {
        ok: false,
        error_code: "INVALID_INPUT",
        message: "昵称长度须为 1-24 个字符，且不能包含控制字符",
      });
    }
    nextNickname = cleaned;
  }

  if (b.phone !== undefined) {
    const cleaned = cleanSingleLine(b.phone, 24);
    if (cleaned === null || (cleaned !== "" && !/^[0-9+\-\s]{5,24}$/.test(cleaned))) {
      return authJson(req, 400, {
        ok: false,
        error_code: "INVALID_INPUT",
        message: "手机号格式不正确",
      });
    }
    nextPhone = cleaned;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  await env.DB.prepare(
    `UPDATE users SET nickname = ?2, phone = ?3, updated_at = ?4 WHERE user_id = ?1`,
  ).bind(auth.session.user.user_id, nextNickname, nextPhone, nowSec).run();

  return authJson(req, 200, {
    ok: true,
    user: {
      ...auth.session.user,
      nickname: nextNickname,
      phone: nextPhone,
    },
  });
}

// ── PUT /api/me/avatar ───────────────────────────────────────
export async function handleMeAvatarPut(req: Request, env: AuthEnv): Promise<Response> {
  const auth = await authenticateBearer(req, env);
  if (!auth.ok) return auth.response;

  // 请求体上限单独设为 300KB
  const parsed = await readJsonBody(req, AVATAR_MAX_BODY);
  if (!parsed.ok) {
    return authJson(req, parsed.status, { ok: false, error_code: parsed.errorCode, message: parsed.message });
  }
  const b = parsed.body;
  const nowSec = Math.floor(Date.now() / 1000);

  if (b.remove === true) {
    await env.DB.prepare(
      `UPDATE users SET avatar_data = '', avatar_type = '', avatar_updated_at = 0, updated_at = ?2 WHERE user_id = ?1`,
    ).bind(auth.session.user.user_id, nowSec).run();
    return authJson(req, 200, {
      ok: true,
      has_avatar: false,
      avatar_updated_at: 0,
    });
  }

  const contentType = typeof b.content_type === "string" ? b.content_type.trim().toLowerCase() : "";
  if (!ALLOWED_AVATAR_MIME.has(contentType)) {
    return authJson(req, 400, {
      ok: false,
      error_code: "INVALID_MIME",
      message: "头像仅支持 image/webp、image/png 或 image/jpeg 格式",
    });
  }

  const dataBase64 = typeof b.data_base64 === "string" ? b.data_base64.trim() : "";
  if (!dataBase64 || dataBase64.length % 4 !== 0 || !B64_RE.test(dataBase64)) {
    return authJson(req, 400, {
      ok: false,
      error_code: "INVALID_INPUT",
      message: "头像数据不是合法的 base64 编码",
    });
  }

  const pad = dataBase64.endsWith("==") ? 2 : dataBase64.endsWith("=") ? 1 : 0;
  const decodedBytes = (dataBase64.length / 4) * 3 - pad;
  if (decodedBytes <= 0 || decodedBytes > AVATAR_MAX_DECODED_BYTES) {
    return authJson(req, 413, {
      ok: false,
      error_code: "AVATAR_TOO_LARGE",
      message: "头像解码后大小不能超过 150KB",
    });
  }

  await env.DB.prepare(
    `UPDATE users SET avatar_data = ?2, avatar_type = ?3, avatar_updated_at = ?4, updated_at = ?4 WHERE user_id = ?1`,
  ).bind(auth.session.user.user_id, dataBase64, contentType, nowSec).run();

  return authJson(req, 200, {
    ok: true,
    has_avatar: true,
    avatar_updated_at: nowSec,
  });
}

// ── GET /api/me/avatar ───────────────────────────────────────
export async function handleMeAvatarGet(req: Request, env: AuthEnv): Promise<Response> {
  const auth = await authenticateBearer(req, env);
  if (!auth.ok) return auth.response;

  const row = await env.DB.prepare(
    `SELECT avatar_data, avatar_type FROM users WHERE user_id = ?1`,
  ).bind(auth.session.user.user_id).first<{ avatar_data: string; avatar_type: string }>();

  if (!row || !row.avatar_data || !row.avatar_type) {
    return authJson(req, 404, {
      ok: false,
      error_code: "NOT_FOUND",
      message: "当前账号尚未设置头像",
    });
  }

  let bytes: Uint8Array;
  try {
    const bin = atob(row.avatar_data);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } catch {
    return authJson(req, 500, {
      ok: false,
      error_code: "DECODE_FAILED",
      message: "头像解码失败",
    });
  }

  return new Response(bytes as unknown as BodyInit, {
    status: 200,
    headers: {
      "content-type": row.avatar_type,
      "cache-control": "private, max-age=300",
      ...corsHeadersFor(req),
    },
  });
}
