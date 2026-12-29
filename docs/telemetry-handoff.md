# 统计上线 · 实施交接书（给另一台电脑上的实施 agent）

> **v1.31 变更（2026-12-29，C14.5 反馈限流桶键加固：非法/缺失 device_id 不得轮换绕过）**：
> - **问题**：旧实现只要请求体带任意非空 `device_id` 就按该字符串进 per-device 桶，攻击者轮换
>   随机非法 `device_id` 即可绕过每设备限流；缺失 `device_id` 且无 `cf-connecting-ip` 时全部客户端
>   落入共享 `"unknown"` 桶（互相挤占且口径不清晰）。
> - **修复**（`src/feedback.ts` `handleFeedbackPost`）：
>   ① 只有符合仓库遥测同口径的合法 UUID（v1–v8、大小写不敏感）才作为 per-device 桶键
>   （桶键 `device:<lowercase>` 归一大小写）；合法 UUID 的限额数值、429 响应结构/文案与既有行为不变。
>   ② 非法/缺失 `device_id` 回退到来源 IP 桶（`nodevice:<cf-connecting-ip>`，仅 isolate 内存计数、
>   不落 IP 入库），上限仍为 `min(FEEDBACK_NO_DEVICE_LIMIT_PER_HOUR, FEEDBACK_DEVICE_LIMIT_PER_HOUR)`；
>   轮换不同非法 `device_id` 仍共享同一 IP 桶，超限 429 `scope:"no-device"`。
>   ③ 既无合法 UUID 又缺 `cf-connecting-ip` 时直接拒绝
>   `400 {"ok":false,"error":"missing_rate_limit_key"}`，不再落共享 `"unknown"` 桶；拒绝前释放已占用的
>   反馈日闸门名额、不写库。
> - **测试（正 + 负，防假绿）**：新增 `test/feedback-ratelimit-buckets.test.ts`（已纳入 `npm test`）：
>   ① 同一 IP 轮换 3 个不同非法 device_id，limit=2 时恰 2×201 + 1×429 `scope:"no-device"`、DB 2 条、
>   日闸门计数 2（不绕过且补偿正确）；
>   ② 合法 UUID 回归：per-device limit/429 响应结构/文案不变、同 IP 不同合法设备互不影响、合法 UUID
>   缺 IP 头仍正常、UUID 大小写不同共享同一桶；
>   ③ 非法/缺失 device_id 且无 `cf-connecting-ip` 全部 400 `missing_rate_limit_key`、零入库、日闸门计数 0。
>   旧代码上轮换非法 device_id 全 201、缺 IP 请求仍 201 入库，负控失败。既有 CSV 公式注入用例中故意使用
>   非 UUID `device_id="=2+2"` 的请求补上测试来源 IP，保留该测试语义（非法 ID 仍可入库，只是限流走 IP 桶）。
> - 未部署、不改生产数据/凭据/隐私政策；无 schema/迁移变更。
>
> **v1.30 变更（2026-12-29，C14.4 管理 API 输入/资源边界加固 + C14.8 认证 secrets/本地模板文档补齐）**：
> - **C14.4a 反馈 PATCH body 上限**（`src/feedback.ts` `handleFeedbackPatch`）：
>   改用仓库既有 `readBodyLimited` 流式限长读取，硬上限 **64KB**；超限返回
>   `413 {"ok":false,"error":"too_large","message":"请求体超过 64KB 上限。"}`；
>   非法 JSON 仍返回既有 `400 bad_json`，字段校验/状态错误码与更新语义不变。
> - **C14.4b 反馈 CSV 导出硬上限**（`src/feedback.ts` `handleFeedbackExport`）：
>   单次导出上限 **5000 条**；先 `COUNT(*)` 判断，超过上限返回
>   `413 {"ok":false,"error":"export_too_large","total":N,"max_rows":5000}`，**不静默截断/丢数据**；
>   查询改为 `ORDER BY created_at DESC LIMIT 5000` 防止一次性读入无界大字段；成功响应保持既有 CSV
>   字段/UTF-8 BOM/CRLF 兼容，并在响应头标注
>   `X-Feedback-Export-Rows` / `X-Feedback-Export-Max-Rows` / `X-Feedback-Export-Total` /
>   `X-Feedback-Export-Truncated: false`（错误响应同样带 max/total 头）。
> - **C14.4c 截图路径非法 URL 编码**（`src/index.ts`）：去掉路由回调里裸 `decodeURIComponent`，
>   改为安全解码；`%E0%A4%A` 等非法编码不再抛 URIError 落入顶层 503，而是返回
>   `400 {"ok":false,"error":"bad_path","message":"路径包含非法 URL 编码。"}`（仍先过看板口令鉴权）；
>   PATCH 路径同样安全解码。
> - **C14.8 部署 secrets 与本地模板文档**：`README.md` 部署步骤扩展为 5 个必需 secret
>   （`DASHBOARD_TOKEN` / `INGEST_KEY` / `OTP_HMAC_SECRET` / `LEASE_SIGNING_KEY` / `RESEND_API_KEY`），
>   写明 `LEASE_SIGNING_KEY` 为**单行 JSON P-256 私钥 JWK（kty=EC, crv=P-256, x/y/d base64url）**、
>   `DEV_OTP_ECHO=1` 仅限本地 `.dev.vars`/单测（生产严禁），缺 secrets 时 `/api/auth/*` 返回
>   500 `EMAIL_NOT_CONFIGURED` / `INVALID_INPUT`（fail closed）以及 `/healthz` `auth_enabled` 只看
>   `OTP_HMAC_SECRET`+`LEASE_SIGNING_KEY` 的口径；`.dev.vars.example`、`wrangler.toml`、
>   `wrangler.toml.example` 注释同步补齐（仅占位/说明，不含任何真实密钥）。
> - **测试（正 + 负，防假绿）**：新增 `test/api-bounds-c14.test.ts`（已纳入 `npm test`）：
>   ① PATCH 超过 64KB 返回 413 `too_large` 且不改库，恰好 64KB 边界可正常更新，非法 JSON 仍 400 `bad_json`；
>   ② 构造 5000 条反馈导出 200 且 CSV 完整（5000 数据行）、响应头上限/行数正确；5001 条返回 413
>   `export_too_large`、`total=5001/max_rows=5000`、不返回静默截断 CSV；
>   ③ 带合法口令请求 `/api/feedbacks/%E0%A4%A/screenshots/%E0%A4%A` 返回 400 `bad_path` 非 5xx，
>   PATCH 同理；
>   ④ 文档断言 README/.dev.vars.example/wrangler.toml/wrangler.toml.example 包含四个 auth 配置名、
>   P-256 JWK 说明、`DEV_OTP_ECHO` 仅本地、缺配置 500 行为与 `auth_enabled` 口径。
>   旧代码上超 64KB body 不限长、5001 条导出仍返回 CSV（无上限）、非法 `%` 返回 503、文档缺项均会失败
>   （已人工负控）。
> - 未部署、不改生产数据/凭据/隐私政策；无 schema/迁移变更；导出列与既有 CSV 兼容性不变。
>
> **v1.29 变更（2026-12-29，C14.2 `resolveStaleExe` 并发降级竞态 + C14.3 `markVersionBelowMax` LIMIT 5000 饥饿 + C14.6 响应头加固）**：
> - **C14.2 版本并发竞态修复**（`src/index.ts` `resolveStaleExe`）：
>   旧实现在新设备并发首见时两个请求都读不到行，随后 `INSERT ... ON CONFLICT DO UPDATE SET max_version=excluded.max_version`
>   会用后写的低版本覆盖高版本；已有设备并发升级/低版本事件也会在后写 UPDATE 时被低版本覆盖。
>   修复：首见改为 `INSERT ... ON CONFLICT(device_id) DO NOTHING`；升级用 JS `compareVersions` 语义比较
>   （`6.9` 与 `6.9.0` 相等，避免 SQL 字符串比较判反）后执行 CAS
>   `UPDATE ... WHERE device_id=?1 AND max_version=?4`（旧值条件），`meta.changes=0` 则重新读取重试（最多 8 次）；
>   重试耗尽只读判断 `belowMax`，绝不无条件写覆盖。并发下 `max_version` 保持高版本，低版本事件
>   `version_below_max=1`，既有首见/升级/降级与语义比较口径不变。
> - **C14.3 历史补标饥饿修复**（`src/index.ts` `markVersionBelowMax`，已导出供测试）：
>   旧实现单次 `LIMIT 5000` 无 `ORDER BY`，会被 `app_version <> max_version` 但语义相等（`6.9.0` vs `6.9`）
>   或更高的干扰行占满，导致后面真正低于 max 的行永远补标不到。修复：按 `id` 游标
>   `WHERE e.id > ?2 ORDER BY e.id ASC LIMIT ?3`（每页 5000）循环扫描，语义比较仍在 JS，逐页批量
>   `UPDATE events SET version_below_max=1 WHERE id=? AND version_below_max=0`，累计补标数后只打一条日志；
>   重复运行幂等。扫描范围仍限 `ROLLUP_WINDOW_DAYS`（8 天）。
> - **C14.6 响应头加固**：顶层 `fetch` 统一包装响应，全站所有响应（含 404/401/错误路径）带
>   `X-Content-Type-Options: nosniff`；`/dashboard` 与 `/api/feedbacks` 响应（含未授权）带
>   `Cache-Control: private, no-store`；原有 `/privacy` 公有缓存、截图 `private, max-age=300`、
>   CSV `private, no-store` 等头保持不被覆盖。
> - **测试（正 + 负，防假绿）**：新增 `test/hardening-c14.test.ts`（已纳入 `npm test`）：
>   ① 用确定性交错 D1（两个并发请求都完成 SELECT max_version 后再强制高版本先写、低版本后写）覆盖
>   已有设备升级/低版本并发与新设备并发首见：断言最终 `max_version` 为高版本、低版本事件 `version_below_max=1`；
>   ② 语义版本 6.9 vs 6.9.0 相等、6.10.0 > 6.9.0 不回归；
>   ③ 5005 条语义相等/更高干扰行 + 最后插入 1 条真实低于 max 行，跑 cron 断言真实行被补标、
>   干扰行零误标、日志补标 1 条、重复运行幂等无补标；
>   ④ `/privacy`、404、`/dashboard`、`/api/feedbacks`（成功与 401）、CSV 导出断言 nosniff 与
>   private/no-store 响应头及原有缓存头保持。旧代码上并发降级（max 被低版本覆盖/低版本未标 below_max）、
>   5005 行饥饿（真实行始终未补标）、响应头缺失三类用例均会失败（已人工负控）。
> - 未部署、不改生产数据/凭据/隐私政策；无 schema/迁移变更。
>
> **v1.28 变更（2026-12-29，C13 看板负载/统计正确性 + C14.7 `/healthz` 字段表补漏）**：
> - **看板身份查询加 90 天时间窗**：`src/dashboard.ts` 新增常量 `IDENTITY_WINDOW_DAYS = 90`
>   （与 `events` 保留期一致），`loadIdentity` 的 4 条身份聚合查询（combos/devices/versions/features）
>   全部追加 `ts >= ?1`（绑定 `now - 90 天`），可走既有 `idx_events_ts` 索引做有界扫描，
>   不再对全历史 `events` 分组聚合；90 天以前的身份事件不计入看板用户一览/关联设备/版本/功能 Top。
> - **身份多变体显式选样**：同一 `UKEY` 多组姓名/邮箱时，身份展示字段改为按**组内事件数最多**的一组选取，
>   事件数相同取最近活跃（`last_ts` 更大）的一组；累计 `events` 与 `firstTs/lastTs` 仍为各组之和/最小最大。
>   修复旧实现「只保留查询首行、仅空字段补充」与注释不符的问题。
> - **反馈统计卡改用服务端全量统计 + 分页**：`GET /api/feedbacks` 在原有 `total` 外返回
>   `limit`/`offset` 与 `stats.by_status`/`stats.by_kind`（对当前 `status`/`kind` 过滤条件下的全量
>   `GROUP BY status,kind` 一次统计；`total` 为全量条数，不是当前页条数）。
>   看板反馈页签请求 `limit=200&offset=…`，统计卡「总数」用 `data.total`、状态/类型卡用 `data.stats`，
>   新增「上一页/下一页」按钮；>200 条时总数正确且可翻到第 201 条及以后。
> - **C14.7 README `/healthz` 字段表补漏**：补齐 `ok`/`day`/`effective_req`/`effective_evt`/
>   `identity_retention_days`/`identity_fields`/`auth_enabled`/`lease_pubkey`/`device_limit_per_hour`/
>   `device_limit_scope`/`version_dimension_mode` 等实现字段，并明确 `auth_enabled` 只看
>   `OTP_HMAC_SECRET` 与 `LEASE_SIGNING_KEY`（不反映 `RESEND_API_KEY` 等发信配置缺失）；不改任何行为。
> - **测试（正 + 负，防假绿）**：新增 `test/dashboard-c13.test.ts`（已纳入 `npm test`）：
>   ① 记录 `loadIdentity` 的 4 条身份查询 SQL，断言全部含 `ts >= ?` 时间窗且绑定值≈90 天前，
>   旧事件不进入看板、新事件进入；
>   ② 同 `UKEY` 多变体（事件数不同、事件数相同比最近活跃）选样正确且累计事件/首末活跃不回归；
>   ③ 构造 205 条反馈，断言 `/api/feedbacks` 返回 `total=205`、`stats` 与 DB 全量分组一致、
>   `limit=200&offset=200` 能拿到第 201 条及以后且总数仍 205，并断言看板 HTML 使用
>   `data.total`/`data.stats`/`offset`/上下页按钮；
>   ④ README `/healthz` 字段表包含全部实现字段且 `auth_enabled` 口径写明。
>   旧代码上 SQL 时间窗、多变体选样、服务端 stats/分页 UI、README 字段断言均会失败（人工负控）。
> - 未部署、不改生产数据/凭据/隐私政策；`/healthz` 行为不变（只补文档）。
>
> **v1.27 变更（2026-12-29，C11 `/healthz` 热路径降载 + `store_mb` 补全 + PRAGMA 告警去重）**：
> 公开 `/healthz` 之前每次请求都会执行 `readStoreSize` 全表 `SUM(LENGTH(...))`、超期 `backlog` 统计、
> `feedbacks` 聚合、`countDeviceVersionCleanupCandidates` 的 `NOT IN (SELECT ... events)` 重查询，
> 且线上 D1 不支持 PRAGMA（`SQLITE_AUTH`）时每次请求都重试并刷警告。
> - **重统计移出公开热路径**：由 cron（`scheduled` → `rollupAndCleanup` 末尾）计算一次
>   `store_mb` / `backlog_rows` / 反馈计数 / `device_version` 清理候选，写入 `health_cache`
>   单行快照（`key='healthz'`，`payload` JSON + `updated_at`）；公开 `/healthz` 只读该缓存
>   （外加一次 `gate` 主键点查取今日闸门用量），不再执行 `SUM(... FROM events)`、`NOT IN`、
>   `PRAGMA` 或 `feedbacks`/`device_version` 聚合查询。
>   缓存缺失 / 过期（48h TTL）/ 表缺失 / JSON 损坏时安全降级，不 500，既有字段类型不变：
>   `store_mb=null`、`store_mb_source="unavailable"`、`backlog_rows=0`、反馈计数 0、
>   `device_version_cleanup_candidates=0`、`device_version_oldest_updated_at=null`；
>   新增 `health_cache_updated_at`（number|null）与 `health_cache_stale`（boolean）观测字段。
>   新增幂等建表迁移（排在既有 4 条迁移之后，文件见下方固定迁移顺序与部署骨架）；
>   未迁移时 cron 写缓存失败只 `logOnce` 告警一次，不影响 rollup/清理/存储闸门。
> - **`store_mb` estimated 口径补全**：`events` 加入遗漏的 `user_id`；新增 `users`
>   （含 `avatar_data` 头像，`LENGTH(avatar_data)`）、`gate`、`auth_tokens`、`verification_codes`、
>   `auth_rate_limits`；所有表逐表独立估算，任一表/列缺失只跳过该表并记一次告警，其余仍计入，
>   不把整个估算变成 `unavailable`（数字列/索引开销仍不计，口径已写入 README）。
> - **PRAGMA 探测按 isolate 记忆 + `logOnce`**：线上首次 `PRAGMA page_count/page_size` 失败后
>   记住不可用，后续不再重试且只告警一次；支持 PRAGMA 的环境仍每次读取真实页占用。
> - **测试（正 + 负，防假绿）**：新增 `test/health-cache.test.ts`（已纳入 `npm test`）：
>   ① 记录 `/healthz` 期间所有 `prepare` SQL，断言不出现 `PRAGMA` / `FROM events` / `NOT IN` /
>   `SUM(` / `FROM feedbacks` / `FROM device_version`，且确实读取 `health_cache` 并返回 200；
>   ② cron 后 `health_cache` 写入且 `/healthz` 读到缓存，直接插入大数据后不跑 cron 时 `/healthz`
>   数值不变，下一次 cron 后 `store_mb` 与反馈计数更新；
>   ③ 分别向 `events.user_id`、`users.avatar_data`（150KB）、`gate`、`auth_tokens`、
>   `verification_codes`、`auth_rate_limits` 写入大值，cron 后 `store_mb` 逐项上升；
>   ④ 缺失新表时 cron 不崩溃且 `store_mb_source="estimated"`；
>   ⑤ 缓存缺失/过期/坏 JSON/`health_cache` 表缺失时 `/healthz` 200 且字段类型不变、`health_cache_stale=true`；
>   ⑥ PRAGMA 失败时两次 cron 只探测一次、只告警一次。旧代码上 SQL 断言、缓存不变/更新、
>   `users`/`user_id` 估算覆盖、PRAGMA 单次告警等用例均会失败（已人工负控）。
> - 未部署、不改生产数据/配置；`/healthz` 既有字段语义与类型不变，仅统计值改为 cron 缓存口径
>   （部署后需等首次 cron 或有缓存后才有非降级观测值；如需立即有值可手动触发一次 cron）。
>
> **v1.26 变更（2026-12-27，验证码邮件发信地址可配置 + reply_to）**：
> 按送达性建议调整验证码邮件的发信通道：**代码只提供可配置能力，缺省保持现状，未部署、未改 DNS、未动凭据**。
> - 新增 `[vars] MAIL_FROM`（可选）：`auth.ts` 构造 `ResendEmailSender` 时传入；不配 = 缺省
>   `机器人程序检查&转换工具 <noreply@misakanet.org>`（线上现状，逐字不变）。
> - 新增 `[vars] MAIL_REPLY_TO`（可选）：配置后 Resend 请求体带 `reply_to`；未配置**不传该字段**（不传空串）。
> - 正文：只有回信真能到人时（配了 `MAIL_REPLY_TO`，**或** `MAIL_FROM` 本地部分不含 no-reply）
>   才写「如非本人操作，请忽略此邮件；如有疑问或需举报滥用，可直接回复本邮件。」（text 与 html 同一句）；
>   缺省（no-reply + 无 reply_to）时正文保持原文，不承诺一个收不到回信的通道。
> - 目标形态（**最终地址由 owner 定**）：发信子域建议 `mail.misakanet.org`；From 本地部分**不得含 no-reply**、
>   须可收信，如 `机器人程序检查&转换工具 <login@mail.misakanet.org>`；`MAIL_REPLY_TO` 可设 `support@misakanet.org`。
> - ⚠️ **上线顺序（硬约束）**：先在 Resend 验证发信子域并配好该子域的 SPF/DKIM/DMARC → 再设 `MAIL_FROM` → 再部署。
>   from 指向未验证域名时 Resend 会拒发，**生产验证码邮件全量失败**。因此缺省值不得改成子域地址。
> - owner 待办：见 `telemetry-receiver/README.md`「还没做完的」与 `telemetry-receiver/wrangler.toml.example` 的 `[vars]` 注释。

