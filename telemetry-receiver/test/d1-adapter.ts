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

export class D1Statement {
  private values: unknown[] = [];

  constructor(private readonly db: DatabaseSync, private readonly stmt: StatementSync, readonly sql: string) {}

  bind(...values: unknown[]): D1Statement {
    this.values = values;
    return this;
  }

  private args(): unknown[] {
    return this.values.map((v) => (v === undefined ? null : v));
  }

  async run(): Promise<{ success: boolean; meta: { changes: number; last_rowid: number } }> {
    const r = this.stmt.run(...this.args());
    return { success: true, meta: { changes: Number(r.changes), last_rowid: Number(r.lastInsertRowid) } };
  }

  async first<T>(): Promise<T | null> {
    const row = this.stmt.get(...this.args());
    return (row === undefined ? null : (row as T));
  }

  async all<T>(): Promise<{ results: T[] }> {
    return { results: this.stmt.all(...this.args()) as T[] };
  }
}

export class D1Memory {
  readonly db: DatabaseSync;

  constructor(schemaSql: string) {
    this.db = new DatabaseSync(":memory:");
    this.db.exec(schemaSql);
  }

  prepare(sql: string): D1Statement {
    return new D1Statement(this.db, this.db.prepare(sql), sql);
  }

  async batch(statements: D1Statement[]): Promise<Array<{ success: boolean }>> {
    this.db.exec("BEGIN");
    try {
      const out: Array<{ success: boolean }> = [];
      for (const s of statements) {
        await s.run();
        out.push({ success: true });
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
export function makeD1(schemaSql: string): { db: D1Memory; asD1: D1Database } {
  const db = new D1Memory(schemaSql);
  return { db, asD1: db as unknown as D1Database };
}
