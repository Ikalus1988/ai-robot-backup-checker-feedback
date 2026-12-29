/**
 * 看板渲染（服务端出 HTML）
 *
 * 三个页签：
 *   1. 概览      —— 原有指标表（DAU / 新增 / 留存 / 版本分布 / 功能 Top / 闸门状态），口径不变
 *   2. 用户明细  —— 已登录用户一览 + 最近事件明细（含「用户（姓名 / 邮箱）」列）
 *   3. 用户反馈  —— 统计卡 + 列表 + 详情 + 状态/备注操作 + 截图预览 + 复制 Markdown + CSV 导出
 *
 * 为什么反馈页签用前端 JS 调 API 而不是服务端渲染：
 *   截图端点需要鉴权，而**图片 URL 里不能带口令**（会进访问日志 / Referer / 浏览器历史）。
 *   所以口径是：口令存 sessionStorage，前端每次 fetch 带 `Authorization: Bearer`，
 *   截图走 fetch → blob → objectURL 展示，全程不把口令放进任何 URL。
 *
 * ⚠️ 这里的所有用户输入（姓名、邮箱、标题、描述）都必须转义后再拼进 HTML。
 */

import { escapeHtml, compareVersions, IDENTITY_UKEY_SQL } from "./util.ts";

export interface DashboardEnv {
  DB: D1Database;
}

/** 测试流量口径：device_id 首段全零的是测试设备，不进看板（与上报链路同一口径）。 */
const TEST_DEVICE_EXCLUDE = "device_id NOT LIKE '0000%'";
const IDENTITY_WHERE = `(user_id <> '' OR user_name <> '' OR user_email <> '') AND ${TEST_DEVICE_EXCLUDE}`;
/** 用户聚合键：优先 user_id；缺失时退到邮箱小写、再退到姓名小写（与反馈统计同一口径）。 */
const UKEY = IDENTITY_UKEY_SQL;
/**
 * 看板「用户身份与使用明细」只统计最近 90 天的 events（与 events 保留期一致）。
 * 查询统一带 `ts >= ?1`，可走 `idx_events_ts` 索引做有界扫描，避免全历史分组聚合。
 */
export const IDENTITY_WINDOW_DAYS = 90;

export interface IdentityUserRow {
  key: string;
  name: string;
  email: string;
  devices: number;
  maxVersion: string;
  firstTs: number;
  lastTs: number;
  events: number;
  topFeatures: string[];
  feedbacks: number;
}

export interface RecentEventRow {
  ts: number;
  name: string;
  tag: string;
  app_version: string;
  device_id: string;
  user_name: string;
  user_email: string;
  stale_exe: number;
  version_below_max: number;
}

interface ComboRow { ukey: string; user_name: string; user_email: string; events: number; first_ts: number; last_ts: number }

