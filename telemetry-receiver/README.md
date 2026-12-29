# rbc-telemetry · 遥测接收端

「机器人程序检查&转换工具」的使用统计接收端：匿名设备 ID + 可选登录身份。Cloudflare Worker + D1，部署在
`telemetry.misakanet.org`（misakanet.org 账号下的**独立子域 custom domain**）。

## 契约正本在哪

**本仓就是接收端与契约文档的共同正本**（源码在 `telemetry-receiver/`，契约在 `docs/`）：

- `docs/telemetry-launch-plan.md` —— 上线计划书（顶部最新条目 **v3.16**；含 v3.4 鉴权响应语义等历史条目）
- `docs/telemetry-handoff.md` —— 实施交接书（当前 **v1.31**，含反馈限流桶键加固（合法 UUID 才作 per-device 键，非法/缺失回退来源 IP 桶，缺 IP 直接拒绝）、反馈管理 API body/导出上限/非法路径编码加固、OTP/离线许可/Resend secrets 配置文档与本地模板补齐、`resolveStaleExe` 并发 CAS 防版本降级、`markVersionBelowMax` 游标分页防饥饿、全站 `nosniff` 与看板/反馈 `Cache-Control: private, no-store`、看板身份查询 90 天时间窗与多样本选样、反馈列表服务端分组统计与分页、`/healthz` 字段表补漏、`/healthz` 改为只读 cron 健康缓存、`store_mb` 估算补全 users/账号/闸门等表、PRAGMA 不可用按 isolate 只探测并告警一次、验证码邮件发信地址可配置与 reply_to、反馈独立日闸门原子占额与失败补偿、反馈畸形截图元素只跳图不丢正文与 CSV 公式注入中和、cron rollup 窗口内覆盖重建（修复 `by_device_max` 升级后旧版本桶幽灵行）、`/api/send` 副作用顺序修复（400/429/204/paused 不写 `device_version`）、旧库迁移链/字段修复与部署顺序、OTP 发码/校验并发原子限流、`device_version` 保留期 dry-run、反馈通道鉴权/限流/闸门/保留期口径与 `?token=` 弃用提示）

取当前文档直接读仓内文件；如需追溯历史版本用 `git log -- docs/telemetry-launch-plan.md docs/telemetry-handoff.md`。
不再固定引用某个外部 commit SHA。本 README 讲「怎么跑起来」「当前实现口径」「哪些还没做完」。

## 仓库现状

- **接收端源码公开在本仓** `telemetry-receiver/`（Cloudflare Worker + D1）；客户端源码仍在内网 GitLab、不公开，
  本仓同时放客户端发布产物。
- **接收端已有离线单测与 CI**：`npm run check`（tsc）+ `npm test`（`node:test` + `node:sqlite` 内存 D1）；
  `.github/workflows/telemetry-ci.yml` 在 PR / push 时自动运行（不改 `release.yml`）。
- **已实现端点**包括应用内反馈接收、反馈看板管理 API 与 `GET /api/export/feedbacks` CSV 导出、
  账号认证/离线许可与隐私页。旧文案「单测靠 curl 验收」「`/api/export` 未实现」已过期
  （`/api/export/feedbacks` 已实现；明细导出仍属第二阶段）。
- 部署、D1 生产迁移与生产数据清理仍由 **owner** 决策执行（本仓只带代码/迁移/SQL）。

## 文件

| 文件 | 作用 |
|---|---|
| `wrangler.toml` | 部署配置的**公开版**：`cpu_ms` 刹车、每日 cron、D1 绑定、**每日成本闸门阈值**、限流阈值。CF 账号 ID 与 D1 库 ID 是占位符，真实值不入库 |
| `wrangler.toml.example` | 部署用模板：复制成 `wrangler.local.toml` 后填真实 ID 再部署 |
| `wrangler.local.toml` | **本地私有部署配置**（不入仓，`.gitignore` 已排除）：真实 `account_id` / `database_id`。部署与本地开发都用 `--config wrangler.local.toml` |
| `schema.sql` | 全部表定义：遥测（`events` / `first_seen` / `daily_rollup` / `gate` / `device_version`）、反馈（`feedbacks` / `feedback_screenshots`）、账号（`users` / `verification_codes` / `auth_tokens` / `auth_rate_limits`） |
| `migrations/` | 已有库的迁移（按日期命名；旧库按 README 固定顺序用 `scripts/d1-migrate.mjs` 执行；新库直接跑 `schema.sql` 即可） |
| `scripts/d1-migrate.mjs` | D1 迁移助手：按固定顺序应用全部迁移；`ALTER ADD COLUMN` 逐表查 `pragma_table_info` 幂等跳过，不阻断另一张表 |
| `src/index.ts` | 入口：上报主链路 + 路由分发 + 看板 + `/healthz` + cron 聚合/清理，零依赖（无框架、无 zod） |
| `src/feedback.ts` | 应用内反馈：接收端（免用户 API Key）+ 闸门/限流 + 管理 API + CSV 导出 + 保留期清理 |
| `src/auth.ts` / `src/auth-crypto.ts` | v6.37.0 账号认证、邮箱验证码、离线许可签发/验签 |
| `src/dashboard.ts` | 看板渲染（三个页签：概览 / 用户身份与使用明细 / 用户反馈） |
| `src/privacy.ts` | 隐私政策页面（`GET /privacy`） |
| `src/util.ts` | 共享工具：HTML 转义、语义化版本比较、常数时间比较、限长读体 |
| `.github/workflows/telemetry-ci.yml` | 接收端 CI：PR/push 跑 `npm ci --include=dev` → `npm run check` → `npm test` |
| `.dev.vars.example` | 本地 secrets 模板（复制成 `.dev.vars` 后填值，`.dev.vars` 不进仓库） |

## 端点

```
POST /api/send      200 收妥 | 204 闸门主动丢弃 | 400 毒报文 | 401 鉴权失败
                    | 413 报文过大 | 429 限流 | 500 服务端配置错误 | 503 服务端故障
POST /api/feedback  201 收妥 | 200 幂等重提 | 400 报文非法 | 401 带错 key
                    | 429 限流（per-isolate / 单设备 / 无设备严桶 / daily-gate）
                    | 503 通道关闭或存储闸门暂停（feedback_disabled / gate_paused）
GET  /api/feedbacks            反馈列表（看板口令）
PATCH /api/feedbacks/:id       更新反馈状态/备注（看板口令）
GET  /api/feedbacks/:id/screenshots/:sid  反馈截图二进制（看板口令）
GET  /api/export/feedbacks     反馈 CSV 导出（看板口令，UTF-8 BOM）
GET  /dashboard     看板（Authorization: Bearer <口令>，兼容 ?token=）
GET  /healthz       存活 + 今日闸门用量 + 限流/存储配置 + cron 缓存的观测值
```

**`POST /api/send` 必须带 `X-Ingest-Key` 头**（值由部署方通过 CF secret `INGEST_KEY` 下发）。
不带或带错 → **401**；服务端没配 `INGEST_KEY` → **500**（fail closed，绝不放行）。

**401 / 404 都带提示文案**（不是裸字符串）：会直接说明「正确地址是什么」、
「是缺 token 还是 token 不对」，省掉一轮排查。

**`?token=` 仅作兼容保留**：query 口令鉴权**成功**的响应（`/dashboard?token=` 与管理 API）
统一附加 `Warning: 299 - "Query-string dashboard token is deprecated; use Authorization: Bearer header"`
与 `Deprecation: true`，并按 isolate 60s 时间窗口限频打一条 `console.warn`（不记录口令值）。
`Authorization: Bearer` 成功路径与 401/错误路径不加弃用头，鉴权行为与状态码不变。请改用 header。

### 响应语义（客户端重试逻辑依赖，不可改）

