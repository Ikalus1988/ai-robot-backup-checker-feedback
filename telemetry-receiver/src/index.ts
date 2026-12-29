/**
 * 遥测接收端 rbc-telemetry · 最小实现
 *
 * 契约正本：docs/telemetry-launch-plan.md §4（Umami /api/send 兼容格式）
 *   ⚠️ **正本不在本仓** —— 在公开仓 Ikalus1988/ai-robot-backup-checker-feedback，
 *      固定 commit SHA 见 README「契约正本」一节。本仓只是实现。
 * 响应语义（应用端重试逻辑依赖，不可改）：
 *   2xx = 已收妥（客户端移除队列，不重试）——含 204 = 服务端主动丢弃
 *   4xx = 报文非法（客户端丢弃且不重试）
 *   5xx = 服务端故障（客户端重试并入离线队列）
 *
 * ⚠️ 本仓新增的响应码（契约正本尚未覆盖，实施方 B 必须配合；已在 README 写明）：
 *   401 = 上报端鉴权失败（缺/错 X-Ingest-Key）→ 落在 4xx 语义里：丢弃不重试。
 *         这是**故意的**：客户端 key 配错时若返回 5xx，它会无限重试并入离线队列，
 *         变成重试风暴；4xx 让它立刻停下来报警。
 *   413 = 报文过大（非法）→ 落在 4xx 语义里：丢弃不重试。
 *   429 = 报文**合法**但超出单 isolate 速率 → **唯一可重试的 4xx**（契约的例外）。
 *         客户端必须读 Retry-After 头，退避后重试；不能当 4xx 直接丢弃。
 *
 * 三个必须记住的点：
 *   1. 闸门计数要批量化：每请求都写一次 gate 会让写行翻倍（写额度是真正瓶颈）
 *   2. INSERT OR IGNORE + 唯一索引 = 幂等（补发风暴不重复计数、不重复计费）
 *   3. 未知字段必须忽略而非报错 —— 客户端可能先于本 Worker 上线并带新字段
 */

import { json, escapeHtml, compareVersions, timingSafeEqual, readBodyLimited } from "./util.ts";
import {
  handleFeedbackPost,
  handleFeedbackList,
  handleFeedbackPatch,
  handleFeedbackScreenshot,
  handleFeedbackExport,
  feedbackCountsByKey,
  cleanupFeedback,
  feedbackGateDayKey,
  resolveFeedbackEnabled,
  resolveFeedbackGateLimit,
  resolveFeedbackRetentionDays,
  resolveFeedbackRetentionDelete,
} from "./feedback.ts";
import { loadIdentity, renderIdentityHtml, renderDashboardHtml } from "./dashboard.ts";
import {
  handleCorsPreflight,
  handleOtpSend,
  handleOtpVerify,
  handleAuthRefresh,
  handleAuthLogout,
  handleMeGet,
  handleMeProfilePatch,
  handleMeAvatarPut,
  handleMeAvatarGet,
  getAuthHealthInfo,
} from "./auth.ts";
import { handlePrivacy } from "./privacy.ts";
import type { EmailSender } from "./email.ts";

export interface Env {
  DB: D1Database;
  WEBSITE_ID: string;
  GATE_REQ_DAY: string;
  GATE_EVT_DAY: string;
  /** 已废弃：单位由「MB」改为「超期未清行数」，新名字见 GATE_RETENTION_BACKLOG_ROWS */
  GATE_STORE_MAX_MB?: string;
  /** 存储闸门新旋钮：清理后仍超期的行数超过它 → 暂停上报（见 README「存储闸门」） */
  GATE_RETENTION_BACKLOG_ROWS?: string;
  RETENTION_DAYS: string;
  DASHBOARD_TOKEN: string;
  /** 上报端共享密钥（CF secret）。fail closed：没配 = 拒绝所有上报 */
  INGEST_KEY: string;
  /** 每 isolate 每分钟允许的上报请求数（令牌桶容量） */
  RATE_LIMIT_PER_MIN?: string;
  /** 每 isolate 每小时允许的**单设备**上报请求数（超出 → 429） */
  DEVICE_LIMIT_PER_HOUR?: string;
  /** 版本维度口径："raw"（按事件自带版本分桶，现状）| "by_device_max"（每设备归到其最新版本） */
  VERSION_DIMENSION_MODE?: string;
  /** 每 isolate 每分钟允许的反馈请求数（令牌桶容量） */
  FEEDBACK_RATE_LIMIT_PER_MIN?: string;
  /** 每台设备每小时允许的反馈请求数 */
  FEEDBACK_DEVICE_LIMIT_PER_HOUR?: string;
  /** 缺少 device_id 时的更严桶：每来源 IP 每小时允许的反馈请求数（内存计数，不落 IP） */
  FEEDBACK_NO_DEVICE_LIMIT_PER_HOUR?: string;
  /** 反馈通道独立日闸门：每天最多受理多少条反馈请求（gate 表 `feedback:<day>` 行） */
  FEEDBACK_GATE_PER_DAY?: string;
  /** 反馈通道总开关（默认开启；"0"/"false"/"off" 关闭） */
  FEEDBACK_ENABLED?: string;
  /** 反馈保留天数（默认 90，与隐私承诺一致） */
  FEEDBACK_RETENTION_DAYS?: string;
  /** 是否真正执行反馈保留期删除（默认关闭 = dry-run；owner 确认后再置 "1"） */
  FEEDBACK_RETENTION_DELETE?: string;
  /** 是否真正执行 device_version 保留期删除（默认关闭 = dry-run；owner 确认后再置 "1"） */
  DEVICE_VERSION_RETENTION_DELETE?: string;
  /** 可选：R2 bucket（存反馈截图）。绑了就优先用它，否则落 D1。 */
  FEEDBACK_BUCKET?: R2Bucket;
  /** v6.37.0 账号认证与离线许可（全部走 wrangler secret put，不入仓） */
  RESEND_API_KEY?: string;
  OTP_HMAC_SECRET?: string;
  LEASE_SIGNING_KEY?: string;
  /** 验证码邮件发件人 / 回信地址（可选，走 [vars]，不是 secret）。不配 = 保持现状（no-reply 根域、不带 reply_to）。
   *  ⚠️ 换发信子域前先配好 SPF/DKIM/DMARC 并在 Resend 验证，否则验证码邮件全量拒发。 */
  MAIL_FROM?: string;
  MAIL_REPLY_TO?: string;
  /** 仅限本地单测/开发联调（DEV_OTP_ECHO=1），生产严禁配置 */
  DEV_OTP_ECHO?: string;
  /** 测试注入自定义邮件发送器 */
  __EMAIL_SENDER?: EmailSender;
}


// ── 白名单：显式数组常量，不要用前缀匹配 ──────────────────────
const LIFECYCLE = ["app_installed", "app_opened"];
const FEATURES = [
  "feature_single", "feature_batch", "feature_tp2ls", "feature_compare", "feature_feedback",
  "check_hit", "err_network", "err_auth", "err_validation", "err_server",
  "perf_batch", "update_result",
];
const ACCOUNT_EVENTS = ["user_login"];
const ALLOWED = new Set<string>([...LIFECYCLE, ...FEATURES, ...ACCOUNT_EVENTS]);

// tag 值域：比字符集更严，挡住造值污染统计
const TAG_ENUM: Record<string, string[]> = {
  perf_batch: ["sec", "min", "tenmin"],
  update_result: ["downloaded", "installed"],
};

const TAG_RE = /^[A-Za-z0-9_-]{1,32}$/;
// UUID 放宽：接受 v1–v8、大小写不敏感。
// 为什么放宽（与文件头「未知字段必须忽略」同源）：客户端可能用 UUID v7（时间有序）
// 或直接给大写十六进制；早先只收「小写 v4」的写法会让这类客户端 **100% 静默丢数**
// —— 客户端对 4xx 不重试、不告警，服务端只会看到「怎么一条都没有」。
// 仍拒掉非 UUID 形态（长度/字符集不对），否则毒报文会污染 device_id 统计。
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_BODY = 4096;
const DAY = 86400;
const USER_NAME_MAX_CHARS = 24;
const USER_EMAIL_MAX_CHARS = 64;

// 上报端共享密钥的请求头名（客户端必须带）
const INGEST_KEY_HEADER = "X-Ingest-Key";

// 限流默认档：宽松到不影响正常客户端（每 isolate 每分钟 120 次），
// 缺配置时用它兜底 + console.error 提示要显式配置。
const DEFAULT_RATE_LIMIT_PER_MIN = 120;
// 存储闸门（超期未清行数）缺省值：保守（宁可早暂停也别让库无限长）
const DEFAULT_BACKLOG_ROWS = 1000;

export interface IdentityFields {
  userName: string;
  userEmail: string;
}

export type IdentityParseResult =
  | { ok: true; identity: IdentityFields }
  | { ok: false; error: "bad_user_identity" };

function identityText(value: unknown, maxChars: number): string | null {
  if (value === undefined) return "";
  if (typeof value !== "string") return null;
  if (/[\u0000-\u001f\u007f-\u009f]/.test(value)) return null;
  const text = value.trim();
  return Array.from(text).length <= maxChars ? text : null;
}

/** 身份独立校验，绝不复用 ASCII tag 规则；中文按 Unicode 字符计数。 */
export function parseIdentityFields(data: Record<string, unknown>, requireIdentity: boolean): IdentityParseResult {
  const userName = identityText(data.user_name, USER_NAME_MAX_CHARS);
  const userEmail = identityText(data.user_email, USER_EMAIL_MAX_CHARS);
  if (userName === null || userEmail === null) return { ok: false, error: "bad_user_identity" };
  if (requireIdentity && !userName && !userEmail) return { ok: false, error: "bad_user_identity" };
  return { ok: true, identity: { userName, userEmail } };
}

// ── 配置错误：响亮失败，绝不静默 ──────────────────────────────
// 这个 Worker 存在的意义就是「一个刹车」。刹车若因为环境变量拼错而静默失效
// （Number(undefined) = NaN → 所有比较恒为 false），比没有刹车还危险：
// 运营看到的是「一切正常」，账单在涨。
// 所以：配置非法一律抛 ConfigError，由 fetch 顶层转成 500 + {error:"misconfigured"}。
class ConfigError extends Error {
  constructor(
    readonly varName: string,
    readonly rawValue: string | undefined,
    readonly reason: string,
  ) {
    super(`配置错误：${varName} ${reason}`);
    this.name = "ConfigError";
  }
  // 只回显变量名与原因；**不回显密钥的值**
  describe(): string {
    return this.rawValue === undefined
      ? `${this.varName} 缺失`
      : `${this.varName} 的值非法（必须是正数）`;
  }
}

// 解析正整数型配置：缺失 → null；存在但非有限/非正数 → 抛 ConfigError
function parsePositiveInt(raw: string | undefined, name: string): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new ConfigError(name, raw, "不是有限正数");
  return n;
}

// 解析必填的正整数型配置：缺失也抛（缺失同样是配置错误）
function requirePositiveInt(env: Env, name: string): number {
  const raw = (env as unknown as Record<string, string | undefined>)[name];
  const n = parsePositiveInt(raw, name);
  if (n === null) throw new ConfigError(name, undefined, "缺失");
  return n;
}

// 同一个 isolate 里同一条配置告警只打一次（否则每次请求都刷屏，告警反而被淹没）
const loggedOnce = new Set<string>();
function logOnce(key: string, level: "error" | "warn", message: string) {
  if (loggedOnce.has(key)) return;
  loggedOnce.add(key);
  console[level](message);
}