> **v1.25 变更（2026-12-27，C7 反馈独立日闸门原子占额 + 失败补偿）**：
> 旧实现「先两次 SELECT 读 `gate` 计数 → 检查 `req_count >= gateLimit` → 读体/校验/入库 → 写入后才 `bumpFeedbackGate`」
> 是非原子的读后写：并发请求都读到未触顶计数，可一起穿透 `FEEDBACK_GATE_PER_DAY`。
> 旧代码复现：`FEEDBACK_GATE_PER_DAY="2"` 时 5 个并发合法 `POST /api/feedback` 全部 `201`、入库 5 条
> （应为 2 个 201 + 3 个 429）；25 并发在 gate=7 下全部 201 入库 25 条。
> - **修复（`telemetry-receiver/src/feedback.ts`）**：把日闸门「检查并占用」合并为**单条原子条件写**，
>   在读取请求体/写入反馈之前用小 `meta.changes === 1` 判定是否占额成功：
>   `INSERT INTO gate (day, req_count, evt_count, dropped, paused) VALUES (?1,1,0,0,0)
>    ON CONFLICT(day) DO UPDATE SET req_count = gate.req_count + 1 WHERE gate.req_count < ?2`
>   （`day = "feedback:<UTC 日>"`，与其他闸门行互不挤占；行存在且已满时 `WHERE` 为假、不更新 → 返回
>   **429 `scope:"daily-gate"` + `Retry-After`**；新的一天自然落到新的 `feedback:<day>` 行自动重置）。
>   `gate.paused=1` 仍先判 → **503 `gate_paused`** 且不占额；paused 检查与占额仍是两步（paused 属
>   既有存储闸门语义，不在本题范围改）。
> - **失败补偿（D1 无交互式事务的取舍）**：占额之后任一失败路径（请求体超 4MB/非法 JSON/字段校验 400、
>   单设备/无设备内存限流 429、Bearer 解析或主表 `INSERT INTO feedbacks` 抛错）都执行
>   `UPDATE gate SET req_count = CASE WHEN req_count > 0 THEN req_count - 1 ELSE 0 END WHERE day = ?1`
>   补偿释放，不残留多占额；已受理成功（201 新建 / 200 幂等重提）保留占额、不再在写入后二次 bump。
>   采用「先原子占额 + 显式补偿」而非把 gate 与 feedback 放同一 `batch`：日闸门须在**读体之前**就能
>   拦截洪峰（与既有顺序一致），且截图可能写 R2，不在 D1 batch 内；极端进程中断最多让本次占额残留到
>   当日 UTC 结束（有界、绝不超限、不影响次日），补偿步骤自身失败只记日志、不掩盖原始错误。
> - **口径不变**：`gate.req_count` 继续表示「已受理的反馈请求数」，幂等重提（`feedback_id` 冲突返回 200）
>   仍计一次受理请求（与原实现一致，已在测试中明确断言）；正常串行 201/200、闸门满 429、`Retry-After`
>   到次日 UTC 00:00、跨 UTC 日重置、`paused`/总开关/校验/限流优先级、既有字段语义与 `/healthz`
>   `feedback_gate_*` 观测口径均不变；无需新表/新迁移。
> - **测试（正 + 负，防假绿）**：新增 `telemetry-receiver/test/feedback-concurrency.test.ts`（已纳入
>   `npm test`），用 `node:sqlite` 真实 D1 适配器 `interleave` 模式 + `Promise.all` 制造 await 交错，
>   断言 HTTP 状态与 DB 最终状态：① gate=2 时 5 并发恰 2×201 + 3×429（429 均为 `daily-gate` 且带
>   `Retry-After`），`feedbacks` 恰 2 条且正是 201 的两条，gate 计数=2，再来一条仍 429；② gate=7 时
>   25 并发恰 7×201 + 18×429、DB 7 条、计数不超限；③ 顺序 201 → 幂等重提 200（仍计一次受理）→ 第 3 条
>   429 回归，DB 1 条且截图仍 1 张；④ 跨 UTC 日重置：昨日 `feedback:<day>` 已满不阻塞今日，今日独立
>   计 2 后第 3 条 429，昨日行保持原值；⑤ 失败补偿：非法 JSON/校验 400、设备限流 429 后 gate 计数
>   归零/不残留，其他设备仍可用满名额；⑥ 模拟主表 `INSERT` 抛错 → 503、反馈 0 条、占额归零，重试
>   成功 201 且计 1，超限后再发 429。旧代码在新用例上 5 并发得到 `201,201,201,201,201`（5 条入库）、
>   25 并发得到 25×201，均红；修复后 `npm run check` 与 `npm test` 全部通过。
> - 未部署、不改生产数据/配置，不改 OTP/R2/rollup/迁移/CSV 与其它链路。