| 状态码 | 含义 | 客户端行为 |
|---|---|---|
| 2xx（含 204） | 已收妥（204 = 服务端主动丢弃） | 移除队列，不重试 |
| 4xx | 报文非法 | 丢弃且不重试 |
| 5xx | 服务端故障 | 重试并入离线队列（靠 `event_id` 幂等兜底） |

## 登录身份（2026-12-25，方案 B）

- 新增事件 `user_login`，使用事件白名单共 13 项。
- 已登录客户端在 `payload.data` 中携带明文 `user_name` / `user_email`；未登录省略。
- Worker 独立校验：姓名 ≤24 Unicode 字符、邮箱 ≤64 字符，允许中文，拒绝控制字符与非法类型；`user_login` 必须至少带姓名或邮箱。非法身份返回 `400 bad_user_identity`。
- 身份写入 `events.user_name/user_email`，不经过 ASCII `tag`；看板新增 `user_login`、`user_name`、`user_email` 指标。
- 明文身份随 `events` 保留 90 天；`daily_rollup` 中的 `user_name/user_email` 聚合行也由 cron 按同周期清理。`user_login` 只是计数，可随普通聚合长期保留。
- 看板身份聚合键 `UKEY` **优先稳定 `user_id`**（`u:` 前缀），缺失时依次退到小写邮箱（`e:`）/小写姓名（`n:`）；「反馈数」在 `feedbacks` 按同一 `UKEY` 一次 `GROUP BY` 聚合，不再把邮箱与姓名两表相加（同 name+email 只计 1，同名不同邮箱/不同 user_id 不串；无 `user_id` 旧行仍按邮箱/姓名兜底）。
- 看板「用户身份与使用明细」只统计**最近 90 天**的 `events`（常量 `IDENTITY_WINDOW_DAYS = 90`，与 events 保留期一致）；身份相关的 4 条聚合查询统一带 `ts >= ?1` 时间窗，可走 `idx_events_ts` 索引做有界扫描，避免全历史分组聚合。同一 `UKEY` 存在多组姓名/邮箱变体时，身份展示显式取**事件数最多**的一组，事件数相同取最近活跃（`last_ts` 更大）的一组；累计事件数与首末活跃时间仍为所有组之和。

### 设备最高版本并发与历史补标（C14.2 / C14.3）

- **`resolveStaleExe` 并发防降级**：首见设备使用 `INSERT ... ON CONFLICT(device_id) DO NOTHING` 原子抢占；
  版本升级在 JS 里用仓库既有 `compareVersions` 做语义比较（`6.9` 与 `6.9.0` 相等，不用 SQL 字符串比较），
  再用 `UPDATE ... WHERE device_id=? AND max_version=?`（CAS 旧值）仅允许基于当前值的升级写入；
  CAS 失败则重新读取比较并重试（最多 8 次），极端竞争耗尽时只读判断 `belowMax`、绝不无条件覆盖。
  因此并发高/低版本事件下 `device_version.max_version` 保持最高版本，低版本事件 `version_below_max=1`。
- **`markVersionBelowMax` 游标分页防空转饥饿**：候选查询按 `ORDER BY id ASC` + `id > ?` 游标循环分页（每页 5000），
  不再单次 `LIMIT 5000`；字符串不等但语义相等（如 `6.9.0` vs max `6.9`）或更高的干扰行会随游标跳过，
  不会阻塞后面真正低于 max 的行补标；重复运行幂等，仅在有补标时打印一次总数日志。
- **响应头加固**：全站所有响应统一带 `X-Content-Type-Options: nosniff`；
  `GET /dashboard` 与 `GET /api/feedbacks`（含未授权响应）带 `Cache-Control: private, no-store`；
  截图（`private, max-age=300`）与 CSV 导出（`private, no-store`）原有缓存头保持。

### 现有 D1 的迁移与上线顺序

**不能只部署 Worker**，也不能只执行 `schema.sql` 的 `CREATE TABLE IF NOT EXISTS`。旧库（无 `users` / `verification_codes` / `auth_tokens` / `auth_rate_limits`、无 `feedbacks` / `feedback_screenshots`、`events` 无 `user_id` / `user_name` / `user_email`）必须按以下固定顺序执行全部迁移（全部可重复执行）：

1. `migrations/2026-12-25-add-auth-tables.sql` —— 建 `users` / `verification_codes` / `auth_tokens` / `auth_rate_limits`（`CREATE ... IF NOT EXISTS`）
2. `migrations/2026-12-25-add-user-identity.sql` —— `events.user_name` / `events.user_email`
3. `migrations/2026-12-25-add-feedback.sql` —— 建 `feedbacks`（含 `user_id`）/ `feedback_screenshots`（`CREATE ... IF NOT EXISTS`）
4. `migrations/2026-12-25-add-user-id-columns.sql` —— `events.user_id`；`feedbacks.user_id` 已有则跳过（旧版 `add-feedback` 留下的表在这里补齐）
5. `migrations/2026-12-29-add-health-cache.sql` —— 建 `/healthz` 观测缓存表 `health_cache`（`CREATE TABLE IF NOT EXISTS`；未迁移时 `/healthz` 安全降级、cron 写缓存失败只记一次告警，不影响聚合/清理）

推荐用迁移助手按上面的固定顺序一次执行（`ALTER TABLE ADD COLUMN` 不支持 `IF NOT EXISTS`，助手会在每条 ALTER 前对对应表先查 `pragma_table_info`：已存在列跳过、不报错，也不会阻断另一张表）：

```bash
# 测试库：--config wrangler.test.toml 决定打到测试环境；参数必须是绑定名 DB，不能写库名 telemetry-db
node scripts/d1-migrate.mjs --remote --config wrangler.test.toml --db DB
# 生产库（owner 执行；先测试验收）
node scripts/d1-migrate.mjs --remote --config wrangler.local.toml --db DB
```

> ⚠️ **迁移「某个环境的库」时用绑定名 `DB`，别直接写库名**：
> `wrangler d1 execute <参数>` 的参数如果是**数据库名**（如 `telemetry-db`），wrangler 会按
> **账号内的库名**解析，**忽略 `--config` 里的绑定** → 在测试配置（`wrangler.test.toml`）下写
> `telemetry-db` 仍会打到**生产库**。要按环境选库，用**绑定名**：
>
> ```bash
> npx wrangler d1 execute DB --remote --config wrangler.test.toml --file migrations/2026-12-25-add-auth-tables.sql
> ```

只跑单个迁移文件：`node scripts/d1-migrate.mjs --remote --config wrangler.local.toml --db DB --file migrations/<文件名>`；只含 `CREATE ... IF NOT EXISTS` 的 `migrations/2026-12-25-add-auth-tables.sql` / `migrations/2026-12-25-add-feedback.sql` / `migrations/2026-12-29-add-health-cache.sql` 也可直接 `npx wrangler d1 execute DB --remote --config wrangler.local.toml --file migrations/<文件名>`（`migrations/2026-12-25-add-user-identity.sql` / `migrations/2026-12-25-add-user-id-columns.sql` 含裸 `ADD COLUMN`，请走迁移助手以保证幂等）。

严格按以下顺序上线：

1. 测试库执行上面的全部迁移（`--config wrangler.test.toml --db DB`）并部署测试 Worker，完成验收。
2. 生产 D1 执行上面的全部迁移（`--config wrangler.local.toml --db DB`，owner 执行）。
3. 部署生产 Worker。
4. 验证 `POST /api/feedback` 带 Bearer 能入库 `user_id`、`GET /api/feedbacks` 200、`/api/auth/otp/send` 非缺表 503，`user_login` 返回 200、D1 身份列有值、看板出现身份指标。
5. 发布携带登录身份的新客户端。旧客户端的匿名事件不受影响；新客户端若先发布，`user_login` 会被旧 Worker 以 `bad_name` 丢弃。

**本仓新增的例外（契约正本已于 v3.4 覆盖，实施方 B 必须配合）**：

