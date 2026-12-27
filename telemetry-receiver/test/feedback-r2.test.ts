import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { type Env } from "../src/index.ts";
import { cleanupFeedback } from "../src/feedback.ts";
import { D1Memory } from "./d1-adapter.ts";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const ctx = { waitUntil() {} } as unknown as ExecutionContext;

const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";

interface StoredObject {
  bytes: Uint8Array;
  httpMetadata?: { contentType?: string };
}

class MockR2Bucket {
  objects = new Map<string, StoredObject>();
  failDeleteKeys = new Set<string>();
  failGet = false;

  async put(
    key: string,
    value: unknown,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<void> {
    let bytes: Uint8Array;
    if (typeof value === "string") {
      bytes = new TextEncoder().encode(value);
    } else if (value instanceof Uint8Array) {
      bytes = new Uint8Array(value);
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value.slice(0));
    } else if (ArrayBuffer.isView(value)) {
      const view = value as ArrayBufferView;
      bytes = new Uint8Array(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength));
    } else {
      throw new Error("unsupported mock put value");
    }
    this.objects.set(key, { bytes, httpMetadata: options?.httpMetadata });
  }

  async get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null> {
    if (this.failGet) throw new Error("mock get failure");
    const obj = this.objects.get(key);
    if (!obj) return null;
    return {
      arrayBuffer: async () => obj.bytes.buffer.slice(
        obj.bytes.byteOffset,
        obj.bytes.byteOffset + obj.bytes.byteLength,
      ) as ArrayBuffer,
    };
  }

  async delete(key: string): Promise<void> {
    if (this.failDeleteKeys.has(key)) throw new Error(`mock delete failure: ${key}`);
    this.objects.delete(key);
  }
}

function makeEnv(db: D1Memory, over: Partial<Env> = {}): Env {
  return {
    DB: db as unknown as D1Database,
    WEBSITE_ID: "robot-backup-checker",
    GATE_REQ_DAY: "100000",
    GATE_EVT_DAY: "100000",
    GATE_RETENTION_BACKLOG_ROWS: "1000",
    RETENTION_DAYS: "90",
    DASHBOARD_TOKEN: "dash-secret",
    INGEST_KEY: "ingest-secret",
    RATE_LIMIT_PER_MIN: "1000",
    DEVICE_LIMIT_PER_HOUR: "1000",
    VERSION_DIMENSION_MODE: "raw",
    FEEDBACK_RATE_LIMIT_PER_MIN: "1000",
    FEEDBACK_DEVICE_LIMIT_PER_HOUR: "1000",
    FEEDBACK_NO_DEVICE_LIMIT_PER_HOUR: "1000",
    FEEDBACK_GATE_PER_DAY: "1000",
    FEEDBACK_RETENTION_DAYS: "90",
    ...over,
  };
}

function feedbackBody(over: Record<string, unknown> = {}) {
  return {
    website: "robot-backup-checker",
    feedback_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    device_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    kind: "bug",
    title: "截图测试",
    description: "验证 R2 原始字节存取与清理。",
    user_name: "张伟",
    user_email: "zhangwei@example.com",
    app_version: "6.37.0",
    os_info: "Windows 11",
    page: "设置",
    last_error: "",
    created_at: "2026-12-27T10:00:00Z",
    screenshots: [{ name: "shot.png", content_type: "image/png", data_base64: PNG_1PX }],
    ...over,
  };
}