// 限流阈值：缺失 → 宽松默认档 + 一次响亮告警；存在但非法 → 抛（响亮失败）
function resolveRateLimit(env: Env): number {
  const raw = env.RATE_LIMIT_PER_MIN;
  if (raw === undefined || raw === null || raw === "") {
    logOnce(
      "RATE_LIMIT_PER_MIN",
      "error",
      `[config] RATE_LIMIT_PER_MIN 缺失 → 使用默认 ${DEFAULT_RATE_LIMIT_PER_MIN}/分钟/isolate。请在 wrangler.toml [vars] 显式配置。`,
    );
    return DEFAULT_RATE_LIMIT_PER_MIN;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new ConfigError("RATE_LIMIT_PER_MIN", raw, "不是有限正数");
  return n;
}

// 存储闸门阈值（超期未清行数）：新变量优先，兼容旧变量 GATE_STORE_MAX_MB
// ⚠️ GATE_STORE_MAX_MB 曾经是「MB 预算」，但代码里从来没有真正按 MB 判过
//    （真正判的是「清理后仍有多少超期行」，二值），是个死旋钮。
//    现在统一成「行数」语义，并把旧名当兼容别名（单位变了，日志里会明说）。
function resolveBacklogLimit(env: Env): { limit: number; source: "config" | "legacy" | "default" } {
  const cur = parsePositiveInt(env.GATE_RETENTION_BACKLOG_ROWS, "GATE_RETENTION_BACKLOG_ROWS"); // 非法 → 抛
  if (cur !== null) return { limit: cur, source: "config" };

  const legacy = parsePositiveInt(env.GATE_STORE_MAX_MB, "GATE_STORE_MAX_MB"); // 非法 → 抛（响亮）
  if (legacy !== null) {
    logOnce(
      "GATE_STORE_MAX_MB",
      "warn",
      `[config] GATE_STORE_MAX_MB 已废弃（它从来没按 MB 判过，是个死旋钮）。` +
        `现按「超期未清行数」语义使用，值 ${legacy} 行。请改配 GATE_RETENTION_BACKLOG_ROWS。`,
    );
    return { limit: legacy, source: "legacy" };
  }

  logOnce(
    "GATE_RETENTION_BACKLOG_ROWS",
    "error",
    `[config] GATE_RETENTION_BACKLOG_ROWS 缺失 → 使用保守默认 ${DEFAULT_BACKLOG_ROWS} 行。` +
      "请在 wrangler.toml [vars] 显式配置（否则闸门阈值由代码兜底，容易忘了调）。",
  );
  return { limit: DEFAULT_BACKLOG_ROWS, source: "default" };
}

function decodePathSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function withSecurityHeaders(res: Response, pathname: string): Response {
  const headers = new Headers(res.headers);
  let changed = false;
  if (!headers.has("x-content-type-options")) {
    headers.set("X-Content-Type-Options", "nosniff");
    changed = true;
  }
  if (
    (pathname === "/dashboard" || pathname === "/api/feedbacks") &&
    headers.get("cache-control") !== "private, no-store"
  ) {
    headers.set("Cache-Control", "private, no-store");
    changed = true;
  }
  if (!changed) return res;
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

async function handleRequest(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (req.method === "OPTIONS" && url.pathname.startsWith("/api/")) return handleCorsPreflight(req);
      if (req.method === "POST" && url.pathname === "/api/auth/otp/send") return await handleOtpSend(req, env);
      if (req.method === "POST" && url.pathname === "/api/auth/otp/verify") return await handleOtpVerify(req, env);
      if (req.method === "POST" && url.pathname === "/api/auth/refresh") return await handleAuthRefresh(req, env);
      if (req.method === "POST" && url.pathname === "/api/auth/logout") return await handleAuthLogout(req, env);
      if (req.method === "GET" && url.pathname === "/api/me") return await handleMeGet(req, env);
      if (req.method === "PATCH" && url.pathname === "/api/me/profile") return await handleMeProfilePatch(req, env);
      if (req.method === "PUT" && url.pathname === "/api/me/avatar") return await handleMeAvatarPut(req, env);
      if (req.method === "GET" && url.pathname === "/api/me/avatar") return await handleMeAvatarGet(req, env);
      if (req.method === "GET" && url.pathname === "/privacy") return handlePrivacy();
      if (req.method === "POST" && url.pathname === "/api/send") return await handleSend(req, env, ctx);
      if (req.method === "POST" && url.pathname === "/api/feedback") return await handleFeedbackPost(req, env);
      if (req.method === "GET" && url.pathname === "/api/export/feedbacks") {
        return await withDashboardAuth(req, url, env, () => handleFeedbackExport(req, env));
      }
      if (req.method === "GET" && url.pathname === "/api/feedbacks") {
        return await withDashboardAuth(req, url, env, () => handleFeedbackList(req, url, env));
      }
      // /api/feedbacks/:feedback_id/screenshots/:sid
      const shot = /^\/api\/feedbacks\/([^/]+)\/screenshots\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && shot) {
        return await withDashboardAuth(req, url, env, async () => {
          const feedbackId = decodePathSegment(shot[1]);
          const sid = decodePathSegment(shot[2]);
          if (feedbackId === null || sid === null) {
            return json(400, { ok: false, error: "bad_path", message: "路径包含非法 URL 编码。" });
          }
          return await handleFeedbackScreenshot(env, feedbackId, sid);
        });
      }
      // /api/feedbacks/:feedback_id
      const one = /^\/api\/feedbacks\/([^/]+)$/.exec(url.pathname);
      if (req.method === "PATCH" && one) {
        return await withDashboardAuth(req, url, env, async () => {
          const feedbackId = decodePathSegment(one[1]);
          if (feedbackId === null) {
            return json(400, { ok: false, error: "bad_path", message: "路径包含非法 URL 编码。" });
          }
          return await handleFeedbackPatch(req, env, feedbackId);
        });
      }
      if (req.method === "GET" && url.pathname === "/dashboard") return await handleDashboard(req, url, env);
      if (req.method === "GET" && url.pathname === "/healthz") return await handleHealth(env);
      return notFound(url, req.method);
    } catch (err) {
      // 配置错误 → 500（响亮失败）：刹车没配好时不该让客户端以为「服务端故障可重试」
      if (err instanceof ConfigError) {
        console.error(`[config] ${err.varName} ${err.reason} —— 拒绝服务（不静默放行、不静默失效）`);
        return json(500, {
          error: "misconfigured",
          variable: err.varName,
          detail: err.describe(),
          message: `服务端配置错误（${err.varName}），请检查 wrangler.toml [vars] 与 CF secrets。`,
        });
      }
      // 其它异常 → 5xx = 可重试：客户端入队，幂等键保证补发不重复计数
      // ⚠️ 原来这里是 `catch {}`：异常对象被丢掉，Workers Logs 只抓 console.*，
      //    于是错误彻底静默 —— 看板失灵、闸门失效都查不到原因。
      console.error("[error] 未捕获异常：", err);
      return json(503, { error: "server_error" });
    }
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const pathname = new URL(req.url).pathname;
    return withSecurityHeaders(await handleRequest(req, env, ctx), pathname);
  },

  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    // ⚠️ 原来没有 .catch()：rollup 失败 = waitUntil 里的未处理拒绝，
    //    cron 触发器照样报「成功」→ daily_rollup 永远不更新，看板静默失灵。
    ctx.waitUntil(
      rollupAndCleanup(env).catch((err) => {
        console.error("[cron] rollup/cleanup 失败（daily_rollup 与存储闸门未更新）：", err);
      }),
    );
  },
};

// ── 错误提示文案 ──────────────────────────────────────────────
// 裸 "not found" / "unauthorized" 对排障毫无帮助：
// 运维看到 401 会以为是端点挂了，看到 404 会以为是路径写错。
// 告诉对方「正确的地址是什么」，一分钟能省掉一轮排查。
const ENDPOINT_HINT =
  "遥测接收端 rbc-telemetry · telemetry.misakanet.org\n" +
  "可用端点：\n" +
  "  POST /api/send      上报事件（客户端用这个，需带 X-Ingest-Key 头）\n" +
  "  POST /api/feedback  应用内反馈（普通用户免 key，带错 key 才 401）\n" +
  "  GET  /api/feedbacks            反馈列表（看板口令）\n" +
  "  PATCH /api/feedbacks/:id       更新反馈状态/备注（看板口令）\n" +
  "  GET  /api/feedbacks/:id/screenshots/:sid  反馈截图（看板口令）\n" +
  "  GET  /api/export/feedbacks     反馈 CSV 导出（看板口令）\n" +
  "  POST /api/auth/otp/send    发送登录验证码\n" +
  "  POST /api/auth/otp/verify  校验验证码并登录/注册\n" +
  "  POST /api/auth/refresh     续期离线许可\n" +
  "  POST /api/auth/logout      退出并吊销令牌\n" +
  "  GET  /api/me               当前用户信息\n" +
  "  PATCH /api/me/profile      更新昵称/手机号\n" +
  "  PUT/GET /api/me/avatar     上传/读取头像\n" +
  "  GET  /privacy              隐私政策页面\n" +
  "  GET  /dashboard    看板（Authorization: Bearer <口令>，兼容 ?token=）\n" +
  "  GET  /healthz      存活 + 今日闸门用量";