> **v1.24 变更（2026-12-27，C8 畸形截图元素不再 503 + C9 CSV 导出公式注入中和）**：
> - **C8 畸形截图元素只跳图不丢正文**：`telemetry-receiver/src/feedback.ts` 的 `validateFeedback`
>   在逐张校验截图前先判定元素是否为**非 null、非数组的对象**；`screenshots:[null]`、`[1]`、`["str"]`、`[[]]`、
>   `[{}]` 或字段类型非法（如 `name:123` / `content_type:[]` / `data_base64:{}`）时，只跳过那一张、
>   把原因写入 `feedbacks.screenshot_note`，反馈正文 `title`/`description` 等 100% 照常入库，
>   `POST /api/feedback` 返回 `201`（不再抛 TypeError → 503 `server_error`）。
>   坏图与好图混合时只保存合法截图且仍可通过截图端点按字节读取；单张 750KB、3 张、类型白名单、
>   4MB 整包上限与正常截图保存行为不变。
> - **C9 CSV 导出公式注入中和**：`csvCell` 在 CSV 双引号转义前做中和——单元格以 `=` / `+` / `-` / `@`
>   开头（含前导空白/制表/换行/回车后再跟这些前缀），或直接以 `\t` / `\r` / `\n` 开头时，
>   在最前面前置单引号 `'`，让 Excel/WPS 按纯文本处理，不再把 `=cmd|' /C calc'!A0` 之类当公式执行。
>   标题/描述/提交人姓名/邮箱/联系人/应用版本/系统/页面/最近报错/管理员备注/设备 ID 与 `feedback_id`
>   等**全部导出列**统一走 `csvCell`；普通文本、数字、引号、逗号、换行内容可原样还原，
>   UTF-8 BOM 与 CRLF 行尾不变，导出列结构与看板展示不变。
> - **测试（正 + 负，防假绿）**：扩展 `telemetry-receiver/test/feedback.test.ts`（已纳入 `npm test`）。
>   旧代码复现失败：`screenshots:[null]` 返回 `503` 且正文未入库；危险字段导出为裸
>   `=cmd|' /C calc'!A0` 等。修复后断言：各类畸形截图元素均 `201` 且查 DB `feedbacks.title/description`
>   与 `screenshot_cnt=0`、`screenshot_note` 有跳过记录、截图表 0 行；坏图+好图混合时 DB 仅 1 张且
>   截图端点字节等于原 PNG；CSV 解析断言危险列均以 `'` 中和且去前缀可还原，前导空白/换行/tab/
>   全角空格后的公式前缀也被中和，普通前导空格文本与正常中文/引号/逗号/换行/数字保持原样，
>   BOM/CRLF 仍在。`npm run check` 与 `npm test` 全绿。
> - 未部署、不改生产数据、不改导出列/状态口径/截图限制与其它链路。

> **v1.23 变更（2026-12-27，cron rollup 窗口内覆盖重建：修复 `by_device_max` 升级后旧版本桶幽灵行）**：
> 旧实现把 rollup 结果逐条 `INSERT ... ON CONFLICT DO UPDATE`，只更新**本次仍产出的** `(day,metric,dim)`，
> 从不删除窗口内已不再产出的维度键。设备从 6.1.0 升级到 6.2.0 后重跑 cron，同一天 `version` 维度会同时
> 残留 `6.1.0=1` 与 `6.2.0=1`（历史版本分布虚高、与 `by_device_max` 口径及实时查询长期不一致）；
> 身份维度（`user_name`/`user_email` 改名、事件删除/清洗）等场景同样会留下无法消失的幽灵行。
> - **修复（`telemetry-receiver/src/index.ts` `rollupAndCleanup`）**：把 rollup 写入改为**窗口内按 metric/day
>   覆盖重建**——在同一个 D1 `batch`（事务）里先用一条 `DELETE` 删除重算窗口内本次会重算的 metric 旧行
>   （固定指标 `dau / new_users / events / err / user_login / user_name / user_email / stale / below_max / version`
>   + `feature_%`），再执行各聚合 SQL 写入新结果（保留 `ON CONFLICT DO UPDATE` 兜底）。
>   窗口边界与 rollup 聚合口径一致：`day >= date('now','-8 days')`；**窗口外历史 rollup 原样保留、不删除**。
>   删除与插入同事务：失败回滚保留旧快照，成功与连续重跑均幂等（同一输入行集合完全一致）。
>   版本聚合仍按 `raw` / `by_device_max` 两种口径生成（`raw` 仍按事件自带 `app_version` 分桶），
>   其它 metric 的去重/分组口径、清理顺序（rollup 先于 events/first_seen/身份维度清理）、live 今日查询与
>   保留期清理语义均不变；未移除任何已有维度键与 API 行为。
> - **测试（正 + 负，防假绿）**：新增 `test/rollup-rebuild.test.ts`，用 `node:sqlite` 真实 D1 调用两次
>   `worker.scheduled` 并断言 `daily_rollup` 最终行集合（不只看 SQL 文本）：
>   ① 旧码复现：设备 6.1.0 昨天有事件 → 首次 cron 只 `6.1.0=1`；`device_version` 改 6.2.0 再跑 cron，
>   旧实现同时留下 `6.1.0=1` 与 `6.2.0=1`（旧红），修复后仅 `6.2.0=1` 且 SUM=1；
>   ② 正向：连续重跑结果完全一致（幂等），升级 + `user_name` 变更后旧版本/旧姓名维度消失、
>   `dau/events/feature_*/user_email` 不回归，更新后再次重跑仍幂等；
>   ③ 反向：30 天前窗口外旧日期 rollup 行原样保留不被删；`raw` 口径仍按事件 `app_version` 分桶且不采用
>   `device_version` 最大值。已纳入 `npm test`；`npm run check` + `npm test` 全绿。
> - 未部署、不改生产数据、不改变 live 今日查询口径与其它链路。

> **v1.22 变更（2026-12-27，`/api/send` 副作用顺序修复：非法 tag / 429 / 204 / paused 不再写 `device_version`）**：
> 旧实现把 `resolveStaleExe`（每次主键点查 `device_version`，首见/升级时 INSERT/UPDATE）放在 tag 校验、
> 单设备限流、日闸门/`overBudget`/`paused` 判断之前，导致非法 tag 返回 400 或闸门返回 204 时仍写
> `device_version`（坏报文与超预算流量产生持久化副作用，削弱 204 降级「账单不增长」前提）。
> - **新顺序（`telemetry-receiver/src/index.ts` `handleSend`）**：
>   鉴权 → per-isolate 速率 → 读体/解析 → 全部无副作用校验（website/hostname/name/id/身份/`user_id`/
>   tag 与 tag 枚举/时间戳/幂等键）→ 单设备内存限流 → 读 `gate` 判 `overBudget`/`paused`
>   → **确认通过闸门后**才执行 `resolveStaleExe` 读写 `device_version` → 与事件/`first_seen`/闸门计数
>   同一 batch 落库。
> - **不变量**：非法 tag（`400 bad_tag` / `bad_tag_value`）零 D1 写；单设备限流 `429` 不写 `device_version`
>   也不更新已有设备 `max_version`；日闸门满/`paused=1` 返回 `204` 不写 `device_version` / `events`
>   （仅按既有设计节流累加 `gate.dropped`，不改计数口径）；合法事件首见/升级/降级仍正确
>   INSERT/UPDATE `device_version`，`version_below_max` 语义与事件幂等键、闸门计数口径不变。
> - **测试（正 + 负，防假绿）**：新增 `test/send-side-effects.test.ts`（`node:sqlite` 真实 D1 断言 DB 状态，
>   不只断言状态码；旧实现下 9/10 用例红，修复后全绿）：非法 tag/非法枚举 tag 400 后 `device_version`
>   与 `events` 均 0 行；日闸门满 204、`paused=1` 204 后 0 行且不更新已有 `max_version`；
>   单设备 429 不更新已有设备 `max_version`、新设备经 204 后再 429 仍 0 行；合法首见/升级/降级
>   的 `device_version.max_version` 与 `version_below_max` 正确；并发非法 tag/overBudget 风暴各 20 路
>   全部 400/204 且零 `device_version` 行。已纳入 `npm test`。
> - 未部署、不改生产数据、不改变事件幂等键/闸门计数口径与其它链路。

