import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const migration = readFileSync(new URL("../migrations/2026-12-25-add-feedback.sql", import.meta.url), "utf8");

function columns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
}

test("反馈迁移建出两张表且字段齐全", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(migration);
  assert.ok(columns(db, "feedbacks").includes("feedback_id"));
  assert.ok(columns(db, "feedbacks").includes("user_id"), "feedbacks 缺列 user_id（feedback.ts INSERT 需要）");
  for (const col of [
    "device_id", "kind", "title", "description", "contact", "reporter",
    "user_name", "user_email", "user_id", "app_version", "os_info", "page", "last_error",
    "screenshot_cnt", "status", "admin_note", "created_at", "updated_at",
  ]) {
    assert.ok(columns(db, "feedbacks").includes(col), `feedbacks 缺列 ${col}`);
  }
  for (const col of ["feedback_id", "name", "content_type", "data_base64", "size_bytes"]) {
    assert.ok(columns(db, "feedback_screenshots").includes(col), `feedback_screenshots 缺列 ${col}`);
  }
  db.close();
});

test("反馈迁移是幂等的：重复执行不报错、不丢数据", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(migration);
  db.exec(
    `INSERT INTO feedbacks (feedback_id, title, description, created_at, updated_at)
     VALUES ('f-1','标题','正文',1,1)`,
  );
  db.exec(migration);
  db.exec(migration);
  const row = db.prepare("SELECT title FROM feedbacks WHERE feedback_id='f-1'").get();
  assert.equal(row.title, "标题");
  db.close();
});

test("新库 schema 直接含反馈表（不用再跑迁移）", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(schema);
  assert.ok(columns(db, "feedbacks").includes("feedback_id"));
  assert.ok(columns(db, "feedback_screenshots").includes("data_base64"));
  db.close();
});

test("反馈主键冲突会被幂等键挡住（ON CONFLICT DO NOTHING）", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(migration);
  const ins = db.prepare(
    `INSERT INTO feedbacks (feedback_id, title, description, created_at, updated_at)
     VALUES (?,?,?,?,?) ON CONFLICT(feedback_id) DO NOTHING`,
  );
  const first = ins.run("f-1", "标题", "正文", 1, 1);
  const second = ins.run("f-1", "标题", "正文", 1, 1);
  assert.equal(Number(first.changes), 1);
  assert.equal(Number(second.changes), 0);
  const c = db.prepare("SELECT COUNT(*) AS c FROM feedbacks").get();
  assert.equal(Number(c.c), 1);
  db.close();
});