| 状态码 | 含义 | 客户端行为 | 备注 |
|---|---|---|---|
| **401** | 上报端鉴权失败（缺/错 `X-Ingest-Key`） | **不静默丢弃、不无限重试**：打明确错误日志，事件保留在队列（上限内），密钥修好后自动补发 | 是**配置错误**不是报文非法：丢掉 = 遥测静默归零；当 5xx 无限重试 = 队列膨胀 + 付费模式下的重试风暴 |
| **413** | 报文超过 4096 字节 | **丢弃且不重试** | 落在 4xx 语义里（早先是 `400 too_large`，行为一致，只是状态码更准） |
| **429** | 报文**合法**，但超出单 isolate 速率 | **读 `Retry-After` 头，退避后重试** | ⚠️ **这是「4xx = 丢弃不重试」的唯一例外**，不要按普通 4xx 丢弃 |

超时 / 连接错误 / 空响应 = **结果未知**，按 5xx 处理（计划书 v3.4 §2.1）。

⚠️ **403 也按 `auth` 处理**（客户端已如此实现）：403 本 Worker 不返回，多来自 zone 级
WAF / Bot 规则拦下（计划书 §5.9）——**不是报文非法**，不得当毒报文丢掉；保留事件 + 报警。

### 限流（429）

- **每 isolate 的令牌桶**：容量 = `RATE_LIMIT_PER_MIN`（默认 120），每分钟补满同样的量。
- ⚠️ **per-isolate，不是全局精确限流**：CF 会把请求分散到大量 isolate，每个 isolate 各有一只桶。
  所以它挡不住「多 isolate 并行」的突发；**全局成本控制仍然只靠每日闸门**（那个才是跨 isolate 精确的）。
  它解决的是「单个 isolate 被瞬间打爆」——最容易造成跑飞账单的那种情况。
- 超限返回 **429 + `Retry-After`（秒）** + `{"error":"rate_limited","retry_after":N,"scope":"per-isolate"}`。
- 阈值走 `wrangler.toml` 的 `[vars] RATE_LIMIT_PER_MIN`，当前配置 **120/分钟/isolate**，在 `/healthz` 里可见。

### 单设备限流（429，`scope: per-device`）

- **每 isolate、每 `device_id`、每小时的请求计数**：超过 `DEVICE_LIMIT_PER_HOUR` → **429 + `Retry-After`（剩余窗口秒数）**
  + `{"error":"rate_limited","retry_after":N,"scope":"per-device"}`。
- ⚠️ **per-isolate 内存计数，同样不是全局精确**：CF 把请求分散到多个 isolate，每个 isolate 各数一份。
  它挡住的是「单个客户端的重试 bug / 死循环」——这类失控几乎总集中在少数 isolate。
  **跨 isolate 并行的单设备失控仍靠每日闸门兜底**（D1 `gate` 表，跨 isolate 精确）。
- **不写 D1**：纯内存计数，**零额外写行**（不抬高写额度、不影响账单）。
- 阈值走 `[vars] DEVICE_LIMIT_PER_HOUR`，当前 **60/小时**。
  ⚠️ **为什么不是 20**：2026-11-04 实测真实用户单设备单小时峰值 **17**
  （批量功能事件 `feature_batch` / `check_hit` 会成批产生）→ 20 会**误伤正常批量操作**。
  失控客户端（重试风暴）分钟级可达数百次 → 仍被稳稳挡住。
- 放在**每日闸门之前**：失控设备要在烧 D1 额度之前就被挡住，而不是先花一次 D1 读。
- **`/api/send` 副作用顺序（v1.22）**：先完成全部无副作用校验（鉴权/报文字段/身份/`user_id`/tag 与枚举/时间戳/幂等键）
  + 单设备内存限流 + 日闸门/`overBudget`/`paused` 判断；唯一会读写 `device_version` 的 `resolveStaleExe`
  只在**通过全部闸门后**、事件落库前执行。非法 tag（400）、单设备 429、日闸门满/`paused=1`（204）
  均不写 `device_version` / `events`（204 仅按既有节流批量记 `gate.dropped`，计数口径不变）；
  合法事件首见/升级/降级仍正常写 `device_version` 且 `version_below_max` 准确。
- 与速率限流的 `scope` 不同（`per-device` vs `per-isolate`）→ 可区分；但客户端处理方式相同
  （429 = 唯一可重试的 4xx，读 `Retry-After` 退避）。

### 鉴权（`X-Ingest-Key`）

- 为什么必须有：`WEBSITE_ID = "robot-backup-checker"` 是 `wrangler.toml` 里的**公开常量**，校验它等于没校验 ——
  任何人都能伪造事件；每条被接受的请求要写 3–4 行 D1，伪造流量烧写额度，
  还会触发存储闸门把 `paused` 置 1，**之后所有真实遥测被静默 204 丢弃**。
- **fail closed**：`INGEST_KEY` 没配 → 返 `500 {"error":"misconfigured"}` + `console.error`，
  绝不退化成「没配就放行」。
- 比对用**常数时间**函数（同步实现，不引 `crypto.subtle` 的 await）。
- **与看板口令分开**：`INGEST_KEY` 只管上报，`DASHBOARD_TOKEN` 只管看板，两个 secret 不复用。

## 应用内反馈（2026-12-25，免用户 API Key）

产品公开分发，普通用户手里**没有也不该有**仓库 token —— 原来的「我要反馈」建不了
GitLab/GitHub issue。现在改为**客户端直连本服务**上报反馈（文字 + 压缩后的小截图）。

### 接收端 `POST /api/feedback`

```
POST https://telemetry.misakanet.org/api/feedback
Content-Type: application/json
User-Agent: robot-backup-checker-feedback
X-Ingest-Key: <key>        # 可选：客户端本机有 telemetry.json 就带上；没有也放行
```

**鉴权口径（关键：任何普通用户零配置就能提交）**

| 情况 | 结果 |
|---|---|
| 带 `X-Ingest-Key` 且与服务端 `INGEST_KEY` 一致 | 放行 |
| 带 `X-Ingest-Key` 但**明显不对** | **401**（这是配置错误，要让人看见，别静默吞掉） |
| **没带** `X-Ingest-Key` | 放行 —— 只要 `website` 对、字段合法、不超限、不超速率、未触闸门 |
| 服务端没配 `INGEST_KEY` 但请求带了 key | **500**（配置错误，响亮失败） |
| `FEEDBACK_ENABLED` 为 `0`/`false`/`off` | **503** `{"ok":false,"error":"feedback_disabled"}`（owner 总开关） |
| 存储闸门 `gate.paused=1` | **503** `{"ok":false,"error":"gate_paused"}`（清理跟不上写入时先停反馈写库） |
| 反馈独立日闸门触顶 | **429** `{"ok":false,"error":"rate_limited","scope":"daily-gate","retry_after":N}` + `Retry-After` 头 |

请求体字段（字段名固定，勿改）：

| 字段 | 必填 | 上限 |
|---|---|---|
| `website` | ✅ | 必须为 `robot-backup-checker` |
| `feedback_id` | 建议 | UUID v4，**幂等键**：离线重试保持不变，重提不会变成两条 |
| `device_id` | | 64 字符 |
| `kind` | ✅ | `bug` / `suggestion` / `question` |
| `title` | ✅ | 80 字 |
| `description` | ✅ | 4000 字 |
| `contact` / `reporter` | | 40 / 64 字 |
| `user_name` / `user_email` | | 24 / 64 字（已登录时的独立字段） |
| `user_id` | | 32 字；**仅有效 Bearer 关联，请求体里的 `user_id` 会被忽略**（见下） |
| `app_version` / `os_info` / `page` | | 32 / 64 / 64 字 |
| `last_error` | | 2000 字 |
| `created_at` | | 客户端时间字符串（服务端另存自己的接收时间用于排序） |
| `screenshots[]` | | 最多 3 张；单张 base64 ≤ 750KB；总请求 ≤ 4MB |