> **v1.21 变更（2026-12-27，旧库迁移链修复：`feedbacks.user_id`、幂等补列、文档顺序与集成测试）**：
> - **旧库固定升级顺序**（README 与本文统一）：
>   `migrations/2026-12-25-add-auth-tables.sql` → `migrations/2026-12-25-add-user-identity.sql` →
>   `migrations/2026-12-25-add-feedback.sql` → `migrations/2026-12-25-add-user-id-columns.sql` →
>   `migrations/2026-12-29-add-health-cache.sql`。
>   全部迁移文件均被引用；示例命令统一用绑定名 `--db DB` / `wrangler d1 execute DB`
>   （禁止写库名 `telemetry-db`，否则 `--config` 被忽略、可能误打生产库）；测试环境显式
>   `--config wrangler.test.toml`，生产环境 `--config wrangler.local.toml`。
> - **schema/迁移一致**：`migrations/2026-12-25-add-feedback.sql` 的 `feedbacks` 补上
>   `user_id TEXT NOT NULL DEFAULT ''`（与 `schema.sql`、`src/feedback.ts` 的 INSERT 一致）；
>   旧库此前已跑过旧版 add-feedback 时，由第 4 条 `migrations/2026-12-25-add-user-id-columns.sql` 幂等补列；
>   第 5 条 `migrations/2026-12-29-add-health-cache.sql` 建 `/healthz` 缓存表（幂等 `CREATE TABLE IF NOT EXISTS`）。
> - **幂等补列**：新增迁移助手 `telemetry-receiver/scripts/d1-migrate.mjs`。SQLite 的
>   `ALTER TABLE ADD COLUMN` 不支持 `IF NOT EXISTS`；助手按固定顺序应用迁移，并在每条 ALTER 前对
>   对应表查 `pragma_table_info`：列已存在则跳过（不报错、不阻断另一张表，`events` / `feedbacks` 互不影响）。
> - **迁移链集成测试（正 + 负，防假绿）**：新增 `test/migration-chain.test.ts`：从旧 schema
>   （无 feedback/user_id/auth 表）起始按固定顺序执行全部迁移后用真实 Worker 验证
>   `POST /api/feedback` 带合法 Bearer 入库 `user_id`（含截图）、`GET /api/feedbacks` 200、
>   `/api/auth/otp/send` 配置缺失 500 与成功路径 200 且写入 auth 表；旧库已存在缺 `user_id` 的
>   `feedbacks` 表也能补列并保留旧数据；重复执行全部迁移不报错；新库仅 `schema.sql` 不迁移仍正常；
>   漏跑任一迁移时迁移助手/Worker 报出清晰失败（缺 auth 表、`user_name`、`feedbacks`、`user_id`）；
>   同时断言 README/本文的迁移文件顺序、绑定名 `DB`、测试配置且不再出现用库名 `telemetry-db` 执行迁移；
>   `test/feedback-migration.test.mjs` 列断言补 `user_id`，`test/auth-migration.test.mjs` 覆盖
>   逐表跳过/不阻断/重复幂等。均纳入 `npm test`。
> - 未执行生产 D1 迁移/部署、不改生产数据、不改 auth/feedback 业务行为。

> **v1.20 变更（2026-12-27，反馈 user_id 只认 Bearer + R2 截图原始字节/安全清理）**：
> - **C3 反馈归属**：`POST /api/feedback` 的 `user_id` **只取有效 Bearer 解析出的 verified user_id**；
>   请求体里的 `user_id` 属客户端自报，一律不再信任。匿名/无效/吊销/过期/封禁 token 时忽略 body `user_id`
>   （入库为空串 `''`）；有效 Bearer 且 body 带不同 `user_id` 时以 token 用户为准（不报 400）。
>   匿名反馈免 key 主流程与正文 100% 保留不变（仍 201）。
> - **C4 R2 截图写入/读取**：绑定 `FEEDBACK_BUCKET` 时，写入前先把 base64 解码为**原始二进制字节**
>   （`Uint8Array`）再 `put`，保留 `httpMetadata.contentType`；D1 元数据 `data_base64` 为空串。
>   读取 `R2 get` 直接返回原始字节（不再把 base64 文本当图片返回）。
>   对 v1.20 前误存成 base64 ASCII 的历史对象提供**可判别兼容**：仅当对象字节不符合任何允许图片
>   （png/jpeg/webp）魔数、整段为合法 base64 文本、且解码结果带允许图片魔数时才解码；
>   其余无法判别的历史坏对象原样返回（兼容边界，不做生产数据迁移）。
> - **C4 清理语义**：真删路径先删 R2 对象；**任一 R2 delete 失败（或对象清单查询失败、有 R2 元数据但未绑定 bucket）
>   时整体跳过本次 D1 删除**，保留 `feedbacks` / `feedback_screenshots` 元数据待下次 cron 重试
>   （R2 delete 对已删对象幂等），不再静默删 D1 留下孤儿对象。清理结果新增可观测字段
>   `r2_failed`、`d1_cleanup_skipped`，cron 日志一并打印。
> - **dry-run 统计**：`r2_objects` 真实统计待删 R2 截图元数据行数（不再恒报 0）。
>   未绑定 R2 且仅有 D1 截图时行为不变。
> - **测试（正 + 负，防假绿）**：新增 `test/feedback-user-id.test.ts`（匿名 body 带 user_id 入库为空、
>   有效 Bearer 自动关联、token 与 body 不同以 token 为准、无效/吊销/过期/封禁 token 不关联且仍 201，
>   全部断言 DB `user_id`）；新增 `test/feedback-r2.test.ts`（内存 R2 mock 注入 `FEEDBACK_BUCKET`：
>   1×1 PNG base64 → R2 对象字节等于 `Buffer.from(base64,'base64')` 且非 ASCII、GET 逐字节一致 +
>   content-type、大图/3 张多图、缺对象 404、历史 base64 兼容边界、dry-run 真实 R2 计数、
>   R2 delete 抛错保留 D1 元数据并可观测/重试成功、未绑定 R2 走 D1 不变）。均纳入 `npm test`。
> - 未部署、未做生产数据清理/迁移；不改变反馈免 key 主流程、正文校验与既有测试。

> **v1.19 变更（2026-12-27，OTP 验证码/发码限流并发竞态修复：原子条件写 + 补偿）**：
> 修复 `telemetry-receiver/src/auth.ts` 中「先读计数/旧 attempts 快照 → 再写」的并发竞态；
> 旧实现下 8 个并发错码只把 `attempts` 写成 1，5 个并发同邮箱 `otp/send` 全部 200 并发出 5 封邮件。
> - **限流桶原子化**：`auth_rate_limits` 检查并占用合并为单条
>   `INSERT ... ON CONFLICT(bucket_key) DO UPDATE ... WHERE window_start <> excluded.window_start OR count < ?limit`，
>   以 `meta.changes === 1` 判定是否占额成功；跨小时/跨日窗口在同一语句内重置为 1。
> - **发码先预留后发信**：先用单条 `INSERT ... SELECT ... WHERE NOT EXISTS (... created_at > now-60)`
>   原子插入 `consumed=1` 的冷却占位行（并发只有 1 个能插入），再按顺序原子条件占用
>   同邮箱日限 5 / 单 IP 小时限 10 / 全局日限 90；任一配额失败或邮件发送失败时，删除占位行并
>   按原窗口补偿递减已占桶（`UPDATE ... SET count=count-1 WHERE bucket_key=? AND window_start=?`），
>   发信成功后把占位行 `consumed` 置 0 激活。
> - **校验尝试原子累加**：错误码用单条
>   `UPDATE ... SET attempts = attempts + 1, consumed = CASE WHEN attempts + 1 >= 5 THEN 1 ELSE consumed END
>    WHERE id=? AND consumed=0 AND attempts<5`，不再用旧快照覆盖 `attempts`；第 5 次错误同步作废，
>   之后即使输入正确码也被拒为 `TOO_MANY_ATTEMPTS`；正确码消费也要求 `consumed=0 AND attempts<5`。
>   单 IP 小时 30 次校验桶同样改为原子条件占用。
> - **D1 无交互事务的取舍**：单条 SQL 原子保证并发下各桶绝不超额；跨桶预留与发信失败依赖显式补偿，
>   极端进程中断可能让某个请求已占的配额/冷却占位行残留到窗口结束（有界，且占位行 `consumed=1` 不可校验），
>   但不会造成超限或可用验证码泄漏。
> - **测试（正 + 负，防假绿）**：新增 `test/auth-concurrency.test.ts`，使用 `node:sqlite` 真实 D1 适配器
>   并以 `Promise.all` + 每语句 `setImmediate` 交错制造并发：8 并发错码（最终 `attempts=5/consumed=1`、
>   正确码也拒绝）、5 并发同邮箱发码（仅 1 个 200）、95 并发跨 IP 全局 90 上限（恰好 90 成功，失败不泄漏）、
>   并发 IP 小时/校验桶上限、串行成功/发信失败补偿/冷却、跨小时日窗口重置与邮箱日限边界；均已纳入 `npm test`。
> - 未改 OTP 位数/TTL、未放松任何限流阈值、未改生产配置/部署/数据；新增测试在旧实现上 5 项并发用例失败，
>   修复后 `npm test` 61/61 通过。

> **v1.18 变更（2026-12-27，`device_version` 保留期 dry-run + 纳入 `store_mb` 估算）**：
> `device_version` 默认**永不自动清理**，cron 新增 **dry-run 只计数**：
> - 候选口径：`updated_at` 早于 `RETENTION_DAYS` 截止时间，**且该设备在截止时间之后没有任何事件**。
>   加后者是为了避免删掉仍活跃（只是未升级、`updated_at` 很旧）设备的行而破坏 `by_device_max`
>   的 `events JOIN device_version` 版本归并语义；设备日后回来时 `resolveStaleExe` 会自动重建行。
> - cron 写日志 `[device-version-cleanup] dry-run（未删除）：candidates=… deleted=0 oldest_updated_at=…`，
>   默认不执行任何 `DELETE`。真删路径需 owner 显式配置 `DEVICE_VERSION_RETENTION_DELETE=1`
>   （默认关闭/"0"，且使用与 dry-run 完全一致的保守候选口径）。
> - `/healthz` 新增只读字段（既有字段不变）：`device_version_retention_days`、
>   `device_version_cleanup_candidates`、`device_version_oldest_updated_at`、
>   `device_version_cleanup_delete_enabled`。
> - `store_mb` 的 `estimated` 估算纳入 `device_version`（`LENGTH(device_id)+LENGTH(max_version)`），
>   与其它表的内容长度估算口径一致。
> - 新增 `test/device-version.test.ts` 正反用例：新/旧/边界/近期活跃保护计数、默认 cron 后行数不减少、
>   显式开关只删安全候选、healthz 新字段与 `store_mb` 包含该表、既有清理与 healthz 字段不回归。
> - 未部署、不改生产数据。