/** 拉「用户身份与使用明细」的两张表数据。 */
export async function loadIdentity(
  env: DashboardEnv,
  feedbackCountsByKey: Map<string, number>,
): Promise<{ users: IdentityUserRow[]; recent: RecentEventRow[] }> {
  const windowStart = Math.floor(Date.now() / 1000) - IDENTITY_WINDOW_DAYS * 86400;
  const combos = await env.DB.prepare(
    `SELECT ${UKEY} AS ukey, user_name, user_email, COUNT(*) AS events,
            MIN(ts) AS first_ts, MAX(ts) AS last_ts
       FROM events WHERE ${IDENTITY_WHERE} AND ts >= ?1
      GROUP BY ukey, user_name, user_email`,
  ).bind(windowStart).all<ComboRow>();

  const devices = await env.DB.prepare(
    `SELECT ${UKEY} AS ukey, COUNT(DISTINCT device_id) AS devices
       FROM events WHERE ${IDENTITY_WHERE} AND ts >= ?1 GROUP BY ukey`,
  ).bind(windowStart).all<{ ukey: string; devices: number }>();

  const versions = await env.DB.prepare(
    `SELECT ${UKEY} AS ukey, app_version, COUNT(*) AS c
       FROM events WHERE ${IDENTITY_WHERE} AND ts >= ?1 AND app_version <> ''
      GROUP BY ukey, app_version`,
  ).bind(windowStart).all<{ ukey: string; app_version: string; c: number }>();

  const features = await env.DB.prepare(
    `SELECT ${UKEY} AS ukey, name, COUNT(*) AS c
       FROM events WHERE ${IDENTITY_WHERE} AND ts >= ?1 AND name LIKE 'feature_%'
      GROUP BY ukey, name`,
  ).bind(windowStart).all<{ ukey: string; name: string; c: number }>();

  const recent = await env.DB.prepare(
    `SELECT ts, name, tag, app_version, device_id, user_name, user_email, stale_exe, version_below_max
       FROM events WHERE ${TEST_DEVICE_EXCLUDE}
      ORDER BY ts DESC, id DESC LIMIT 100`,
  ).all<RecentEventRow>();

  // 同一 ukey 可能有多组（姓名或邮箱中途变过）：
  // 身份展示显式取「事件数最多」的一组；事件数相同取最近活跃（last_ts 更大）的一组。
  // 事件数/首末活跃时间则是所有组的合计。
  const samplePick = new Map<string, { events: number; lastTs: number }>();
  const users = new Map<string, IdentityUserRow>();
  for (const row of combos.results ?? []) {
    const rowEvents = Number(row.events ?? 0);
    const rowLastTs = Number(row.last_ts ?? 0);
    const cur = users.get(row.ukey);
    if (!cur) {
      users.set(row.ukey, {
        key: row.ukey,
        name: row.user_name,
        email: row.user_email,
        devices: 0,
        maxVersion: "",
        firstTs: Number(row.first_ts ?? 0),
        lastTs: rowLastTs,
        events: rowEvents,
        topFeatures: [],
        feedbacks: 0,
      });
      samplePick.set(row.ukey, { events: rowEvents, lastTs: rowLastTs });
      continue;
    }
    cur.events += rowEvents;
    cur.firstTs = Math.min(cur.firstTs, Number(row.first_ts ?? 0));
    cur.lastTs = Math.max(cur.lastTs, rowLastTs);
    const picked = samplePick.get(row.ukey) ?? { events: 0, lastTs: 0 };
    if (rowEvents > picked.events || (rowEvents === picked.events && rowLastTs > picked.lastTs)) {
      cur.name = row.user_name;
      cur.email = row.user_email;
      samplePick.set(row.ukey, { events: rowEvents, lastTs: rowLastTs });
    }
  }

  for (const row of devices.results ?? []) {
    const u = users.get(row.ukey);
    if (u) u.devices = Number(row.devices ?? 0);
  }

  for (const row of versions.results ?? []) {
    const u = users.get(row.ukey);
    if (!u) continue;
    if (!u.maxVersion || compareVersions(row.app_version, u.maxVersion) > 0) u.maxVersion = row.app_version;
  }

  const featureMap = new Map<string, Array<{ name: string; c: number }>>();
  for (const row of features.results ?? []) {
    const list = featureMap.get(row.ukey) ?? [];
    list.push({ name: row.name, c: Number(row.c ?? 0) });
    featureMap.set(row.ukey, list);
  }
  for (const [key, list] of featureMap) {
    const u = users.get(key);
    if (!u) continue;
    list.sort((a, b) => b.c - a.c);
    u.topFeatures = list.slice(0, 3).map((x) => `${x.name}×${x.c}`);
  }

  for (const u of users.values()) {
    // 单一聚合键直接取值：同一用户的 name+email 只算一次，不会按邮箱+姓名重复相加。
    u.feedbacks = feedbackCountsByKey.get(u.key) ?? 0;
  }

  const sorted = Array.from(users.values()).sort((a, b) => b.lastTs - a.lastTs);
  return { users: sorted, recent: recent.results ?? [] };
}

function fmtTime(ts: number): string {
  if (!ts) return "-";
  return new Date(ts * 1000).toISOString().replace("T", " ").slice(0, 19) + "Z";
}