响应：`201`（新建）/ `200`（同 `feedback_id` 幂等重提）：

```json
{"ok": true, "feedback_id": "…", "created_at": 1766685000, "status": "created", "screenshot_count": 1}
```

失败：`400` + `{"ok":false,"error":"…","message":"…"}`（缺 title/description、非法 kind、超长、超过 4MB）、
`401`、`429`（带 `retry_after` 与 `scope`：`per-isolate` / `per-device` / `no-device` / `daily-gate`）、
`503`（`feedback_disabled` / `gate_paused`）、`500`（服务端配置错误）。

⚠️ **截图超限只跳那一张图，反馈正文 100% 保留**：单张超过 750KB、base64 不合法、类型不在
`png/jpeg/webp` 列表里 → 跳过该图并把原因写进 `feedbacks.screenshot_note`，**绝不整条 500 掉**。
同样的口径也覆盖**畸形截图元素**：`screenshots` 数组中某张是 `null`、字符串、数字、数组，
或缺少/写错 `name` / `content_type` / `data_base64` 字段类型时，只跳过这一张并记录备注，
反馈正文照常 `201` 入库（旧实现会抛 TypeError 变成 `503 server_error`）。坏图与好图混合时，
合法截图仍正常保存并可读取，`screenshot_cnt` 只统计实际保存的合法图数。

### 登录态与 `user_id` 归属

- `feedbacks.user_id` **只来自有效的 `Authorization: Bearer <access_token>`**（tokens 表校验未吊销、未过期、账号未封禁）。
- 请求体里的 `user_id` 是客户端自报，**不受信任**：匿名、无效/吊销/过期 token 一律忽略并存空串 `''`；
  有效 Bearer 且请求体带了不同 `user_id` 时，以 token 用户为准（不报 400，不阻断反馈）。
- 匿名反馈免 `X-Ingest-Key` 主流程不变（仍 `201`，正文照存）。

### 存储

- `feedbacks`：一条反馈一行（`feedback_id` 主键，状态 `open`/`in_progress`/`resolved`，
  `admin_note` 是管理员备注）。
- `feedback_screenshots`：**元数据永远在 D1**（看板靠它列截图、给 `sid`），二进制默认也在 D1
  （`storage='d1'`，base64 存 `data_base64`；D1 单值上限 2MB，够用）。
  若给 Worker 绑了 R2（`FEEDBACK_BUCKET`），写入前先把 base64 **解码为原始二进制字节**再 `put`
  （`storage='r2'` + `object_key`，保留 `httpMetadata.contentType`），D1 只留元数据（`data_base64=''`）。
- **读取**：R2 对象直接返回原始字节（带正确 `content-type` 与 `Cache-Control: private`），不再把
  base64 ASCII 文本当图片。对 v1.20 之前误写入的历史 base64 文本对象做**可判别兼容**——仅当字节不是
  任何允许图片（png/jpeg/webp）的魔数、整段是合法 base64 文本、且解码结果带允许图片魔数时才解码；
  其余无法判别的历史坏对象原样返回（不做生产数据迁移）。

### 看板「用户反馈」页签与管理 API

看板新增第三个页签「用户反馈」：统计卡（待处理/处理中/已解决/总数/按类型分布）、列表
（时间、状态、类型、标题、**提交人（姓名 / 邮箱）**、联系人、版本、页面、截图数）、
详情（完整描述、最近报错、截图预览、状态一键切换、管理员备注、一键「复制为 Issue Markdown」）、CSV 导出。

管理 API（`Authorization: Bearer <DASHBOARD_TOKEN>`，兼容 `?token=`；query 成功同样带上述弃用响应头）：

| 端点 | 说明 |
|---|---|
| `GET /api/feedbacks?status=&kind=&limit=&offset=` | `{ok:true,total,limit,offset,stats:{by_status,by_kind},items:[…]}`；`limit` 最大 200，`offset` 用于分页；`total` 与 `stats` 为当前过滤条件下的全量统计（不是当前页），看板统计卡用服务端 `total`/`stats` 并支持上一页/下一页翻页（可查看第 201 条及以后） |
| `PATCH /api/feedbacks/:feedback_id` | 更新 `status`（仅 `open`/`in_progress`/`resolved`）与 `admin_note` → `{ok:true,item}`；请求体硬上限 **64KB**（超限 `413 {"ok":false,"error":"too_large"}`），非法 JSON 仍 `400 bad_json` |
| `GET /api/feedbacks/:feedback_id/screenshots/:sid` | 图片二进制（`Content-Type` 正确、`Cache-Control: private`）；路径含非法 URL 编码（如 `%E0%A4%A`）返回 `400 bad_path`（不 5xx） |
| `GET /api/export/feedbacks` | CSV（**UTF-8 BOM**，Excel 不乱码；含提交人、标题、描述、状态、版本、页面、时间）；单次导出硬上限 **5000 条**：超过时返回 `413 {"ok":false,"error":"export_too_large","total":N,"max_rows":5000}`，**不静默截断/丢数据**；成功响应头带 `X-Feedback-Export-Rows` / `X-Feedback-Export-Max-Rows` / `X-Feedback-Export-Total` / `X-Feedback-Export-Truncated: false` |

**CSV 导出公式注入防护（v1.24）**：CSV 全部单元格在双引号转义前统一中和——以 `=` / `+` / `-` / `@`
开头（含前导空白、制表、换行、回车后再跟这些前缀），或直接以制表/回车/换行开头的单元格，最前面前置
单引号 `'`，避免 Excel/WPS 把用户提交的 `=cmd|' /C calc'!A0` 之类内容当公式执行；
覆盖标题、描述、提交人姓名/邮箱、联系人、应用版本、系统、页面、最近报错、管理员备注、设备 ID 等所有列。
普通文本、数字、引号、逗号、换行内容导出不变且可还原，UTF-8 BOM 与 CRLF 行尾保持不变。

⚠️ **口令绝不进图片 URL**：看板前端把口令存 `sessionStorage`，每次 `fetch` 带
`Authorization: Bearer` 头；截图走 `fetch → blob → objectURL` 展示。
页面地址栏上的 `?token=` 只在首屏播种一次 `sessionStorage`，随即被 `history.replaceState` 抹掉。

### 限流与闸门

- 每 isolate 每分钟 `FEEDBACK_RATE_LIMIT_PER_MIN`（当前 30），超了 **429 + `retry_after`**（`scope:"per-isolate"`）。
- 每设备每小时 `FEEDBACK_DEVICE_LIMIT_PER_HOUR`（当前 10）：**只有合法 UUID 形态的 `device_id`**
  （v1–v8、大小写不敏感，与遥测 `device_id` 同口径；桶键按小写归一）才作为 per-device 桶键，
  超限 429 与错误响应保持既有行为（合法 UUID + `cf-connecting-ip` 的限额数值/响应不变）。
- **非法/缺失 `device_id` 统一回退到来源 IP 桶**：按 CF `cf-connecting-ip` 做 isolate 内存计数
  （**不落 IP 入库**），上限 `FEEDBACK_NO_DEVICE_LIMIT_PER_HOUR`（默认 5）与设备上限取较小值；
  轮换不同非法 `device_id` 仍共享同一 IP 桶，超限 **429**（`scope:"no-device"`）。
- **既无合法 UUID `device_id` 又缺 `cf-connecting-ip`**：不再落入所有客户端共享的 `"unknown"` 桶，
  而是直接拒绝 **400 `{"ok":false,"error":"missing_rate_limit_key"}`**（不写库、释放已占用的日闸门名额）；
  合法 UUID `device_id` 即使未带 IP 头仍走 per-device 桶，行为不回归。