> **v1.17 变更（2026-12-27，`?token=` 成功路径弃用提示与凭据卫生）**：
> 看板口令仍优先 `Authorization: Bearer` 头，兼容 `?token=`；鉴权逻辑、Bearer 路径、
> 401/错误码与响应体一律不变。
> - 仅 **query 鉴权成功** 的响应（`GET /dashboard?token=` 与走 `withDashboardAuth` 的管理 API）
>   统一附加响应头 `Warning: 299 - "Query-string dashboard token is deprecated; use Authorization: Bearer header"`
>   与 `Deprecation: true`，正文与状态码照常。401 等错误路径不加弃用头。
> - 成功路径按 isolate **60s 时间窗口限频** 打 `console.warn` 提示改用 Bearer 头（窗口内合并计数，
>   不逐请求刷屏）；**日志与响应头/正文均不回显、不记录口令值**。
> - 新增 `test/query-token-deprecation.test.ts` 正反用例：Bearer 成功无弃用头、query 成功带弃用头且响应正常、
>   告警限频、日志/响应不含口令明文、401/错误路径行为不变。未部署、不改生产数据。

> **v1.16 变更（2026-12-27，看板反馈数口径纠正：优先 user_id + 单一 UKEY 聚合）**：
> 看板身份聚合键 `UKEY` 改为优先稳定 `user_id`（`u:` 前缀），缺失时依次退到小写邮箱（`e:`）/姓名（`n:`）；
> 身份范围同时纳入 `user_id` 非空的事件。
> 「反馈数」改为 `feedbacks` 按同一 `UKEY` **一次 `GROUP BY`** 聚合后按键取值，删除原「邮箱 map + 姓名 map 相加」。
> 修正：① 同一用户同时有姓名+邮箱时被计 2 次；② 同名不同邮箱/不同 `user_id` 互相串计数。
> 无 `user_id` 的旧行仍按邮箱/姓名兜底关联；三项身份皆空的匿名反馈不计入任何用户。
> ⚠️ 看板反馈计数会较旧值**变小**（旧值虚高），属口径纠正，非数据丢失。未部署、不改生产数据。

> **v1.15 变更（2026-12-27，反馈通道闸门/健康度/CI/保留期清理）**：
> `POST /api/feedback` 在原有鉴权与限流之上补齐**独立日闸门 + `paused` 检查**：
> - 鉴权不变：普通用户不带 `X-Ingest-Key` 放行；带**错** key → `401`；带 key 但服务端未配 `INGEST_KEY` → `500`。
>   新增总开关 `FEEDBACK_ENABLED`（默认开；`0`/`false`/`off` → `503 feedback_disabled`）。
> - 写库前读 D1 `gate`：`gate.paused=1`（存储闸门）→ **`503 gate_paused`**，不写库；
>   反馈独立日闸门复用 `gate` 表独立行 `day = "feedback:YYYY-MM-DD"`（与 `/api/send` 的日计数互不挤占，
>   **不需要新迁移**），超 `FEEDBACK_GATE_PER_DAY`（默认 **100**）→ **`429` `scope:"daily-gate"` + `Retry-After`（到次日 UTC 00:00 秒数）**。
> - 限流：每 isolate `FEEDBACK_RATE_LIMIT_PER_MIN`（30）；每设备 `FEEDBACK_DEVICE_LIMIT_PER_HOUR`（10）；
>   **缺 `device_id` 不再跳过限流**——按 CF 连接 IP 的内存桶（不落 IP 入库），上限
>   `FEEDBACK_NO_DEVICE_LIMIT_PER_HOUR`（默认 5）与设备上限取较小值 → **`429` `scope:"no-device"`**。
> - `/healthz`：`store_mb` 估算纳入 `feedbacks` / `feedback_screenshots`；新增 `feedback_open`、
>   `feedback_gate_count`、`feedback_gate_limit`、`feedback_gate_paused`、`feedback_retention_days`、
>   `feedback_cleanup_delete_enabled`；`feedback_enabled` 反映总开关。
> - cron 保留期清理：`cleanupFeedback` 默认保留 **90 天**（`FEEDBACK_RETENTION_DAYS`），清理超期
>   `feedbacks` + `feedback_screenshots`（有 R2 时尽力先删对象）；**默认仅 dry-run 计数不删**，
>   owner 确认阈值与影响后置 `FEEDBACK_RETENTION_DELETE=1` 才真删（`/healthz` 如实暴露开关状态）。
> - CI：新增 `.github/workflows/telemetry-ci.yml`（PR/push 在 `telemetry-receiver/` 跑
>   `npm ci --include=dev` → `npm run check` → `npm test`），不改 `release.yml`。

> **v1.14 变更（2026-12-25，应用内反馈直收 + 看板用户明细）**：
> 新增 `POST /api/feedback` —— **免用户 API Key** 的应用内反馈通道：普通用户不带任何 token 即可提交
> （带对 `X-Ingest-Key` 同样放行，带**错** key 返 401 便于发现配置错误）；字段校验失败返
> `400 {"ok":false,"error":…}`，成功返 `201`（新建）/ `200`（同 `feedback_id` 幂等重提）
> `{"ok":true,"feedback_id":…,"created_at":…,"status":"created","screenshot_count":N}`。
> 截图最多 3 张、单张 base64 ≤ 750KB、总请求 ≤ 4MB；**单张超限只跳那一张图并记进
> `screenshot_note`，反馈正文 100% 保留，绝不整条 500**。新表 `feedbacks` / `feedback_screenshots`
> （迁移 `migrations/2026-12-25-add-feedback.sql`，**幂等**）。
> 看板升级为三页签：概览 / **用户身份与使用明细**（已登录用户一览 + 最近事件明细带「用户（姓名 / 邮箱）」列）/
> **用户反馈**（统计卡、列表、详情、状态一键切换、管理员备注、一键复制 Issue Markdown、CSV 导出）。
> 新增管理 API（看板口令）：`GET /api/feedbacks`、`PATCH /api/feedbacks/:id`、
> `GET /api/feedbacks/:id/screenshots/:sid`、`GET /api/export/feedbacks`（UTF-8 BOM）。
> ⚠️ **口令绝不进图片 URL**：看板前端把口令存 sessionStorage，fetch 带 `Authorization: Bearer`，
> 截图走 fetch→blob→objectURL；`?token=` 只在首屏播种一次随即被 replaceState 抹掉。
> `/healthz` 新增 `feedback_enabled` / `feedback_today` / `feedback_total`（既有字段不变）。

> **v1.13 变更（2026-12-25，登录身份接收端支持）**：新增 `user_login` 事件，使用事件白名单为 13 项；
> 已登录客户端在 `payload.data` 携带明文 `user_name` / `user_email`，未登录省略。Worker 独立校验类型、
> 控制字符与 24/64 Unicode 字符上限，`user_login` 必须至少带姓名或邮箱，非法身份返回 `400 bad_user_identity`。
> 身份写入 `events` 同名列；看板新增 `user_login`、`user_name`、`user_email` 指标。
> 现有 D1 必须先执行 `migrations/2026-12-25-add-user-identity.sql`，再部署 Worker，最后发布新客户端。
> 明文身份随 events 保留 90 天，`daily_rollup` 的身份维度聚合行也按同周期由 cron 清理。

> v1.2 · 2026-10-29 · 配套计划书：`docs/telemetry-launch-plan.md`
> **本文件自包含**：实施所需的一切接口/规格/命令/判据都在这里，不依赖任何对话背景。
> 已拍板口径：**默认开 + 界面可关 + 明示**（选项见计划书 §6）。
>
> **v1.1 变更（2026-10-28）**：**工作项 A（Worker 接收端）已完成并上线**，
> 代码在本仓 `telemetry-receiver/`，端点 `https://telemetry.misakanet.org/api/send`。
> 本文件的 §3 已标注"被实现取代"，**实施时以 `telemetry-receiver/` 实际代码为准**。
>
> **v1.12 变更（2026-11-19）**：**生产 Worker = `498cb9e6`**（看板页脚加 version 维度口径标注；
> 代码其余部分与 `9d8a6b0b` 相同）；**测试 Worker = `9eb04d70`**（同代码）；测试库 schema 已补齐
> （`device_version` 表）。**回归基线刷新**（issue #1）：17 用例矩阵按现行契约在生产重跑 **22/22 PASS**；
> 两条限流路径经**本地单 isolate** 验证通过（速率第 124 个、单设备第 61 个起 429）。
> ⚠️ **看板 version 维度是「移动靶」**：`by_device_max` 下窗口内 8 天的历史版本桶**每天被回溯改写**，
> 同一历史日的 version 数值今天与明天可能不同；`dau / new_users / events / feature_* / err` 不受影响。
> ⇒ **周报/趋势只引用后者**，version 只报当日快照。
>
> **v1.11 变更（2026-11-13）**：**§7 判据 17 的归并口径已激活**（`VERSION_DIMENSION_MODE=by_device_max`，Worker `9d8a6b0b`）——
> #6 的 B 组机制结论已确认（混血构建：新 Rust + 旧前端 dist），#9 随之收口。
> `/healthz` 新增 `version_dimension_mode` 字段（运行时直接可见当前口径）。
> ⚠️ 该口径的含义是「该设备当前在用的版本」→ 设备升级会回溯改写 8 天窗口内的历史归属；
> 回滚 = 改回 `raw` + 一次 deploy。
>
> **v1.10 变更（2026-11-12）**：**修正判据 16 的语义错误** —— 服务端推断不再写进 `stale_exe`，
> 改写独立的 **`version_below_max`** 列（见判据 16 与计划书 v3.12）。
> **v1.9 变更（2026-11-11）**：新增 **§7 判据 17（版本维度归并，待激活）**：
> 服务端已实现 `VERSION_DIMENSION_MODE`（默认 `raw` = 现状口径，**未切换**）；
> `by_device_max` = 每台设备归到其最新版本。**等 #6 的 B 组结论拍板后再启用**。
>
> **v1.8 变更（2026-11-11）**：新增**服务端 stale 推断**（§7 判据 16）：
> 服务端维护 `device_version`（每设备见过的最高版本），**同设备下版本更低的事件自动标 `stale_exe=1`**
> —— 覆盖「≤6.25.1 旧副本压根没有标记逻辑」「旧副本抹掉依据」这两类客户端侧管不了的情况。
> 客户端**显式**给了 `stale_exe` 时以客户端为准。**看板口径不变**（归并等 #6 的 B 组结论）。
>
> **v1.7 变更（2026-11-09）**：新增**测试环境配置**（§2.3）：独立 endpoint（workers.dev）、
> 独立 `website_id`、独立 `INGEST_KEY`、独立 D1 库；配合**测试流量「双标记」**
> —— 测试 `device_id` 首段全零（`00000000-…`），服务端统计口径已按「非 `0000%`」**天然排除**，
> 测试流量**不吃生产预算**。完整规定见计划书 §6.1。
>
> **v1.6 变更（2026-11-05）**：服务端已支持契约 **v3.5.1** 的 `data.stale_exe`
> （新增 `events.stale_exe` 列，远端已迁移，实测 `"1"`→1 / 不带→0）。
> **服务端只存不用**（判定权在客户端）；**版本维度的聚合口径暂不改**，
> 等 #6 里「新构建报旧版本号」的样本解释清楚再动。
>
> **v1.5 变更（2026-11-02）**：新增 **单设备限流判据**（§7 判据 15）。
> 服务端已上线 `device_id` 每小时 > **60** 次 → 429 + `Retry-After` + `scope":"per-device"`
> （per-isolate 内存计数，不写 D1）。阈值由原定 20 上调到 60 —— 实测真实用户单设备
> 单小时峰值 **17**（批量功能事件成批产生），20 会误伤正常批量操作。
> 客户端侧无需改动：429 已在既有分类里（`rate_limited`），读 `Retry-After` 退避即可。
>
> **v1.4 变更（2026-11-02）**：**`website_id` 对齐真实客户端** + 记下两个待客户端修的契约缺口。
> 客户端 6.23.1 随安装器分发的 `telemetry.bootstrap.json` 里是 `website_id = "robot-backup-checker"`，
> 而本文件与已部署服务端原为 `robot-checker` → 服务端 `bad_website` → **400 → 客户端按毒报文丢弃**
> → **队列排空但一个数都没进**（静默丢数）。客户端已发布不能改 → **服务端与本文件统一改为
> `robot-backup-checker`**（已上线，等客户端侧确认）。
> 另：实测 6.23.1 真实报文**不带 `event_id` 也不带 `timestamp`** → 服务端只能按 `id:name:tag:ts`
> 派生幂等键（`ts` 每次重试都变 → **幂等失效**），且客户端事件时刻丢失（判据 5 不成立）。
> 详见计划书 §6 工作项 1c 与 issue #2。
>
> **v1.2 变更（2026-10-29）**：新增 **timeout 语义**（§2.1 专条 + §7 判据 9、10）——
> 实测发现企业网出口 → Cloudflare 存在**间歇性超时**且**请求已落地、响应丢失**，
> 客户端必然遇到「结果未知」态；契约原本只写 2xx/4xx/5px，缺 timeout 语义会致实施方误当 4xx 丢弃。
>
> **v1.3 变更（2026-10-31）**：**上报端鉴权契约回写**——
> 服务端已加共享密钥 `X-Ingest-Key`（commit `349ad55`），本文件补齐 **401 / 413 / 429** 三行响应语义
> （§2.1 专条 + §7 判据 11–13）、§2.1 报文补 `timestamp` / `event_id`、§2.3 配置补 `ingest_key`、
> §0 上线顺序写死为**先发客户端 → 再部署服务端**。客户端侧已按此实现并回执（issue #2）。

