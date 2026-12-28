/**
 * 共享工具：HTML 转义、语义化版本比较、统一 JSON 响应、常数时间比较、限长读体。
 *
 * 为什么单独成文件：`src/index.ts` 里的 escapeHtml / compareVersions / timingSafeEqual /
 * readBodyLimited 原来被上报主链路与看板共用。若把看板渲染拆到 `dashboard.ts`、反馈拆到
 * `feedback.ts`，这些函数就会形成 **index.ts ↔ dashboard.ts 的循环 import**（ESM 循环依赖
 * 在 bundler 下能跑，但初始化顺序脆弱）。把它们下沉到 util.ts，依赖是单向的。
 */

/** JSON 响应。所有 API 端点统一用它，避免各处漏 content-type。 */
export const json = (status: number, obj: unknown) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

/** HTML 转义：看板里会回显用户提交的姓名/邮箱/标题 —— 必须转义，否则能被注入标签。 */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}

/**
 * 看板身份聚合键（事件与反馈共用同一口径）：
 * 优先稳定 user_id；旧数据没有 user_id 时退到小写邮箱，再退到小写姓名。
 * ⚠️ 同一行同时有姓名+邮箱只能落进一个键（不再两表相加），同名不同邮箱也不会串。
 */
export const IDENTITY_UKEY_SQL =
  "CASE WHEN user_id <> '' THEN 'u:' || user_id " +
  "WHEN user_email <> '' THEN 'e:' || lower(user_email) " +
  "ELSE 'n:' || lower(user_name) END";

/**
 * 语义化版本比较（只比数字段，忽略 -beta 之类后缀）。
 * ⚠️ 不能按字符串比：'6.9.0' > '6.26.0'（字符串比会判反）。
 */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".");
  const pb = b.split(".");
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const na = parseInt(pa[i] ?? "0", 10) || 0;
    const nb = parseInt(pb[i] ?? "0", 10) || 0;
    if (na !== nb) return na < nb ? -1 : 1;
  }
  return 0;
}

/** Unicode 码点计数（中文按「字」算，不是字节、不是 UTF-16 码元）。 */
export function charLength(s: string): number {
  return Array.from(s).length;
}

/** 码点数不超限则原样返回，超限返回 null（调用方据此判非法）。 */
export function clampChars(s: string, max: number): string | null {
  return charLength(s) <= max ? s : null;
}

// ── 常数时间比较 ──────────────────────────────────────────────
// 共享密钥/看板口令都不能用 !== 比：常规字符串比较会在第一个不同字节处短路，
// 攻击者可用响应时间差逐字节爆破。
// 用同步实现（crypto.subtle.compare 是异步的，热路径上 await 会把一次请求
// 拆成两个微任务，没有必要）。
// 长度差也会被计入 diff —— 不因为「长度不等」就提前返回。
export function timingSafeEqual(a: string, b: string): boolean {
  const la = a.length;
  const lb = b.length;
  let diff = la ^ lb;
  const n = la > lb ? la : lb;
  for (let i = 0; i < n; i++) {
    const ca = i < la ? a.charCodeAt(i) : 0;
    const cb = i < lb ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

// ── 请求体大小限制：先查头，再流式读 ──────────────────────────
// ⚠️ 不要先 `await req.text()` 把整个 body 读进 isolate 内存：CF 允许最大
//    100MB 的请求体 → 单个请求可以先吃掉 ~100MB 内存才被拒。
//    现在：Content-Length 超限直接拒（不读 body）；chunked（无 Content-Length）
//    时流式读取，超过 limit 字节立刻中止。
export async function readBodyLimited(req: Request, limit: number): Promise<
  { ok: true; text: string } | { ok: false; tooLarge: true }
> {
  // 1) 先看 Content-Length（绝大多数客户端都会带）→ 超限直接拒，不碰 body
  const cl = req.headers.get("content-length");
  if (cl !== null && cl !== "") {
    const n = Number(cl);
    // Content-Length 非法（NaN）→ 不信任它，走下面的流式读取兜底
    if (Number.isFinite(n) && n > limit) return { ok: false, tooLarge: true };
  }

  // 2) 流式读取，边读边计数（chunked / 无 Content-Length / 头不可信）
  const body = req.body;
  if (!body) return { ok: true, text: "" };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limit) {
        // 立刻中止上游传输，别把 100MB 读进来
        try { await reader.cancel(); } catch { /* 取消失败无所谓，已经拒了 */ }
        return { ok: false, tooLarge: true };
      }
      chunks.push(value);
    }
  } catch {
    // 读流失败（连接中断等）→ 当作报文读不出来，交由上层 5xx 处理（客户端会重试）
    throw new Error("body read failed");
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  return { ok: true, text: new TextDecoder().decode(buf) };
}