- **独立日闸门 + paused 检查**（读取请求体/写库之前）：
  - `gate.paused=1`（遥测存储闸门）→ **503 `gate_paused`**（不占当日反馈名额）；
  - 反馈独立计数复用 `gate` 表的独立行 `day = "feedback:YYYY-MM-DD"`（与 `/api/send` 的日闸门互不挤占），
    每日上限 `FEEDBACK_GATE_PER_DAY`（默认 100）→ 超出 **429 `scope:"daily-gate"` + `Retry-After`（到次日 UTC 00:00 的秒数）**；
  - 名额通过**单条原子条件 UPSERT**占用（`meta.changes === 1` 才算成功，见下节）；
  - 无需新表/新迁移（复用现有 `gate` 表）。

### 反馈日闸门原子占额与补偿（v1.25）

- **原子占额**：`INSERT INTO gate (day, req_count, evt_count, dropped, paused) VALUES (?1,1,0,0,0)
  ON CONFLICT(day) DO UPDATE SET req_count = gate.req_count + 1 WHERE gate.req_count < ?2`
  （`day = "feedback:<UTC 日>"`）。行不存在则新建计数 1；未满则 +1；已满则 `WHERE` 为假不更新、
  `meta.changes=0` → 返回 429 `daily-gate`。并发请求由 D1/SQLite 串行执行该语句，绝不让
  `req_count` 超过 `FEEDBACK_GATE_PER_DAY`；跨 UTC 日直接落到新一天的行（旧日行原样保留）自动重置。
- **占额先于读体/写库**：占额成功后若请求体超限/非法 JSON/字段校验 400、设备或无设备内存限流 429、
  Bearer 解析或主表 `INSERT INTO feedbacks` 抛错，均用
  `UPDATE gate SET req_count = CASE WHEN req_count > 0 THEN req_count - 1 ELSE 0 END WHERE day = ?1`
  补偿释放，不残留多占额；已受理成功（201 新建 / 200 幂等重提）保留占额，不再在写入后二次计数。
- **口径不变**：`gate.req_count` 仍是「已受理的反馈请求数」，幂等重提（同 `feedback_id` 返回 200）也计一次；
  补偿自身失败只记日志（占额最多残留到当日结束，有界、绝不超限）。D1 无交互式事务，故采用
  「先原子占额 + 显式补偿」而非跨语句 batch；极端中断不会导致超额入库。
- **回归测试**：`test/feedback-concurrency.test.ts` 用 `node:sqlite` 真实 D1 适配器（`interleave` 模式）
  + `Promise.all` 真实并发，断言 HTTP 状态与 DB 最终状态：gate=2 时 5 并发恰 2×201 + 3×429 且 DB 恰 2 条、
  gate=7 时 25 并发恰 7×201 + 18×429、顺序/幂等重提口径、跨 UTC 日重置、400/429/INSERT 失败补偿不残留占额，
  均已纳入 `npm test`。
- 通道总开关 `FEEDBACK_ENABLED`（默认开；`0`/`false`/`off` 关闭 → 503 `feedback_disabled`）。

### 保留期清理（反馈里的 PII）

- 反馈正文含姓名/邮箱/联系方式/描述，截图含用户界面，均按 **90 天**保留期处理
  （`FEEDBACK_RETENTION_DAYS`，默认 90，与隐私承诺一致）。
- cron 每日清理调用 `cleanupFeedback`：删 `feedbacks` 超期行与对应 `feedback_screenshots`。
  - **dry-run**：真实统计待删 R2 对象数（`r2_objects`，不再恒报 0），不删除任何行/对象。
  - **真删**：先删 R2 对象，再分批删 D1 行。**任一 R2 `delete` 失败（或 R2 清单查询失败、存在 R2 元数据
    但未绑定 `FEEDBACK_BUCKET`）时，本次整体跳过 D1 删除**，保留元数据待下次 cron 重试（R2 delete 幂等），
    结果与 cron 日志暴露 `r2_failed` / `d1_cleanup_skipped`，绝不静默删 D1 留下孤儿对象。
  - 未绑定 R2 且仅有 D1 截图时行为不变；表未迁移时不影响 events 聚合/存储闸门。
- ⚠️ **默认保守 = dry-run 只计数不删除**：`FEEDBACK_RETENTION_DELETE` 未置 `"1"` 时只打日志。
  **真正删除生产反馈 PII 属于 owner 决策**：确认保留期阈值与影响后再配置 `FEEDBACK_RETENTION_DELETE = "1"` 启用；
  未启用前 `feedback_retention_days` / `feedback_cleanup_delete_enabled` 会在 `/healthz` 如实暴露。

### 保留期清理（`device_version`：默认只计数、不删除，v1.18）

- **默认行为**：`device_version` 数据永不自动清理。cron 每天只做 dry-run 统计并写日志
  `[device-version-cleanup] dry-run（未删除）：candidates=… deleted=0 oldest_updated_at=…（保留 N 天）`，
  绝不执行 `DELETE`。
- **候选口径**：`updated_at` 早于 `RETENTION_DAYS` 截止时间，**且该设备在截止时间之后没有任何事件**。
  后者避免删掉仍活跃（只是版本未升级、`updated_at` 很旧）设备的行，防止破坏 `by_device_max`
  的 `events JOIN device_version` 版本归并语义；设备日后回来时 `resolveStaleExe` 会自动重建行。
- **真删开关（默认关闭）**：只有 owner 显式配置 `DEVICE_VERSION_RETENTION_DELETE = "1"` 才真正删除，
  且使用与 dry-run 完全一致的保守候选口径；默认缺省/`"0"` 时只统计不删。生产真删需 owner 另行确认。
- `/healthz` 以只读字段暴露：`device_version_retention_days`、
  `device_version_cleanup_candidates`、`device_version_oldest_updated_at`（候选最老 `updated_at`，无候选为 `null`）、
  `device_version_cleanup_delete_enabled`（默认 `false`）。

### cron rollup 窗口覆盖重建（v1.23）

- 根因：旧实现只对 rollup 结果做 `INSERT ... ON CONFLICT DO UPDATE`，从不删除窗口内已不再产出的 `(day, metric, dim)`，
  设备升级后 `by_device_max` 会同时残留旧版本桶与新版本桶（身份改名等维度消失场景同理）。
- 修复：`rollupAndCleanup` 在同一个 D1 `batch`（事务）里**先删除重算窗口内本次会重算的 metric 旧行再写入新聚合**
  （固定指标 `dau / new_users / events / err / user_login / user_name / user_email / stale / below_max / version`
  + `feature_%`），窗口边界与聚合口径一致为 `day >= date('now','-8 days')`；窗口外历史 rollup 不删除。
  删除 + 插入同事务，失败回滚保留旧快照，连续重跑幂等。`raw` / `by_device_max` 版本口径、其它 metric 语义、
  清理顺序（rollup 先于 events/first_seen/身份维度清理）与 live 今日查询均不变。
- 测试：`test/rollup-rebuild.test.ts` 真实执行两次 `worker.scheduled` 并断言 `daily_rollup` 行集合（升级后只留
  `6.2.0=1`、连续重跑幂等、窗口外旧日期保留、身份维度变更清旧桶、`raw` 口径不回归），已纳入 `npm test`。

### 迁移

既有库统一按上面「现有 D1 的迁移与上线顺序」执行全部 5 条迁移（`add-auth-tables` → `add-user-identity` → `add-feedback` → `add-user-id-columns` → `add-health-cache`；用 `node scripts/d1-migrate.mjs --remote --config wrangler.test.toml --db DB` 或 `wrangler.local.toml`，幂等可重复执行）。`add-feedback.sql` 建出的 `feedbacks` 已含 `user_id`；旧库若已跑过旧版 `add-feedback.sql`，由 `add-user-id-columns.sql` 的幂等补列补上。新库直接跑 `schema.sql` 即可，不需要迁移，`schema.sql` 已含 `health_cache` 表。
反馈闸门复用现有 `gate` 表（`feedback:<day>` 行），**不需要新迁移**。