---

## 0. 交接范围

| 项 | 归属 |
|---|---|
| 计划与接口（本文件 + 计划书） | ✅ 已完成（本机 agent） |
| **A. Cloudflare Worker 接收端**（代码 + D1 + 看板 + 部署） | ✅ **加鉴权版已部署**（2026-11-02 05:39 UTC，版本 `86efafbe`，代码 `349ad55`）。`INGEST_KEY` 已置 = 客户端 6.23.0 那把（指纹 `eb055b926da7cf7d`）。远端 D1 表结构与 `schema.sql` 完全一致，无需重建。判据 16/17/18 线上实测全绿 |
| **B. 软件端小改**（默认配置 bootstrap + 界面开关 + 隐私声明） | 客户端团队（源码在内网 GitLab）——**2026-10-31 回执**：3 件遥测改动（`X-Ingest-Key` / 401 响亮报错 / 429 退避）**已落地**，随 **6.23.0** 发版（2026-11-02）。⚠️ **2026-11-02 复核：6.23.0 公开产物里既无默认端点常量也无默认 `ingest_key`** → 全新用户无 `telemetry.json` → 按 §2.3「零采集」→ **不会有真实上报**。需补 bootstrap 默认配置或配置下发通道（计划书 §6 工作项 1b） |
| C. 验收（§7 判据全绿） | 实施 agent（接收端侧已过黑盒验收，见 §3） |
| D. 发版 6.23.0（含统计生效） | 客户端团队 —— 6.23.0 已发版（2026-11-02），但**默认配置 bootstrap 未进产物**，真实流量尚未进来（见 B 行） |

**完成定义（DoD）**：A+B+C+D 全部达成，看板能数出「今日新用户/7 日 DAU」，
且 opt-out 后零上报。

---

## 1. 背景速览（30 秒版）

产品 = 机器人程序检查&转换工具（Tauri v1 + React + Rust，Windows 桌面），
面向**全球**用户公开分发（GitHub Releases 公开下载 + 自动更新）。要统计新用户
使用率。**采集端已全部内建于 v6.22.2+**（匿名 UUID、首启/日心跳、12 事件白名单、
离线补发、opt-out），唯缺接收端与默认配置投放——这就是本次要做的全部。

---

## 2. 接口契约（核心交付，逐字段）

### 2.1 上报 HTTP 契约

- **`POST {endpoint}`**（endpoint = 客户端配置里的完整 URL，约定以 `/api/send` 结尾）
- 头：`Content-Type: application/json`；`User-Agent: robot-backup-checker-telemetry`
- 报文（Umami `/api/send` 兼容格式，应用端已实现，**不可更改字段语义**）：

```json
{
  "type": "event",
  "payload": {
    "website":  "<website_id，见 §3 配置>",
    "hostname": "app",
    "language": "zh-CN",
    "screen":   "",
    "title":    "机器人程序检查&转换工具",
    "url":      "app://telemetry",
    "name":     "<事件名，见 §2.2>",
    "id":       "<device_id：匿名 UUID（v1–v8，大小写不敏感）>",
    "timestamp":"<客户端 Unix 秒，幂等/时窗校验用>",
    "event_id": "<幂等键：每次上报唯一，重发同一条用它去重>",
    "data": {
      "version": "<应用版本号，如 6.22.2>",
      "os":      "windows",
      "tag":     "<聚合键，见 §2.2 规则>",
      "user_name": "<已登录姓名，可选，明文，≤24 Unicode 字符；未登录省略>",
      "user_email": "<已登录邮箱，可选，明文，≤64 Unicode 字符；未登录省略>",
      "stale_exe": "<v1.6 新增，可选：'1' = 该事件来自一个更旧的 exe 副本>"
    }
  }
}
```

- **响应语义（应用端重试逻辑依赖，必须遵守）**：
  - `2xx` = 已收妥（应用端从队列移除）
  - `4xx` = 报文非法（应用端**丢弃且不重试**）——校验不过就返 400；身份非法或 `user_login` 缺身份为 `400 bad_user_identity`
  - `5xx` = 服务端故障（应用端**重试并入离线队列**，上限后丢最旧）
  - **超时 / 连接错误 / 空响应 = 结果未知**（应用端**重试并入离线队列**，同 5xx）——
    ⚠️ **绝不可按 4xx 丢弃**，详见下面的「超时语义」专条
  - **401 / 403 = 上报端鉴权失败**（缺/错 `X-Ingest-Key`；403 多来自 zone 级 WAF / Bot 规则）—— 归类 `auth`：
    **不当 5xx 无限重试**，**也不静默丢弃**：打明确错误日志，事件保留在队列（上限内），
    密钥修好后自动补发（详见「鉴权与限流语义」专条）
  - **413 = 报文过大**（> 4096 字节）—— 归类 `validation`（毒报文）：**丢弃且不重试**
  - **429 = 超出单 isolate 速率**（报文本身合法）—— 归类 `rate_limited`：
    ⚠️ **唯一可重试的 4xx**，读 `Retry-After` 头退避后重试（详见「鉴权与限流语义」专条）
- 流量形态：1 台 ≈ 2 请求/天（`app_installed` 一次 + `app_opened` 每日一次）
  + 少量功能事件；单报文 < 1KB。

> #### ⚠️ 超时语义（B 工作项必读，v1.2 新增）
>
> **超时 = 结果未知，不是失败**。服务端可能**已经收到并入库**，只是响应没回来。
>
> **实测证据（2026-10-29）**：企业网出口 → Cloudflare 存在**间歇性超时**，
> 且**与 IPv4/IPv6 无关**（同批 30 次：默认双栈 0 失败、`-4` 3 失败、`-6` 2 失败，均为超时）。
> 决定性证据：客户端只收到 25 个 `200`，而服务端闸门计数 `req_count=47` 且固定 `event_id`
> 的事件确实入库 → **请求已落地、响应丢失**。
>
> **客户端必须这么写**：
> 1. **超时 / 连接错误 / 读到空响应 → 一律按 5xx 处理**：入队、按 `event_id` 重发；
> 2. **绝不可按 4xx 丢弃** —— 4xx 只表示"报文非法"，超时不是报文非法；
> 3. **重发必须靠 `event_id` 幂等兜底**（服务端 `INSERT OR IGNORE` 去重）——
>    没有幂等键就不能重发，超时只能丢；
> 4. **必须设客户端超时上限**（建议 10s）+ 指数退避，避免一次挂起卡住整条上报链；
> 5. 别把超时当成 204 的反面 —— **204 = 服务端主动放弃（已收妥，丢弃不重试）**，
>    **超时 = 不知道（重试）**，两者语义相反。

> #### ⚠️ 鉴权与限流语义（B 工作项必读，v1.3 新增）
>
> 服务端已加**上报端共享密钥**：每次 `POST {endpoint}` 必须带头 `X-Ingest-Key: <值>`。
> 值由部署方通过 CF secret `INGEST_KEY` 下发，**线下渠道**给客户端，随 §2.3 的
> `telemetry.json` 的 `ingest_key` 字段下发（**不内嵌进二进制**）。
>
> | 状态码 | 触发条件 | 应用端行为 |
> |---|---|---|
> | **401** | 缺 `X-Ingest-Key` 头，或值不匹配 | 归类 `auth`：**不当 5xx 无限重试**（会变风暴），**也不静默丢弃**（密钥是外部配置、会变）→ 打明确错误日志，事件**保留在队列**（上限内），密钥修好后自动补发 |
> | **403** | 多来自 zone 级 WAF / Bot 规则拦下 | **同样归 `auth`**：保留事件 + 报警，**不当毒报文丢掉** |
> | **413** | 报文体 > 4096 字节 | 归类 `validation`（毒报文）：**丢弃且不重试** |
> | **429** | 单 isolate 每分钟请求数超限（当前 120） | 归类 `rate_limited`：**唯一可重试的 4xx**。读 `Retry-After`（秒）记退避截止，退避期内整队保留不打，到期自动补发 |
>
> **为什么 401 / 403 不能当普通 4xx 丢**：401 是**配置错误**（密钥没配/配错），
> 403 多来自 zone 级 WAF / Bot 规则——**两者都不是报文非法**。
> 丢掉 = 遥测静默归零；无限重试 = 队列膨胀 + 付费模式下的重试风暴。
> 正解是**保留事件 + 响亮报警**，等人工把密钥修好，队列自然补齐。
>
> **为什么 429 是唯一例外**：报文本身**合法**，只是来得太密。丢弃 = 静默丢数据；
> 当普通 4xx 处理 = 还是静默丢数据。**必须退避后重试**。
>
> **服务端未配 `INGEST_KEY` 时返 500**（fail closed，绝不放行）—— 应用端按 5xx 重试，
> 等服务端配好即可恢复，不会出现"没配就放行"的静默无鉴权窗口。
>
> **上线顺序（纪律，不可颠倒）**：**先发客户端**（带上 `X-Ingest-Key`）→ 确认在用
> → **再部署服务端**（`wrangler secret put INGEST_KEY` + `wrangler deploy`）。
> 反过来做：服务端先上 → 老客户端全部 401 → 按 4xx 丢 → **遥测静默零数据**，
> 且现场看起来像"网络故障"，极难排查。详见 issue #2。