function notFound(url: URL, method: string): Response {
  const body =
    `404 · 路径不存在\n\n` +
    `你请求的是：${method} ${url.pathname}\n\n` +
    `${ENDPOINT_HINT}\n\n` +
    `注意：/api/send 只接受 POST，用 GET 访问也会得到这个 404。`;
  return new Response(body, {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

// ── 上报端鉴权：X-Ingest-Key ──────────────────────────────────
// 为什么必须有：WEBSITE_ID = "robot-checker" 是 wrangler.toml 里的**公开常量**，
// 校验它等于没校验 —— 任何人都能伪造事件。而每条被接受的请求要写 3–4 行 D1，
// 伪造流量会烧写额度，还会触发存储闸门把 paused 置 1，
// 之后**所有真实遥测被静默 204 丢弃**（最坏情况：伪造者把真数据全灭掉）。
//
// fail closed：INGEST_KEY 没配 → 一律拒绝（500 + 明确文案），绝不退化成「没配就放行」。
// 401 落在 4xx 语义里（报文非法 → 客户端丢弃不重试）：客户端 key 配错时
// 若返回 5xx，它会无限重试并入离线队列 → 重试风暴。4xx 让它立刻停下来报警。
function checkIngestKey(req: Request, env: Env): Response | null {
  const expected = env.INGEST_KEY;
  if (!expected) {
    console.error("[auth] INGEST_KEY 未配置 → 拒绝所有上报（fail closed）。请执行 `wrangler secret put INGEST_KEY`");
    return json(500, {
      error: "misconfigured",
      variable: "INGEST_KEY",
      message: "服务端未配置 INGEST_KEY，已拒绝所有上报（fail closed）。请联系部署方。",
    });
  }
  const provided = req.headers.get(INGEST_KEY_HEADER.toLowerCase());
  if (provided === null) {
    console.warn(`[auth] 上报请求缺少 ${INGEST_KEY_HEADER} 头 → 401`);
    return json(401, {
      error: "unauthorized",
      header: INGEST_KEY_HEADER,
      message:
        `上报请求缺少 ${INGEST_KEY_HEADER} 头。请在客户端为每次 POST /api/send 带上该头，` +
        "值由部署方下发（CF secret INGEST_KEY）。缺头属于配置错误，会一直 401。",
    });
  }
  if (!timingSafeEqual(provided, expected)) {
    console.warn(`[auth] 上报请求 ${INGEST_KEY_HEADER} 不匹配 → 401`);
    return json(401, {
      error: "unauthorized",
      header: INGEST_KEY_HEADER,
      message:
        `${INGEST_KEY_HEADER} 不正确。请检查客户端是否带了对的密钥（值由部署方下发）。` +
        "按契约 4xx = 报文非法 = 丢弃且不重试，所以不会重试，请修好配置后再上报。",
    });
  }
  return null;
}

// ── 请求体大小限制：先查头，再流式读 ──────────────────────────
// ⚠️ 原来先 `await req.text()` 把整个 body 读进 isolate 内存，再检查长度：
//    CF 允许最大 100MB 的请求体 → 单个请求可以先吃掉 ~100MB 内存才被拒。
// 现在：Content-Length 超限直接 413（不读 body）；chunked（无 Content-Length）
// 时流式读取，超过 MAX_BODY 字节立刻中止。
// 状态码定案：**413**（Payload Too Large）= 报文非法 = 4xx = 客户端丢弃不重试。
//   （早先的 400 too_large 同样在 4xx 语义内，改成 413 是为了「语义更准 + 不与
//     其它 400 混淆」；两者对客户端的行为完全一致：丢弃、不重试。）
//   实现已下沉到 util.ts 的 readBodyLimited（反馈端点的 4MB 上限也用它）。
const TOO_LARGE = 413;

// ── 每 isolate 令牌桶限流 ─────────────────────────────────────
// ⚠️ **per-isolate**，不是全局精确限流：CF 会把请求分散到大量 isolate，
//    每个 isolate 各有一只桶。所以它挡不住「多 isolate 并行」的突发，
//    全局成本控制仍然只靠每日闸门（那个才是跨 isolate 精确的）。
// 它的作用是：给单个 isolate 的 CPU/D1 写入设上限，挡住「单 isolate 被瞬间打爆」
// 这种最容易造成跑飞账单的情况。
// 响应码 429：报文**合法**但太频繁 → 这是 4xx「丢弃不重试」语义的一个**例外**，
//   客户端必须读 Retry-After 头退避后重试（README 已写死这条约定）。
// ── 单设备限流（计划书 §5.7 / §9 判据 19）────────────────────────
// ⚠️ 口径：**per-isolate 内存计数**，**不是跨 isolate 全局精确**。
//    作用：挡住「单个客户端的重试 bug / 死循环」——这类失控几乎总集中在少数 isolate。
//    跨 isolate 并行的兜底是**每日闸门**（D1 gate 表，跨 isolate 精确，判据 8/9）。
//    这个实现**不写 D1**（内存计数，零额外写行）——所以不会抬高写额度。
// 阈值依据（2026-11-04 服务端 D1 实测）：真实用户单设备单小时峰值 **17 次**
//    —— 批量功能事件会成批产生（feature_batch / check_hit / perf_batch）。
//    原计划书写的 20 次/小时**会误伤正常批量操作** → 上调到 60（留 3.5 倍余量）。
//    失控客户端（重试风暴）分钟级可达数百次 → 仍被稳稳挡住。
const DEVICE_WINDOW_MS = 3_600_000;
const DEFAULT_DEVICE_LIMIT_PER_HOUR = 60;
const DEVICE_MAP_MAX = 2000;

// 每个 isolate 一份；条目按小时窗口自动重置，size 超上限整体清空（防内存无限涨）
const deviceBuckets = new Map<string, { windowStart: number; count: number }>();

function resolveDeviceLimit(env: Env): number {
  const raw = env.DEVICE_LIMIT_PER_HOUR;
  if (raw === undefined || raw === null || raw === "") {
    logOnce(
      "DEVICE_LIMIT_PER_HOUR",
      "error",
      `[config] DEVICE_LIMIT_PER_HOUR 缺失 → 使用默认 ${DEFAULT_DEVICE_LIMIT_PER_HOUR}/小时/isolate。请在 wrangler.toml [vars] 显式配置。`,
    );
    return DEFAULT_DEVICE_LIMIT_PER_HOUR;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new ConfigError("DEVICE_LIMIT_PER_HOUR", raw, "不是有限正数");
  return n;
}

function takeDeviceToken(deviceId: string, limit: number): { ok: boolean; retryAfterSec: number } {
  const now = Date.now();
  const windowStart = Math.floor(now / DEVICE_WINDOW_MS) * DEVICE_WINDOW_MS;
  let b = deviceBuckets.get(deviceId);
  if (!b || b.windowStart !== windowStart) {
    if (deviceBuckets.size >= DEVICE_MAP_MAX) deviceBuckets.clear();
    b = { windowStart, count: 0 };
    deviceBuckets.set(deviceId, b);
  }
  b.count += 1;
  if (b.count > limit) {
    const remainMs = windowStart + DEVICE_WINDOW_MS - now;
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil(remainMs / 1000)) };
  }
  return { ok: true, retryAfterSec: 0 };
}

// ── 版本维度的两种口径（契约 v3.11）──────────────────────────────
// "raw"          ：按事件自带的 app_version 分桶（**现状，默认**）
// "by_device_max"：每台设备归到 device_version 里的**最新已知版本**
//                  （= 客户端提的「版本维度按 max(app_version) 归并到设备」）
// ⚠️ **默认 "raw"，第二步归并要等 #6 的 B 组结论拍板后再切**
//    （客户端原话：「归并口径严格等你们的文件结论」）。
//    切过去后的含义是「**该设备当前在用的版本**」，
//    因此设备升级会在 8 天窗口内**回溯**改写它过去那几天的版本归属 —— 这是该口径的固有代价，
//    切换前必须让业务方知道。
// ⚠️ 两种口径**都不丢事件**：stale 事件照旧计入功能维度 / events 总数，
//    「by_device_max」只是不再让一台设备同时占多个版本桶。
const DEFAULT_VERSION_DIMENSION_MODE = "raw";

function resolveVersionMode(env: Env): string {
  const raw = env.VERSION_DIMENSION_MODE;
  if (raw === undefined || raw === null || raw === "") {
    logOnce(
      "VERSION_DIMENSION_MODE",
      "error",
      `[config] VERSION_DIMENSION_MODE 缺失 → 使用默认 "${DEFAULT_VERSION_DIMENSION_MODE}"。请在 wrangler.toml [vars] 显式配置。`,
    );
    return DEFAULT_VERSION_DIMENSION_MODE;
  }
  const mode = String(raw).trim();
  if (mode !== "raw" && mode !== "by_device_max") {
    throw new ConfigError("VERSION_DIMENSION_MODE", raw, '只允许 "raw" 或 "by_device_max"');
  }
  return mode;
}

/** 版本维度指标（rollup 用：按天 + 维度） */
function versionMetricSql(env: Env, window: string): string {
  if (resolveVersionMode(env) === "by_device_max") {
    return `SELECT date(ts,'unixepoch') AS day, 'version' AS metric, dv.max_version AS dim,
                   COUNT(DISTINCT e.device_id) AS value
              FROM events e JOIN device_version dv ON dv.device_id = e.device_id
             WHERE ${window} AND e.device_id NOT LIKE '0000%'
             GROUP BY 1, 3`;
  }
  return `SELECT date(ts,'unixepoch') AS day, 'version' AS metric, app_version AS dim,
                 COUNT(DISTINCT device_id) AS value
            FROM events
           WHERE ${window} AND device_id NOT LIKE '0000%'
           GROUP BY 1, 3`;
}

/** 版本维度指标（看板「今日实时算」用：不分天） */
function liveVersionSql(env: Env): string {
  if (resolveVersionMode(env) === "by_device_max") {
    return `SELECT 'version' AS metric, dv.max_version AS dim, COUNT(DISTINCT e.device_id) AS value
              FROM events e JOIN device_version dv ON dv.device_id = e.device_id
             WHERE e.ts >= ?1 AND e.device_id NOT LIKE '0000%'
             GROUP BY 2`;
  }
  return `SELECT 'version' AS metric, app_version AS dim, COUNT(DISTINCT device_id) AS value
            FROM events WHERE ts >= ?1 AND device_id NOT LIKE '0000%'
            GROUP BY 2`;
}

interface TokenBucket { tokens: number; last: number }

/**
 * 服务端推断「这条事件来自更旧的 exe 副本」（契约 v3.9 第一步）。
 *
 * 依据：同一 `device_id` 出现过的**最高 app_version**。若本事件的版本低于它 → 旧副本事件。
 *
 * 成本：每次事件一次**主键点查**（device_version 表）；写只发生在「首次见到该设备」
 * 或「版本升级」时，罕见 ⇒ 写放大可忽略。
 * 局限（已知）：**顺序依赖** —— 若旧副本先跑，它的事件在写入时还不知道有更高版本，
 *              会留 stale_exe=0；等高版本出现后再回填（回填语句见 schema.sql 注释）。
 */
const STALE_RESOLVE_MAX_ATTEMPTS = 8;

async function resolveStaleExe(
  env: Env,
  deviceId: string,
  version: string,
  clientStale: number,
): Promise<{ belowMax: number }> {
  if (!version) return { belowMax: 0 };
  try {
    for (let attempt = 0; attempt < STALE_RESOLVE_MAX_ATTEMPTS; attempt++) {
      const row = await env.DB.prepare(
        `SELECT max_version FROM device_version WHERE device_id = ?1`,
      ).bind(deviceId).first<{ max_version: string }>();
      const now = Math.floor(Date.now() / 1000);
      if (!row) {
        // 首见设备：DO NOTHING 保证并发插入只成功一个，后续走重新读取 + 语义化比较，
        // 不会用低版本无条件覆盖高版本。
        const ins = await env.DB.prepare(
          `INSERT INTO device_version (device_id, max_version, updated_at) VALUES (?1,?2,?3)
           ON CONFLICT(device_id) DO NOTHING`,
        ).bind(deviceId, version, now).run();
        if (Number(ins.meta?.changes ?? 0) === 1) return { belowMax: 0 };
        continue;
      }
      const known = row.max_version ?? "";
      const cmp = compareVersions(version, known);
      if (cmp < 0) return { belowMax: 1 };  // 版本低于该设备最高版本（≠「旧副本」语义！）
      if (cmp === 0) return { belowMax: 0 };
      // cmp > 0：用 CAS（WHERE max_version = 刚读到的旧值）只允许“基于当前值的升级写入”。
      // 不能用 SQL 字符串比较版本（'6.9' vs '6.26' 会判反），语义比较在 JS 里完成。
      const upd = await env.DB.prepare(
        `UPDATE device_version SET max_version=?2, updated_at=?3
          WHERE device_id=?1 AND max_version=?4`,
      ).bind(deviceId, version, now, known).run();
      if (Number(upd.meta?.changes ?? 0) === 1) return { belowMax: 0 };
      // 并发写入改了 max_version → 重新读取并比较（不会把更高版本降级）
    }
    // 极端高竞争下重试耗尽：只读一次给出保守 belowMax，不执行无条件写覆盖。
    const last = await env.DB.prepare(
      `SELECT max_version FROM device_version WHERE device_id = ?1`,
    ).bind(deviceId).first<{ max_version: string }>();
    const finalMax = last?.max_version ?? "";
    return {
      belowMax: finalMax && compareVersions(version, finalMax) < 0 ? 1 : 0,
    };
  } catch (err) {
    console.error("[stale] 推断失败，降级为不推断：", err);
    return { belowMax: 0 };
  }
}
const bucket: TokenBucket = { tokens: 0, last: 0 };
const RATE_WINDOW_MS = 60_000;

function takeToken(cap: number): { ok: boolean; retryAfterSec: number } {
  const now = Date.now();
  if (bucket.last === 0) {
    bucket.last = now;
    bucket.tokens = cap;
  }
  const elapsed = now - bucket.last;
  // 按时间补充令牌（cap 个令牌 / 每分钟补满）
  bucket.tokens = Math.min(cap, bucket.tokens + (elapsed / RATE_WINDOW_MS) * cap);
  bucket.last = now;
  if (bucket.tokens >= 1) {
    bucket.tokens -= 1;
    return { ok: true, retryAfterSec: 0 };
  }
  // 还差多少令牌就补一个 → 折算成等待秒数（至少 1 秒）
  const deficit = 1 - bucket.tokens;
  const sec = Math.max(1, Math.ceil((deficit / cap) * (RATE_WINDOW_MS / 1000)));
  return { ok: false, retryAfterSec: sec };
}

// ── 上报主链路 ────────────────────────────────────────────────
async function handleSend(req: Request, env: Env, _ctx: ExecutionContext) {
  // 1) 鉴权（fail closed）—— 放在读 body 之前：无密钥的请求连内存都不占
  const authFail = checkIngestKey(req, env);
  if (authFail) return authFail;

  // 2) 限流（只对已鉴权流量计数：无密钥请求不写库、不花 D1 额度，
  //    让它们去撞 401，而不是把正常客户端的桶挤爆）
  const rateLimit = resolveRateLimit(env);
  const token = takeToken(rateLimit);
  if (!token.ok) {
    console.warn(`[ratelimit] 单 isolate 速率超限（${rateLimit}/分钟）→ 429，Retry-After=${token.retryAfterSec}s`);
    return new Response(
      JSON.stringify({
        error: "rate_limited",
        message: "上报过于频繁（单 isolate 速率上限）。请读 Retry-After 头退避后重试。",
        retry_after: token.retryAfterSec,
        scope: "per-isolate",
      }),
      {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": String(token.retryAfterSec),
        },
      },
    );
  }

  // 3) 请求体大小：先查 Content-Length，再流式读（见 readBodyLimited 注释）
  const read = await readBodyLimited(req, MAX_BODY);
  if (!read.ok) {
    console.warn(`[size] 请求体超过 ${MAX_BODY} 字节 → ${TOO_LARGE}`);
    return json(TOO_LARGE, {
      error: "too_large",
      max_bytes: MAX_BODY,
      message: `请求体超过 ${MAX_BODY} 字节上限。按契约 4xx = 报文非法 = 丢弃且不重试。`,
    });
  }
  const body = read.text;
  if (body.length > MAX_BODY) {
    // 兜底：上面限的是**字节**数，字符数必然 ≤ 字节数，这个分支实际不可达；
    // 保留是为了将来若放宽字节上限，别漏掉这一道。
    console.warn(`[size] 请求体字符数超过 ${MAX_BODY} → ${TOO_LARGE}`);
    return json(TOO_LARGE, { error: "too_large", max_bytes: MAX_BODY });
  }

  let envelope: any;
  try {
    envelope = JSON.parse(body);
  } catch {
    return json(400, { error: "bad_json" });
  }
  const p = envelope?.payload;
  if (envelope?.type !== "event" || !p || typeof p !== "object") {
    return json(400, { error: "bad_envelope" });
  }

  // 逐字段校验：任一不过 → 400（毒报文，客户端丢弃且不重试）
  if (p.website !== env.WEBSITE_ID) return json(400, { error: "bad_website" });
  if (p.hostname !== "app") return json(400, { error: "bad_hostname" }); // 校验而非信任
  if (typeof p.name !== "string" || !ALLOWED.has(p.name)) return json(400, { error: "bad_name" });
  if (typeof p.id !== "string" || !UUID_RE.test(p.id)) return json(400, { error: "bad_id" });

  const data = (p.data && typeof p.data === "object" && !Array.isArray(p.data)) ? p.data : {};
  const identityResult = parseIdentityFields(data, p.name === "user_login");
  if (!identityResult.ok) return json(400, { error: identityResult.error });
  const { userName, userEmail } = identityResult.identity;
  const userId = identityText(data.user_id, 32);
  if (userId === null) return json(400, { error: "bad_user_identity" });
  const tag = typeof data.tag === "string" ? data.tag : "";
  // 契约 v3.5.1：data.stale_exe —— 客户端在**入队时**判定「本机见到的最高版本」，
  // 若本事件来自一个更旧的 exe 副本，就带上 stale_exe="1"（版本号如实报，但可辨识）。
  //
  // ⚠️ 但**客户端的标记并不总是可用**（2026-11-09 实测 v6.26.0 + 客户端团队回执）：
  //   ① ≤6.25.1 的旧副本**代码早于 v3.5.1**，压根没有标记逻辑 → 永远标不上；
  //   ② ≥6.26.0 的旧副本**有**逻辑，但「判 stale 的依据」（state 里的 max_app_version）
  //      会被更旧的副本写回时抹掉 → 也标不上（客户端已在 v6.26.1 修，但 ≤6.25.1 修不了）。
  //
  // ⚠️⚠️ **两种语义必须分开存，千万别混**（2026-11-11 踩过这个坑并已修正）：
  //   `stale_exe`         = **客户端的标记**：这个事件是由一个**比本机最高版本更旧的 exe 副本**
  //                         创建的（判定在事件创建时定格）→ 这是「二进制副本」的语义。
  //   `version_below_max` = **服务端推断**：本事件的版本**低于该设备见过的最高版本**。
  //                         ⚠️ 这是**另一个东西**：「用户升级前的正常历史事件」也满足它，
  //                         所以它**不能**被当成「旧副本事件」用 —— 否则会把用户的历史数据
  //                         当成脏数据丢掉。服务端只有最终状态，**认不出**「旧副本」语义
  //                         （≤6.25.1 那类事件服务端无法可靠区分）。
  //                         它的用途：① 观测「这台设备身上出现了几个版本」；
  //                         ② 版本维度归并（by_device_max）时用 device_version join，
  //                         **不依赖**这个列 ⇒ 不丢历史事件。
  const clientStaleExe = data.stale_exe === "1" || data.stale_exe === 1 ? 1 : 0;
  const appVersion = String(data.version ?? "").slice(0, 32);
  // tag 可为空（生命周期事件 app_installed/app_opened 没有 tag，客户端发 ""）；
  // 非空时必须匹配 [A-Za-z0-9_-]{1,32}。
  // ⚠️ 契约要点：早先按 {1,32} 严格校验会把空 tag 判成 400 —— 那会让所有生命周期事件
  //    被当毒报文丢弃，整个统计链路一个数都收不到。
  if (tag !== "" && !TAG_RE.test(tag)) return json(400, { error: "bad_tag" });
  const allowedTags = TAG_ENUM[p.name];
  if (allowedTags && tag && !allowedTags.includes(tag)) return json(400, { error: "bad_tag_value" });

  const recvTs = Math.floor(Date.now() / 1000);
  // 客户端时间戳优先（合法区间校验）；缺失或离谱则退回接收时间
  const ts = Number.isInteger(p.timestamp) && Math.abs(recvTs - p.timestamp as number) <= 30 * DAY
    ? (p.timestamp as number)
    : recvTs;

  // 幂等键：客户端给就用客户端的，否则按 id+name+tag+ts 派生
  // ⚠️ tag 必须进键：客户端时间戳是**秒级**，同一秒内发 perf_batch 的 sec 与 min
  //    两个 tag（合法组合，TAG_ENUM 里就有 3 个 tag）→ 旧键 id:name:ts 会撞车 →
  //    INSERT OR IGNORE 把第二条**静默丢掉** → 性能分布系统性少算。
  //    为什么不把 version/os 也放进键：客户端升级后补发同一事件的旧消息会带上
  //    新 version → 同一事件被插两行 → 重复计数。tag 在同一事件内恒定，安全。
  const eventId = typeof p.event_id === "string" && p.event_id.length > 0 && p.event_id.length <= 64
    ? p.event_id
    : `${p.id}:${p.name}:${tag}:${ts}`;

  // ── 3.5) 单设备限流（内存计数，零 D1 开销）────────────────────────
  // 放在每日闸门**之前**：失控设备要在烧 D1 额度之前就被挡住，而不是先花一次 D1 读。
  // 语义与令牌桶一致：429 + Retry-After（契约里「唯一可重试的 4xx」）→ 客户端退避后重发。
  // 正常用户（每天 2 个请求）永远碰不到这条。
  const deviceLimit = resolveDeviceLimit(env);
  const deviceToken = takeDeviceToken(p.id, deviceLimit);
  if (!deviceToken.ok) {
    console.warn(
      `[devicelimit] 单设备 ${p.id} 超 ${deviceLimit} 次/小时 → 429，Retry-After=${deviceToken.retryAfterSec}s`,
    );
    return new Response(
      JSON.stringify({
        error: "rate_limited",
        message: `单设备请求过于频繁（${deviceLimit} 次/小时）。请读 Retry-After 头退避后重试。`,
        retry_after: deviceToken.retryAfterSec,
        scope: "per-device",
      }),
      {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": String(deviceToken.retryAfterSec),
        },
      },
    );
  }

  // ── 成本闸门：超预算 → 204（2xx，客户端视为已收妥，直接丢弃、不入队、不重试）──
  // 判定读 D1 的 gate 行：受理路径每次都把计数写进同一个 batch，
  // 所以 D1 里的计数是**全局精确**的（跨 isolate 可见），不会被 isolate 淘汰带走。
  const day = new Date(recvTs * 1000).toISOString().slice(0, 10);
  const g = await readGate(env, day);
  // 阈值走统一解析：变量缺失/非法 → 抛 ConfigError → 顶层 500（不再静默失效）
  const reqLimit = requirePositiveInt(env, "GATE_REQ_DAY");
  const evtLimit = requirePositiveInt(env, "GATE_EVT_DAY");
  const overBudget = g.req_count >= reqLimit || g.evt_count >= evtLimit || g.paused === 1;
  if (overBudget) {
    // 丢弃路径**不能**每请求写一次 D1（洪峰期账单反而暴涨，违背判据 8「账单不增长」）：
    // 计数在内存里累加，按节流窗口批量落库。
    await bumpDropped(env, day);
    return new Response(null, { status: 204 });
  }

  // ── 服务端 stale 推断（唯一会在受理路径读/写 device_version 的步骤）──
  // 必须放在**全部无副作用校验 + 单设备限流 + 日闸门/overBudget/paused 判断之后**：
  // 400（bad_tag/bad_tag_value 等）、429、204 丢弃路径绝不能写 device_version。
  // 仅对真正进入落库 batch 的合法事件执行，语义与原先一致：
  // 首次见到该设备 → INSERT；版本升级 → UPDATE max_version；版本更低 → belowMax=1。
  const staleResolved = await resolveStaleExe(env, p.id, appVersion, clientStaleExe);
  const staleExe = clientStaleExe;              // 只存客户端的标记，服务端不改写
  const versionBelowMax = staleResolved.belowMax; // 服务端推断另存一列

  // ── 落库：一次 batch 往返 ──
  // 闸门计数与事件写入放在**同一个 batch**里 —— 不增加往返次数，
  // 只多写 1 行，换来「计数全局精确、绝不丢失」这个闸门成立的前提。
  const statements = [
    env.DB.prepare(
      `INSERT OR IGNORE INTO events
         (event_id, device_id, name, tag, app_version, os, ts, recv_ts, stale_exe, version_below_max, user_id, user_name, user_email)
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)`,
    ).bind(
      eventId,
      p.id,
      p.name,
      tag,
      String(data.version ?? "").slice(0, 32),
      String(data.os ?? "").slice(0, 16),
      ts,
      recvTs,
      staleExe,
      versionBelowMax,
      userId,
      userName,
      userEmail,
    ),
  ];

  // first_seen 只由 app_installed 建立（口径见计划书 §3）
  if (p.name === "app_installed") {
    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO first_seen (device_id, first_ts) VALUES (?1,?2)`,
      ).bind(p.id, ts),
    );
  }

  // 闸门计数：req = 本次受理的请求数，evt = 本次受理的事件数。
  // 幂等重放也计入（请求照样消耗了 Worker 调用与 D1 语句）——
  // 重放风暴本来就该把闸门顶开，这是成本保护，不是缺陷。
  // ⚠️ **测试设备不计入闸门**（双标记口径）：测试流量本就该走独立 endpoint/库，
  //    万一还是打到生产库，也不该吃生产预算、也不该把存储闸门顶开（否则真实遥测会被 204 静默丢弃）。
  if (!isTestDevice(p.id)) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO gate (day, req_count, evt_count, dropped) VALUES (?1,1,1,0)
         ON CONFLICT(day) DO UPDATE SET
           req_count = req_count + 1,
           evt_count = evt_count + 1`,
      ).bind(day),
    );
  }

  await env.DB.batch(statements);
  return json(200, { ok: true });
}