## 账号认证 OTP：并发原子限流口径（v1.19）

- **发码限流**：`POST /api/auth/otp/send` 的 60s 冷却、同邮箱日限 5、单 IP 小时限 10、全局日限 90
  都改为 **D1 单条原子条件写**：
  - 冷却：`INSERT INTO verification_codes ... SELECT ... WHERE NOT EXISTS (created_at > now-60)`
    原子插入 `consumed=1` 的预留行，并发同邮箱只有 1 个能成功；发信成功后才置 `consumed=0`，
    失败/配额不足则删除该行并补偿已占用的 `auth_rate_limits` 桶（仅递减同窗口计数）。
  - 配额桶：`INSERT ... ON CONFLICT(bucket_key) DO UPDATE ... WHERE window_start <> excluded.window_start OR count < limit`，
    检查 `meta.changes === 1` 判断是否占用成功；同语句处理跨小时/跨日窗口重置（计数归 1）。
  - 取舍：D1 不支持交互式事务，跨桶占用按顺序原子执行并在失败时显式补偿；极端中断最多让本次占额残留到窗口结束
    （有界、绝不超限，占位行不可校验），不改变任何阈值或 OTP 位数/TTL 口径。
- **校验限流**：单 IP 小时 30 次校验桶同样用原子条件占用；错误尝试用
  `attempts = attempts + 1` 原子累加，达到 5 次在同一条 `UPDATE` 内同步置 `consumed=1`，
  不再用旧快照覆盖写；此后第 5/6 次即便输入正确码也返回 `401 TOO_MANY_ATTEMPTS`；
  正确码消费条件为 `consumed = 0 AND attempts < 5`，并发重放仍只允一次。
- **回归测试**：`test/auth-concurrency.test.ts` 使用 `node:sqlite` 真实 D1 适配器（`interleave` 模式）
  + `Promise.all` 制造 await 交错，同时断言 HTTP 响应与 DB 最终状态（`attempts=5/consumed=1`、桶计数、
  占位行/配额补偿、冷却与窗口重置）。

## ⚠️ 部署后客户端必须改（否则全部 401）

部署新版本后，**任何不带 `X-Ingest-Key` 头的客户端请求会全部得到 401**。
这是预期的安全行为（原来是零鉴权），但客户端必须同步改：

1. **请求头名字**：`X-Ingest-Key`（大小写不敏感）。
2. **值从哪来**：由部署方通过 CF secret `INGEST_KEY` 下发（`wrangler secret put INGEST_KEY`），
   客户端从自己的配置/常量里读。**不要**把它写进客户端日志、不要放在 URL query 里。
3. **怎么带**：每次 `POST /api/send` 都带，例如
   ```python
   headers = {"Content-Type": "application/json", "X-Ingest-Key": INGEST_KEY}
   ```
4. **401 的处理**：按 4xx 语义「丢弃且不重试」——客户端会**静默停止上报**。
   所以客户端应该把 401 当成**配置错误**单独告警（否则表现为「遥测突然一条都没有」）。
5. **上线顺序**：**先**给客户端发新版本（带 header），**再**部署本 Worker 的新版本；
   反过来会让旧客户端立刻全部 401。

## `/healthz` 字段

| 字段 | 含义 |
|---|---|
| `ok` | 健康检查成功时为 `true`（降级仍返回 200 + `true`，用 `health_cache_stale` 区分缓存状态） |
| `day` | 当前 UTC 自然日 `YYYY-MM-DD`（本次 `gate` 计数查询所用日期） |
| `req_count` / `evt_count` | 今日已受理的请求数 / 事件数（**D1 全局精确**，跨 isolate 一致） |
| `effective_req` / `effective_evt` | 健康检查对外展示的有效计数（当前与 `req_count` / `evt_count` 相同） |
| `dropped` | 今日因闸门丢弃数（已落库部分；未落库的见 `pending_dropped`） |
| `paused` | 存储闸门：清理跟不上写入时置 1 |
| `over_budget` | 今日是否已触顶（`true` 时后续请求一律 204） |
| `pending_dropped` | 本 isolate 尚未落库的丢弃数（节流窗口内） |
| `req_limit` / `evt_limit` | 每日闸门阈值（配置缺失/非法 → 该端点直接 500，见下） |
| `retention_days` | 明细保留天数 |
| `identity_retention_days` | 登录身份字段保留天数（当前与 `RETENTION_DAYS` 相同，90 天） |
| `identity_fields` | 接收端保存的身份字段列表：`["user_name","user_email"]` |
| `auth_enabled` | 账号/离线许可认证是否配置可用：**只看 `OTP_HMAC_SECRET` 与 `LEASE_SIGNING_KEY` 是否都已配置且 `LEASE_SIGNING_KEY` 可解析为 P-256 JWK**；不反映 `RESEND_API_KEY` / `MAIL_FROM` / `MAIL_REPLY_TO` 缺失（邮件发信配置不足时 `auth_enabled` 仍可能为 `true`，但 OTP 发码会按既有错误码失败） |
| `lease_pubkey` | 离线许可验签公钥（P-256 SEC1 base64url，65 字节）；`auth_enabled=false` 或密钥解析失败时为 `null`，绝不暴露私钥 |
| `rate_limit_per_min` / `rate_limit_scope` | 每 isolate 速率限流阈值与作用域（`per-isolate`） |
| `device_limit_per_hour` / `device_limit_scope` | 每设备每小时上报限流阈值与作用域（`per-isolate` 内存计数） |
| `version_dimension_mode` | 版本维度口径：`raw`（按事件自带版本）或 `by_device_max`（每设备归到最新已知版本） |
| `backlog_limit_rows` / `backlog_limit_source` | 存储闸门阈值（行数）及其来源（`config`/`legacy`/`default`） |
| `backlog_rows` | 当前**超期未清**的行数（存储闸门的真实判据；读 cron 缓存的健康快照） |
| `store_mb` / `store_mb_source` | 库占用（MB）与来源（`page_count`/`estimated`/`unavailable`；读 cron 缓存的健康快照） |
| `health_cache_updated_at` | 健康快照缓存写入时间（Unix 秒；缓存缺失/表缺失时为 `null`） |
| `health_cache_stale` | 健康快照是否不可用/已过期（`true` 时上面的 `store_mb`/`backlog_rows`/反馈计数/`device_version_*` 统计字段降级为默认值） |
| `feedback_enabled` | 应用内反馈通道是否开启（由 `FEEDBACK_ENABLED` 决定，默认 `true`） |
| `feedback_today` / `feedback_total` / `feedback_open` | 今日 / 累计 / 待处理（`status='open'`）反馈条数（只读观测；读 cron 缓存的健康快照，缓存缺失/过期/表缺失时报 0，不让 healthz 挂掉） |
| `feedback_gate_count` / `feedback_gate_limit` | 反馈独立日闸门今日已受理数 / 上限（`FEEDBACK_GATE_PER_DAY`） |
| `feedback_gate_paused` | 反馈通道是否因存储闸门 `paused=1` 停收 |
| `feedback_retention_days` | 反馈/截图保留天数（默认 90） |
| `feedback_cleanup_delete_enabled` | cron 是否真正执行反馈删除（`false` = 仅 dry-run 计数，owner 确认后才置 `1`） |
| `device_version_retention_days` | `device_version` 保留期口径天数（与 `RETENTION_DAYS` 一致） |
| `device_version_cleanup_candidates` | 按保留期口径可清理的 `device_version` 条数（只读统计，默认不删；读 cron 缓存的健康快照） |
| `device_version_oldest_updated_at` | 可清理候选中最老的 `updated_at`（Unix 秒；无候选/缓存降级为 `null`） |
| `device_version_cleanup_delete_enabled` | cron 是否真正执行 `device_version` 删除（默认 `false` = 仅 dry-run 计数，owner 确认后才可置 `1`） |