### 2.2 事件字典（白名单，收到之外一律 400）

**生命周期（系统自动发）**：
| name | 含义 | 统计用途 |
|---|---|---|
| `app_installed` | 该 device_id **首次启动**（仅一次） | **新用户数** |
| `app_opened` | 每日首次启动 | **日活 DAU / 留存** |

**使用事件（FEAT-20，13 项白名单）**：
| name | 含义 | tag 约定 |
|---|---|---|
| `feature_single` | 单台检查入口 | — |
| `feature_batch` | 批量检查入口 | — |
| `feature_tp2ls` | TP转LS 入口 | — |
| `feature_compare` | 程序对比入口 | — |
| `feature_feedback` | 提交反馈 | — |
| `user_login` | 保存本机登录信息 | —；必须至少带 `user_name` 或 `user_email` |
| `check_hit` | 检查项命中 | 检查项 ID（如 `MOVE-01`） |
| `err_network` / `err_auth` / `err_validation` / `err_server` | 错误码计数 | — |
| `perf_batch` | 批量性能档位 | `sec` / `min` / `tenmin` |
| `update_result` | 更新结果 | `downloaded` / `installed` |

**tag 规则**：`[A-Za-z0-9_-]{1,32}`（应用端已收敛；服务端同规则复验，越界返 400）。
**device_id**：客户端生成 UUID v4 小写带横线；**服务端只做格式校验**（实现已放宽到 v1–v8、大小写不敏感），**不做任何指纹/追踪**。

### 2.3 客户端配置文件契约

- 路径：`%APPDATA%\robot-backup-checker\telemetry.json`
  （测试口：进程级环境变量 `ROBOT_CHECKER_CONFIG_DIR` 可重定向）
- **两套配置**（v1.7 新增测试环境，与生产**完全隔离**）：

| | 生产 | 测试（验收/压测链专用） |
|---|---|---|
| endpoint | `https://telemetry.misakanet.org/api/send` | `https://rbc-telemetry-test.misakanet.org/api/send`（**推荐**，与生产同款；`rbc-telemetry-test.eric-jia1920.workers.dev` 保留但其部分 IP 在客户端企业网被掐）|
| `website_id` | `robot-backup-checker` | `robot-checker-test` |
| `INGEST_KEY` | 生产那把（实施方线下交付） | **独立的一把**（指纹 `1913d2e868c16af8`），实施方线下交付 |
| `device_id` | 客户端生成 UUID v4 | **首段全零**：`00000000-xxxx-4xxx-xxxx-xxxxxxxxxxxx`（测试流量双标记） |
| 模板 | 客户端 bootstrap 内置 | 公开仓 `telemetry-receiver/telemetry.test.template.json` |

- 内容：

```json
{
  "enabled": true,
  "endpoint": "https://<接收端域名>/api/send",
  "website_id": "robot-backup-checker",
  "usage_enabled": true,
  "ingest_key": "<上报端共享密钥（v1.3 新增），由部署方线下下发；缺失/不匹配 → 每次上报 401>"
}
```

- **语义**：
  - 文件不存在 → **零采集零足迹**（现状行为，已测锁）
  - `enabled: false` → 零采集（总开关 = 界面「使用统计」开关写这个字段）
  - `usage_enabled: false` → 关闭 13 项使用事件与登录身份上报，保留匿名首启/心跳
  - `website_id` 固定用 `robot-backup-checker`（v1.4：与客户端 6.23.1 模板一致；原为 `robot-checker`，不匹配 → 400 静默丢数）
  - `ingest_key` = 上报端共享密钥；客户端**每次 `POST {endpoint}` 都要带
    `X-Ingest-Key: <这个值>` 头**。**不内嵌进二进制**，由部署方线下下发、随配置下发。
    客户端没拿到 key 时**照发**（不静默停采）→ 服务端 401 → 客户端响亮报错
- **本次要新增**：首启无配置时**写入上述默认文件**（端点常量由实施方部署
  接收端后填入；建议代码里单点常量 `TELEMETRY_DEFAULT_ENDPOINT`）。已有配置
  **绝不覆盖**（用户 opt-out 后不能被写回）。

### 2.4 隐私红线（实现与评审的硬约束）

1. `hostname` 恒为 `"app"`——真实主机名/路径绝不进报文；登录姓名/邮箱按方案 B 作为独立明文字段进入 `data`，未登录省略
2. 事件名与 tag 双层白名单；**禁止**把文件名/机器人名/自由文本塞进 name/tag；身份必须走 `user_name/user_email`
3. 服务端**不落 IP 入库**（CF 边缘日志除外，见计划书 §7 保留期）
4. 传输全链 HTTPS；明文 HTTP 的内网抓包风险由用户知情并接受
5. 可关闭（见 §2.3）；`usage_enabled:false` 不报使用事件与身份。明文身份随 events 保留 90 天，身份聚合维度也按同周期清理
6. 发布页/README 明示（见工作项 B-3）

---

## 3. 工作项 A · Cloudflare Worker 接收端

**技术栈**：Cloudflare Workers（TypeScript）+ D1（SQLite）。
⚠️ **账号已升级 Workers Paid（$5/月档）** → "免费额度足够"的说法已作废，
现在无日上限，头号风险是**账单失控**，成本闸门是唯一的刹车。详见计划书 §5.3。

> ⚠️ **以下端点表 / schema / SQL 是 v1 契约草案，已被实现取代（2026-10-28）**。
> 接收端**已实现并上线**，代码在本仓 `telemetry-receiver/`，
> **实施时以那里的实际代码与 `telemetry-receiver/schema.sql` 为准**。
> 与本草案的差异（勿照抄）：
> - 表从 2 张增到 4 张：多 `daily_rollup`（看板唯一读源）与 `gate`（成本闸门状态）
> - `events` 增 `event_id`（幂等键，唯一索引）、`recv_ts`（接收时间）两列
> - **删掉 `idx_events_device` 索引**（每条 INSERT 多 1 行写，写额度直接省 33%）
> - 端点多一个 `GET /healthz`（存活 + 今日闸门用量，监控用）
> - `POST /api/send` 多一个 **204** 语义（闸门触发时主动丢弃，2xx，客户端不重试）
> - `GET /api/export` 属第二阶段，**当前未实现**

**端点**：
| 端点 | 行为 |
|---|---|
| `POST /api/send` | 鉴权（`X-Ingest-Key`）→ 校验（§2.1/2.2）→ INSERT `events` + upsert `first_seen` → 200 `{ok:true}`；闸门触发 → **204**；非法 400；鉴权失败 **401**；报文过大 **413**；限流 **429**（唯一可重试 4xx）；D1 失败 503 |
| `GET /dashboard?token=<口令>` | 单页看板：DAU / 新用户 / 功能事件 / 版本 / `user_login` 登录数 / 按姓名与邮箱的去重设备数 |
| `GET /healthz` | 存活 + 今日闸门用量（req/evt/dropped/paused/over_budget） |
| `GET /api/export?from=&to=&token=<口令>` | CSV 导出（远期接飞书用，**第二阶段，当前未实现**） |

**D1 schema**（v1 草案，以 `telemetry-receiver/schema.sql` 为准）：
```sql
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id TEXT NOT NULL,
  name TEXT NOT NULL,
  tag TEXT NOT NULL DEFAULT '',
  app_version TEXT NOT NULL DEFAULT '',
  os TEXT NOT NULL DEFAULT '',
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_name_ts ON events(name, ts);
CREATE INDEX IF NOT EXISTS idx_events_device ON events(device_id);
CREATE TABLE IF NOT EXISTS first_seen (
  device_id TEXT PRIMARY KEY,
  first_ts INTEGER NOT NULL
);
```

**关键 SQL**（看板即用）：
```sql
SELECT COUNT(*) FROM first_seen WHERE first_ts >= strftime('%s','now','start of day');
SELECT COUNT(DISTINCT device_id) FROM events WHERE name='app_opened' AND ts >= strftime('%s','now','-7 days');
SELECT name, COUNT(*) c FROM events WHERE name LIKE 'feature_%' AND ts >= strftime('%s','now','-30 days') GROUP BY name ORDER BY c DESC;
```

**部署骨架**：
```bash
npm create cloudflare@latest -- telemetry-receiver   # Worker + TypeScript
wrangler d1 create telemetry-db                      # database_id → wrangler.local.toml（真实库标识不入库）
npx wrangler d1 execute DB --remote --config wrangler.local.toml --file schema.sql
# 已有库不要只跑上面的 IF NOT EXISTS；按 README「现有 D1 的迁移与上线顺序」固定顺序执行：
#   migrations/2026-12-25-add-auth-tables.sql
#   migrations/2026-12-25-add-user-identity.sql
#   migrations/2026-12-25-add-feedback.sql
#   migrations/2026-12-25-add-user-id-columns.sql
#   migrations/2026-12-29-add-health-cache.sql
node scripts/d1-migrate.mjs --remote --config wrangler.local.toml --db DB
# 测试库把 --config 换成 wrangler.test.toml；参数必须是绑定名 DB，不要写库名 telemetry-db。
npx wrangler deploy --config wrangler.local.toml     # → https://telemetry-receiver.<子域>.workers.dev
```

> ⚠️ **本节已被实现取代（2026-10-28）**：接收端**已实现并上线**，
> 代码在本仓 `telemetry-receiver/`（TypeScript + D1，含成本闸门、cron 聚合、
> 幂等键、4 张表、看板与 `/healthz`）。
> **实施时以 `telemetry-receiver/` 的实际代码为准，不要照上面这份 v1 骨架重搭** ——
> 它的 schema 缺 `event_id` / `recv_ts` / `daily_rollup` / `gate`，
> 且 `wrangler d1 execute` **必须加 `--remote`**（不加会建到本地库，线上表根本没建）。
> 完整契约与口径见 `docs/telemetry-launch-plan.md`（v3.3）。