// ── 丢弃计数：内存累加 + 节流落库 ──────────────────────────────
// 只有超预算路径才会走到这里。此时**不再写事件表**，写额度本该省下来；
// 若每条丢弃都写一次 D1，洪峰期账单反而暴涨（违背判据 8「账单不增长」）。
interface Dropped { req: number; dropped: number; day: string }
let dropPending: Dropped = { req: 0, dropped: 0, day: "" };
const DROP_FLUSH_MS = 2000;
const lastDropFlush = { value: 0 };

async function bumpDropped(env: Env, day: string): Promise<void> {
  try {
    // 跨天：先把旧的结算到它自己那天
    if (dropPending.day && dropPending.day !== day) await flushDropped(env);
    dropPending.day = day;
    dropPending.req += 1;     // 丢弃的请求同样消耗一次 Worker 调用（计费）
    dropPending.dropped += 1;
    if (Date.now() - lastDropFlush.value >= DROP_FLUSH_MS) await flushDropped(env);
  } catch (err) {
    // 计数写失败**不能**影响返回码：超预算必须返 204（2xx），
    // 抛出去会变成 503 → 客户端重试入队 → 补发风暴，正好和降级目的相反。
    // 但**必须留痕**：原来这里是空 catch，失败了就彻底静默（看板看不出丢过多少）。
    console.error("[gate] 丢弃计数落库失败（不影响 204 响应）：", err instanceof Error ? err.message : err);
  }
}

async function flushDropped(env: Env): Promise<void> {
  if (!dropPending.day || dropPending.dropped === 0) return;
  const batch = { ...dropPending };
  dropPending = { req: 0, dropped: 0, day: "" };
  lastDropFlush.value = Date.now();
  await env.DB.prepare(
    `INSERT INTO gate (day, req_count, evt_count, dropped) VALUES (?1,?2,0,?3)
     ON CONFLICT(day) DO UPDATE SET
       req_count = req_count + excluded.req_count,
       dropped  = dropped  + excluded.dropped`,
  ).bind(batch.day, batch.req, batch.dropped).run();
}

// ── 闸门计数：读 = 1 行读；写攒够一批再落库 ────────────────────
// pending 是 isolate 级内存计数：同一 isolate 的请求共享它，但**别的 isolate 看不见**。
// 因此闸门判定必须「D1 已落库值 + 本 isolate 的 pending」两者相加，
// 且在逼近上限时强制落库，把真实用量同步给其它 isolate。
interface GateRow {
  req_count: number;
  evt_count: number;
  dropped: number;
  paused: number;
}

async function readGate(env: Env, day: string): Promise<GateRow> {
  const row = await env.DB
    .prepare(`SELECT req_count, evt_count, dropped, paused FROM gate WHERE day = ?1`)
    .bind(day)
    .first<GateRow>();
  return row ?? { req_count: 0, evt_count: 0, dropped: 0, paused: 0 };
}

