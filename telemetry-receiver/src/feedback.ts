/**
 * 应用内反馈（免用户 API Key 的直收通道）
 *
 * 背景：产品是公开分发的 Tauri 桌面应用，用户手里**没有也不该有**仓库 token，
 * 所以「我要反馈」没法走 GitLab/GitHub issue。本模块提供一条零配置通道：
 * 客户端直接 POST /api/feedback，服务端入库，看板里看。
 *
 * 三条必须守住的口径：
 *   1. **普通用户零配置就能提交**：没带 X-Ingest-Key 时，只要 website 对、字段合法、
 *      不超限、不超速率，就放行 —— 绝不能因为「缺用户 token」把反馈挡在门外。
 *      带了对的 X-Ingest-Key 走同一条路（客户端本机有 telemetry.json 时会带）；
 *      带了个**错的** key → 401（那是配置错误，要让人看见，别静默吞掉）。
 *   2. **反馈文本 100% 不丢**：截图超限/格式不认识，只跳过**那一张图**并留备注，
 *      绝不因为截图问题整条反馈 500 掉。
 *   3. **幂等**：客户端离线重试会用同一个 feedback_id，重提不能变成两条反馈。
 *
 * 存储：截图默认落 D1（D1 单值上限 2MB，见 Cloudflare D1 Limits），单张 base64
 * ≤ 750KB 校验；若将来给 Worker 绑了 R2（env.FEEDBACK_BUCKET），优先走 R2。
 */

import {
  json,
  charLength,
  clampChars,
  timingSafeEqual,
  readBodyLimited,
  IDENTITY_UKEY_SQL,
} from "./util.ts";
import { resolveOptionalBearerUserId } from "./auth.ts";

export interface FeedbackEnv {
  DB: D1Database;
  /** 上报端共享密钥（CF secret）。可选：没配时，带错 key 的请求一律 401。 */
  INGEST_KEY?: string;
  /** 看板口令（管理 API 用）。 */
  DASHBOARD_TOKEN: string;
  /** 本环境接受的 website（生产 = robot-backup-checker）。 */
  WEBSITE_ID: string;
  /** 每 isolate 每分钟允许的反馈请求数（令牌桶容量）。 */
  FEEDBACK_RATE_LIMIT_PER_MIN?: string;
  /** 每台设备每小时允许的反馈请求数。 */
  FEEDBACK_DEVICE_LIMIT_PER_HOUR?: string;
  /** 缺少 device_id 时的更严桶：每来源 IP 每小时允许的反馈请求数（内存计数，不落 IP） */
  FEEDBACK_NO_DEVICE_LIMIT_PER_HOUR?: string;
  /** 反馈通道独立日闸门：每天最多受理多少条反馈请求（写入 gate 表 `feedback:<day>` 行） */
  FEEDBACK_GATE_PER_DAY?: string;
  /** 反馈通道总开关（默认开启；"0"/"false"/"off" 关闭 → 503 feedback_disabled） */
  FEEDBACK_ENABLED?: string;
  /** 反馈隐私保留天数（默认 90，与隐私承诺一致） */
  FEEDBACK_RETENTION_DAYS?: string;
  /** 是否真的执行反馈保留期删除（默认关闭 = 仅 dry-run 计数，owner 确认后再置 "1" 启用） */
  FEEDBACK_RETENTION_DELETE?: string;
  /** 可选：R2 bucket（存截图）。绑了就优先用它，否则落 D1。 */
  FEEDBACK_BUCKET?: R2Bucket;
}

// ── 契约常量（客户端已按这些上限实现，服务端再兜一遍）──────────
const MAX_BODY = 4 * 1024 * 1024;        // 4MB：契约「总请求 ≤ 4MB」
const MAX_PATCH_BODY = 64 * 1024;        // 管理 PATCH 请求体上限 64KB
const FEEDBACK_EXPORT_MAX_ROWS = 5000;   // 单次 CSV 导出硬上限（超过明确报错，不静默截断）
const MAX_SHOTS = 3;                     // 契约「最多 3 张」
const MAX_SHOT_BASE64 = 750_000;         // 契约「单张 ≤ 750KB base64」（D1 单值上限 2MB，留足余量）
const KIND_ENUM = ["bug", "suggestion", "question"] as const;
const STATUS_ENUM = ["open", "in_progress", "resolved"] as const;
const ALLOWED_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];

/** 各字段的码点上限。契约给的「≤ N 字」按 Unicode 码点算（中文一字一码点）。 */
const FIELD_LIMIT = {
  title: 80,
  description: 4000,
  contact: 40,
  reporter: 64,
  user_name: 24,
  user_email: 64,
  user_id: 32,
  app_version: 32,
  os_info: 64,
  page: 64,
  last_error: 2000,
  device_id: 64,
} as const;

const DEFAULT_FEEDBACK_RATE_PER_MIN = 30;
const DEFAULT_FEEDBACK_DEVICE_PER_HOUR = 10;
const DEFAULT_NO_DEVICE_LIMIT_PER_HOUR = 5;
const DEFAULT_FEEDBACK_GATE_PER_DAY = 100;
const DEFAULT_FEEDBACK_RETENTION_DAYS = 90;

/** 反馈日闸门复用现有 gate 表，用 `feedback:<UTC day>` 作为独立行键（无需新表/迁移）。 */
export const FEEDBACK_GATE_DAY_PREFIX = "feedback:";
export function feedbackGateDayKey(day: string): string {
  return `${FEEDBACK_GATE_DAY_PREFIX}${day}`;
}

export function resolveFeedbackEnabled(env: FeedbackEnv): boolean {
  const raw = env.FEEDBACK_ENABLED;
  if (raw === undefined || raw === null || raw.trim() === "") return true;
  const v = raw.trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off" || v === "no");
}

export function resolveFeedbackGateLimit(env: FeedbackEnv): number {
  return resolveLimit(env.FEEDBACK_GATE_PER_DAY, "FEEDBACK_GATE_PER_DAY", DEFAULT_FEEDBACK_GATE_PER_DAY);
}

export function resolveFeedbackRetentionDays(env: FeedbackEnv): number {
  const raw = env.FEEDBACK_RETENTION_DAYS;
  if (raw === undefined || raw === null || raw.trim() === "") {
    console.warn(`[feedback] FEEDBACK_RETENTION_DAYS 未配置 → 使用默认 ${DEFAULT_FEEDBACK_RETENTION_DAYS} 天`);
    return DEFAULT_FEEDBACK_RETENTION_DAYS;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    console.warn(`[feedback] FEEDBACK_RETENTION_DAYS 非法 → 使用默认 ${DEFAULT_FEEDBACK_RETENTION_DAYS} 天`);
    return DEFAULT_FEEDBACK_RETENTION_DAYS;
  }
  return n;
}