async function post(
  db: D1Memory,
  body: unknown,
  envOver: Partial<Env> = {},
) {
  return worker.fetch(
    new Request("https://telemetry.example/api/feedback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    makeEnv(db, envOver),
    ctx,
  );
}

async function getShot(db: D1Memory, feedbackId: string, sid: number, envOver: Partial<Env> = {}) {
  return worker.fetch(
    new Request(`https://telemetry.example/api/feedbacks/${feedbackId}/screenshots/${sid}`, {
      headers: { authorization: "Bearer dash-secret" },
    }),
    makeEnv(db, envOver),
    ctx,
  );
}

function shotRows(db: D1Memory, feedbackId: string) {
  return db.db.prepare(
    "SELECT id, content_type, data_base64, size_bytes, storage, object_key FROM feedback_screenshots WHERE feedback_id=? ORDER BY id",
  ).all(feedbackId) as Array<{
    id: number;
    content_type: string;
    data_base64: string;
    size_bytes: number;
    storage: string;
    object_key: string;
  }>;
}

test("R2 写入原始字节（非 base64 ASCII），GET 逐字节相等且保留 content-type", async () => {
  const db = new D1Memory(schema);
  try {
    const bucket = new MockR2Bucket();
    const envOver = { FEEDBACK_BUCKET: bucket as unknown as R2Bucket };
    const rawPng = Buffer.from(PNG_1PX, "base64");

    const res = await post(db, feedbackBody({ feedback_id: "r2-raw-1" }), envOver);
    assert.equal(res.status, 201);
    const json = await res.json() as Record<string, unknown>;
    assert.equal(json.screenshot_count, 1);

    assert.equal(bucket.objects.size, 1);
    const objectKey = Array.from(bucket.objects.keys())[0];
    assert.match(objectKey, /^feedback\/r2-raw-1\/1-shot\.png$/);
    const stored = bucket.objects.get(objectKey)!;
    assert.deepEqual(Buffer.from(stored.bytes), rawPng);
    assert.equal(stored.bytes[0], 0x89, "首字节应是 PNG 魔数，而不是 ASCII 'i'（base64 文本）");
    assert.notDeepEqual(
      Buffer.from(stored.bytes),
      Buffer.from(PNG_1PX, "utf8"),
      "R2 对象不能是 base64 ASCII 文本",
    );
    assert.equal(stored.httpMetadata?.contentType, "image/png");

    const shots = shotRows(db, "r2-raw-1");
    assert.equal(shots.length, 1);
    assert.equal(shots[0].storage, "r2");
    assert.equal(shots[0].data_base64, "");
    assert.equal(shots[0].size_bytes, rawPng.length);

    const getRes = await getShot(db, "r2-raw-1", shots[0].id, envOver);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get("content-type"), "image/png");
    assert.match(getRes.headers.get("cache-control") ?? "", /private/);
    const got = Buffer.from(await getRes.arrayBuffer());
    assert.deepEqual(got, rawPng);
  } finally {
    db.close();
  }
});

test("R2 大图与多图（3 张）均按原始字节存取、逐张逐字节一致", async () => {
  const db = new D1Memory(schema);
  try {
    const bucket = new MockR2Bucket();
    const envOver = { FEEDBACK_BUCKET: bucket as unknown as R2Bucket };

    const makeBytes = (magic: number[], size: number, seed: number): Buffer => {
      const buf = Buffer.alloc(size);
      for (let i = 0; i < size; i++) buf[i] = (i * 31 + seed) & 0xff;
      for (let i = 0; i < magic.length; i++) buf[i] = magic[i];
      return buf;
    };
    const images = [
      { name: "big.png", content_type: "image/png", raw: makeBytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 150_000, 1) },
      { name: "two.jpg", content_type: "image/jpeg", raw: makeBytes([0xff, 0xd8, 0xff], 60_000, 2) },
      { name: "three.webp", content_type: "image/webp", raw: makeBytes([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50], 40_000, 3) },
    ];
    const body = feedbackBody({
      feedback_id: "r2-multi-1",
      screenshots: images.map((img) => ({
        name: img.name,
        content_type: img.content_type,
        data_base64: img.raw.toString("base64"),
      })),
    });
    const res = await post(db, body, envOver);
    assert.equal(res.status, 201);
    assert.equal((await res.json() as Record<string, unknown>).screenshot_count, 3);
    assert.equal(bucket.objects.size, 3);

    const rows = shotRows(db, "r2-multi-1");
    assert.equal(rows.length, 3);
    for (let i = 0; i < images.length; i++) {
      const stored = bucket.objects.get(rows[i].object_key)!;
      assert.deepEqual(Buffer.from(stored.bytes), images[i].raw, `${images[i].name} R2 原始字节应一致`);
      assert.equal(stored.httpMetadata?.contentType, images[i].content_type);
      assert.equal(rows[i].size_bytes, images[i].raw.length);

      const getRes = await getShot(db, "r2-multi-1", rows[i].id, envOver);
      assert.equal(getRes.status, 200);
      assert.equal(getRes.headers.get("content-type"), images[i].content_type);
      const got = Buffer.from(await getRes.arrayBuffer());
      assert.deepEqual(got, images[i].raw, `${images[i].name} GET 返回应逐字节一致`);
    }
  } finally {
    db.close();
  }
});