// ── 看板：今日实时算 + 历史读 daily_rollup ─────────────────────
// 为什么不能只读 daily_rollup：rollup 由每日 cron（04:23 UTC）生成，
// 意味着「今天」的数据要等到次日才可见 —— 部署后到首次 cron 之间看板几乎是空的，
// cron 一挂看板就永久失灵。
// 口径一致性：今日实时算与 rollup 用**同一套 SQL 表达式**，只是数据源不同
// （今日从 events 明细实时 GROUP BY，历史从 daily_rollup 读已聚合值），
// 所以同一天的两条路径结果一致（判据 10「看板 vs 手写 SQL」）。
// ── 测试流量「双标记」口径（契约 v3.8，2026-11-09 客户端团队拍板）────────
// 约定（双方）：测试流量同时带两个标记 ——
//   ① 测试 device_id 首段全零：`00000000-xxxx-4xxx-xxxx-xxxxxxxxxxxx`（UUID v4 形态不变）
//   ② 测试 endpoint / website_id（独立 D1 库 + workers.dev 端点，客户端侧执行）
// 服务端这一半：**统计口径天然排除 `0000%`** —— 测试数据不进看板、不吃预算、不用事后补救。
// 为什么服务端按 device_id 排、而不是按上报的 website_id：
//   website_id 是**上报方给的字段**，按它过滤等于信任上报内容；
//   device_id 的首段是客户端**生成时**就固定的，服务端能独立识别，不依赖上报内容。
//   （客户端的 UUID v1–v8 校验不受影响：形态、版本位、变体位都保留）
const TEST_DEVICE_EXCLUDE = "device_id NOT LIKE '0000%'";

/** 是否测试设备（首段全零）——与上面的 SQL 口径保持一致 */
function isTestDevice(deviceId: string): boolean {
  return deviceId.startsWith("0000");
}

const LIVE_SQL: string[] = [
  `SELECT 'dau' AS metric, '' AS dim, COUNT(DISTINCT device_id) AS value
     FROM events WHERE name='app_opened' AND ts >= ?1 AND ${TEST_DEVICE_EXCLUDE}`,
  `SELECT 'new_users' AS metric, '' AS dim, COUNT(*) AS value
     FROM first_seen WHERE first_ts >= ?1 AND ${TEST_DEVICE_EXCLUDE}`,
  `SELECT 'events' AS metric, '' AS dim, COUNT(*) AS value
     FROM events WHERE ts >= ?1 AND ${TEST_DEVICE_EXCLUDE}`,
  `SELECT name AS metric, '' AS dim, COUNT(*) AS value
     FROM events WHERE name LIKE 'feature_%' AND ts >= ?1 AND ${TEST_DEVICE_EXCLUDE} GROUP BY name`,
  `SELECT 'err' AS metric, name AS dim, COUNT(*) AS value
     FROM events WHERE name LIKE 'err_%' AND ts >= ?1 AND ${TEST_DEVICE_EXCLUDE} GROUP BY name`,
  `SELECT 'user_login' AS metric, '' AS dim, COUNT(*) AS value
     FROM events WHERE name='user_login' AND ts >= ?1 AND ${TEST_DEVICE_EXCLUDE}`,
  `SELECT 'user_name' AS metric, user_name AS dim, COUNT(DISTINCT device_id) AS value
     FROM events WHERE user_name <> '' AND ts >= ?1 AND ${TEST_DEVICE_EXCLUDE} GROUP BY user_name`,
  `SELECT 'user_email' AS metric, user_email AS dim, COUNT(DISTINCT device_id) AS value
     FROM events WHERE user_email <> '' AND ts >= ?1 AND ${TEST_DEVICE_EXCLUDE} GROUP BY user_email`,
  // 观测（非口径）：① 客户端标记的「来自旧 exe 副本」事件（权威语义）
  `SELECT 'stale' AS metric, '' AS dim, COUNT(*) AS value
     FROM events WHERE stale_exe=1 AND ts >= ?1 AND ${TEST_DEVICE_EXCLUDE}`,
  // 观测（非口径）：② 版本低于本设备最高版本的事件（⚠️ 含用户升级前的正常历史事件，不是「旧副本」）
  `SELECT 'below_max' AS metric, '' AS dim, COUNT(*) AS value
     FROM events WHERE version_below_max=1 AND ts >= ?1 AND ${TEST_DEVICE_EXCLUDE}`,
];

/** 看板实时算用的 SQL（版本维度按当前口径生成，见 versionMetricSql / liveVersionSql） */
function liveSql(env: Env): string[] {
  return [...LIVE_SQL, liveVersionSql(env)];
}

// ── 看板口令：优先 Authorization: Bearer 头，兼容 ?token= ──────
// 为什么加 header：query 参数会进 CF 访问日志、浏览器历史、Referer 头
//（从本页链到别处就会把口令带出去）。query 路径**保留**只为兼容旧书签/旧脚本，
// 但已在响应文案里标注「建议改用 header」。
// 成功路径也会在响应头标注弃用（Warning: 299 + Deprecation: true）并限频告警；
// 只记来源，绝不回显/记录口令值。
// 比较走常数时间函数（timingSafeEqual），不用 !==。
const QUERY_TOKEN_WARN_WINDOW_MS = 60_000;
const QUERY_TOKEN_DEPRECATION_WARNING =
  '299 - "Query-string dashboard token is deprecated; use Authorization: Bearer header"';
let lastQueryTokenWarnAt = -Infinity;
let suppressedQueryTokenWarns = 0;

function warnQueryTokenDeprecated(): void {
  const now = Date.now();
  if (now - lastQueryTokenWarnAt < QUERY_TOKEN_WARN_WINDOW_MS) {
    suppressedQueryTokenWarns += 1;
    return;
  }
  const suppressed = suppressedQueryTokenWarns;
  suppressedQueryTokenWarns = 0;
  lastQueryTokenWarnAt = now;
  console.warn(
    "[auth] 看板口令通过 URL query 参数传递成功（已弃用：会进入 CF 访问日志 / Referer；请改用 Authorization: Bearer 头）" +
      (suppressed > 0 ? `；上一窗口已合并 ${suppressed} 条同类告警` : ""),
  );
}

/** 仅成功路径走 ?token= 时加弃用响应头；不改状态码/正文，也不回显口令。 */
function withQueryTokenDeprecation(res: Response, via: "header" | "query" | null): Response {
  if (via !== "query") return res;
  warnQueryTokenDeprecated();
  const headers = new Headers(res.headers);
  headers.set("Warning", QUERY_TOKEN_DEPRECATION_WARNING);
  headers.set("Deprecation", "true");
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

function dashboardTokenFrom(req: Request, url: URL): { token: string | null; via: "header" | "query" | null } {
  const auth = req.headers.get("authorization");
  if (auth) {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m) return { token: m[1].trim(), via: "header" };
  }
  const q = url.searchParams.get("token");
  if (q !== null) return { token: q, via: "query" };
  return { token: null, via: null };
}

/**
 * 管理 API 的统一鉴权包装：看板口令（Authorization: Bearer，兼容 ?token=）。
 * fail closed：口令没配 → 一律拒绝（而不是「没配就谁都能看」）。
 */
async function withDashboardAuth(
  req: Request,
  url: URL,
  env: Env,
  run: () => Promise<Response>,
): Promise<Response> {
  if (!env.DASHBOARD_TOKEN) {
    console.error("[auth] DASHBOARD_TOKEN 未配置 → 管理 API 拒绝访问（fail closed）");
    return json(500, {
      ok: false,
      error: "misconfigured",
      variable: "DASHBOARD_TOKEN",
      message: "服务端未配置 DASHBOARD_TOKEN，管理接口拒绝访问。请执行 `wrangler secret put DASHBOARD_TOKEN`。",
    });
  }
  const { token, via } = dashboardTokenFrom(req, url);
  if (token === null || !timingSafeEqual(token, env.DASHBOARD_TOKEN)) {
    console.warn(`[auth] 管理 API 未授权 → 401`);
    return json(401, {
      ok: false,
      error: "unauthorized",
      message: "缺少或错误的看板口令。请用 `Authorization: Bearer <口令>` 头（兼容 ?token=）。",
    });
  }
  return withQueryTokenDeprecation(await run(), via);
}