**防刷底线**：website 校验 + UUID 格式校验 +（可选）CF Rate Limiting 同 IP 10 次/分。
**部署后**：把最终 `/api/send` 端点写回软件端常量（工作项 B-1）。

---

## 4. 工作项 B · 软件端（v6.23.0）

| # | 改动 | 行为规格 | 代码落点提示 |
|---|---|---|---|
| B-1 | **首启默认配置 bootstrap** | 应用启动时若 `%APPDATA%/robot-backup-checker/telemetry.json` 不存在 → 写入 §2.3 默认内容（endpoint 用单点常量 `TELEMETRY_DEFAULT_ENDPOINT`）。**存在则绝不覆盖**（保护 opt-out） | `src-tauri/src/commands/telemetry.rs`（`config_dir()`/`load_config()` 附近）或 `main.rs` setup；注意测试口 `ROBOT_CHECKER_CONFIG_DIR` 与 `config_dir_lock`（见该文件测试段） |
| B-2 | **界面「使用统计」开关** | 一个常驻可见的开关（建议：应用标题栏/关于区）。开 → 写 `enabled:true`；关 → `enabled:false`（即零采集）。切换即时生效，toast 提示「已开启/已关闭使用统计」 | 前端任何常驻区域；写配置走一个新的 Tauri command 或复用 `history.rs` 风格的 fs 写；runtime.js 加包装（invoke 参数对象里**不能写注释**——ipcContract 测试用正则抽参数名） |
| B-3 | **隐私声明** | README + GitHub Release 模板加一段：收集「匿名设备 ID + 版本 + 操作系统 + 事件计数；已登录时姓名/邮箱明文独立字段」，未登录不含身份/文件/主机名；关闭方法（界面开关/删配置文件），身份保留 90 天 | `README.md`、发版 notes 模板 |
| B-4 | 发版 **6.23.0** | 版本号三处同步（package.json / src-tauri/Cargo.toml / src-tauri/tauri.conf.json）→ 全链门禁 → 签名产物 → GitHub Release 五件（ASCII 资产名） | 流程见 §5 |

**测试要求**：bootstrap 单测（无配置→写入；已有→不覆盖）+ 开关写配置单测 + 真机验收（§7）。

---

## 5. 仓库 / 构建 / 发版速查

- **仓库**：内网 GitLab `<内网GitLab仓 ai-robot-backup-checker>`（master 受保护，
  走分支 + MR；合并时**不要勾 Squash**）
- **常用命令**（Windows，Node 22 + Rust + pnpm/npm）：
  - `npm run test:quick`（vitest 单测）/ `npm run test:release`（发版门禁 14 步）
  - `npx tauri build`（构建产物，**必须带签名环境变量**，见 §6 坑 1）
  - `node scripts/build-update-artifacts.mjs --skip-build`（组装更新清单，最后一次生成包之后跑）
- **发版检查单摘要**：三处版本号 → `test:release` 14 步全绿 → 签名三件同批
  （zip/.sig/清单签名逐字节一致）→ 发版前全量三入口（`entry-consistency-sweep.mjs`
  不带 limit）→ 桌面固定文件名覆盖（验 FileVersion/MD5）→ 发版记录写进 PROGRESS.md
  → GitHub Release（资产名 ASCII：`robot-backup-checker_<版本>_x64-setup.nsis.zip` 等五件）
  + 匿名下载实测（HTTP 200 + 大小逐字节一致）

---

## 6. 已知坑（前人踩过，直接绕开）

1. **签名构建必须显式 `TAURI_KEY_PASSWORD=''`**（连同 `TAURI_PRIVATE_KEY`）——
   否则签名器在无 TTY 环境打口令提示**永久阻塞**，构建挂着零报错。密钥本身无口令。
2. **构建成功 ≠ 产物含新代码**：改完代码必须重跑 `npx tauri build`，并用
   MD5/FileVersion/行为实测核对产物（曾出过「exe 里没编译进新代码」）。
3. **签名时序**：签名组装（build-update-artifacts）必须是**最后一次生成包**之后——
   之后再跑任何 tauri build 都会甩掉伴生签名，验签必败且目录零报错。
4. **测试环境 ≠ 真实环境**：真机冒烟脚本统一用**中性 CWD**（`os.tmpdir()`）拉起 exe
   （曾因 CWD 相对路径查找工具导致「测试全绿、用户 N/A」的假绿）。
5. **静默吞错是大敌**：N/A/失败必须带原因返回给界面（`{verdict:'N/A', detail:<原因>}`），
   不能 `catch { return null }`。
6. IPC 契约：Tauri invoke 参数名 snake_case；参数对象字面量里**不能写注释**
   （ipcContract 测试用正则抽参数名）。
7. 相对 `--exe` 传参在中性 CWD 下会 ENOENT——一律 `path.resolve`。

---

## 7. 验收判据（全绿 = 上线）

1. `curl -X POST /api/send`（合法报文 + **正确的 `X-Ingest-Key` 头**）→ 200，D1 查得到
   （**v1.3 起必须带头**；无鉴权的 2026-10-28 实测矩阵已过期，不再作基线）
2. 非法报文 → 400，应用端不重试
3. 新机器首启 → 看板 `app_installed` +1（新用户）
4. 次日再开 → `app_opened` +1
5. 断网期间操作 → 恢复后队列冲出、数据齐全
6. 关闭「使用统计」→ D1 零新增
7. 看板数字与 SQL 手查一致（今日新增 / 7日DAU）
   > ⚠️ **各指标去重口径不同，别当成互相矛盾**（2026-10-29 复验实测）：
   > `dau` = `COUNT(DISTINCT device_id) WHERE name='app_opened'`（**只**算发过 app_opened 的设备）；
   > `version` 维度 = `COUNT(DISTINCT device_id)`（**所有事件**的设备）；
   > `new_users` = `COUNT(*) FROM first_seen`（只由 app_installed 建立）；
   > `events` = 按 `event_id` 去重的事件数。
   > → **`version` 的值可以大于 `dau`**（设备发了功能事件但没发 app_opened）。
   > 另：`gate.req_count`（受理的 HTTP 请求数，含幂等重放）与 `events`（去重事件数）
   > 是**不同口径**，数值不可直接相减比较。
8. 不同地区探测点 curl 均 200
9. **超时语义（v1.2 新增）**：把端点指向一个**会超时但仍会入库**的地址
   （或临时断网/掐断链路）→ 客户端应**入队重发**（不得当 4xx 丢弃），
   恢复后数据齐全且**不重复计数**（`event_id` 幂等生效）
10. **204 与超时不混淆（v1.2 新增）**：闸门触发返 204 时客户端**直接丢弃不重试**；
    超时则**重试**。两者处理方式必须相反，可各测一次确认
11. **401 / 403 语义（v1.3 新增）**：不带 `X-Ingest-Key` → 401，客户端应**打明确错误日志**
    （如「上报鉴权失败：X-Ingest-Key 缺失或不正确」）且**不把事件静默丢掉**（保留队列，
    待密钥修好后补发），**不得**当作 5xx 无限重试；带对密钥 → 200。
    **403**（zone 级 WAF / Bot 规则拦下）**同样归 `auth`**，不得当毒报文丢弃
12. **413 语义（v1.3 新增）**：报文 > 4096 字节 → 413，客户端**丢弃不重试**
13. **429 语义（v1.3 新增）**：超过单 isolate 速率 → 429 + `Retry-After` 头，
    客户端**读该头退避后重试**（**唯一可重试的 4xx**），到期补发且靠 `event_id` 不重复计数
14. **真实客户端首启能落库（v1.4 新增）**：在**干净机器**上装发行版 → 首次启动 →
    服务端 D1 能查到该设备的 `app_installed` + `app_opened`。
    ⚠️ 本条曾长期红：**`website_id` 不匹配 → 400 → 客户端丢弃 → 队列排空但零入库**，
    看起来像"客户端没发"。排查手法：抓服务端 tail 的**响应状态码** + 抓客户端真实报文，
    两边对不上就是值不一致（字节级比，别靠眼睛）。
    ✅ 2026-11-02 修正 `website_id` 后实测通过
15. **单设备限流（v1.5 新增）**：同一 `device_id` 1 小时内发 > **60** 次请求 →
    **429** + `Retry-After` 头 + `{"error":"rate_limited","scope":"per-device"}`。
    ⚠️ 与速率限流（`scope":"per-isolate"`）**scope 要能区分**（两者的处置不同）。
    ✅ 2026-11-02 实测通过：第 61 次触发
16. **服务端版本推断（v1.8 新增，v1.10 修正语义）**：同一 `device_id` 下，**`app_version` 低于该设备见过的
    最高版本** ⇒ 服务端把它标进 **`version_below_max`** 列（**不是** `stale_exe`！）。
    ⚠️ **两个语义别混**：`stale_exe` = **客户端的标记**（「该事件由一个更旧的 exe 副本创建」，权威语义，
    服务端**原样存、不改写**）；`version_below_max` = 服务端推断（「版本低于该设备最高版本」，
    ⚠️ **含用户升级前的正常历史事件**，所以**不能**当「旧副本」用，否则会误伤历史数据）。
    服务端只有最终状态，**认不出**「旧副本」语义（≤6.25.1 那类事件无法可靠区分）。
    ✅ 2026-11-11 实测通过：同设备先报 6.26.0 再报 6.20.0 → 后者落库 `stale_exe=1`；
    另测 `6.9.0`（字符串比会判反的版本）同样正确判为 stale。
17. **版本维度归并（v1.9 新增，**待激活**）**：同一 `device_id` 在同一天只应出现在**一个**版本桶里
    （=「该设备当前在用的版本」）。
    ⚠️ 语义提醒：该口径下，设备升级会**回溯**改写它过去那几天的版本归属（8 天窗口内）。
    两种口径都**不丢事件**（stale 事件照旧计入功能维度 / events 总数）。
    ✅ 2026-11-11 实现并实测：线上真实数据 15 桶 / 21 设备-天 → **9 桶 / 13 设备-天**；
    **当前默认 `raw`（口径未变）**，等 #6 的 B 组结论拍板后由维护方一个变量 + 一次 deploy 启用。

---

## 8. 文档落位

- 本文件与计划书在**内网 GitLab 分支 `docs/telemetry-handoff`**（原文，含仓地址）
  与**公开仓 `Ikalus1988/ai-robot-backup-checker-feedback` 的 `docs/`**（内网域名已泛化）
- 实施方 clone 内网仓的地址请向发起方索取（公开仓不留内网域名）

## 9. 联系与决策口径

- 默认开关口径已定：**默认开 + 界面可关 + 明示**（勿改）
- `website_id` = `robot-backup-checker`（v1.4，与客户端发行版一致）；endpoint 部署后由实施方填入软件常量
- 若 CF 路线受阻：备选 B（VPS+Umami）**应用端零改动**（协议同 Umami `/api/send`），
  只改配置端点即可，见计划书附录 D