test("R2 get 缺对象返回 404；未绑定 R2 仍走 D1 且字节一致", async () => {
  const db = new D1Memory(schema);
  try {
    const bucket = new MockR2Bucket();
    const envOver = { FEEDBACK_BUCKET: bucket as unknown as R2Bucket };
    const res = await post(db, feedbackBody({ feedback_id: "r2-missing-1" }), envOver);
    assert.equal(res.status, 201);
    const row = shotRows(db, "r2-missing-1")[0];
    bucket.objects.delete(row.object_key);
    const missing = await getShot(db, "r2-missing-1", row.id, envOver);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json() as Record<string, unknown>).error, "not_found");

    // 未绑定 R2：默认 D1 路径行为不变
    const d1Res = await post(db, feedbackBody({
      feedback_id: "d1-path-1",
      device_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2",
    }));
    assert.equal(d1Res.status, 201);
    const d1Row = shotRows(db, "d1-path-1")[0];
    assert.equal(d1Row.storage, "d1");
    assert.equal(d1Row.object_key, "");
    assert.equal(d1Row.data_base64, PNG_1PX);
    const getD1 = await getShot(db, "d1-path-1", d1Row.id);
    assert.equal(getD1.status, 200);
    assert.deepEqual(Buffer.from(await getD1.arrayBuffer()), Buffer.from(PNG_1PX, "base64"));
  } finally {
    db.close();
  }
});

test("历史 base64 文本 R2 对象可按魔数判别兼容读取；普通原始字节不被误改", async () => {
  const db = new D1Memory(schema);
  try {
    const bucket = new MockR2Bucket();
    const envOver = { FEEDBACK_BUCKET: bucket as unknown as R2Bucket };
    await post(db, feedbackBody({ feedback_id: "r2-legacy-1" }), envOver);
    const row = shotRows(db, "r2-legacy-1")[0];
    // 模拟 v1.20 之前误写入的 base64 ASCII 文本
    bucket.objects.set(row.object_key, {
      bytes: new TextEncoder().encode(PNG_1PX),
      httpMetadata: { contentType: "image/png" },
    });
    const legacyRes = await getShot(db, "r2-legacy-1", row.id, envOver);
    assert.equal(legacyRes.status, 200);
    assert.deepEqual(
      Buffer.from(await legacyRes.arrayBuffer()),
      Buffer.from(PNG_1PX, "base64"),
      "可判别的历史 base64 对象应解码为原图字节",
    );

    // 非 base64 的普通原始字节（且无已知魔数）原样返回，不做误解码
    const arbitrary = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05]);
    bucket.objects.set(row.object_key, {
      bytes: arbitrary,
      httpMetadata: { contentType: "image/png" },
    });
    const rawRes = await getShot(db, "r2-legacy-1", row.id, envOver);
    assert.equal(rawRes.status, 200);
    assert.deepEqual(Buffer.from(await rawRes.arrayBuffer()), Buffer.from(arbitrary));
  } finally {
    db.close();
  }
});