async function handleDashboard(req: Request, url: URL, env: Env) {
  // fail closed：看板口令没配 → 拒绝（而不是「没配就谁都能看」或「谁都不能看但报 401」）
  if (!env.DASHBOARD_TOKEN) {
    console.error("[auth] DASHBOARD_TOKEN 未配置 → 看板拒绝访问（fail closed）");
    return json(500, {
      error: "misconfigured",
      variable: "DASHBOARD_TOKEN",
      message: "服务端未配置 DASHBOARD_TOKEN，看板拒绝访问。请执行 `wrangler secret put DASHBOARD_TOKEN`。",
    });
  }
  const { token, via } = dashboardTokenFrom(req, url);
  if (token === null || !timingSafeEqual(token, env.DASHBOARD_TOKEN)) {
    // 裸 "unauthorized" 会让人以为是服务挂了。
    // 直接说清楚：缺 token / token 不对 / 正确地址长什么样。
    const reason = token === null
      ? "缺少口令"
      : "口令不正确";
    const how =
      `正确用法（推荐 header，不会进访问日志/浏览器历史）：\n` +
      `  Authorization: Bearer <口令>\n\n` +
      `兼容用法（旧的 query 参数，会进访问日志与 Referer，建议尽快改用 header）：\n` +
      `  /dashboard?token=<口令>\n\n`;
    const body =
      `401 · 未授权（${reason}）\n\n` +
      `看板需要口令，${how}` +
      `口令由部署方通过 CF secret（DASHBOARD_TOKEN）设置，不在仓库里。\n` +
      `若你不知道口令，请向部署方索取。\n\n` +
      `${ENDPOINT_HINT}`;
    console.warn(`[auth] 看板未授权（${reason}，来源：${via ?? "无"}）→ 401`);
    return new Response(body, {
      status: 401,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  const today = new Date().toISOString().slice(0, 10);

  // 1) 今日：实时从明细算（UTC 自然日起点）
  const dayStart = Math.floor(new Date(today + "T00:00:00Z").getTime() / 1000);
  const liveRows: Array<{ day: string; metric: string; dim: string; value: number }> = [];
  for (const sql of liveSql(env)) {
    const r = await env.DB.prepare(sql).bind(dayStart).all<{
      metric: string; dim: string; value: number;
    }>();
    for (const row of r.results ?? []) {
      liveRows.push({ day: today, metric: row.metric, dim: row.dim, value: row.value });
    }
  }

  // 2) 历史：读 daily_rollup（排除今天，避免与实时值重复）
  const rows = await env.DB.prepare(
    `SELECT day, metric, dim, value FROM daily_rollup
      WHERE day >= date('now','-7 days') AND day < ?1
      ORDER BY day DESC, metric, dim`,
  ).bind(today).all<{ day: string; metric: string; dim: string; value: number }>();

  // 3) 闸门用量：走实时表（gate），不依赖 cron
  const live = await env.DB.prepare(
    `SELECT day, req_count, evt_count, dropped, paused FROM gate
      WHERE day >= date('now','-1 days') AND day NOT LIKE 'feedback:%'
      ORDER BY day DESC`,
  ).all<{ day: string; req_count: number; evt_count: number; dropped: number; paused: number }>();

  const gateRows: Array<{ day: string; metric: string; dim: string; value: number }> = [];
  for (const g of live.results ?? []) {
    gateRows.push(
      { day: g.day, metric: "gate_req", dim: "", value: g.req_count },
      { day: g.day, metric: "gate_evt", dim: "", value: g.evt_count },
      { day: g.day, metric: "gate_dropped", dim: "", value: g.dropped },
      { day: g.day, metric: "gate_paused", dim: "", value: g.paused },
    );
  }

  const merged = [...liveRows, ...(rows.results ?? []), ...gateRows].sort(
    (a, b) => (a.day === b.day ? a.metric.localeCompare(b.metric) : b.day.localeCompare(a.day)),
  );

  const body = merged
    .map((r) => `<tr><td>${escapeHtml(r.day)}</td><td>${escapeHtml(r.metric)}</td><td>${escapeHtml(r.dim)}</td><td>${r.value}</td></tr>`)
    .join("");

  // 身份明细（已登录用户一览 + 最近事件明细）。
  // ⚠️ 反馈数统计查 feedbacks 表：迁移还没跑时该表不存在 —— 函数内部已兜底成空表，
  //    看板不会因为「表还没建」整个 500。
  const fbByKey = await feedbackCountsByKey(env);
  const identity = await loadIdentity(env, fbByKey);
  const identityHtml = renderIdentityHtml(identity.users, identity.recent);

  const html = renderDashboardHtml({ overviewBody: body, identityHtml, today });
  return withQueryTokenDeprecation(
    new Response(html, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "private, no-store",
      },
    }),
    via,
  );
}

// escapeHtml 已下沉到 util.ts（看板/反馈模块共用，避免 index.ts ↔ dashboard.ts 循环 import）

// ── 真实存储大小（只读观测） ──────────────────────────────────
// 用来回答「D1 到底占了多少 MB」。优先用 SQLite 的真实页占用
// （PRAGMA page_count * page_size）；D1 对 PRAGMA 的支持有限，失败时退回
// 「按内容长度估算」，并在返回值里标明来源（page_count / estimated / unavailable），
// **不把估算值伪装成精确值**。
//
// PRAGMA 探测结果按 isolate 记忆：线上 D1 实测不支持 PRAGMA（SQLITE_AUTH），
// 记住不可用后不再重试，并且只告警一次，避免 cron/观测每次调用都刷警告日志。
let pragmaPageCountAvailable: boolean | null = null;

async function readStoreSize(env: Env): Promise<{ mb: number | null; source: string }> {
  if (pragmaPageCountAvailable !== false) {
    try {
      const pages = await env.DB.prepare("PRAGMA page_count").first<{ page_count: number }>();
      const size = await env.DB.prepare("PRAGMA page_size").first<{ page_size: number }>();
      const bytes = Number(pages?.page_count) * Number(size?.page_size);
      pragmaPageCountAvailable = true;
      if (Number.isFinite(bytes) && bytes > 0) {
        return { mb: Math.round((bytes / 1048576) * 100) / 100, source: "page_count" };
      }
    } catch (err) {
      pragmaPageCountAvailable = false;
      logOnce(
        "store.pragma_unavailable",
        "warn",
        `[store] PRAGMA 不可用（D1 不支持），退回内容长度估算（本 isolate 仅告警一次）：${
          err instanceof Error ? err.message : err
        }`,
      );
    }
  }

  // 逐表独立估算：任一新表/旧表尚未迁移只跳过该表，不让整个估算变成 unavailable。
  // 口径（estimated）：
  //   events（含 user_id 等文本列）、first_seen、daily_rollup、
  //   feedbacks、feedback_screenshots（含 base64）、device_version、
  //   users（含 avatar_data 头像）、gate、auth_tokens、verification_codes、auth_rate_limits。
  // 数字列/索引开销不计入（因此是偏低的近似值，来源字段如实标注 estimated）。
  const tableQueries: Array<{ name: string; sql: string }> = [
    {
      name: "events",
      sql: `SELECT COALESCE(SUM(LENGTH(event_id)+LENGTH(device_id)+LENGTH(name)+LENGTH(tag)+LENGTH(app_version)+LENGTH(os)+LENGTH(user_name)+LENGTH(user_email)+LENGTH(user_id)),0) AS bytes FROM events`,
    },
    {
      name: "first_seen",
      sql: `SELECT COALESCE(SUM(LENGTH(device_id)),0) AS bytes FROM first_seen`,
    },
    {
      name: "daily_rollup",
      sql: `SELECT COALESCE(SUM(LENGTH(day)+LENGTH(metric)+LENGTH(dim)),0) AS bytes FROM daily_rollup`,
    },
    {
      name: "feedbacks",
      sql: `SELECT COALESCE(SUM(LENGTH(feedback_id)+LENGTH(device_id)+LENGTH(kind)+LENGTH(title)+LENGTH(description)+LENGTH(contact)+LENGTH(reporter)+LENGTH(user_name)+LENGTH(user_email)+LENGTH(user_id)+LENGTH(app_version)+LENGTH(os_info)+LENGTH(page)+LENGTH(last_error)+LENGTH(screenshot_note)+LENGTH(status)+LENGTH(admin_note)),0) AS bytes FROM feedbacks`,
    },
    {
      name: "feedback_screenshots",
      sql: `SELECT COALESCE(SUM(LENGTH(feedback_id)+LENGTH(name)+LENGTH(content_type)+LENGTH(data_base64)+LENGTH(storage)+LENGTH(object_key)),0) AS bytes FROM feedback_screenshots`,
    },
    {
      name: "device_version",
      sql: `SELECT COALESCE(SUM(LENGTH(device_id)+LENGTH(max_version)),0) AS bytes FROM device_version`,
    },
    {
      name: "users",
      sql: `SELECT COALESCE(SUM(LENGTH(user_id)+LENGTH(email)+LENGTH(phone)+LENGTH(nickname)+LENGTH(avatar_data)+LENGTH(avatar_type)),0) AS bytes FROM users`,
    },
    {
      name: "gate",
      sql: `SELECT COALESCE(SUM(LENGTH(day)),0) AS bytes FROM gate`,
    },
    {
      name: "auth_tokens",
      sql: `SELECT COALESCE(SUM(LENGTH(token_hash)+LENGTH(user_id)+LENGTH(device_id)),0) AS bytes FROM auth_tokens`,
    },
    {
      name: "verification_codes",
      sql: `SELECT COALESCE(SUM(LENGTH(channel)+LENGTH(target)+LENGTH(code_hash)+LENGTH(ip)),0) AS bytes FROM verification_codes`,
    },
    {
      name: "auth_rate_limits",
      sql: `SELECT COALESCE(SUM(LENGTH(bucket_key)),0) AS bytes FROM auth_rate_limits`,
    },
  ];

  let bytes = 0;
  let succeeded = 0;
  for (const table of tableQueries) {
    try {
      const r = await env.DB.prepare(table.sql).first<{ bytes: number }>();
      const n = Number(r?.bytes ?? 0);
      if (!Number.isFinite(n) || n < 0) throw new Error("估算 SQL 返回了非法字节数");
      bytes += n;
      succeeded += 1;
    } catch (err) {
      logOnce(
        `store.estimate.${table.name}`,
        "warn",
        `[store] ${table.name} 体积估算不可用（表/列可能尚未迁移），已跳过：${
          err instanceof Error ? err.message : err
        }`,
      );
    }
  }
  if (succeeded > 0 && Number.isFinite(bytes)) {
    return { mb: Math.round((bytes / 1048576) * 100) / 100, source: "estimated" };
  }
  return { mb: null, source: "unavailable" };
}

// ── /healthz 观测缓存 ─────────────────────────────────────────
// 公开 /healthz 不能做全表扫：store_mb、超期 backlog、反馈计数、device_version 候选
// 都由 cron 计算后写入 health_cache（单行 key='healthz'），healthz 只读这行缓存。
// 缓存缺失/过期/表缺失/内容损坏时安全降级为固定类型的默认值（不 500）。
const HEALTH_CACHE_KEY = "healthz";
const HEALTH_CACHE_TTL_SECONDS = 48 * 3600;

interface HealthSnapshotValues {
  store_mb: number | null;
  store_mb_source: string;
  backlog_rows: number;
  feedback_today: number;
  feedback_total: number;
  feedback_open: number;
  device_version_cleanup_candidates: number;
  device_version_oldest_updated_at: number | null;
}

interface CachedHealth extends HealthSnapshotValues {
  cache_updated_at: number | null;
  cache_stale: boolean;
}

function degradedHealthCache(updatedAt: number | null = null): CachedHealth {
  return {
    store_mb: null,
    store_mb_source: "unavailable",
    backlog_rows: 0,
    feedback_today: 0,
    feedback_total: 0,
    feedback_open: 0,
    device_version_cleanup_candidates: 0,
    device_version_oldest_updated_at: null,
    cache_updated_at: updatedAt,
    cache_stale: true,
  };
}

async function readFeedbackHealthCounts(
  env: Env,
  dayStart: number,
): Promise<{ today: number; total: number; open: number }> {
  try {
    const r = await env.DB.prepare(
      `SELECT COUNT(*) AS c,
              SUM(CASE WHEN created_at >= ?1 THEN 1 ELSE 0 END) AS today,
              SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open
         FROM feedbacks`,
    ).bind(dayStart).first<{ c: number; today: number | null; open: number | null }>();
    return {
      total: Number(r?.c ?? 0),
      today: Number(r?.today ?? 0),
      open: Number(r?.open ?? 0),
    };
  } catch (err) {
    logOnce(
      "health_cache.feedback_counts",
      "warn",
      `[health-cache] 反馈计数不可用（表可能尚未创建），按 0 记录：${
        err instanceof Error ? err.message : err
      }`,
    );
    return { today: 0, total: 0, open: 0 };
  }
}

async function readDeviceVersionHealth(
  env: Env,
  retention: number,
  nowSec: number,
): Promise<{ candidates: number; oldest_updated_at: number | null }> {
  try {
    const cutoff = nowSec - retention * 86400;
    return await countDeviceVersionCleanupCandidates(env, cutoff);
  } catch (err) {
    logOnce(
      "health_cache.device_version",
      "warn",
      `[health-cache] device_version 清理候选统计不可用，按 0/null 记录：${
        err instanceof Error ? err.message : err
      }`,
    );
    return { candidates: 0, oldest_updated_at: null };
  }
}

async function writeHealthCache(env: Env, values: HealthSnapshotValues): Promise<void> {
  const nowSec = Math.floor(Date.now() / 1000);
  try {
    await env.DB.prepare(
      `INSERT INTO health_cache (key, payload, updated_at) VALUES (?1, ?2, ?3)
       ON CONFLICT(key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
    )
      .bind(HEALTH_CACHE_KEY, JSON.stringify(values), nowSec)
      .run();
  } catch (err) {
    logOnce(
      "health_cache.write",
      "warn",
      `[health-cache] 缓存写入失败（表可能尚未迁移）：${
        err instanceof Error ? err.message : err
      }`,
    );
  }
}

async function readHealthCache(
  env: Env,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<CachedHealth> {
  try {
    const row = await env.DB.prepare(
      `SELECT payload, updated_at FROM health_cache WHERE key = ?1`,
    )
      .bind(HEALTH_CACHE_KEY)
      .first<{ payload: string; updated_at: number }>();
    if (!row) return degradedHealthCache(null);
    const updatedAt = Number(row.updated_at);
    if (!Number.isFinite(updatedAt)) return degradedHealthCache(null);
    if (nowSec - updatedAt > HEALTH_CACHE_TTL_SECONDS) return degradedHealthCache(updatedAt);

    let parsed: unknown;
    try {
      parsed = JSON.parse(String(row.payload));
    } catch {
      return degradedHealthCache(updatedAt);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return degradedHealthCache(updatedAt);
    }
    const obj = parsed as Record<string, unknown>;
    const nonNegNumber = (value: unknown, fallback = 0): number => {
      const n = Number(value);
      return Number.isFinite(n) && n >= 0 ? n : fallback;
    };
    const storeMb = obj.store_mb;
    const oldestRaw = obj.device_version_oldest_updated_at;
    return {
      store_mb:
        storeMb === null || storeMb === undefined
          ? null
          : typeof storeMb === "number" && Number.isFinite(storeMb)
            ? storeMb
            : null,
      store_mb_source:
        typeof obj.store_mb_source === "string" ? obj.store_mb_source : "unavailable",
      backlog_rows: nonNegNumber(obj.backlog_rows),
      feedback_today: nonNegNumber(obj.feedback_today),
      feedback_total: nonNegNumber(obj.feedback_total),
      feedback_open: nonNegNumber(obj.feedback_open),
      device_version_cleanup_candidates: nonNegNumber(obj.device_version_cleanup_candidates),
      device_version_oldest_updated_at:
        typeof oldestRaw === "number" && Number.isFinite(oldestRaw) ? oldestRaw : null,
      cache_updated_at: updatedAt,
      cache_stale: false,
    };
  } catch (err) {
    logOnce(
      "health_cache.read",
      "warn",
      `[healthz] 健康缓存读取不可用（表可能尚未迁移），返回降级默认值：${
        err instanceof Error ? err.message : err
      }`,
    );
    return degradedHealthCache(null);
  }
}

// ── device_version 保留期清理（默认 dry-run 只计数，不真删）──────
// 口径：updated_at 早于 RETENTION_DAYS 截止时间，且该设备在截止时间之后**没有任何事件**。
// 为什么要加「截止时间之后无事件」这一条：by_device_max 口径用
// events JOIN device_version 推断每台设备的当前版本；如果设备仍在活跃（只是版本没升级，
// 所以 updated_at 很旧），删掉它的 device_version 行会让它的事件从版本维度消失。
// 只把「版本行老化且近期无事件」的设备列为候选，才能保证即使将来 owner 打开真删开关，
// 也不会破坏当前窗口的版本归并语义；设备日后回来时 resolveStaleExe 会自动重建行。
// 默认永不真删：DEVICE_VERSION_RETENTION_DELETE 缺失/非 "1" 时只计数并打日志。
export interface DeviceVersionCleanupOptions {
  retentionDays?: number;
  dryRun?: boolean;
  now?: number;
}

export interface DeviceVersionCleanupResult {
  retention_days: number;
  dry_run: boolean;
  cutoff: number;
  candidates: number;
  deleted: number;
  oldest_updated_at: number | null;
}

/** 默认 false（dry-run）：真正删除 device_version 需要 owner 显式确认并置 "1"。 */
export function resolveDeviceVersionRetentionDelete(env: Env): boolean {
  const raw = env.DEVICE_VERSION_RETENTION_DELETE;
  if (raw === undefined || raw === null || raw.trim() === "") return false;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

export async function countDeviceVersionCleanupCandidates(
  env: Env,
  cutoff: number,
): Promise<{ candidates: number; oldest_updated_at: number | null }> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS c, MIN(updated_at) AS oldest
       FROM device_version
      WHERE updated_at < ?1
        AND device_id NOT IN (SELECT device_id FROM events WHERE ts >= ?1)`,
  ).bind(cutoff).first<{ c: number; oldest: number | null }>();
  return {
    candidates: Number(row?.c ?? 0),
    oldest_updated_at: row?.oldest === null || row?.oldest === undefined ? null : Number(row.oldest),
  };
}

/**
 * 统计（dry-run 默认）或删除超期的 device_version 行。
 * dry-run 只统计「可清理条数 / 最老时间」，绝不执行 DELETE；
 * 仅当显式传 dryRun=false（由 DEVICE_VERSION_RETENTION_DELETE=1 驱动）才真删，且使用同一候选口径。
 */
export async function cleanupDeviceVersion(
  env: Env,
  opts: DeviceVersionCleanupOptions = {},
): Promise<DeviceVersionCleanupResult> {
  const retentionDays = opts.retentionDays ?? requirePositiveInt(env, "RETENTION_DAYS");
  const dryRun = opts.dryRun ?? !resolveDeviceVersionRetentionDelete(env);
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const cutoff = now - retentionDays * 86400;
  const stats = await countDeviceVersionCleanupCandidates(env, cutoff);

  if (dryRun) {
    return {
      retention_days: retentionDays,
      dry_run: true,
      cutoff,
      candidates: stats.candidates,
      deleted: 0,
      oldest_updated_at: stats.oldest_updated_at,
    };
  }

  let deleted = 0;
  for (let i = 0; i < 40; i++) {
    const r = await env.DB.prepare(
      `DELETE FROM device_version
        WHERE device_id IN (
          SELECT device_id FROM device_version
           WHERE updated_at < ?1
             AND device_id NOT IN (SELECT device_id FROM events WHERE ts >= ?1)
           LIMIT 500
        )`,
    ).bind(cutoff).run();
    const changes = Number(r.meta?.changes ?? 0);
    deleted += changes;
    if (changes < 500) break;
  }

  return {
    retention_days: retentionDays,
    dry_run: false,
    cutoff,
    candidates: stats.candidates,
    deleted,
    oldest_updated_at: stats.oldest_updated_at,
  };
}

// ── 健康检查：给监控看闸门用量 ────────────────────────────────
async function handleHealth(env: Env) {
  const day = new Date().toISOString().slice(0, 10);
  const g = await readGate(env, day);
  // 阈值统一走解析函数：缺失/非法 → 抛 ConfigError → 顶层 500（响亮），不再静默失效
  const reqLimit = requirePositiveInt(env, "GATE_REQ_DAY");
  const evtLimit = requirePositiveInt(env, "GATE_EVT_DAY");
  const retention = requirePositiveInt(env, "RETENTION_DAYS");
  const backlog = resolveBacklogLimit(env);
  // 重统计（store_mb / 超期 backlog / 反馈计数 / device_version 候选）不再在公开热路径里算：
  // 只读 cron 写入的 health_cache；缺失/过期/表缺失时读函数返回固定类型的降级默认值。
  const cached = await readHealthCache(env);
  // 反馈通道独立日闸门用量（gate 表的 feedback:<day> 行，主键点查，非重统计）
  let feedbackGateCount = 0;
  try {
    const fg = await env.DB.prepare(
      `SELECT req_count FROM gate WHERE day = ?1`,
    ).bind(feedbackGateDayKey(day)).first<{ req_count: number }>();
    feedbackGateCount = Number(fg?.req_count ?? 0);
  } catch (err) {
    logOnce(
      "health_cache.feedback_gate",
      "warn",
      `[health] 反馈闸门计数不可用：${err instanceof Error ? err.message : err}`,
    );
  }
  const feedbackEnabled = resolveFeedbackEnabled(env);
  const feedbackGateLimit = resolveFeedbackGateLimit(env);
  const feedbackRetentionDays = resolveFeedbackRetentionDays(env);
  const feedbackCleanupDelete = resolveFeedbackRetentionDelete(env);
  const deviceVersionCleanupDelete = resolveDeviceVersionRetentionDelete(env);
  // D1 里的计数是全局精确的（受理路径每请求都写）。
  // pending_dropped 是本 isolate 尚未落库的丢弃数（节流窗口内），仅供参考。
  return json(200, {
    ok: true,
    day,
    ...g,
    effective_req: g.req_count,
    effective_evt: g.evt_count,
    pending_dropped: dropPending.day === day ? dropPending.dropped : 0,
    over_budget: g.req_count >= reqLimit || g.evt_count >= evtLimit || g.paused === 1,
    req_limit: reqLimit,
    evt_limit: evtLimit,
    retention_days: retention,
    identity_retention_days: retention,
    identity_fields: ["user_name", "user_email"],
    // 账号认证与离线许可验签公钥（不含私钥）
    ...getAuthHealthInfo(env),
    // 应用内反馈通道（免用户 API Key）：开关 + 今日/累计/待处理条数 + 独立日闸门（只读观测）
    feedback_enabled: feedbackEnabled,
    feedback_today: cached.feedback_today,
    feedback_total: cached.feedback_total,
    feedback_open: cached.feedback_open,
    feedback_gate_count: feedbackGateCount,
    feedback_gate_limit: feedbackGateLimit,
    feedback_gate_paused: g.paused === 1,
    feedback_retention_days: feedbackRetentionDays,
    feedback_cleanup_delete_enabled: feedbackCleanupDelete,
    // device_version 保留期 dry-run 观测（默认不删；新增字段，不改变既有字段）
    device_version_retention_days: retention,
    device_version_cleanup_candidates: cached.device_version_cleanup_candidates,
    device_version_oldest_updated_at: cached.device_version_oldest_updated_at,
    device_version_cleanup_delete_enabled: deviceVersionCleanupDelete,
    // 限流配置（注意是 per-isolate，不是全局精确）
    rate_limit_per_min: resolveRateLimit(env),
    rate_limit_scope: "per-isolate",
    // 版本维度口径：口径切换必须能在运行时直接看到，别只靠翻配置
    version_dimension_mode: resolveVersionMode(env),
    device_limit_per_hour: resolveDeviceLimit(env),
    device_limit_scope: "per-isolate",
    // 存储闸门：真实判据是「超期未清行数」，阈值可配
    backlog_limit_rows: backlog.limit,
    backlog_limit_source: backlog.source,
    backlog_rows: cached.backlog_rows,
    // 真实存储大小（只读观测）。⚠️ 旧的 store_limit_mb 字段已移除 ——
    // 它回显的是一个从没生效过的「MB 预算」，会误导运维以为有存储预算在把关。
    store_mb: cached.store_mb,
    store_mb_source: cached.store_mb_source,
    // cron 健康缓存新鲜度（只读观测；缓存缺失/过期时 stale=true 且上面的统计字段降级）
    health_cache_updated_at: cached.cache_updated_at,
    health_cache_stale: cached.cache_stale,
  });
}

// ── Cron：重算最近 2 天聚合（幂等可重跑）+ 分批清理过期明细 ────
// ⚠️ 聚合窗口必须是 **8 天**，不能只取 2 天：
//    看板读 rollup 的窗口是 `date('now','-7 days')`（7 日 DAU / 7 日留存），
//    而 cron 原来只聚合最近 2 天 → **第 2~7 天前的快照一旦落定就永久冻结**：
//    事后修正明细（比如清掉测试数据）**不会**传导到看板，rollup 与明细会长期不一致。
//    8 天 = 覆盖看板可见窗口 + 1 天余量 → 每天的快照都会被重算，修正能在下一个 cron 周期传导。
//    成本：聚合读的明细行数从 2 天变 8 天（满闸门 100k/天 时约 80 万行/次 × 6 条语句）；
//    读额度按 $0.001/百万行计，即使打满闸门也只是每月 ~$1.4 量级，远小于写额度。
const ROLLUP_WINDOW_DAYS = 8;
const ROLLUP_SQL: string[] = [
  `SELECT date(ts,'unixepoch') AS day, 'dau' AS metric, '' AS dim,
          COUNT(DISTINCT device_id) AS value
     FROM events
    WHERE name='app_opened' AND ts >= strftime('%s','now','-${ROLLUP_WINDOW_DAYS} days')
      AND ${TEST_DEVICE_EXCLUDE}
    GROUP BY 1`,
  `SELECT date(first_ts,'unixepoch') AS day, 'new_users' AS metric, '' AS dim,
          COUNT(*) AS value
     FROM first_seen
    WHERE first_ts >= strftime('%s','now','-${ROLLUP_WINDOW_DAYS} days')
      AND ${TEST_DEVICE_EXCLUDE}
    GROUP BY 1`,
  `SELECT date(ts,'unixepoch') AS day, 'events' AS metric, '' AS dim,
          COUNT(*) AS value
     FROM events
    WHERE ts >= strftime('%s','now','-${ROLLUP_WINDOW_DAYS} days')
      AND ${TEST_DEVICE_EXCLUDE}
    GROUP BY 1`,
  `SELECT date(ts,'unixepoch') AS day, name AS metric, '' AS dim,
          COUNT(*) AS value
     FROM events
    WHERE name LIKE 'feature_%' AND ts >= strftime('%s','now','-${ROLLUP_WINDOW_DAYS} days')
      AND ${TEST_DEVICE_EXCLUDE}
    GROUP BY 1, 2`,
  `SELECT date(ts,'unixepoch') AS day, 'err' AS metric, name AS dim,
          COUNT(*) AS value
     FROM events
    WHERE name LIKE 'err_%' AND ts >= strftime('%s','now','-${ROLLUP_WINDOW_DAYS} days')
      AND ${TEST_DEVICE_EXCLUDE}
    GROUP BY 1, 3`,
  `SELECT date(ts,'unixepoch') AS day, 'user_login' AS metric, '' AS dim,
          COUNT(*) AS value
     FROM events
    WHERE name='user_login' AND ts >= strftime('%s','now','-${ROLLUP_WINDOW_DAYS} days')
      AND ${TEST_DEVICE_EXCLUDE}
    GROUP BY 1`,
  `SELECT date(ts,'unixepoch') AS day, 'user_name' AS metric, user_name AS dim,
          COUNT(DISTINCT device_id) AS value
     FROM events
    WHERE user_name <> '' AND ts >= strftime('%s','now','-${ROLLUP_WINDOW_DAYS} days')
      AND ${TEST_DEVICE_EXCLUDE}
    GROUP BY 1, 3`,
  `SELECT date(ts,'unixepoch') AS day, 'user_email' AS metric, user_email AS dim,
          COUNT(DISTINCT device_id) AS value
     FROM events
    WHERE user_email <> '' AND ts >= strftime('%s','now','-${ROLLUP_WINDOW_DAYS} days')
      AND ${TEST_DEVICE_EXCLUDE}
    GROUP BY 1, 3`,
  // 观测（非口径）：① 客户端标记的「旧 exe 副本」事件 ② 版本低于本设备最高版本的事件
  `SELECT date(ts,'unixepoch') AS day, 'stale' AS metric, '' AS dim,
          COUNT(*) AS value
     FROM events
    WHERE stale_exe = 1
      AND ts >= strftime('%s','now','-${ROLLUP_WINDOW_DAYS} days')
      AND ${TEST_DEVICE_EXCLUDE}
    GROUP BY 1`,
  `SELECT date(ts,'unixepoch') AS day, 'below_max' AS metric, '' AS dim,
          COUNT(*) AS value
     FROM events
    WHERE version_below_max = 1
      AND ts >= strftime('%s','now','-${ROLLUP_WINDOW_DAYS} days')
      AND ${TEST_DEVICE_EXCLUDE}
    GROUP BY 1`,
];

/** rollup 用的 SQL（版本维度按当前口径生成，见 versionMetricSql） */
function rollupSql(env: Env): string[] {
  const window = `ts >= strftime('%s','now','-${ROLLUP_WINDOW_DAYS} days')`;
  return [...ROLLUP_SQL, versionMetricSql(env, window)];
}

/**
 * 增量回填 `device_version`：把**窗口内出现过、但表里还没有的设备**补上，
 * 用语义化比较算出该设备在窗口内出现过的最高 app_version。
 *
 * 为什么需要：`device_version` 是从 v3.10 的推断部署之后才开始写的，
 * 历史事件不在表里 ⇒ 直接切到 "by_device_max" 口径会让**版本维度漏掉老设备**。
 *
 * 幂等：每次只处理「device_version 里没有的设备」，且用 upsert ⇒ 可重跑。
 * 规模：查询走 events 的窗口扫描 + device_version 的小表子查询；写量 = 新设备数（一次性）。
 */
async function backfillDeviceVersion(env: Env): Promise<void> {
  try {
    const windowStart = Math.floor(Date.now() / 1000) - ROLLUP_WINDOW_DAYS * 86400;
    const rows = await env.DB.prepare(
      `SELECT DISTINCT e.device_id AS device_id, e.app_version AS app_version
         FROM events e
        WHERE e.ts >= ?1 AND e.app_version <> ''
          AND e.device_id NOT IN (SELECT device_id FROM device_version)`,
    ).bind(windowStart).all<{ device_id: string; app_version: string }>();

    const best = new Map<string, string>();
    for (const r of rows.results ?? []) {
      const cur = best.get(r.device_id);
      if (!cur || compareVersions(r.app_version, cur) > 0) best.set(r.device_id, r.app_version);
    }
    if (best.size === 0) return;
    const now = Math.floor(Date.now() / 1000);
    const stmts = [...best.entries()].map(([dev, ver]) =>
      env.DB.prepare(
        `INSERT INTO device_version (device_id, max_version, updated_at) VALUES (?1,?2,?3)
         ON CONFLICT(device_id) DO UPDATE SET max_version=excluded.max_version,
                                                updated_at=excluded.updated_at`,
      ).bind(dev, ver, now),
    );
    // 分批（一次别塞太多语句）
    for (let i = 0; i < stmts.length; i += 100) {
      await env.DB.batch(stmts.slice(i, i + 100));
    }
    console.log(`[backfill] device_version 补齐 ${best.size} 台设备`);
  } catch (err) {
    console.error("[backfill] device_version 回填失败（不影响其它聚合）：", err);
  }
}

/**
 * 把「同设备下版本更低」的历史事件补标 `version_below_max = 1`（窗口内，可重跑）。
 *
 * ⚠️ **它不是 `stale_exe`**：`stale_exe` = 客户端标记的「来自旧 exe 副本」；
 * 本列 = 「版本低于该设备见过的最高版本」——后者把**用户升级前的正常历史事件**也包含在内，
 * 所以**不能**拿它当「旧副本」用（会误伤历史数据）。它的用途是：
 * ① 观测「这台设备身上出现了几个版本」；② 归并口径（by_device_max）时用 device_version join，
 * 不依赖本列 ⇒ **不丢历史事件**。
 *
 * 为什么在 JS 里做而不写成一条 SQL：版本号必须**语义化比较**
 * （`'6.9.0' > '6.26.0'` 按字符串比是反的）→ SQL 里没有现成的 semver 比较。
 * 因此：SQL 只筛出「版本与本设备最高版本**不相等**」的候选行（小集合），
 * 真正的比较在 JS 里做，再按 id 批量 UPDATE。
 *
 * 扫描范围限制在 rollup 窗口（8 天）内 —— events.ts 上有索引，代价可控。
 */
export async function markVersionBelowMax(env: Env): Promise<void> {
  try {
    const windowStart = Math.floor(Date.now() / 1000) - ROLLUP_WINDOW_DAYS * 86400;
    const PAGE_SIZE = 5000;
    let lastId = 0;
    let marked = 0;
    for (;;) {
      // 按 id 游标分页扫描候选：语义比较必须在 JS 做（6.9 vs 6.9.0），
      // 固定 LIMIT 5000 会被“字符串不等但语义相等/大于 max”的干扰行占满而饿死真正的 < max 行。
      const rows = await env.DB.prepare(
        `SELECT e.id AS id, e.app_version AS app_version,
                (SELECT dv.max_version FROM device_version dv WHERE dv.device_id = e.device_id) AS max_version
           FROM events e
          WHERE e.version_below_max = 0 AND e.ts >= ?1 AND e.app_version <> ''
            AND e.id > ?2
            AND e.app_version <> (SELECT dv.max_version FROM device_version dv
                                   WHERE dv.device_id = e.device_id)
          ORDER BY e.id ASC
          LIMIT ?3`,
      ).bind(windowStart, lastId, PAGE_SIZE).all<{
        id: number; app_version: string; max_version: string;
      }>();
      const results = rows.results ?? [];
      if (results.length === 0) break;
      const ids: number[] = [];
      for (const r of results) {
        lastId = Number(r.id);
        if (!r.max_version) continue;
        if (compareVersions(r.app_version, r.max_version) < 0) ids.push(Number(r.id));
      }
      if (ids.length > 0) {
        for (let i = 0; i < ids.length; i += 100) {
          const chunk = ids.slice(i, i + 100);
          const stmts = chunk.map((id) =>
            env.DB.prepare(
              `UPDATE events SET version_below_max = 1 WHERE id = ?1 AND version_below_max = 0`,
            ).bind(id),
          );
          await env.DB.batch(stmts);
        }
        marked += ids.length;
      }
      if (results.length < PAGE_SIZE) break;
    }
    if (marked > 0) {
      console.log(`[below_max] 补标 ${marked} 条「版本低于本设备最高版本」事件`);
    }
  } catch (err) {
    console.error("[below_max] 历史补标失败（不影响其它聚合）：", err);
  }
}

async function rollupAndCleanup(env: Env) {
  // 阈值统一解析：RETENTION_DAYS 缺失/非法 → 抛（顶层已改成记日志）
  const retention = requirePositiveInt(env, "RETENTION_DAYS");
  const backlog = resolveBacklogLimit(env);

  // 1) 聚合：窗口内按 metric/day 覆盖重建（先删旧行再写新聚合），可重跑
  //    先回填 device_version（"by_device_max" 口径的前提），再补标历史 stale，最后算指标。
  //
  //    ⚠️ 只 UPSERT 会留下「已消失维度」的幽灵行：设备升级后 by_device_max 的旧版本桶、
  //    身份姓名/邮箱变更后的旧维度桶都会永久残留（旧行没人更新，新行另开一条）。
  //    因此把「删除本次重算窗口内的旧 rollup + 插入新聚合」放进同一个 D1 batch（事务）：
  //    - 只删 day >= date('now','-8 days') 的窗口内行，窗口外历史 rollup 原样保留；
  //    - 只删本 cron 会重算的 metric 集合（固定指标 + feature_*），其它行不受影响；
  //    - 删除与插入同事务：失败会回滚保留旧快照，重跑幂等。
  await backfillDeviceVersion(env);
  await markVersionBelowMax(env);
  const windowStartDay = `-${ROLLUP_WINDOW_DAYS} days`;
  const rollupStatements = [
    env.DB.prepare(
      `DELETE FROM daily_rollup
        WHERE day >= date('now', ?1)
          AND (metric IN ('dau','new_users','events','err','user_login','user_name','user_email','stale','below_max','version')
               OR metric LIKE 'feature_%')`,
    ).bind(windowStartDay),
    ...rollupSql(env).map((sql) =>
      env.DB.prepare(
        `INSERT INTO daily_rollup (day, metric, dim, value) ${sql}
         ON CONFLICT(day, metric, dim) DO UPDATE SET value = excluded.value`,
      ),
    ),
  ];
  await env.DB.batch(rollupStatements);

  // 2) 清理：分批删（删除也计写额度，一次删太多会撞执行时限）
  for (let i = 0; i < 40; i++) {
    const r = await env.DB.prepare(
      `DELETE FROM events
        WHERE id IN (SELECT id FROM events WHERE ts < strftime('%s','now', ?1) LIMIT 5000)`,
    ).bind(`-${retention} days`).run();
    if ((r.meta?.changes ?? 0) < 5000) break;
  }
  await env.DB.prepare(
    `DELETE FROM first_seen WHERE first_ts < strftime('%s','now', ?1)`,
  ).bind(`-${retention} days`).run();
  // 明文身份维度也必须与 events 同周期清理，不能因 daily_rollup 长期保留而无限留存。
  // user_login 只是计数、不含明文身份，可继续作为普通聚合长期保留。
  await env.DB.prepare(
    `DELETE FROM daily_rollup
      WHERE metric IN ('user_name', 'user_email') AND day < date('now', ?1)`,
  ).bind(`-${retention} days`).run();

  // 2.5) 反馈保留期清理：默认 dry-run 只计数；owner 置 FEEDBACK_RETENTION_DELETE=1 才真删。
  //      表尚未迁移时不让它影响 events 聚合与存储闸门。
  try {
    const fbRetentionDays = resolveFeedbackRetentionDays(env);
    const fbDelete = resolveFeedbackRetentionDelete(env);
    const fbClean = await cleanupFeedback(env, { retentionDays: fbRetentionDays, dryRun: !fbDelete });
    console.log(
      `[feedback-cleanup] ${fbClean.dry_run ? "dry-run（未删除）" : "已删除"}：` +
        `feedbacks=${fbClean.feedbacks} screenshots=${fbClean.screenshots}` +
        ` r2=${fbClean.r2_objects} r2_failed=${fbClean.r2_failed}` +
        `${fbClean.d1_cleanup_skipped ? " d1_cleanup_skipped=1（保留 D1 元数据待重试）" : ""}` +
        `（保留 ${fbClean.retention_days} 天）`,
    );
  } catch (err) {
    console.error("[feedback-cleanup] 反馈保留期清理失败（不影响 events 聚合/闸门）：", err);
  }

  // 2.6) device_version 保留期 dry-run：默认只统计可清理条数/最老时间并打日志，绝不真删。
  //      owner 显式置 DEVICE_VERSION_RETENTION_DELETE=1 才走真删，且口径与 dry-run 完全一致
  //      （仅 updated_at 超期且截止时间后无事件的设备，避免破坏 by_device_max 版本归并）。
  try {
    const dvDelete = resolveDeviceVersionRetentionDelete(env);
    const dvClean = await cleanupDeviceVersion(env, { retentionDays: retention, dryRun: !dvDelete });
    console.log(
      `[device-version-cleanup] ${dvClean.dry_run ? "dry-run（未删除）" : "已删除"}：` +
        `candidates=${dvClean.candidates} deleted=${dvClean.deleted}` +
        ` oldest_updated_at=${dvClean.oldest_updated_at ?? "none"}（保留 ${dvClean.retention_days} 天）`,
    );
  } catch (err) {
    console.error("[device-version-cleanup] device_version 保留期统计/清理失败（不影响 events 聚合/闸门）：", err);
  }

  // 3) 存储闸门：清理后仍有超期未删的行 → 超过阈值 → 暂停上报（返 204）
  //    阈值来自 GATE_RETENTION_BACKLOG_ROWS（单位：行）——
  //    旧变量 GATE_STORE_MAX_MB（MB）从来没有真的按 MB 判过，是个死旋钮。
  const overdue = await env.DB.prepare(
    `SELECT COUNT(*) AS c FROM events WHERE ts < strftime('%s','now', ?1)`,
  ).bind(`-${retention} days`).first<{ c: number }>();
  const overdueRows = Number(overdue?.c ?? 0);
  const paused = overdueRows > backlog.limit ? 1 : 0;
  const day = new Date().toISOString().slice(0, 10);
  await env.DB.prepare(
    `INSERT INTO gate (day, req_count, evt_count, dropped, paused) VALUES (?1,0,0,0,?2)
     ON CONFLICT(day) DO UPDATE SET paused = excluded.paused`,
  ).bind(day, paused).run();

  if (paused === 1) {
    console.error(
      `[gate] 存储闸门触发：清理后仍有 ${overdueRows} 行超期未清（阈值 ${backlog.limit} 行，来源 ${backlog.source}）→ 暂停上报（204）`,
    );
  } else {
    console.log(
      `[gate] 存储闸门正常：超期未清 ${overdueRows} 行 ≤ 阈值 ${backlog.limit} 行（来源 ${backlog.source}）`,
    );
  }

  // 4) 健康检查观测缓存：把 store_mb / 超期 backlog / 反馈计数 / device_version 候选
  //    的重统计集中到 cron 里算一次并写入 health_cache，公开 /healthz 只读缓存。
  //    缓存表缺失或计算失败不影响聚合/清理/存储闸门（/healthz 会安全降级）。
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const dayStart = Math.floor(nowSec / 86400) * 86400;
    const store = await readStoreSize(env);
    const feedback = await readFeedbackHealthCounts(env, dayStart);
    const dv = await readDeviceVersionHealth(env, retention, nowSec);
    await writeHealthCache(env, {
      store_mb: store.mb,
      store_mb_source: store.source,
      backlog_rows: overdueRows,
      feedback_today: feedback.today,
      feedback_total: feedback.total,
      feedback_open: feedback.open,
      device_version_cleanup_candidates: dv.candidates,
      device_version_oldest_updated_at: dv.oldest_updated_at,
    });
  } catch (err) {
    logOnce(
      "health_cache.compute",
      "warn",
      `[health-cache] 快照计算失败（不影响聚合/清理）：${
        err instanceof Error ? err.message : err
      }`,
    );
  }
}