/** 未登录显示「未登录 / 匿名」，登录显示「姓名 (邮箱)」。 */
export function userLabel(name: string, email: string): string {
  if (name && email) return `${name} (${email})`;
  if (name) return name;
  if (email) return email;
  return "未登录 / 匿名";
}

export function renderIdentityHtml(users: IdentityUserRow[], recent: RecentEventRow[]): string {
  const userRows = users.map((u) => `
      <tr>
        <td>${escapeHtml(u.name || "（未填姓名）")}</td>
        <td>${escapeHtml(u.email || "（未填邮箱）")}</td>
        <td>${u.devices}</td>
        <td>${escapeHtml(u.maxVersion || "-")}</td>
        <td>${escapeHtml(fmtTime(u.firstTs))}</td>
        <td>${escapeHtml(fmtTime(u.lastTs))}</td>
        <td>${u.events}</td>
        <td>${escapeHtml(u.topFeatures.join("、") || "-")}</td>
        <td>${u.feedbacks}</td>
      </tr>`).join("");

  const eventRows = recent.map((e) => `
      <tr>
        <td>${escapeHtml(fmtTime(e.ts))}</td>
        <td>${escapeHtml(e.name)}</td>
        <td>${escapeHtml(e.tag || "-")}</td>
        <td>${escapeHtml(e.app_version || "-")}</td>
        <td>${escapeHtml(e.device_id)}</td>
        <td>${escapeHtml(userLabel(e.user_name, e.user_email))}</td>
        <td>${e.stale_exe ? "旧副本" : (e.version_below_max ? "版本低于最高" : "-")}</td>
      </tr>`).join("");

  return `
<section class="card">
  <h2>已登录用户一览<span class="muted">（按用户聚合：优先 user_id，缺失按邮箱小写/姓名小写）</span></h2>
  <p class="muted">共 ${users.length} 位登录用户。「反馈数」按同一用户键关联 feedbacks 表（优先 user_id，缺失按邮箱/姓名兜底）。</p>
  <div class="scroll">
  <table>
    <thead><tr>
      <th>姓名</th><th>邮箱</th><th>关联设备数</th><th>最高版本</th>
      <th>首次活跃</th><th>最近活跃</th><th>累计事件数</th><th>常用功能 Top</th><th>反馈数</th>
    </tr></thead>
    <tbody>${userRows || '<tr><td colspan="9" class="muted">暂无登录身份数据</td></tr>'}</tbody>
  </table>
  </div>
</section>
<section class="card">
  <h2>最近事件明细<span class="muted">（最近 100 条）</span></h2>
  <div class="scroll">
  <table>
    <thead><tr>
      <th>时间(UTC)</th><th>事件</th><th>tag</th><th>版本</th><th>设备</th><th>用户（姓名 / 邮箱）</th><th>标记</th>
    </tr></thead>
    <tbody>${eventRows || '<tr><td colspan="7" class="muted">暂无事件</td></tr>'}</tbody>
  </table>
  </div>
</section>`;
}

/**
 * 看板整页 HTML。
 * overviewBody：概览页签里那张指标表（由 index.ts 用既有口径算好后传入）。
 */