⚠️ **`store_limit_mb` 字段已移除** —— 它回显的是一个**从来没生效过**的「MB 预算」
（旧的 `GATE_STORE_MAX_MB` 从未被代码用来判过），留着只会让运维以为有存储预算在把关。
现在真实库大小改由 `store_mb` 只读暴露；`store_mb_source` 说明它是精确值还是估算值。

⚠️ **D1 不允许 `PRAGMA page_count`**（实测报 `D1_ERROR: not authorized: SQLITE_AUTH`），
所以线上 `store_mb` 通常是 `estimated`（按内容长度估算，不含索引/数字列开销，偏低）。
PRAGMA 探测结果按 isolate 记忆：失败后不再每次重试，只 `logOnce` 告警一次。
`estimated` 口径包含 `events`（含 `user_id` 列）、`first_seen`、`daily_rollup`、`feedbacks`、
`feedback_screenshots`（含 base64）、`device_version`、`users`（含 `avatar_data` 头像）、`gate`、
`auth_tokens`、`verification_codes`、`auth_rate_limits`；逐表独立估算，任一表/列尚未迁移只跳过该表并记一次告警，
其余表仍计入，不让整个估算变成 `unavailable`。

⚠️ **`/healthz` 不再在请求热路径做重统计**：`store_mb`、`backlog_rows`、反馈计数、
`device_version` 清理候选等由每日 cron 计算后写入 `health_cache`（`key='healthz'`），
公开 `/healthz` 只读该缓存；缓存缺失/过期（48h TTL）/表缺失/内容损坏时安全降级为固定类型默认值
（`store_mb=null`、`store_mb_source="unavailable"`、计数为 0、`health_cache_stale=true`），绝不返回 500。

### 存储闸门（`GATE_RETENTION_BACKLOG_ROWS`）

- 判据：**cron 清理完之后仍超期未清的行数 > 阈值** → `gate.paused = 1` → 后续上报一律 204。
- 旧变量 `GATE_STORE_MAX_MB`（单位 MB）已废弃 —— 它从来没有真正按 MB 判过，是个死旋钮。
  代码仍**容忍**它存在（当作行数阈值的兼容别名，日志里会提示废弃），但新配置请用
  `GATE_RETENTION_BACKLOG_ROWS`（当前 1000 行）。
- 变量缺失时代码用保守默认值 1000 行并 `console.error` 提示要显式配置 —— **不会因为没配就让闸门失效**。

### 配置错误一律响亮失败

`GATE_REQ_DAY` / `GATE_EVT_DAY` / `RETENTION_DAYS` / `RATE_LIMIT_PER_MIN` /
`GATE_RETENTION_BACKLOG_ROWS` 缺失或非法（`NaN`、≤0、非数字）时：

- `/api/send` 与 `/healthz` 返回 **500 + `{"error":"misconfigured","variable":"..."}`**；
- `console.error` 打出**是哪个变量**（不回显任何密钥）；
- 不再出现「`Number(undefined)` = NaN → 比较恒为 false → **整个成本刹车无声消失**」。

## 看板指标的**去重口径各不相同**（别当成互相矛盾）

| 指标 | 去重口径 | 说明 |
|---|---|---|
| `dau` | `COUNT(DISTINCT device_id) WHERE name='app_opened'` | **只**统计发过 `app_opened` 的设备 |
| `new_users` | `COUNT(*) FROM first_seen` | 只由 `app_installed` 建立，一条设备一行 |
| `events` | `COUNT(*)` 去重事件数 | 按 `event_id` 去重（幂等键） |
| `version` 维度 | `COUNT(DISTINCT device_id)` **所有事件** | 发过**任意**事件的设备数 |

> ⚠️ **`version` 的值可以大于 `dau`** —— 一台设备发了 `feature_batch` 但没发 `app_opened`
> → 计入 `version`、不计入 `dau`。这不是矛盾，是两个指标定义不同。
> （实测同一批数据：version 157 / dau 136。）

> ⚠️ 派生幂等键 = `id + name + **tag** + ts`（客户端自带 `event_id` 时以客户端的为准）。
> 加上 tag 是因为客户端时间戳只到**秒**：同一秒内发 `perf_batch` 的 `sec` 与 `min`
> 会撞同一个键 → `INSERT OR IGNORE` 静默丢掉第二条 → 性能分布系统性少算。

## 部署步骤

```bash
# 0) 授权（二选一）
wrangler login                          # 交互式，需在浏览器确认
# 或 export CLOUDFLARE_API_TOKEN=...     # 需含 Account Workers Scripts Edit + D1 Edit

# 1) 建 D1，并把真实标识写进**本地配置**（⚠️ 不是 wrangler.toml）
wrangler d1 create telemetry-db
cp wrangler.toml.example wrangler.local.toml
#    → 在 wrangler.local.toml 里填 account_id 与 database_id
#    ⚠️ wrangler.local.toml 不入仓（见 .gitignore）；仓库里的 wrangler.toml 是
#       **公开版**，account_id / database_id 一律是占位符，真实值永远不进版本库。

# 2) 建表（⚠️ 认准 local/remote 后缀，别建错库）
npm run db:init:remote                 # 打到生产 D1（绑定名 DB + wrangler.local.toml；等价 wrangler d1 execute DB --remote --config wrangler.local.toml --file schema.sql）
npm run db:init:local                  # 只建到本地 miniflare 库（开发用；配置取自 wrangler.local.toml）

# 3) 设置必需的 CF secrets（都不进 vars、不进仓库；本地开发写进 .dev.vars）
wrangler secret put DASHBOARD_TOKEN    # 看板/管理 API 口令
wrangler secret put INGEST_KEY         # 上报端共享密钥 → 客户端要用它
wrangler secret put OTP_HMAC_SECRET    # 验证码 HMAC-SHA256 密钥（高熵随机串）
wrangler secret put LEASE_SIGNING_KEY  # 离线许可签名 P-256 私钥：单行 JSON JWK（kty=EC, crv=P-256, 含 x/y/d base64url）
wrangler secret put RESEND_API_KEY     # Resend 邮件 API key（邮箱验证码发信用）

#    缺失时的行为（fail closed，不静默放行）：
#      - 缺 OTP_HMAC_SECRET 或缺 RESEND_API_KEY（且未在本地开 DEV_OTP_ECHO=1）→
#        POST /api/auth/otp/send 返回 500 EMAIL_NOT_CONFIGURED（消息分别为「服务端认证密钥未配置」/
#        「服务端邮件发送服务尚未配置」）；
#      - 缺 OTP_HMAC_SECRET 或 LEASE_SIGNING_KEY → POST /api/auth/otp/verify 返回 500 INVALID_INPUT；
#        缺/坏 LEASE_SIGNING_KEY 还会让 /api/auth/refresh 等许可签发路径 500；
#      - /healthz 的 auth_enabled 只看 OTP_HMAC_SECRET 与 LEASE_SIGNING_KEY 是否都已配置且
#        LEASE_SIGNING_KEY 可解析为 P-256 JWK（不反映 RESEND_API_KEY 缺失）；不可用时 lease_pubkey=null。
#      - LEASE_SIGNING_KEY 是最高敏感凭据（含私钥 d），绝不入库/打印日志；示例形态见 .dev.vars.example。
#      - DEV_OTP_ECHO=1 仅限本地 .dev.vars / 单测联调（会回显 dev_otp 且不真正发信），
#        ⚠️ 生产严禁配置（不要放进 wrangler.local.toml [vars]，也不要 wrangler secret put）。
#
# 3b) 可选：验证码邮件发信地址（MAIL_FROM / MAIL_REPLY_TO，走 [vars] 不是 secret）
#     不配 = 保持现状（noreply@misakanet.org、不带 reply_to）。取值与上线顺序见
#     wrangler.toml.example 的 [vars] 注释：发信子域在 Resend 验证 + SPF/DKIM/DMARC 配好之前不要设。

# 4) 部署（用本地配置，仓库里的 wrangler.toml 是脱敏公开版）
npx wrangler deploy --config wrangler.local.toml

# 5) 挂自定义域（Dashboard → rbc-telemetry → Settings → Domains & Routes
#    → Add Custom Domain → telemetry.misakanet.org）
#    或：POST /accounts/{acct}/workers/domains

# 6) 回填软件端常量
#    TELEMETRY_DEFAULT_ENDPOINT = "https://telemetry.misakanet.org/api/send"
#    TELEMETRY_INGEST_KEY       = "<部署方下发的 INGEST_KEY>"
```