/** 默认 false（dry-run）：真正删除反馈里的 PII 需要 owner 显式确认并置 "1"。 */
export function resolveFeedbackRetentionDelete(env: FeedbackEnv): boolean {
  const raw = env.FEEDBACK_RETENTION_DELETE;
  if (raw === undefined || raw === null || raw.trim() === "") return false;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function retryAfterUntilNextUtcDay(nowMs = Date.now()): number {
  const d = new Date(nowMs);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - nowMs) / 1000));
}

// ── 限流（与遥测上报各自的桶，互不影响）────────────────────────
interface TokenBucket { tokens: number; last: number }
const feedbackBucket: TokenBucket = { tokens: 0, last: 0 };
const RATE_WINDOW_MS = 60_000;

function takeFeedbackToken(cap: number): { ok: boolean; retryAfterSec: number } {
  const now = Date.now();
  if (feedbackBucket.last === 0) {
    feedbackBucket.last = now;
    feedbackBucket.tokens = cap;
  }
  const elapsed = now - feedbackBucket.last;
  feedbackBucket.tokens = Math.min(cap, feedbackBucket.tokens + (elapsed / RATE_WINDOW_MS) * cap);
  feedbackBucket.last = now;
  if (feedbackBucket.tokens >= 1) {
    feedbackBucket.tokens -= 1;
    return { ok: true, retryAfterSec: 0 };
  }
  const deficit = 1 - feedbackBucket.tokens;
  const sec = Math.max(1, Math.ceil((deficit / cap) * (RATE_WINDOW_MS / 1000)));
  return { ok: false, retryAfterSec: sec };
}

const DEVICE_WINDOW_MS = 3_600_000;
const DEVICE_MAP_MAX = 2000;
const deviceBuckets = new Map<string, { windowStart: number; count: number }>();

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

function resolveLimit(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined || raw === null || raw === "") {
    console.warn(`[feedback] ${name} 未配置 → 使用默认 ${fallback}`);
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    console.warn(`[feedback] ${name} 的值非法 → 使用默认 ${fallback}`);
    return fallback;
  }
  return n;
}

// ── 字段清洗 ─────────────────────────────────────────────────
/** 控制字符一律剔除（姓名/邮箱/标题里的换行会毁掉表格与 CSV）。 */
function cleanText(value: unknown, max: number): { ok: true; value: string } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true, value: "" };
  if (typeof value !== "string") return { ok: false, error: "字段类型非法" };
  const stripped = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  const trimmed = stripped.trim();
  const clamped = clampChars(trimmed, max);
  if (clamped === null) return { ok: false, error: `字段长度超限（上限 ${max} 字）` };
  return { ok: true, value: clamped };
}

const FEEDBACK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
// 与遥测 events.device_id 一致的合法 UUID 形态（v1–v8、大小写不敏感）。
// 只有合法 UUID 才允许作为 per-device 限流桶键；非法/缺失回退到来源 IP 桶。
const FEEDBACK_DEVICE_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export interface FeedbackInput {
  feedback_id: string;
  device_id: string;
  kind: string;
  title: string;
  description: string;
  contact: string;
  reporter: string;
  user_name: string;
  user_email: string;
  user_id: string;
  app_version: string;
  os_info: string;
  page: string;
  last_error: string;
  created_at_client: string;
  screenshots: Array<{ name: string; content_type: string; data_base64: string; size_bytes: number }>;
  /** 被跳过的截图及原因（截图有问题时，反馈正文照样入库，只是图少了几张）。 */
  screenshot_notes: string[];
}

/** 校验请求体。返回 ok:false 时 error 是给用户看的中文原因。 */
export function validateFeedback(body: unknown, websiteIds: string[]): {
  ok: true;
  value: FeedbackInput;
} | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "请求体必须是 JSON 对象" };
  }
  const b = body as Record<string, unknown>;

  const website = typeof b.website === "string" ? b.website.trim() : "";
  if (!websiteIds.includes(website)) {
    return { ok: false, error: "website 不匹配" };
  }

  const kind = typeof b.kind === "string" ? b.kind.trim() : "";
  if (!KIND_ENUM.includes(kind as (typeof KIND_ENUM)[number])) {
    return { ok: false, error: "kind 必须是 bug / suggestion / question 之一" };
  }

  const title = cleanText(b.title, FIELD_LIMIT.title);
  if (!title.ok) return { ok: false, error: "title 非法：" + title.error };
  if (!title.value) return { ok: false, error: "title 不能为空" };

  const description = cleanText(b.description, FIELD_LIMIT.description);
  if (!description.ok) return { ok: false, error: "description 非法：" + description.error };
  if (!description.value) return { ok: false, error: "description 不能为空" };

  const pick = (key: keyof typeof FIELD_LIMIT, raw: unknown): string | null => {
    const r = cleanText(raw, FIELD_LIMIT[key]);
    return r.ok ? r.value : null;
  };

  const device_id = pick("device_id", b.device_id);
  const contact = pick("contact", b.contact);
  const reporter = pick("reporter", b.reporter);
  const user_name = pick("user_name", b.user_name);
  const user_email = pick("user_email", b.user_email);
  const user_id = pick("user_id", b.user_id);
  const app_version = pick("app_version", b.app_version);
  const os_info = pick("os_info", b.os_info);
  const page = pick("page", b.page);
  const last_error = pick("last_error", b.last_error);
  if (device_id === null || contact === null || reporter === null || user_name === null ||
      user_email === null || user_id === null || app_version === null || os_info === null || page === null ||
      last_error === null) {
    return { ok: false, error: "存在超长或非法的可选字段" };
  }

  // feedback_id：客户端生成、离线重试保持不变 → 幂等键。
  // 缺失或形态不像 id 时由服务端补一个（不至于让整条反馈失败）。
  let feedback_id = typeof b.feedback_id === "string" ? b.feedback_id.trim() : "";
  if (!FEEDBACK_ID_RE.test(feedback_id)) feedback_id = crypto.randomUUID();

  // 截图：逐张校验。**不合法的只跳过那一张**，反馈正文照收。
  const notes: string[] = [];
  const shots: FeedbackInput["screenshots"] = [];
  const rawShots = Array.isArray(b.screenshots) ? b.screenshots : [];
  if (rawShots.length > MAX_SHOTS) {
    notes.push(`客户端带了 ${rawShots.length} 张截图，超过 ${MAX_SHOTS} 张上限，只保留前 ${MAX_SHOTS} 张`);
  }
  for (const shot of rawShots.slice(0, MAX_SHOTS)) {
    // 单张截图的元素本身可能是 null/字符串/数字/数组等畸形形态；
    // 画面问题只跳过这一张并留备注，绝不能抛异常把整条反馈变成 503。
    if (shot === null || typeof shot !== "object" || Array.isArray(shot)) {
      notes.push("一张截图的格式非法（不是对象），已跳过（反馈正文已保留）");
      continue;
    }
    const s = shot as Record<string, unknown>;
    const name = cleanText(s.name, 120);
    const contentType = cleanText(s.content_type, 64);
    const data = typeof s.data_base64 === "string" ? s.data_base64.trim() : "";
    if (!name.ok || !contentType.ok) {
      notes.push("一张截图的文件名或类型非法，已跳过");
      continue;
    }
    if (!data) {
      notes.push(`截图 ${name.value || "(未命名)"} 内容为空，已跳过`);
      continue;
    }
    if (data.length > MAX_SHOT_BASE64) {
      notes.push(`截图 ${name.value || "(未命名)"} 超过单张 ${Math.floor(MAX_SHOT_BASE64 / 1024)}KB 上限，已跳过（反馈正文已保留）`);
      continue;
    }
    if (data.length % 4 !== 0 || !B64_RE.test(data)) {
      notes.push(`截图 ${name.value || "(未命名)"} 不是合法的 base64，已跳过（反馈正文已保留）`);
      continue;
    }
    const ct = contentType.value || "image/png";
    if (!ALLOWED_IMAGE_TYPES.includes(ct)) {
      notes.push(`截图 ${name.value || "(未命名)"} 的类型 ${ct} 不在允许列表（png/jpeg/webp），已跳过`);
      continue;
    }
    const pad = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
    shots.push({
      name: name.value,
      content_type: ct,
      data_base64: data,
      size_bytes: (data.length / 4) * 3 - pad,
    });
  }

  return {
    ok: true,
    value: {
      feedback_id,
      device_id,
      kind,
      title: title.value,
      description: description.value,
      contact,
      reporter,
      user_name,
      user_email,
      user_id,
      app_version,
      os_info,
      page,
      last_error,
      created_at_client: typeof b.created_at === "string" ? b.created_at.slice(0, 64) : "",
      screenshots: shots,
      screenshot_notes: notes,
    },
  };
}

