/**
 * 测试用 D1 适配器：用 node:sqlite 在内存里跑真 SQL。
 *
 * 为什么不用「假 D1」：反馈链路要验的是**幂等**（同 feedback_id 重提不重复入库）、
 * **状态更新**、**外键级联**、**CSV 导出**这些「跟真实数据库行为有关」的语义。
 * 假对象只能验 SQL 字符串，验不了语义。用真 SQLite 跑一遍才算数。
 *
 * 只实现本仓用到的那部分 D1 API：prepare/bind/run/first/all/batch。
 */

import { DatabaseSync, type StatementSync } from "node:sqlite";

export interface D1AdapterOptions {
  /**
   * 并发用例用：每次 SQL 执行前让出一次宏任务（setImmediate），
   * 模拟 D1 网络往返的 await 交错，让 Promise.all 的多个 handler
   * 真正停在语句边界之间（语句本身仍由 node:sqlite 同步原子执行）。
   * 默认关闭，保持既有单测调度不变。
   */
  interleave?: boolean;
}

async function yieldToEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

export class D1Statement {
  private values: unknown[] = [];

  constructor(
    private readonly db: DatabaseSync,
    private readonly stmt: StatementSync,
    readonly sql: string,
    private readonly options: D1AdapterOptions = {},
  ) {}

  bind(...values: unknown[]): D1Statement {
    this.values = values;
    return this;
  }

  private args(): unknown[] {
    return this.values.map((v) => (v === undefined ? null : v));
  }

  private async waitTurn(): Promise<void> {
    if (this.options.interleave) await yieldToEventLoop();
  }

  runSync(): { success: boolean; meta: { changes: number; last_rowid: number } } {
    const r = this.stmt.run(...this.args());
    return { success: true, meta: { changes: Number(r.changes), last_rowid: Number(r.lastInsertRowid) } };
  }

  async run(): Promise<{ success: boolean; meta: { changes: number; last_rowid: number } }> {
    await this.waitTurn();
    return this.runSync();
  }

  async first<T>(): Promise<T | null> {
    await this.waitTurn();
    const row = this.stmt.get(...this.args());
    return (row === undefined ? null : (row as T));
  }

  async all<T>(): Promise<{ results: T[] }> {
    await this.waitTurn();
    return { results: this.stmt.all(...this.args()) as T[] };
  }
}

export class D1Memory {
  readonly db: DatabaseSync;

  constructor(schemaSql: string, private readonly options: D1AdapterOptions = {}) {
    this.db = new DatabaseSync(":memory:");
    this.db.exec(schemaSql);
  }

  prepare(sql: string): D1Statement {
    return new D1Statement(this.db, this.db.prepare(sql), sql, this.options);
  }

  async batch(statements: D1Statement[]): Promise<Array<{ success: boolean; meta?: { changes: number; last_rowid: number } }>> {
    // 模拟 D1 batch 的事务原子性：语句在 BEGIN/COMMIT 之间同步连续执行，不让出事件循环。
    this.db.exec("BEGIN");
    try {
      const out: Array<{ success: boolean; meta?: { changes: number; last_rowid: number } }> = [];
      for (const s of statements) {
        const result = s.runSync();
        out.push({ success: true, meta: result.meta });
      }
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }
}

/** 造一个「像 D1Database」的测试环境对象。 */
export function makeD1(
  schemaSql: string,
  options: D1AdapterOptions = {},
): { db: D1Memory; asD1: D1Database } {
  const db = new D1Memory(schemaSql, options);
  return { db, asD1: db as unknown as D1Database };
}
