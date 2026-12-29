#!/usr/bin/env node
/**
 * D1 迁移助手（零依赖）。
 *
 * SQLite 的 `ALTER TABLE ADD COLUMN` 不支持 `IF NOT EXISTS`，重复执行会报
 * duplicate column，且在同一个 --file 里还可能阻断后续表的补列。
 * 本脚本按固定顺序应用 migrations/ 下全部迁移，并在每条 ALTER 前对**对应表**
 * 先查 `pragma_table_info`：列已存在则跳过（不报错、不阻断另一张表），缺列才执行。
 *
 * 用法（参数必须是绑定名 DB，不能写数据库名 telemetry-db —— 后者会忽略 --config）：
 *   node scripts/d1-migrate.mjs --remote --config wrangler.local.toml --db DB
 *   node scripts/d1-migrate.mjs --remote --config wrangler.test.toml  --db DB
 *   node scripts/d1-migrate.mjs --local  --config wrangler.local.toml --db DB
 *   node scripts/d1-migrate.mjs --remote --config wrangler.local.toml --db DB \
 *     --file migrations/2026-12-25-add-user-id-columns.sql
 *
 * 同时导出纯函数供离线单测（node:sqlite）使用，保证测试跑的就是这条迁移链。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RECEIVER_ROOT = path.resolve(HERE, "..");

/** 旧库升级的固定顺序（README「现有 D1 的迁移与上线顺序」与本表保持一致）。 */
export const MIGRATIONS = [
  "migrations/2026-12-25-add-auth-tables.sql",
  "migrations/2026-12-25-add-user-identity.sql",
  "migrations/2026-12-25-add-feedback.sql",
  "migrations/2026-12-25-add-user-id-columns.sql",
  "migrations/2026-12-29-add-health-cache.sql",
];

/**
 * 把 SQL 文本拆成语句：跳过注释、只在引号外的分号切分。
 * 不依赖 sqlite3 内部解析器，纯 JS 可离线单测。
 */