export function renderDashboardHtml(opts: {
  overviewBody: string;
  identityHtml: string;
  today: string;
}): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>遥测看板 · robot-backup-checker</title>
<style>
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;padding:1rem 1.2rem 3rem;line-height:1.5}
h1{font-size:1.35rem;margin:0 0 .3rem}
h2{font-size:1.05rem;margin:0 0 .6rem}
h3{font-size:.98rem;margin:1rem 0 .4rem}
.muted{color:#6b7280;font-weight:400;font-size:.85rem;margin-left:.4rem}
.card{background:rgba(127,127,127,.07);border:1px solid rgba(127,127,127,.25);border-radius:10px;padding:1rem;margin:1rem 0}
table{border-collapse:collapse;width:100%}
td,th{border:1px solid rgba(127,127,127,.3);padding:4px 8px;font-size:13px;text-align:left;vertical-align:top}
th{background:rgba(127,127,127,.14);position:sticky;top:0}
.scroll{max-height:460px;overflow:auto;border:1px solid rgba(127,127,127,.25);border-radius:8px}
.scroll table{border:0}
.scroll th{top:0}
header.top{display:flex;flex-wrap:wrap;gap:.6rem;align-items:center;justify-content:space-between}
.tabs{display:flex;gap:.4rem;flex-wrap:wrap;margin:.8rem 0}
.tabs button{font:inherit;padding:.4rem .9rem;border-radius:8px;border:1px solid rgba(127,127,127,.4);background:transparent;cursor:pointer}
.tabs button[aria-selected="true"]{background:rgba(127,127,127,.22);font-weight:600}
input,select,textarea,button{font:inherit}
input[type=password],input[type=text],select,textarea{padding:.35rem .5rem;border-radius:6px;border:1px solid rgba(127,127,127,.45);background:transparent;color:inherit}
textarea{width:100%;min-height:70px}
.stats{display:flex;flex-wrap:wrap;gap:.6rem;margin:.5rem 0 1rem}
.stat{border:1px solid rgba(127,127,127,.3);border-radius:8px;padding:.5rem .8rem;min-width:104px}
.stat b{display:block;font-size:1.3rem}
.stat span{font-size:.8rem;color:#6b7280}
.row-actions{display:flex;gap:.4rem;flex-wrap:wrap;align-items:center;margin:.4rem 0}
button.act{padding:.3rem .7rem;border-radius:6px;border:1px solid rgba(127,127,127,.45);background:transparent;cursor:pointer;color:inherit}
button.act[aria-pressed="true"]{background:rgba(127,127,127,.25);font-weight:600}
table.fb td{font-size:13px}
table.fb tr.sel{background:rgba(127,127,127,.16)}
.badge{display:inline-block;padding:0 .45rem;border-radius:999px;font-size:12px;border:1px solid rgba(127,127,127,.4)}
pre.desc{white-space:pre-wrap;word-break:break-word;background:rgba(127,127,127,.12);padding:.6rem;border-radius:8px;font-size:13px;margin:.3rem 0}
.shots{display:flex;gap:.6rem;flex-wrap:wrap;margin:.4rem 0}
.shots img{max-width:260px;border:1px solid rgba(127,127,127,.4);border-radius:6px}
.note{font-size:.85rem;color:#6b7280}
.err{color:#b91c1c}
</style></head>
<body>
<header class="top">
  <div>
    <h1>遥测看板 · robot-backup-checker</h1>
    <div class="note">今日（UTC）${escapeHtml(opts.today)} 为实时计算，与历史日口径一致。</div>
  </div>
  <div class="row-actions">
    <input id="tokenInput" type="password" placeholder="看板口令（存 sessionStorage）" size="28">
    <button class="act" id="tokenSave">保存口令</button>
    <button class="act" id="tokenClear">清除</button>
  </div>
</header>
<div class="note" id="tokenHint"></div>
<nav class="tabs">
  <button data-tab="overview" aria-selected="true">概览</button>
  <button data-tab="identity" aria-selected="false">用户身份与使用明细</button>
  <button data-tab="feedback" aria-selected="false">用户反馈</button>
</nav>

<section id="tab-overview">
  <div class="card">
    <h2>指标总表<span class="muted">UTC 自然日</span></h2>
    <div class="scroll">
    <table><tr><th>日</th><th>指标</th><th>维度</th><th>值</th></tr>${opts.overviewBody}</table>
    </div>
    <p class="note">
      dau = 发过 app_opened 的去重设备数 · new_users = 首见设备数 · events = 去重事件总数 ·
      feature_* = 各功能事件数 · err = 各错误事件数 · user_login = 登录事件数 ·
      user_name / user_email = 各姓名/邮箱<b>发过任意事件</b>的去重设备数 ·
      version = 各版本<b>发过任意事件</b>的去重设备数 · gate_* = 实时闸门计数。<br>
      测试流量（device_id 首段全零）不进看板、不吃预算。
    </p>
  </div>
</section>

<section id="tab-identity" hidden>${opts.identityHtml}</section>

<section id="tab-feedback" hidden>
  <div class="card">
    <h2>用户反馈<span class="muted">免用户 API Key 直收</span></h2>
    <div class="stats" id="fbStats"></div>
    <div class="row-actions">
      <label>状态
        <select id="fbStatus">
          <option value="">全部</option>
          <option value="open">待处理</option>
          <option value="in_progress">处理中</option>
          <option value="resolved">已解决</option>
        </select>
      </label>
      <label>类型
        <select id="fbKind">
          <option value="">全部</option>
          <option value="bug">缺陷</option>
          <option value="suggestion">建议</option>
          <option value="question">其它</option>
        </select>
      </label>
      <button class="act" id="fbReload">刷新</button>
      <button class="act" id="fbPrev">上一页</button>
      <button class="act" id="fbNext">下一页</button>
      <button class="act" id="fbExport">导出 CSV</button>
      <span class="note" id="fbStatusText"></span>
    </div>
    <div class="scroll" style="max-height:340px">
      <table class="fb"><thead><tr>
        <th>时间(UTC)</th><th>状态</th><th>类型</th><th>标题</th>
        <th>提交人（姓名 / 邮箱）</th><th>联系人</th><th>版本</th><th>页面</th><th>截图数</th>
      </tr></thead><tbody id="fbRows"></tbody></table>
    </div>
  </div>
  <div class="card" id="fbDetail" hidden></div>
</section>

<script>
(function () {
  var TOKEN_KEY = "rbc_dash_token";
  function getToken() { try { return sessionStorage.getItem(TOKEN_KEY) || ""; } catch (e) { return ""; } }
  function setToken(v) { try { v ? sessionStorage.setItem(TOKEN_KEY, v) : sessionStorage.removeItem(TOKEN_KEY); } catch (e) {} }
  function api(path, opts) {
    opts = opts || {};
    var headers = new Headers();
    headers.set("Authorization", "Bearer " + getToken());
    if (opts.body) headers.set("content-type", "application/json");
    return fetch(path, { method: opts.method || "GET", headers: headers, body: opts.body });
  }
  function el(id) { return document.getElementById(id); }
  function text(s) { return s === null || s === undefined ? "" : String(s); }
  function fmt(ts) {
    if (!ts) return "-";
    var d = new Date(ts * 1000);
    return d.toISOString().replace("T", " ").slice(0, 19) + "Z";
  }
  function kindLabel(k) {
    if (k === "bug") return "缺陷";
    if (k === "suggestion") return "建议";
    if (k === "question") return "其它";
    return text(k);
  }
  function statusLabel(s) {
    if (s === "open") return "待处理";
    if (s === "in_progress") return "处理中";
    if (s === "resolved") return "已解决";
    return text(s);
  }
  function userOf(it) {
    var n = text(it.user_name), e = text(it.user_email);
    if (n && e) return n + " (" + e + ")";
    return n || e || "未登录 / 匿名";
  }

  // 口令：URL 上的 ?token= 只用来一次性播种 sessionStorage，随后立刻从地址栏抹掉。
  // 页面正文里**不嵌口令**，图片 URL 里也永远不会出现口令。
  (function seedToken() {
    var p = new URLSearchParams(location.search);
    var t = p.get("token");
    if (t) {
      setToken(t);
      p.delete("token");
      var q = p.toString();
      history.replaceState(null, "", location.pathname + (q ? "?" + q : ""));
    }
    var box = el("tokenInput");
    if (box) box.value = getToken();
    updateHint();
  })();

  function updateHint() {
    var hint = el("tokenHint");
    if (!hint) return;
    hint.textContent = getToken()
      ? "已持有看板口令（sessionStorage）：反馈页签可正常读写。"
      : "提示：本页已通过口令校验（首屏由服务端校验）。若反馈页签读不到数据，请在上方填入看板口令并点「保存口令」。";
  }

  el("tokenSave").addEventListener("click", function () {
    setToken(el("tokenInput").value.trim());
    updateHint();
    loadFeedback(true);
  });
  el("tokenClear").addEventListener("click", function () {
    el("tokenInput").value = "";
    setToken("");
    updateHint();
  });

  // 页签切换
  var tabs = document.querySelectorAll(".tabs button");
  Array.prototype.forEach.call(tabs, function (btn) {
    btn.addEventListener("click", function () {
      Array.prototype.forEach.call(tabs, function (b) { b.setAttribute("aria-selected", String(b === btn)); });
      ["overview", "identity", "feedback"].forEach(function (name) {
        var sec = el("tab-" + name);
        if (sec) sec.hidden = name !== btn.dataset.tab;
      });
      if (btn.dataset.tab === "feedback") loadFeedback();
    });
  });

  // ── 反馈页签 ─────────────────────────────────────────────
  var current = null;
  var fbOffset = 0;
  var fbTotal = 0;
  var FB_PAGE_SIZE = 200;

  function loadFeedback(resetOffset) {
    if (resetOffset) fbOffset = 0;
    var st = el("fbStatus").value, kd = el("fbKind").value;
    var q = "/api/feedbacks?limit=" + FB_PAGE_SIZE + "&offset=" + fbOffset;
    if (st) q += "&status=" + encodeURIComponent(st);
    if (kd) q += "&kind=" + encodeURIComponent(kd);
    el("fbStatusText").textContent = "加载中…";
    api(q).then(function (r) {
      if (!r.ok) { el("fbStatusText").textContent = "读取失败（HTTP " + r.status + "），请检查看板口令。"; return; }
      return r.json();
    }).then(function (data) {
      if (!data) return;
      fbTotal = Number(data.total || 0);
      if (fbOffset > 0 && (fbTotal === 0 || fbOffset >= fbTotal)) {
        fbOffset = fbTotal === 0 ? 0 : Math.floor((fbTotal - 1) / FB_PAGE_SIZE) * FB_PAGE_SIZE;
        return loadFeedback();
      }
      var from = data.items.length ? fbOffset + 1 : 0;
      var to = fbOffset + data.items.length;
      el("fbStatusText").textContent = "共 " + data.total + " 条（当前显示 " + from + "-" + to + " 条）";
      renderStats(data);
      renderRows(data.items);
      updatePager();
    }).catch(function (e) {
      el("fbStatusText").textContent = "读取失败：" + e;
    });
  }

  function updatePager() {
    var prev = el("fbPrev"), next = el("fbNext");
    if (prev) prev.disabled = fbOffset <= 0;
    if (next) next.disabled = fbOffset + FB_PAGE_SIZE >= fbTotal;
  }

  function renderStats(data) {
    var box = el("fbStats");
    box.innerHTML = "";
    var counts = { open: 0, in_progress: 0, resolved: 0 };
    var kinds = { bug: 0, suggestion: 0, question: 0 };
    var stats = data.stats || {};
    if (stats.by_status) {
      counts.open = Number(stats.by_status.open || 0);
      counts.in_progress = Number(stats.by_status.in_progress || 0);
      counts.resolved = Number(stats.by_status.resolved || 0);
    }
    if (stats.by_kind) {
      kinds.bug = Number(stats.by_kind.bug || 0);
      kinds.suggestion = Number(stats.by_kind.suggestion || 0);
      kinds.question = Number(stats.by_kind.question || 0);
    }
    var cards = [
      ["待处理", counts.open], ["处理中", counts.in_progress], ["已解决", counts.resolved],
      ["总数", Number(data.total || 0)],
      ["缺陷", kinds.bug], ["建议", kinds.suggestion], ["其它", kinds.question]
    ];
    cards.forEach(function (c) {
      var d = document.createElement("div");
      d.className = "stat";
      var b = document.createElement("b");
      b.textContent = String(c[1]);
      var s = document.createElement("span");
      s.textContent = c[0];
      d.appendChild(b); d.appendChild(s);
      box.appendChild(d);
    });
  }

  function renderRows(items) {
    var tb = el("fbRows");
    tb.innerHTML = "";
    if (!items.length) {
      var tr = document.createElement("tr");
      var td = document.createElement("td");
      td.colSpan = 9; td.className = "muted"; td.textContent = "暂无反馈";
      tr.appendChild(td); tb.appendChild(tr);
      return;
    }
    items.forEach(function (it) {
      var tr = document.createElement("tr");
      tr.dataset.fid = it.feedback_id;
      [fmt(it.created_at), statusLabel(it.status), kindLabel(it.kind), it.title,
       userOf(it), it.contact || "-", it.app_version || "-", it.page || "-", String(it.screenshot_cnt || 0)
      ].forEach(function (v) {
        var td = document.createElement("td");
        td.textContent = text(v);
        tr.appendChild(td);
      });
      tr.addEventListener("click", function () { selectFeedback(it, tr); });
      tb.appendChild(tr);
    });
  }

  function selectFeedback(it, tr) {
    current = it;
    Array.prototype.forEach.call(document.querySelectorAll("#fbRows tr"), function (r) { r.classList.remove("sel"); });
    if (tr) tr.classList.add("sel");
    var box = el("fbDetail");
    box.hidden = false;
    box.innerHTML = "";
    var h = document.createElement("h2");
    h.textContent = "反馈详情 · " + it.title;
    box.appendChild(h);

    var meta = document.createElement("div");
    meta.className = "note";
    meta.textContent = "ID " + it.feedback_id + " · 时间 " + fmt(it.created_at) +
      " · 类型 " + kindLabel(it.kind) + " · 提交人 " + userOf(it) +
      " · 设备 " + (it.device_id || "-") + " · 版本 " + (it.app_version || "-") +
      " · 系统 " + (it.os_info || "-") + " · 页面 " + (it.page || "-");
    box.appendChild(meta);

    var desc = document.createElement("pre");
    desc.className = "desc";
    desc.textContent = it.description || "";
    box.appendChild(desc);

    if (it.last_error) {
      var le = document.createElement("h3");
      le.textContent = "最近一次报错";
      box.appendChild(le);
      var lep = document.createElement("pre");
      lep.className = "desc";
      lep.textContent = it.last_error;
      box.appendChild(lep);
    }
    if (it.screenshot_note) {
      var sn = document.createElement("div");
      sn.className = "note err";
      sn.textContent = "截图提示：" + it.screenshot_note;
      box.appendChild(sn);
    }

    // 状态切换
    var stWrap = document.createElement("div");
    stWrap.className = "row-actions";
    ["open", "in_progress", "resolved"].forEach(function (s) {
      var b = document.createElement("button");
      b.className = "act";
      b.textContent = statusLabel(s);
      b.setAttribute("aria-pressed", String(it.status === s));
      b.addEventListener("click", function () { patchFeedback(it.feedback_id, { status: s }); });
      stWrap.appendChild(b);
    });
    box.appendChild(stWrap);

    // 管理员备注
    var nh = document.createElement("h3");
    nh.textContent = "管理员备注";
    box.appendChild(nh);
    var ta = document.createElement("textarea");
    ta.id = "fbNote";
    ta.value = it.admin_note || "";
    box.appendChild(ta);
    var nw = document.createElement("div");
    nw.className = "row-actions";
    var save = document.createElement("button");
    save.className = "act";
    save.textContent = "保存备注";
    save.addEventListener("click", function () {
      patchFeedback(it.feedback_id, { admin_note: el("fbNote").value });
    });
    nw.appendChild(save);
    var cp = document.createElement("button");
    cp.className = "act";
    cp.textContent = "复制为 Issue Markdown";
    cp.addEventListener("click", function () { copyMarkdown(it); });
    nw.appendChild(cp);
    var cpOut = document.createElement("span");
    cpOut.className = "note";
    nw.appendChild(cpOut);
    box.appendChild(nw);

    // 截图
    if (it.screenshots && it.screenshots.length) {
      var sh = document.createElement("h3");
      sh.textContent = "截图（" + it.screenshots.length + " 张）";
      box.appendChild(sh);
      var wrap = document.createElement("div");
      wrap.className = "shots";
      box.appendChild(wrap);
      it.screenshots.forEach(function (s) {
        var img = document.createElement("img");
        img.alt = s.name || "截图";
        img.title = s.name + "（" + s.size_bytes + " 字节）";
        // 截图走 fetch + blob：口令只在 header 里，不进 URL
        api("/api/feedbacks/" + encodeURIComponent(it.feedback_id) + "/screenshots/" + s.sid)
          .then(function (r) { return r.ok ? r.blob() : null; })
          .then(function (b) { if (b) img.src = URL.createObjectURL(b); })
          .catch(function () {});
        wrap.appendChild(img);
      });
    }
  }

  function patchFeedback(fid, patch) {
    api("/api/feedbacks/" + encodeURIComponent(fid), { method: "PATCH", body: JSON.stringify(patch) })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        if (!res.ok) { alert("更新失败：" + (res.j && res.j.message ? res.j.message : res.j)); return; }
        loadFeedback();
      })
      .catch(function (e) { alert("更新失败：" + e); });
  }

  function copyMarkdown(it) {
    var lines = [];
    lines.push("## " + it.title);
    lines.push("");
    lines.push("- 类型：" + kindLabel(it.kind));
    lines.push("- 提交人：" + userOf(it));
    lines.push("- 应用版本：" + (it.app_version || "-"));
    lines.push("- 系统：" + (it.os_info || "-"));
    lines.push("- 页面：" + (it.page || "-"));
    lines.push("- 联系方式：" + (it.contact || "-"));
    lines.push("- 时间：" + fmt(it.created_at));
    lines.push("");
    lines.push("### 描述");
    lines.push("");
    lines.push(it.description || "");
    if (it.last_error) {
      lines.push("");
      lines.push("### 最近一次报错");
      lines.push("");
      lines.push("    " + it.last_error.split("\\n").join("\\n    "));
    }
    if (it.screenshots && it.screenshots.length) {
      lines.push("");
      lines.push("### 截图");
      lines.push("");
      lines.push("（共 " + it.screenshots.length + " 张，见看板反馈详情；原始文件可从遥测服务端按 feedback_id " + it.feedback_id + " 取回）");
    }
    if (it.admin_note) {
      lines.push("");
      lines.push("### 管理员备注");
      lines.push("");
      lines.push(it.admin_note);
    }
    var md = lines.join("\\n");
    function fallback() {
      var ta = document.createElement("textarea");
      ta.value = md;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); } catch (e) {}
      document.body.removeChild(ta);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(md).catch(fallback);
    } else {
      fallback();
    }
  }

  el("fbReload").addEventListener("click", function () { loadFeedback(); });
  el("fbStatus").addEventListener("change", function () { loadFeedback(true); });
  el("fbKind").addEventListener("change", function () { loadFeedback(true); });
  el("fbPrev").addEventListener("click", function () {
    if (fbOffset <= 0) return;
    fbOffset = Math.max(0, fbOffset - FB_PAGE_SIZE);
    loadFeedback();
  });
  el("fbNext").addEventListener("click", function () {
    if (fbOffset + FB_PAGE_SIZE >= fbTotal) return;
    fbOffset += FB_PAGE_SIZE;
    loadFeedback();
  });
  el("fbExport").addEventListener("click", function () {
    api("/api/export/feedbacks").then(function (r) {
      if (!r.ok) { alert("导出失败（HTTP " + r.status + "）"); return; }
      return r.blob();
    }).then(function (b) {
      if (!b) return;
      var a = document.createElement("a");
      a.href = URL.createObjectURL(b);
      a.download = "feedbacks.csv";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    }).catch(function (e) { alert("导出失败：" + e); });
  });
})();
</script>
</body></html>`;
}