**部署后必做**（不做不算部署完成，见计划书 §5.6）：

1. `curl /api/send` 合法报文 **带 `X-Ingest-Key`** → 200；不带 → 401；非法报文 → 400。
2. **用真实客户端 UA 打一次**：`User-Agent: robot-backup-checker-telemetry` → 必须 **200，不能 403/503**
   （zone 级 Bot Fight Mode / WAF 会连坐子域，被拦即静默丢数据）。
3. 闸门演练：把当日 `gate.req_count` 打满 → 再发 → 期望 **204**。
4. `curl /healthz` → 能看到 req/evt/dropped/paused，且 `req_count` **与实际受理请求数一致**
   （计数没落库 = 看板与告警线全部失灵，是最容易漏掉的静默故障）。
5. 登记进 MisakaNet 的 worker 清单与 `test_worker_compat_dates.py`（compat_date 需 < 1 年）。

## 本地开发

```bash
npm install                 # 装依赖（含 wrangler，见下）
cp .dev.vars.example .dev.vars   # 填 INGEST_KEY / DASHBOARD_TOKEN / OTP_HMAC_SECRET / LEASE_SIGNING_KEY / RESEND_API_KEY（按需）
cp wrangler.toml.example wrangler.local.toml  # 填 account_id / database_id（本地 D1 绑定要靠它）
npm run db:init:local       # 建本地库
npm run dev                 # 起本地 Worker
npm run db:query:local -- "SELECT COUNT(*) FROM events"

# 离线检查/单测（不需要 CF 凭据或生产访问；node:sqlite 内存 D1）
npm run check                 # tsc --noEmit
npm test                      # node --experimental-transform-types --test ...
```

⚠️ **本地开发要用 `--config wrangler.local.toml`**：
仓库里的 `wrangler.toml` 是**脱敏公开版**，`database_id` 是占位符，D1 绑定解析不了。
本地跑请显式指定本地配置：

```bash
npx wrangler dev --local --port 8788 --compatibility-date 2026-07-21 --config wrangler.local.toml
```

（`wrangler.local.toml` 不入仓；它只在本机存在，真实 CF 标识永远不进版本库。）

⚠️ **本机 `wrangler dev` 需要显式降 compatibility_date**：
当前 wrangler 4.112.0 自带的 workerd 最高只支持 `2026-07-21`，而 `wrangler.toml` 里是
`2026-10-01`，直接 `npm run dev` 会报
`This Worker requires compatibility date "2026-10-01", but the newest date supported by this server binary is "2026-07-21"`。
本地跑请用：

```bash
npx wrangler dev --local --port 8788 --compatibility-date 2026-07-21 --config wrangler.local.toml
```

（只影响本地开发会话，不改 `wrangler.toml`、不影响线上。workerd 追上兼容日期后可去掉该参数。）

### 依赖与 lockfile

- `wrangler` 已进 `devDependencies`（锁 `4.112.0`，与本机全局版一致），不再依赖全局安装。
- `package-lock.json` 已用 `https://registry.npmjs.org/` 重新生成（不再指向 `registry.npmmirror.com`）。
- 本机 GitHub 直连超时、npm 走代理；安装需要代理时：
  ```bash
  npm_config_proxy=http://127.0.0.1:7890 npm_config_https_proxy=http://127.0.0.1:7890 npm install
  ```
- ⚠️ 本机 `NODE_ENV=production` 会让 npm 跳过 devDependencies（装出来是空的）→ 安装时加 `--include=dev`。
- ⚠️ `wrangler@4.112.0` 的 `peerOptional` 要求 `@cloudflare/workers-types@^5.x`，而本项目按
  compatibility_date 锁 `4.20260702.1` → 需要 `--legacy-peer-deps` 安装（peer 是可选的，不影响运行）。

## 还没做完的

- [ ] `/api/export` 明细 CSV（第二阶段；**反馈 CSV `/api/export/feedbacks` 已实现**）
- [ ] 看板卡片细分（当前是通用表格，可按 metric/dim 渲染成卡片）
- [ ] zone 级 Bot/WAF 例外配置（若「部署后必做」第 2 条检测到 403）
- [ ] 内网 GitLab 仓库整体迁移 + 独立 Environment（接收端 CI 已加 `telemetry-ci.yml`）
- [ ] 反馈保留期**生产真删**需 owner 确认阈值后启用 `FEEDBACK_RETENTION_DELETE=1`（代码默认 dry-run）
- [ ] `device_version` 保留期清理：v1.18 已加 dry-run 只计数（默认绝不删）并纳入 `store_mb` 估算；生产真删待 owner 确认后启用 `DEVICE_VERSION_RETENTION_DELETE=1`
- [ ] 新配置项 `FEEDBACK_*` 需 owner 在部署配置中确认取值（尤其 `FEEDBACK_GATE_PER_DAY` 与保留期开关）
- [ ] **验证码邮件发信地址切换**（owner）：① 在 Resend 验证发信子域（建议 `mail.misakanet.org`）并配好该子域的
      SPF/DKIM/DMARC → ② 在部署配置 `[vars]` 设 `MAIL_FROM = "机器人程序检查&转换工具 <login@mail.misakanet.org>"`
      （本地部分须可收信、**不得含 no-reply**）与 `MAIL_REPLY_TO`（如 `support@misakanet.org`）→ ③ 部署。
      ⚠️ 顺序不能反：from 指向未验证域名时 Resend 拒发，验证码邮件全量失败。代码缺省仍是 no-reply 根域（现状）。

## 六个容易踩的点

1. **闸门计数必须每请求落库**：曾用「isolate 内攒够 100 条再落库」省写行，实测请求分散在多个
   isolate，谁都攒不到 100 条 → D1 计数永远为空 → 看板与告警线读到的永远是 0。
   现在计数与事件写入放进**同一个 batch**：不增加往返次数，只多 1 行写，换来全局精确。
2. **`INSERT OR IGNORE` + 唯一索引 = 幂等**：补发风暴重放不重复计数、不重复计费。
   派生键必须含 **tag**（见上）。
3. **删除也计写额度**：稳态下每日删除量 ≈ 每日插入量，写成本约为"事件数 × 4 行"。
4. **丢弃路径不能每条都写 D1**：洪峰期那会让账单暴涨（违背判据 8「账单不增长」）。
   计数在内存累加、按 2s 窗口批量落库；且写失败**必须吞掉**——抛错会变成 503，
   客户端就会重试入队，正好和降级目的相反。（但失败要 `console.error` 留痕，不能静默。）
5. **CF 的 Bot 规则会连坐子域**（2026-10-28 实测）：`User-Agent: Python-urllib/3.12` 被
   Browser Integrity Check 拦成 **403 / 错误码 1010**；真实客户端 UA、curl、浏览器 UA、
   python-requests、Wget、Java、无 UA 均 200。**1010 说明请求根本没到 Worker**，
   不是 Worker 的问题。运维脚本用 urllib 时要显式带 UA。
6. **配置错了要响亮，不能静默**：本 Worker 存在的意义就是「一个刹车」。
   `Number(undefined)` = `NaN` → 所有比较恒为 false → 刹车无声消失，运营看到「一切正常」，
   账单在涨。所以配置非法一律 500 + `console.error` 打出变量名。