export function splitSqlStatements(sql) {
  const statements = [];
  let current = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      current += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i += 2;
      current += " ";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      current += ch;
      i++;
      while (i < sql.length) {
        const c = sql[i];
        current += c;
        i++;
        if (c === quote) {
          if (sql[i] === quote) {
            current += sql[i];
            i++;
          } else {
            break;
          }
        }
      }
      continue;
    }
    if (ch === ";") {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = "";
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

const IDENT = String.raw`(?:"([^"]+)"|\x60([^\x60]+)\x60|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_$]*))`;
const ALTER_ADD_COLUMN_RE = new RegExp(
  String.raw`^ALTER\s+TABLE\s+${IDENT}\s+ADD\s+(?:COLUMN\s+)?${IDENT}`,
  "i",
);

/** 识别 `ALTER TABLE <table> ADD [COLUMN] <column> ...` 语句；不是则返回 null。 */
export function parseAlterAddColumn(statement) {
  const m = ALTER_ADD_COLUMN_RE.exec(statement.trim());
  if (!m) return null;
  const table = m[1] ?? m[2] ?? m[3] ?? m[4];
  const column = m[5] ?? m[6] ?? m[7] ?? m[8];
  if (!table || !column) return null;
  return { table, column };
}

function quoteIdent(name) {
  return '"' + name.replaceAll('"', '""') + '"';
}

/**
 * 在 node:sqlite DatabaseSync 上应用一份迁移 SQL（测试与离线复用）。
 * 对 ALTER ADD COLUMN 逐表检查 pragma_table_info；列已存在跳过，缺列才执行。
 * 表不存在时报清晰错误（提示检查迁移顺序），不会静默跳过。
 */
export function applySqlToSqlite(db, sql) {
  const applied = [];
  const skipped = [];
  for (const statement of splitSqlStatements(sql)) {
    const alter = parseAlterAddColumn(statement);
    if (!alter) {
      db.exec(statement);
      continue;
    }
    const cols = db.prepare(`PRAGMA table_info(${quoteIdent(alter.table)})`).all();
    if (cols.length === 0) {
      throw new Error(
        `迁移失败：表 ${alter.table} 不存在，无法 ADD COLUMN ${alter.column}（请按 README 顺序先建表）`,
      );
    }
    if (cols.some((c) => c.name === alter.column)) {
      skipped.push(`${alter.table}.${alter.column}`);
      continue;
    }
    db.exec(statement);
    applied.push(`${alter.table}.${alter.column}`);
  }
  return { applied, skipped };
}

/** 按固定顺序读取并应用所有（或指定的）迁移文件到 node:sqlite。 */
export function applyMigrationsToSqlite(db, files = MIGRATIONS, baseDir = RECEIVER_ROOT) {
  const result = [];
  for (const rel of files) {
    const sql = fs.readFileSync(path.resolve(baseDir, rel), "utf8");
    const outcome = applySqlToSqlite(db, sql);
    result.push({ file: rel, ...outcome });
  }
  return result;
}

// ── wrangler CLI 驱动（仅直接执行本文件时用）──────────────────
function parseCliArgs(argv) {
  const opts = { remote: false, local: false, config: null, db: "DB", file: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--remote") opts.remote = true;
    else if (arg === "--local") opts.local = true;
    else if (arg === "--config") opts.config = argv[++i];
    else if (arg === "--db") opts.db = argv[++i];
    else if (arg === "--file") opts.file = argv[++i];
    else if (arg === "-h" || arg === "--help") opts.help = true;
    else throw new Error(`未知参数：${arg}（--help 查看用法）`);
  }
  return opts;
}

function usage() {
  return `用法：
  node scripts/d1-migrate.mjs --remote|--local [--config wrangler.local.toml] [--db DB] [--file migrations/<name>.sql]

说明：
  - 不传 --file 时按固定顺序应用全部 5 条迁移（幂等，可重复执行）。
  - --db 传 D1 绑定名（默认 DB），不要写数据库名 telemetry-db（会忽略 --config 打到生产库）。
  - 测试库：--remote --config wrangler.test.toml --db DB
  - 生产库：--remote --config wrangler.local.toml --db DB`;
}

function resolveWranglerInvocation() {
  const localJs = path.join(RECEIVER_ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
  if (fs.existsSync(localJs)) {
    return { cmd: process.execPath, prefix: [localJs] };
  }
  return {
    cmd: process.platform === "win32" ? "npx.cmd" : "npx",
    prefix: ["wrangler"],
    shell: process.platform === "win32",
  };
}

function runWrangler(args) {
  const inv = resolveWranglerInvocation();
  const res = spawnSync(inv.cmd, [...inv.prefix, ...args], {
    cwd: RECEIVER_ROOT,
    encoding: "utf8",
    shell: inv.shell ?? false,
    env: process.env,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(
      `wrangler 执行失败（exit ${res.status}）：\n${res.stderr || ""}${res.stdout || ""}`,
    );
  }
  return res.stdout ?? "";
}

function parseWranglerJson(stdout) {
  const text = stdout.trim();
  if (!text) return [];
  const start = text.search(/[[{]/);
  if (start < 0) return [];
  const parsed = JSON.parse(text.slice(start));
  const rows = [];
  const pushRows = (value) => {
    if (!value) return;
    if (Array.isArray(value)) {
      for (const item of value) pushRows(item);
    } else if (Array.isArray(value.results)) {
      rows.push(...value.results);
    } else if (typeof value === "object" && "name" in value) {
      rows.push(value);
    }
  };
  pushRows(parsed);
  return rows;
}

function createRunner(opts) {
  const base = ["d1", "execute", opts.db, "--json"];
  if (opts.remote) base.push("--remote");
  if (opts.local) base.push("--local");
  if (opts.config) base.push("--config", opts.config);

  const query = (sql) => parseWranglerJson(runWrangler([...base, "--command", sql]));
  const executeSql = (sql) => {
    const tmp = path.join(
      os.tmpdir(),
      `rbc-d1-migrate-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.sql`,
    );
    try {
      fs.writeFileSync(tmp, sql);
      runWrangler([...base, "--file", tmp]);
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
  };
  const executeStatement = (statement) => {
    const tmp = path.join(
      os.tmpdir(),
      `rbc-d1-migrate-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.sql`,
    );
    try {
      fs.writeFileSync(tmp, statement + ";\n");
      // 单条 ALTER 用 --file 避免把 SQL 拼进命令行（跨平台/引号安全）
      runWrangler([...base, "--file", tmp]);
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
  };
  return { query, executeSql, executeStatement };
}

function applyFileViaWrangler(runner, relPath) {
  const sql = fs.readFileSync(path.resolve(RECEIVER_ROOT, relPath), "utf8");
  const statements = splitSqlStatements(sql);
  let pending = [];
  const applied = [];
  const skipped = [];

  const flushPending = () => {
    if (pending.length === 0) return;
    runner.executeSql(pending.join(";\n") + ";\n");
    pending = [];
  };

  for (const statement of statements) {
    const alter = parseAlterAddColumn(statement);
    if (!alter) {
      pending.push(statement);
      continue;
    }
    flushPending();
    const cols = runner.query(`PRAGMA table_info(${quoteIdent(alter.table)})`);
    if (cols.length === 0) {
      throw new Error(
        `迁移失败：表 ${alter.table} 不存在，无法 ADD COLUMN ${alter.column}（请按 README 顺序先建表）`,
      );
    }
    if (cols.some((c) => c.name === alter.column)) {
      skipped.push(`${alter.table}.${alter.column}`);
      continue;
    }
    runner.executeStatement(statement);
    applied.push(`${alter.table}.${alter.column}`);
  }
  flushPending();
  return { file: relPath, applied, skipped };
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(usage());
    return;
  }
  if (!opts.remote && !opts.local) {
    throw new Error("必须指定 --remote 或 --local（避免误打库）\n\n" + usage());
  }
  if (opts.remote && opts.local) {
    throw new Error("--remote 与 --local 不能同时指定");
  }
  if (!opts.db) throw new Error("--db 不能为空（应传绑定名 DB）");
  if (opts.db === "telemetry-db") {
    throw new Error(
      "参数必须是绑定名 DB，不能写数据库名 telemetry-db（wrangler 按账号内库名解析、忽略 --config，会误打生产库）",
    );
  }

  let files = MIGRATIONS;
  if (opts.file) {
    const rel = path.normalize(opts.file).replaceAll("\\", "/");
    if (!MIGRATIONS.includes(rel)) {
      throw new Error(
        `未知迁移文件：${opts.file}\n可用文件：\n  - ${MIGRATIONS.join("\n  - ")}`,
      );
    }
    files = [rel];
  }

  const runner = createRunner(opts);
  for (const rel of files) {
    const outcome = applyFileViaWrangler(runner, rel);
    const appliedText = outcome.applied.length ? `新增 ${outcome.applied.join(", ")}` : "无新增列";
    const skippedText = outcome.skipped.length ? `；已存在跳过 ${outcome.skipped.join(", ")}` : "";
    console.log(`[d1-migrate] ${rel}：${appliedText}${skippedText}`);
  }
  console.log(`[d1-migrate] 完成（${opts.remote ? "remote" : "local"}，绑定 ${opts.db}，共 ${files.length} 个文件；可重复执行）`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`[d1-migrate] 失败：${err?.message ?? err}`);
    process.exit(1);
  }
}