// ── 存储 ─────────────────────────────────────────────────────
export interface FeedbackRow {
  feedback_id: string;
  device_id: string;
  kind: string;
  title: string;
  description: string;
  contact: string;
  reporter: string;
  user_name: string;
  user_email: string;
  user_id: string;
  app_version: string;
  os_info: string;
  page: string;
  last_error: string;
  screenshot_cnt: number;
  screenshot_note: string;
  status: string;
  admin_note: string;
  created_at: number;
  updated_at: number;
}

export interface FeedbackItem extends FeedbackRow {
  screenshots: Array<{ sid: number; name: string; content_type: string; size_bytes: number }>;
}

const FEEDBACK_COLUMNS =
  "feedback_id, device_id, kind, title, description, contact, reporter, user_name, user_email, user_id, " +
  "app_version, os_info, page, last_error, screenshot_cnt, screenshot_note, status, admin_note, " +
  "created_at, updated_at";

async function loadScreenshotMeta(env: FeedbackEnv, feedbackIds: string[]) {
  const map = new Map<string, Array<{ sid: number; name: string; content_type: string; size_bytes: number }>>();
  if (feedbackIds.length === 0) return map;
  const placeholders = feedbackIds.map((_, i) => `?${i + 1}`).join(",");
  const r = await env.DB.prepare(
    `SELECT id, feedback_id, name, content_type, size_bytes FROM feedback_screenshots
      WHERE feedback_id IN (${placeholders}) ORDER BY id`,
  ).bind(...feedbackIds).all<{
    id: number; feedback_id: string; name: string; content_type: string; size_bytes: number;
  }>();
  for (const row of r.results ?? []) {
    const list = map.get(row.feedback_id) ?? [];
    list.push({ sid: row.id, name: row.name, content_type: row.content_type, size_bytes: row.size_bytes });
    map.set(row.feedback_id, list);
  }
  return map;
}

async function withScreenshots(env: FeedbackEnv, rows: FeedbackRow[]): Promise<FeedbackItem[]> {
  const meta = await loadScreenshotMeta(env, rows.map((r) => r.feedback_id));
  return rows.map((r) => ({ ...r, screenshots: meta.get(r.feedback_id) ?? [] }));
}