test("dry-run 统计真实待删 R2 对象数（不再恒报 0）", async () => {
  const db = new D1Memory(schema);
  try {
    const now = Math.floor(Date.now() / 1000);
    const oldTs = now - 100 * 86400;
    const newTs = now - 1 * 86400;
    db.db.exec(`
      INSERT INTO feedbacks (feedback_id, device_id, kind, title, description, created_at, updated_at)
      VALUES
        ('old-r2-fb', 'd1', 'bug', '旧反馈', '旧正文', ${oldTs}, ${oldTs}),
        ('new-r2-fb', 'd2', 'bug', '新反馈', '新正文', ${newTs}, ${newTs});
      INSERT INTO feedback_screenshots (feedback_id, name, content_type, data_base64, size_bytes, storage, object_key, created_at)
      VALUES
        ('old-r2-fb', 'a.png', 'image/png', '', 10, 'r2', 'feedback/old-r2-fb/1-a.png', ${oldTs}),
        ('old-r2-fb', 'b.png', 'image/png', '', 10, 'r2', 'feedback/old-r2-fb/2-b.png', ${oldTs}),
        ('old-r2-fb', 'c.png', 'image/png', 'AAAA', 3, 'd1', '', ${oldTs}),
        ('new-r2-fb', 'new.png', 'image/png', '', 10, 'r2', 'feedback/new-r2-fb/1-new.png', ${newTs});
    `);
    const bucket = new MockR2Bucket();
    const env = makeEnv(db, { FEEDBACK_BUCKET: bucket as unknown as R2Bucket });
    const dry = await cleanupFeedback(env, { retentionDays: 90, now, dryRun: true });
    assert.equal(dry.dry_run, true);
    assert.equal(dry.feedbacks, 1);
    assert.equal(dry.screenshots, 3);
    assert.equal(dry.r2_objects, 2, "dry-run 应统计 2 个待删 R2 对象");
    assert.equal(dry.r2_failed, 0);
    assert.equal(dry.d1_cleanup_skipped, false);
    // dry-run 不删任何东西
    assert.equal((db.db.prepare("SELECT COUNT(*) AS c FROM feedbacks").get() as { c: number }).c, 2);
    assert.equal((db.db.prepare("SELECT COUNT(*) AS c FROM feedback_screenshots").get() as { c: number }).c, 4);
  } finally {
    db.close();
  }
});

test("R2 delete 抛错时不静默删 D1 元数据（保留待重试、结果可观测），重试成功后清理", async () => {
  const db = new D1Memory(schema);
  try {
    const now = Math.floor(Date.now() / 1000);
    const oldTs = now - 100 * 86400;
    db.db.exec(`
      INSERT INTO feedbacks (feedback_id, device_id, kind, title, description, created_at, updated_at)
      VALUES
        ('old-fail', 'd1', 'bug', '旧失败反馈', '正文', ${oldTs}, ${oldTs}),
        ('old-ok', 'd2', 'bug', '旧成功反馈', '正文', ${oldTs}, ${oldTs}),
        ('old-d1', 'd3', 'bug', '旧D1反馈', '正文', ${oldTs}, ${oldTs});
      INSERT INTO feedback_screenshots (feedback_id, name, content_type, data_base64, size_bytes, storage, object_key, created_at)
      VALUES
        ('old-fail', 'fail.png', 'image/png', '', 10, 'r2', 'feedback/old-fail/1-fail.png', ${oldTs}),
        ('old-ok', 'ok.png', 'image/png', '', 10, 'r2', 'feedback/old-ok/1-ok.png', ${oldTs}),
        ('old-d1', 'd1.png', 'image/png', 'AAAA', 3, 'd1', '', ${oldTs});
    `);
    const bucket = new MockR2Bucket();
    bucket.objects.set("feedback/old-fail/1-fail.png", { bytes: new Uint8Array([1]), httpMetadata: { contentType: "image/png" } });
    bucket.objects.set("feedback/old-ok/1-ok.png", { bytes: new Uint8Array([2]), httpMetadata: { contentType: "image/png" } });
    bucket.failDeleteKeys.add("feedback/old-fail/1-fail.png");
    const env = makeEnv(db, { FEEDBACK_BUCKET: bucket as unknown as R2Bucket });

    const first = await cleanupFeedback(env, { retentionDays: 90, now, dryRun: false });
    assert.equal(first.dry_run, false);
    assert.equal(first.r2_objects, 1, "成功的那个对象应计入已删");
    assert.equal(first.r2_failed, 1, "失败数应可观测");
    assert.equal(first.d1_cleanup_skipped, true);
    assert.equal(first.feedbacks, 0, "不得删任何 feedbacks 元数据");
    assert.equal(first.screenshots, 0, "不得删任何 screenshots 元数据");

    const fbCount = () => Number((db.db.prepare("SELECT COUNT(*) AS c FROM feedbacks").get() as { c: number }).c);
    const shotCount = () => Number((db.db.prepare("SELECT COUNT(*) AS c FROM feedback_screenshots").get() as { c: number }).c);
    assert.equal(fbCount(), 3);
    assert.equal(shotCount(), 3);
    assert.ok(bucket.objects.has("feedback/old-fail/1-fail.png"), "删除失败的对象仍在 R2");
    assert.ok(!bucket.objects.has("feedback/old-ok/1-ok.png"), "已成功删除的对象不在 R2");

    // 清除故障后重试（R2 delete 对已删对象幂等）：D1 元数据被清理
    bucket.failDeleteKeys.clear();
    const retry = await cleanupFeedback(env, { retentionDays: 90, now, dryRun: false });
    assert.equal(retry.r2_failed, 0);
    assert.equal(retry.d1_cleanup_skipped, false);
    assert.equal(retry.feedbacks, 3);
    assert.equal(retry.screenshots, 3);
    assert.equal(fbCount(), 0);
    assert.equal(shotCount(), 0);
    assert.equal(bucket.objects.size, 0);
  } finally {
    db.close();
  }
});