function decodeBase64ToBytes(dataBase64: string): Uint8Array {
  const bin = atob(dataBase64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// 已允许的截图类型（png/jpeg/webp）的魔数：用于区分「R2 里已是原始字节」与
// 历史版本误写入的 base64 ASCII 文本。
function hasImageMagic(bytes: Uint8Array): boolean {
  if (bytes.length >= 8 &&
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return true; // PNG
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true; // JPEG
  if (bytes.length >= 12) { // WebP: RIFF....WEBP
    const ascii = (start: number) =>
      String.fromCharCode(bytes[start], bytes[start + 1], bytes[start + 2], bytes[start + 3]);
    if (ascii(0) === "RIFF" && ascii(8) === "WEBP") return true;
  }
  return false;
}

/**
 * 读取 R2 对象字节。
 * 现行写入一律是原始二进制字节，直接返回；仅为兼容 v1.20 之前误存成 base64 ASCII
 * 文本的历史对象做可判别回退：仅当字节不是任何允许图片的魔数、整段是合法 base64 文本、
 * 且解码结果带允许图片魔数时才解码。其余无法判别的历史坏对象原样返回。
 */
function decodeStoredR2Bytes(bytes: Uint8Array): Uint8Array {
  if (hasImageMagic(bytes)) return bytes;
  if (bytes.length === 0 || bytes.length % 4 !== 0) return bytes;
  // 先确认全为 ASCII base64 字符，避免把任意二进制当文本解码
  let ascii = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    const ok =
      (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) ||
      (b >= 0x30 && b <= 0x39) || b === 0x2b || b === 0x2f || b === 0x3d;
    if (!ok) return bytes;
    ascii += String.fromCharCode(b);
  }
  if (!B64_RE.test(ascii)) return bytes;
  try {
    const decoded = decodeBase64ToBytes(ascii);
    return hasImageMagic(decoded) ? decoded : bytes;
  } catch {
    return bytes;
  }
}

/**
 * 写截图。**元数据永远落 D1**（看板要靠它列截图、给 sid），二进制按 storage 列决定在哪：
 *   storage='r2' → 原始二进制字节存 R2（object_key 指向），D1 只留元数据（data_base64=''）
 *   storage='d1' → base64 直接存在 D1 的 data_base64 里（无 R2 绑定时的默认路径）
 *
 * ⚠️ R2 写失败**不能**让整条反馈失败：那张图跳过，其余照存，失败原因记进备注。
 */
async function storeScreenshots(env: FeedbackEnv, input: FeedbackInput, createdAt: number): Promise<number> {
  if (input.screenshots.length === 0) return 0;
  const stmts: D1PreparedStatement[] = [];
  let stored = 0;

  for (let i = 0; i < input.screenshots.length; i++) {
    const shot = input.screenshots[i];
    let storage = "d1";
    let objectKey = "";
    let payload = shot.data_base64;

    if (env.FEEDBACK_BUCKET) {
      objectKey = `feedback/${input.feedback_id}/${i + 1}-${shot.name || "shot.png"}`;
      try {
        // ⚠️ 必须解码为原始字节写入：直接 put(base64 字符串) 会把 ASCII 文本当图片存，
        //    读取端拿到的就不是图片二进制。
        const rawBytes = decodeBase64ToBytes(shot.data_base64);
        await env.FEEDBACK_BUCKET.put(objectKey, rawBytes, {
          httpMetadata: { contentType: shot.content_type },
        });
        storage = "r2";
        payload = "";
      } catch (err) {
        console.error("[feedback] R2 写截图失败（该图改存 D1）：", err);
        storage = "d1";
        objectKey = "";
        payload = shot.data_base64;
      }
    }

    stmts.push(
      env.DB.prepare(
        `INSERT INTO feedback_screenshots
           (feedback_id, name, content_type, data_base64, size_bytes, storage, object_key, created_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8)`,
      ).bind(
        input.feedback_id, shot.name, shot.content_type, payload, shot.size_bytes,
        storage, objectKey, createdAt,
      ),
    );
    stored++;
  }

  await env.DB.batch(stmts);
  return stored;
}

// ── 反馈通道闸门（独立日闸门 + 全局 paused 检查）────────────────
async function readFeedbackGatePaused(env: FeedbackEnv, day: string): Promise<number> {
  // paused 来自遥测的全局存储闸门（gate <day> 行）：清理跟不上写入时，反馈也不能继续写库。
  const main = await env.DB.prepare(
    `SELECT paused FROM gate WHERE day = ?1`,
  ).bind(day).first<{ paused: number }>();
  return Number(main?.paused ?? 0);
}

/**
 * 原子「检查并占用」反馈独立日闸门名额（单条条件 UPSERT）。
 * - `feedback:<day>` 行不存在：插入 req_count=1（前提 gateLimit >= 1，resolveLimit 已保证）。
 * - 行存在且 req_count < gateLimit：req_count+1，meta.changes=1 → 占额成功。
 * - 行存在且 req_count >= gateLimit：WHERE 为假 → 不更新，meta.changes=0 → 当日已满。
 * 并发请求由 D1/SQLite 串行执行该语句，绝不会让 req_count 超过 gateLimit；
 * 跨 UTC 日直接落到新的 `feedback:<day>` 行，旧日行保留不串扰（自动重置）。
 * D1 不支持交互式事务：占额先于读体/写库，后续请求校验失败或 INSERT 失败时用
 * releaseFeedbackGate 补偿递减（不残留多占额）。
 */
async function reserveFeedbackGate(env: FeedbackEnv, day: string, limit: number): Promise<boolean> {
  const res = await env.DB.prepare(
    `INSERT INTO gate (day, req_count, evt_count, dropped, paused) VALUES (?1,1,0,0,0)
     ON CONFLICT(day) DO UPDATE SET req_count = gate.req_count + 1
     WHERE gate.req_count < ?2`,
  ).bind(feedbackGateDayKey(day), limit).run();
  return (res.meta?.changes ?? 0) === 1;
}

/** 补偿释放已占用的反馈日闸门名额（同一 day key；跨日不会误减新一天计数）。 */
async function releaseFeedbackGate(env: FeedbackEnv, day: string): Promise<void> {
  await env.DB.prepare(
    `UPDATE gate SET req_count = CASE WHEN req_count > 0 THEN req_count - 1 ELSE 0 END
      WHERE day = ?1`,
  ).bind(feedbackGateDayKey(day)).run();
}

// ── POST /api/feedback ───────────────────────────────────────
export async function handleFeedbackPost(req: Request, env: FeedbackEnv): Promise<Response> {
  // 1) 鉴权：**只有带了 key 才校验**；没带 key 的普通用户必须能提交。
  const provided = req.headers.get("x-ingest-key");
  if (provided !== null) {
    if (!env.INGEST_KEY) {
      console.error("[feedback] 服务端未配置 INGEST_KEY，客户端却带了 key → 拒绝（配置错误）");
      return json(500, {
        ok: false,
        error: "misconfigured",
        message: "服务端未配置 INGEST_KEY。带 key 的请求无法校验，请联系部署方；不带 key 的普通反馈不受影响。",
      });
    }
    if (!timingSafeEqual(provided, env.INGEST_KEY)) {
      console.warn("[feedback] X-Ingest-Key 不匹配 → 401");
      return json(401, {
        ok: false,
        error: "unauthorized",
        message: "X-Ingest-Key 不正确。这是本机配置问题（telemetry.json 里的 ingest_key 与服务端不一致），请修好再试。",
      });
    }
  }

  // 1.5) 通道总开关（owner 可一键关闭反馈写入口）
  if (!resolveFeedbackEnabled(env)) {
    return json(503, {
      ok: false,
      error: "feedback_disabled",
      message: "应用内反馈通道已关闭。",
    });
  }

  // 2) 限流（先于读体：洪峰期连 body 都不读）
  const perMin = resolveLimit(env.FEEDBACK_RATE_LIMIT_PER_MIN, "FEEDBACK_RATE_LIMIT_PER_MIN", DEFAULT_FEEDBACK_RATE_PER_MIN);
  const token = takeFeedbackToken(perMin);
  if (!token.ok) {
    return json(429, {
      ok: false,
      error: "rate_limited",
      message: "反馈提交过于频繁，请稍后再试。",
      retry_after: token.retryAfterSec,
      scope: "per-isolate",
    });
  }

  // 2.5) 反馈通道闸门：全局 paused 检查 + **原子占用**独立日名额（放在读体/写库之前）
  const day = new Date().toISOString().slice(0, 10);
  if ((await readFeedbackGatePaused(env, day)) === 1) {
    console.warn("[feedback] 存储闸门 paused=1 → 拒收反馈（503）");
    return json(503, {
      ok: false,
      error: "gate_paused",
      message: "反馈通道暂时停用（存储闸门已暂停），请稍后再试。",
    });
  }
  const gateLimit = resolveFeedbackGateLimit(env);
  const reserved = await reserveFeedbackGate(env, day, gateLimit);
  if (!reserved) {
    const retryAfter = retryAfterUntilNextUtcDay();
    console.warn(`[feedback] 日闸门触顶（上限 ${gateLimit}/天）→ 429，Retry-After=${retryAfter}s`);
    return new Response(
      JSON.stringify({
        ok: false,
        error: "rate_limited",
        message: `今日反馈受理已达上限（${gateLimit} 条/天），请稍后再试。`,
        retry_after: retryAfter,
        scope: "daily-gate",
      }),
      {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": String(retryAfter),
        },
      },
    );
  }
  // 占额之后任一失败路径（请求体/校验/设备限流/入库失败）都要补偿释放，避免残留多占额。
  const releaseReservation = async () => {
    try {
      await releaseFeedbackGate(env, day);
    } catch (err) {
      // 补偿失败只会少受理（占额残留到当日结束，有界、绝不超限），不掩盖原始错误。
      console.error("[feedback] 释放日闸门占额失败（占额将保留到当日结束）：", err);
    }
  };

  // 3) 请求体上限（契约 4MB）
  const read = await readBodyLimited(req, MAX_BODY);
  if (!read.ok) {
    await releaseReservation();
    return json(400, {
      ok: false,
      error: "too_large",
      message: `请求体超过 ${Math.floor(MAX_BODY / 1024 / 1024)}MB 上限（含截图）。请减少截图张数或压缩后再提交。`,
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    await releaseReservation();
    return json(400, { ok: false, error: "bad_json", message: "请求体不是合法 JSON。" });
  }

  // 4) 字段校验
  const websiteIds = Array.from(new Set([env.WEBSITE_ID, "robot-backup-checker"]));
  const checked = validateFeedback(parsed, websiteIds);
  if (!checked.ok) {
    await releaseReservation();
    return json(400, { ok: false, error: "invalid", message: checked.error });
  }
  const input = checked.value;

  // 5) 单设备 / 来源 IP 限流
  //    - 合法 UUID device_id → 沿用既有 per-device 桶（限额/行为/错误响应不变）；
  //      UUID 大小写不敏感，桶键按小写归一，避免大小写轮换绕过。
  //    - 非法/缺失 device_id → 回退到更严的来源 IP 桶（按 CF cf-connecting-ip，
  //      仅 isolate 内存计数、不落库，遵守「不落 IP 入库」红线），上限取
  //      FEEDBACK_NO_DEVICE_LIMIT_PER_HOUR 与设备上限的较小值；轮换任意非法 device_id
  //      仍共享同一 IP 桶，不能绕过。
  //    - 既无合法 UUID，又缺 cf-connecting-ip → 直接拒绝（不再落入共享 "unknown" 桶），
  //      并释放已占用的日闸门名额；不写库。
  const perHour = resolveLimit(
    env.FEEDBACK_DEVICE_LIMIT_PER_HOUR,
    "FEEDBACK_DEVICE_LIMIT_PER_HOUR",
    DEFAULT_FEEDBACK_DEVICE_PER_HOUR,
  );
  if (FEEDBACK_DEVICE_ID_RE.test(input.device_id)) {
    const dev = takeDeviceToken(`device:${input.device_id.toLowerCase()}`, perHour);
    if (!dev.ok) {
      await releaseReservation();
      return json(429, {
        ok: false,
        error: "rate_limited",
        message: "该设备提交反馈过于频繁，请稍后再试。",
        retry_after: dev.retryAfterSec,
      });
    }
  } else {
    const ip = (req.headers.get("cf-connecting-ip") ?? "").trim();
    if (!ip) {
      await releaseReservation();
      return json(400, {
        ok: false,
        error: "missing_rate_limit_key",
        message: "缺少合法 device_id 且未提供来源地址（cf-connecting-ip），无法进行限流保护，请求被拒绝。",
      });
    }
    const noDeviceLimit = resolveLimit(
      env.FEEDBACK_NO_DEVICE_LIMIT_PER_HOUR,
      "FEEDBACK_NO_DEVICE_LIMIT_PER_HOUR",
      DEFAULT_NO_DEVICE_LIMIT_PER_HOUR,
    );
    const effectiveLimit = Math.min(noDeviceLimit, perHour);
    const dev = takeDeviceToken(`nodevice:${ip}`, effectiveLimit);
    if (!dev.ok) {
      await releaseReservation();
      return json(429, {
        ok: false,
        error: "rate_limited",
        message: "提交反馈过于频繁（未携带合法设备标识的来源桶），请稍后再试。",
        retry_after: dev.retryAfterSec,
        scope: "no-device",
      });
    }
  }

  // 6) 入库（幂等：feedback_id 冲突 → 不新建、不重复写截图）
  const now = Math.floor(Date.now() / 1000);
  const note = input.screenshot_notes.join("；");
  // 先按「计划入库的截图张数」写主表（校验后已知的张数），
  // 真正写完截图后若与实际不符再回填 —— 正常路径一次写入都不用多写。
  // 可选关联登录态 user_id：**只信任有效 Bearer 解析出的 verified user_id**。
  // 请求体里的 user_id 是客户端自报，不可信：匿名/无效/吊销 token 时一律忽略（存空串），
  // 有效 Bearer 时也以 token 用户为准（body 里填了别的 user_id 也不采纳）；未登录绝不阻断反馈提交。
  let resolvedUserId: string;
  try {
    resolvedUserId = await resolveOptionalBearerUserId(req, env.DB);
  } catch (err) {
    // 入库尚未发生：补偿释放日闸门名额后再抛给顶层统一 503。
    await releaseReservation();
    throw err;
  }
  const plannedShots = input.screenshots.length;
  let inserted: D1Result;
  try {
    inserted = await env.DB.prepare(
      `INSERT INTO feedbacks
         (feedback_id, device_id, kind, title, description, contact, reporter, user_name, user_email, user_id,
          app_version, os_info, page, last_error, screenshot_cnt, screenshot_note, status, admin_note,
          created_at, updated_at)
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,'open','',?17,?17)
       ON CONFLICT(feedback_id) DO NOTHING`,
    ).bind(
      input.feedback_id,
      input.device_id,
      input.kind,
      input.title,
      input.description,
      input.contact,
      input.reporter,
      input.user_name,
      input.user_email,
      resolvedUserId,
      input.app_version,
      input.os_info,
      input.page,
      input.last_error,
      plannedShots,
      note,
      now,
    ).run();
  } catch (err) {
    // 主表 INSERT 失败（未入库）：补偿释放占额，不残留多占。
    await releaseReservation();
    throw err;
  }

  const created = (inserted.meta?.changes ?? 0) > 0;
  let screenshotCount = 0;
  if (created) {
    try {
      screenshotCount = await storeScreenshots(env, input, now);
    } catch (err) {
      // ⚠️ 截图写失败**不能**让整条反馈失败（契约：反馈正文 100% 不丢）
      console.error("[feedback] 截图写入失败（反馈正文已入库）：", err);
      screenshotCount = 0;
    }
    if (screenshotCount !== plannedShots) {
      await env.DB.prepare(
        `UPDATE feedbacks SET screenshot_cnt=?2, updated_at=?3 WHERE feedback_id=?1`,
      ).bind(input.feedback_id, screenshotCount, Math.floor(Date.now() / 1000)).run();
    }
  } else {
    // 重提（幂等）：回读已有记录，回报原有截图数
    const row = await env.DB.prepare(
      `SELECT screenshot_cnt, created_at FROM feedbacks WHERE feedback_id=?1`,
    ).bind(input.feedback_id).first<{ screenshot_cnt: number; created_at: number }>();
    screenshotCount = Number(row?.screenshot_cnt ?? 0);
  }

  const createdAt = created
    ? now
    : Number(
        (await env.DB.prepare(`SELECT created_at FROM feedbacks WHERE feedback_id=?1`)
          .bind(input.feedback_id).first<{ created_at: number }>())?.created_at ?? now,
      );

  // 7) 日闸门名额已在写入前原子占用；受理成功（201 新建 / 200 幂等重提）保留占额，
  //    口径与旧版一致：每个受理的反馈请求计 1 次（含幂等重放）。

  return json(created ? 201 : 200, {
    ok: true,
    feedback_id: input.feedback_id,
    created_at: createdAt,
    status: "created",
    screenshot_count: screenshotCount,
  });
}

// ── 管理 API（都需看板口令）──────────────────────────────────
export async function handleFeedbackList(req: Request, url: URL, env: FeedbackEnv): Promise<Response> {
  const status = url.searchParams.get("status");
  const kind = url.searchParams.get("kind");
  const limitRaw = Number(url.searchParams.get("limit") ?? "50");
  const offsetRaw = Number(url.searchParams.get("offset") ?? "0");
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 200) : 50;
  const offset = Number.isFinite(offsetRaw) ? Math.max(Math.trunc(offsetRaw), 0) : 0;

  const where: string[] = [];
  const binds: unknown[] = [];
  if (status) {
    binds.push(status);
    where.push(`status = ?${binds.length}`);
  }
  if (kind) {
    binds.push(kind);
    where.push(`kind = ?${binds.length}`);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";

  // 一次分组查询同时得到 total 与按状态/类型的分组计数（在当前 status/kind 过滤条件内），
  // 供看板统计卡使用，不再只看当前页 200 条。
  const grouped = await env.DB.prepare(
    `SELECT status, kind, COUNT(*) AS c FROM feedbacks ${clause}
      GROUP BY status, kind`,
  ).bind(...binds).all<{ status: string; kind: string; c: number }>();
  const byStatus: Record<string, number> = { open: 0, in_progress: 0, resolved: 0 };
  const byKind: Record<string, number> = { bug: 0, suggestion: 0, question: 0 };
  let total = 0;
  for (const row of grouped.results ?? []) {
    const c = Number(row.c ?? 0);
    total += c;
    if (Object.prototype.hasOwnProperty.call(byStatus, row.status)) byStatus[row.status] += c;
    if (Object.prototype.hasOwnProperty.call(byKind, row.kind)) byKind[row.kind] += c;
  }

  binds.push(limit, offset);
  const rows = await env.DB.prepare(
    `SELECT ${FEEDBACK_COLUMNS} FROM feedbacks ${clause}
      ORDER BY created_at DESC, feedback_id DESC LIMIT ?${binds.length - 1} OFFSET ?${binds.length}`,
  ).bind(...binds).all<FeedbackRow>();

  const items = await withScreenshots(env, rows.results ?? []);
  const res = json(200, {
    ok: true,
    total,
    limit,
    offset,
    stats: { by_status: byStatus, by_kind: byKind },
    items,
  });
  res.headers.set("cache-control", "private, no-store");
  return res;
}

export async function handleFeedbackPatch(
  req: Request,
  env: FeedbackEnv,
  feedbackId: string,
): Promise<Response> {
  const read = await readBodyLimited(req, MAX_PATCH_BODY);
  if (!read.ok) {
    return json(413, {
      ok: false,
      error: "too_large",
      message: `请求体超过 ${MAX_PATCH_BODY / 1024}KB 上限。`,
    });
  }
  let body: unknown;
  try {
    body = JSON.parse(read.text);
  } catch {
    return json(400, { ok: false, error: "bad_json", message: "请求体不是合法 JSON。" });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json(400, { ok: false, error: "bad_json", message: "请求体必须是 JSON 对象。" });
  }
  const b = body as Record<string, unknown>;

  const updates: string[] = [];
  const binds: unknown[] = [feedbackId];
  if (b.status !== undefined) {
    const st = typeof b.status === "string" ? b.status.trim() : "";
    if (!STATUS_ENUM.includes(st as (typeof STATUS_ENUM)[number])) {
      return json(400, {
        ok: false,
        error: "invalid_status",
        message: `status 只能是 ${STATUS_ENUM.join(" / ")}。`,
      });
    }
    binds.push(st);
    updates.push(`status = ?${binds.length}`);
  }
  if (b.admin_note !== undefined) {
    const note = cleanText(b.admin_note, 4000);
    if (!note.ok) {
      return json(400, { ok: false, error: "invalid_admin_note", message: "管理员备注非法：" + note.error });
    }
    binds.push(note.value);
    updates.push(`admin_note = ?${binds.length}`);
  }
  if (updates.length === 0) {
    return json(400, { ok: false, error: "nothing_to_update", message: "请至少提供 status 或 admin_note。" });
  }
  binds.push(Math.floor(Date.now() / 1000));
  updates.push(`updated_at = ?${binds.length}`);

  const res = await env.DB.prepare(
    `UPDATE feedbacks SET ${updates.join(", ")} WHERE feedback_id = ?1`,
  ).bind(...binds).run();
  if ((res.meta?.changes ?? 0) === 0) {
    return json(404, { ok: false, error: "not_found", message: "找不到这条反馈。" });
  }
  const row = await env.DB.prepare(
    `SELECT ${FEEDBACK_COLUMNS} FROM feedbacks WHERE feedback_id = ?1`,
  ).bind(feedbackId).first<FeedbackRow>();
  const items = await withScreenshots(env, row ? [row] : []);
  return json(200, { ok: true, item: items[0] ?? null });
}

export async function handleFeedbackScreenshot(
  env: FeedbackEnv,
  feedbackId: string,
  sidRaw: string,
): Promise<Response> {
  const sid = Number(sidRaw);
  if (!Number.isInteger(sid) || sid <= 0) {
    return json(400, { ok: false, error: "bad_sid", message: "截图 id 非法。" });
  }
  const row = await env.DB.prepare(
    `SELECT id, feedback_id, name, content_type, data_base64, size_bytes, storage, object_key
       FROM feedback_screenshots WHERE id = ?1 AND feedback_id = ?2`,
  ).bind(sid, feedbackId).first<{
    id: number; feedback_id: string; name: string; content_type: string;
    data_base64: string; size_bytes: number; storage: string; object_key: string;
  }>();
  if (!row) {
    return json(404, { ok: false, error: "not_found", message: "找不到这张截图。" });
  }

  let bytes: Uint8Array;
  if (row.storage === "r2" && env.FEEDBACK_BUCKET) {
    const obj = await env.FEEDBACK_BUCKET.get(row.object_key);
    if (!obj) return json(404, { ok: false, error: "not_found", message: "找不到这张截图。" });
    // R2 存的是原始字节，直接返回（历史 base64 文本对象见 decodeStoredR2Bytes 的可判别兼容）
    bytes = decodeStoredR2Bytes(new Uint8Array(await obj.arrayBuffer()));
  } else {
    try {
      bytes = decodeBase64ToBytes(row.data_base64);
    } catch {
      return json(500, { ok: false, error: "decode_failed", message: "截图内容解码失败。" });
    }
  }

  return new Response(bytes as unknown as BodyInit, {
    headers: {
      "content-type": row.content_type || "image/png",
      // ⚠️ private：截图含用户界面，**不能**被中间 CDN 缓存共享
      "cache-control": "private, max-age=300",
      "content-disposition": `inline; filename="${(row.name || "shot.png").replace(/[^\w.\-]/g, "_")}"`,
    },
  });
}

// ── CSV 导出 ─────────────────────────────────────────────────
/**
 * 中和 CSV 公式注入（OWASP CSV Injection）：
 * 单元格以 = + - @ 开头（含前导空白/制表/换行/回车之后再跟这些前缀），
 * 或直接以 \t \r \n 开头时，在单元格内容最前面加单引号 `'`，让表格软件按纯文本处理。
 * 普通文本（含正常前导空格但非公式前缀）、数字、引号、逗号、换行内容保持原样。
 */
function neutralizeCsvFormula(s: string): string {
  if (s.length === 0) return s;
  const first = s[0];
  if (/^[\s]*[=+\-@]/.test(s) || first === "\t" || first === "\r" || first === "\n") {
    return "'" + s;
  }
  return s;
}

function csvCell(value: unknown): string {
  const s = value === null || value === undefined ? "" : String(value);
  const safe = neutralizeCsvFormula(s);
  return `"${safe.replace(/"/g, '""')}"`;
}

export async function handleFeedbackExport(req: Request, env: FeedbackEnv): Promise<Response> {
  const totalRow = await env.DB.prepare(
    `SELECT COUNT(*) AS c FROM feedbacks`,
  ).first<{ c: number }>();
  const total = Number(totalRow?.c ?? 0);
  if (total > FEEDBACK_EXPORT_MAX_ROWS) {
    const res = json(413, {
      ok: false,
      error: "export_too_large",
      total,
      max_rows: FEEDBACK_EXPORT_MAX_ROWS,
      message:
        `反馈总数 ${total} 条超过单次导出上限 ${FEEDBACK_EXPORT_MAX_ROWS} 条；` +
        `不会静默截断/丢数据，请先缩窄数据范围后再导出。`,
    });
    res.headers.set("cache-control", "private, no-store");
    res.headers.set("x-feedback-export-max-rows", String(FEEDBACK_EXPORT_MAX_ROWS));
    res.headers.set("x-feedback-export-total", String(total));
    res.headers.set("x-feedback-export-truncated", "false");
    return res;
  }
  const rows = await env.DB.prepare(
    `SELECT ${FEEDBACK_COLUMNS} FROM feedbacks ORDER BY created_at DESC LIMIT ?1`,
  ).bind(FEEDBACK_EXPORT_MAX_ROWS).all<FeedbackRow>();
  const exported = rows.results ?? [];

  const header = [
    "反馈ID", "类型", "状态", "标题", "提交人姓名", "提交人邮箱", "联系人",
    "应用版本", "系统", "页面", "截图数", "创建时间", "更新时间", "描述", "最近报错", "管理员备注", "设备ID",
  ];
  const lines = [header.map(csvCell).join(",")];
  for (const r of exported) {
    lines.push([
      r.feedback_id, r.kind, r.status, r.title, r.user_name, r.user_email, r.contact,
      r.app_version, r.os_info, r.page, r.screenshot_cnt,
      new Date(r.created_at * 1000).toISOString(),
      new Date(r.updated_at * 1000).toISOString(),
      r.description, r.last_error, r.admin_note, r.device_id,
    ].map(csvCell).join(","));
  }

  // ⚠️ 必须带 UTF-8 BOM：Excel 不认无 BOM 的 UTF-8，中文会变乱码
  const csv = "\uFEFF" + lines.join("\r\n") + "\r\n";
  const stamp = new Date().toISOString().slice(0, 10);
  return new Response(csv, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="feedbacks-${stamp}.csv"`,
      "cache-control": "private, no-store",
      "x-feedback-export-rows": String(exported.length),
      "x-feedback-export-max-rows": String(FEEDBACK_EXPORT_MAX_ROWS),
      "x-feedback-export-total": String(total),
      "x-feedback-export-truncated": "false",
    },
  });
}

/**
 * 看板「用户一览」用：按统一身份键聚合反馈数（与 dashboard 的 UKEY 同一口径）。
 * 优先 user_id；缺失时退到小写邮箱、再退到小写姓名。
 * ⚠️ 一次 GROUP BY 只产出一个键：同一行同时有 name+email 只计 1，
 *    同名不同邮箱也不会串。
 */
export async function feedbackCountsByKey(env: FeedbackEnv): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  try {
    const r = await env.DB.prepare(
      `SELECT ${IDENTITY_UKEY_SQL} AS ukey, COUNT(*) AS c FROM feedbacks
        WHERE user_id <> '' OR user_email <> '' OR user_name <> ''
        GROUP BY ukey`,
    ).all<{ ukey: string; c: number }>();
    for (const row of r.results ?? []) map.set(row.ukey, Number(row.c));
  } catch (err) {
    // ⚠️ feedbacks 表可能还没迁移（先部署代码后建表的窗口期）——
    //    这时看板不能整个挂掉，退化成「反馈数 0」即可。
    console.error("[feedback] 反馈数统计失败（表可能尚未创建）：", err instanceof Error ? err.message : err);
  }
  return map;
}


// ── 反馈保留期清理（cron 调用；默认 dry-run，owner 确认后再启用真删）────
export interface FeedbackCleanupOptions {
  retentionDays?: number;
  dryRun?: boolean;
  now?: number;
}

export interface FeedbackCleanupResult {
  retention_days: number;
  dry_run: boolean;
  cutoff: number;
  feedbacks: number;
  screenshots: number;
  /** dry-run = 待删 R2 对象数；真删 = 实际删除成功的 R2 对象数 */
  r2_objects: number;
  /** R2 删除失败数（或列表查询/绑定缺失时的失败计数）；>0 时跳过本次 D1 删除以保留元数据待重试 */
  r2_failed: number;
  /** 因 R2 清理失败而未执行 D1 删除（元数据保留待下次重试） */
  d1_cleanup_skipped: boolean;
}

/**
 * 清理超期的反馈及其截图（反馈正文含姓名/邮箱/联系方式，截图含用户界面，
 * 均按与隐私承诺一致的保留期处理；默认 90 天）。
 *
 * ⚠️ dryRun 默认 true：只统计「将删除」的行数、不真正删除。
 *    真正删除生产数据属 owner 决定（`FEEDBACK_RETENTION_DELETE=1` 才启用）。
 */
export async function cleanupFeedback(
  env: FeedbackEnv,
  opts: FeedbackCleanupOptions = {},
): Promise<FeedbackCleanupResult> {
  const retentionDays = opts.retentionDays ?? resolveFeedbackRetentionDays(env);
  const dryRun = opts.dryRun ?? !resolveFeedbackRetentionDelete(env);
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const cutoff = now - retentionDays * 86400;

  const oldFeedbacksWhere = `created_at < ?1`;
  const oldScreenshotsWhere =
    `created_at < ?1 OR feedback_id IN (SELECT feedback_id FROM feedbacks WHERE created_at < ?2)`;

  if (dryRun) {
    const fb = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM feedbacks WHERE ${oldFeedbacksWhere}`,
    ).bind(cutoff).first<{ c: number }>();
    const shots = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM feedback_screenshots WHERE ${oldScreenshotsWhere}`,
    ).bind(cutoff, cutoff).first<{ c: number }>();
    // 真实统计待删 R2 对象数（不能恒报 0）
    const r2 = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM feedback_screenshots
        WHERE storage = 'r2' AND object_key <> '' AND (${oldScreenshotsWhere})`,
    ).bind(cutoff, cutoff).first<{ c: number }>();
    return {
      retention_days: retentionDays,
      dry_run: true,
      cutoff,
      feedbacks: Number(fb?.c ?? 0),
      screenshots: Number(shots?.c ?? 0),
      r2_objects: Number(r2?.c ?? 0),
      r2_failed: 0,
      d1_cleanup_skipped: false,
    };
  }

  // R2 里的截图对象：先删对象。**任一删除失败（或无法确认对象清单）时不得继续删 D1 元数据**，
  // 否则留下的 R2 对象会变成无元数据可追踪的孤儿（含用户界面 PII）。安全做法：
  // 本次整体跳过 D1 删除，保留元数据待下次 cron 重试；R2 delete 对已删对象幂等。
  let r2Objects = 0;
  let r2Failed = 0;
  let d1CleanupSkipped = false;
  let r2Rows: Array<{ id: number; object_key: string }> = [];
  try {
    const r = await env.DB.prepare(
      `SELECT id, object_key FROM feedback_screenshots
        WHERE storage = 'r2' AND object_key <> '' AND (${oldScreenshotsWhere})`,
    ).bind(cutoff, cutoff).all<{ id: number; object_key: string }>();
    r2Rows = r.results ?? [];
  } catch (err) {
    console.error(
      "[feedback-cleanup] R2 对象列表查询失败（本次跳过 D1 删除，避免留下孤儿对象）：",
      err instanceof Error ? err.message : err,
    );
    r2Failed++;
    d1CleanupSkipped = true;
  }

  if (!d1CleanupSkipped && r2Rows.length > 0) {
    if (!env.FEEDBACK_BUCKET) {
      // 有 R2 元数据却没绑定 bucket：不能删元数据（对象无法删除也没法确认），保留待重试
      console.error(
        `[feedback-cleanup] 存在 ${r2Rows.length} 个待删 R2 截图元数据但未绑定 FEEDBACK_BUCKET（保留 D1 元数据待重试）`,
      );
      r2Failed += r2Rows.length;
      d1CleanupSkipped = true;
    } else {
      for (const row of r2Rows) {
        try {
          await env.FEEDBACK_BUCKET.delete(row.object_key);
          r2Objects++;
        } catch (err) {
          r2Failed++;
          console.error(
            `[feedback-cleanup] R2 删除失败 object_key=${row.object_key}（保留 D1 元数据待下次重试）：`,
            err instanceof Error ? err.message : err,
          );
        }
      }
      if (r2Failed > 0) d1CleanupSkipped = true;
    }
  }

  // 分批删（与 events 清理同口径：一次删太多会撞执行时限/写额度）
  let screenshots = 0;
  if (!d1CleanupSkipped) {
    for (let i = 0; i < 40; i++) {
      const r = await env.DB.prepare(
        `DELETE FROM feedback_screenshots WHERE id IN (
           SELECT id FROM feedback_screenshots WHERE ${oldScreenshotsWhere} LIMIT 500
         )`,
      ).bind(cutoff, cutoff).run();
      const changes = Number(r.meta?.changes ?? 0);
      screenshots += changes;
      if (changes < 500) break;
    }
  }

  let feedbacks = 0;
  if (!d1CleanupSkipped) {
    for (let i = 0; i < 40; i++) {
      const r = await env.DB.prepare(
        `DELETE FROM feedbacks WHERE feedback_id IN (
           SELECT feedback_id FROM feedbacks WHERE ${oldFeedbacksWhere} LIMIT 500
         )`,
      ).bind(cutoff).run();
      const changes = Number(r.meta?.changes ?? 0);
      feedbacks += changes;
      if (changes < 500) break;
    }
  }

  return {
    retention_days: retentionDays,
    dry_run: false,
    cutoff,
    feedbacks,
    screenshots,
    r2_objects: r2Objects,
    r2_failed: r2Failed,
    d1_cleanup_skipped: d1CleanupSkipped,
  };
}