test("未绑定 R2 时清理仍正常删除 D1 反馈与截图，r2 计数为 0", async () => {
  const db = new D1Memory(schema);
  try {
    const now = Math.floor(Date.now() / 1000);
    const oldTs = now - 100 * 86400;
    const newTs = now - 1 * 86400;
    db.db.exec(`
      INSERT INTO feedbacks (feedback_id, device_id, kind, title, description, created_at, updated_at)
      VALUES
        ('d1-old', 'd1', 'bug', '旧', '正文', ${oldTs}, ${oldTs}),
        ('d1-new', 'd2', 'bug', '新', '正文', ${newTs}, ${newTs});
      INSERT INTO feedback_screenshots (feedback_id, name, content_type, data_base64, size_bytes, storage, object_key, created_at)
      VALUES
        ('d1-old', 'old.png', 'image/png', 'AAAA', 3, 'd1', '', ${oldTs}),
        ('d1-new', 'new.png', 'image/png', 'BBBB', 3, 'd1', '', ${newTs});
    `);
    const env = makeEnv(db);
    const dry = await cleanupFeedback(env, { retentionDays: 90, now, dryRun: true });
    assert.equal(dry.r2_objects, 0);
    assert.equal(dry.feedbacks, 1);
    assert.equal(dry.screenshots, 1);

    const real = await cleanupFeedback(env, { retentionDays: 90, now, dryRun: false });
    assert.equal(real.r2_objects, 0);
    assert.equal(real.r2_failed, 0);
    assert.equal(real.d1_cleanup_skipped, false);
    assert.equal(real.feedbacks, 1);
    assert.equal(real.screenshots, 1);
    const fbs = db.db.prepare("SELECT feedback_id FROM feedbacks ORDER BY feedback_id").all() as Array<{ feedback_id: string }>;
    assert.deepEqual(fbs.map((r) => r.feedback_id), ["d1-new"]);
    const shots = db.db.prepare("SELECT feedback_id FROM feedback_screenshots ORDER BY feedback_id").all() as Array<{ feedback_id: string }>;
    assert.deepEqual(shots.map((r) => r.feedback_id), ["d1-new"]);
  } finally {
    db.close();
  }
});
