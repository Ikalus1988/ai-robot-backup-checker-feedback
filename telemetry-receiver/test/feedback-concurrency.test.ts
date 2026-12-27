import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import worker, { type Env } from "../src/index.ts";
import { makeD1, type D1Memory } from "./d1-adapter.ts";

const schemaSql = fs.readFileSync(path.resolve("schema.sql"), "utf8");
const ctx = { waitUntil() {} } as unknown as ExecutionContext;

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
    DEVICE_LIMIT_PER_HOUR: "100000",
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
    feedback_id: "11111111-1111-4111-8111-111111111111",
    device_id: "22222222-2222-4222-8222-222222222222",
    kind: "bug",
    title: "并发提交测试",
    description: "并发提交时不得突破日闸门。",
    app_version: "6.36.0",
    os_info: "Windows 11",
    page: "批量转换",
    last_error: "",
    screenshots: [],
    ...over,
  };
}

function postFeedback(env: Env, body: unknown, headers: Record<string, string> = {}) {
  return worker.fetch(
    new Request("https://telemetry.example/api/feedback", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    env,
    ctx,
  );
}

function utcDay(offsetDays = 0): string {
  return new Date(Date.now() + offsetDays * 86400_000).toISOString().slice(0, 10);
}

function gateRow(db: D1Memory, dayKey: string) {
  return db.db.prepare("SELECT req_count, evt_count, dropped, paused FROM gate WHERE day=?").get(dayKey) as
    | { req_count: number; evt_count: number; dropped: number; paused: number }
    | undefined;
}

function gateCount(db: D1Memory, day = utcDay()): number {
  return Number(gateRow(db, `feedback:${day}`)?.req_count ?? 0);
}

function feedbackCount(db: D1Memory): number {
  return Number((db.db.prepare("SELECT COUNT(*) AS c FROM feedbacks").get() as { c: number }).c);
}

test("C7 并发竞态：gate=2 时 5 个并发反馈请求恰好 2 个 201 + 3 个 429，DB 恰 2 条", async () => {
  const { db, asD1 } = makeD1(schemaSql, { interleave: true });
  const env = makeEnv(db, { FEEDBACK_GATE_PER_DAY: "2" });
  try {
    const requests = Array.from({ length: 5 }, (_, i) =>
      postFeedback(env, feedbackBody({
        feedback_id: `c7-race-${i}`,
        device_id: `22222222-2222-4222-8222-22222222220${i}`,
        title: `并发反馈-${i}`,
      })),
    );
    const responses = await Promise.all(requests);
    const statuses = responses.map((r) => r.status);
    const createdIds: string[] = [];
    const rejectedBodies: Array<Record<string, unknown>> = [];

    for (let i = 0; i < responses.length; i++) {
      if (responses[i].status === 201) {
        const body = await responses[i].json() as Record<string, unknown>;
        assert.equal(body.ok, true);
        createdIds.push(String(body.feedback_id));
      } else {
        assert.equal(responses[i].status, 429, `第 ${i} 个响应应为 201 或 429，实际 ${responses[i].status}`);
        assert.ok(responses[i].headers.get("retry-after"), "429 必须带 Retry-After");
        rejectedBodies.push(await responses[i].json() as Record<string, unknown>);
      }
    }

    assert.equal(statuses.filter((s) => s === 201).length, 2, `应恰有 2 个 201，实际 ${statuses.join(",")}`);
    assert.equal(statuses.filter((s) => s === 429).length, 3, `应恰有 3 个 429，实际 ${statuses.join(",")}`);
    for (const body of rejectedBodies) {
      assert.equal(body.ok, false);
      assert.equal(body.error, "rate_limited");
      assert.equal(body.scope, "daily-gate");
      assert.ok(Number(body.retry_after) > 0);
    }

    // 断言 DB 最终状态（不只是状态码）：只有 2 条 feedback，且正是返回 201 的那两条
    assert.equal(feedbackCount(db), 2, "DB 最终只能有 2 条 feedback");
    const rows = db.db.prepare("SELECT feedback_id FROM feedbacks ORDER BY feedback_id").all() as Array<{ feedback_id: string }>;
    assert.deepEqual(rows.map((r) => r.feedback_id).sort(), createdIds.sort());
    assert.equal(gateCount(db), 2, "gate 计数必须等于上限 2");
    assert.equal(Number(gateRow(db, `feedback:${utcDay()}`)?.paused), 0);

    // 闸门已满后再来一个请求仍 429，DB 仍 2 条
    const extra = await postFeedback(env, feedbackBody({
      feedback_id: "c7-race-extra",
      device_id: "22222222-2222-4222-8222-222222222299",
    }));
    assert.equal(extra.status, 429);
    assert.equal(feedbackCount(db), 2);
    assert.equal(gateCount(db), 2);
  } finally {
    db.close();
  }
});

test("C7 更高并发：gate=7 时 25 个并发请求恰好 7 个 201 + 18 个 429，计数不超限", async () => {
  const { db } = makeD1(schemaSql, { interleave: true });
  const env = makeEnv(db, { FEEDBACK_GATE_PER_DAY: "7" });
  try {
    const responses = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        postFeedback(env, feedbackBody({
          feedback_id: `c7-high-${i}`,
          device_id: `22222222-2222-4222-8222-22222223${String(i).padStart(4, "0")}`,
        })),
      ),
    );
    const okCount = responses.filter((r) => r.status === 201).length;
    const limitedCount = responses.filter((r) => r.status === 429).length;
    assert.equal(okCount, 7, "恰好 7 个 201");
    assert.equal(limitedCount, 18, "其余 18 个 429");
    assert.equal(feedbackCount(db), 7, "DB 最终恰 7 条");
    assert.equal(gateCount(db), 7, "gate 计数等于上限，绝不超限");
    assert.ok(gateCount(db) <= 7);
  } finally {
    db.close();
  }
});

test("C7 顺序请求回归 + 幂等重提口径（200 仍计一次受理请求）", async () => {
  const { db } = makeD1(schemaSql);
  const env = makeEnv(db, { FEEDBACK_GATE_PER_DAY: "2" });
  try {
    const body = feedbackBody({
      feedback_id: "c7-seq-1",
      device_id: "22222222-2222-4222-8222-222222222211",
      screenshots: [{
        name: "shot.png",
        content_type: "image/png",
        data_base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
      }],
      ...{},
    });
    const first = await postFeedback(env, body);
    assert.equal(first.status, 201);
    assert.equal(gateCount(db), 1);

    // 同 feedback_id 幂等重提：200 且不新增行；但按既有口径仍算一次「受理的反馈请求」
    const second = await postFeedback(env, body);
    assert.equal(second.status, 200);
    const secondJson = await second.json() as Record<string, unknown>;
    assert.equal(secondJson.ok, true);
    assert.equal(secondJson.screenshot_count, 1);
    assert.equal(feedbackCount(db), 1);
    assert.equal(
      Number((db.db.prepare("SELECT COUNT(*) AS c FROM feedback_screenshots").get() as { c: number }).c),
      1,
    );
    assert.equal(gateCount(db), 2, "幂等重提（200）沿用旧口径也计一次受理请求");

    // 第 3 个请求（新 feedback_id）触顶 429，不写库
    const third = await postFeedback(env, feedbackBody({
      feedback_id: "c7-seq-2",
      device_id: "22222222-2222-4222-8222-222222222212",
    }));
    assert.equal(third.status, 429);
    assert.equal(feedbackCount(db), 1);
    assert.equal(gateCount(db), 2);
  } finally {
    db.close();
  }
});

test("C7 跨 UTC 日重置：昨日闸门已满不阻塞今日，旧日行不被改动", async () => {
  const { db } = makeD1(schemaSql);
  const env = makeEnv(db, { FEEDBACK_GATE_PER_DAY: "2" });
  try {
    const todayKey = `feedback:${utcDay()}`;
    const yesterdayKey = `feedback:${utcDay(-1)}`;
    db.db.prepare(
      "INSERT INTO gate (day, req_count, evt_count, dropped, paused) VALUES (?,2,0,0,0)",
    ).run(yesterdayKey);

    for (let i = 0; i < 2; i++) {
      const res = await postFeedback(env, feedbackBody({
        feedback_id: `c7-day-${i}`,
        device_id: `22222222-2222-4222-8222-22222222222${i}`,
      }));
      assert.equal(res.status, 201, `今日第 ${i + 1} 个请求应 201`);
    }
    const third = await postFeedback(env, feedbackBody({
      feedback_id: "c7-day-2",
      device_id: "22222222-2222-4222-8222-222222222229",
    }));
    assert.equal(third.status, 429);
    assert.equal(feedbackCount(db), 2);
    assert.equal(gateCount(db, utcDay()), 2, "今日独立计数恰为 2");
    assert.equal(Number(gateRow(db, yesterdayKey)?.req_count), 2, "昨日行保持原值不串扰");
    assert.ok(todayKey !== yesterdayKey);
  } finally {
    db.close();
  }
});

test("C7 失败补偿：400 校验失败 / 设备 429 不残留占额，后续请求仍可用满名额", async () => {
  const { db } = makeD1(schemaSql, { interleave: true });
  try {
    // 1) 校验失败（400）释放占额
    const env1 = makeEnv(db, { FEEDBACK_GATE_PER_DAY: "2" });
    for (const bad of [
      feedbackBody({ title: "" }),
      { website: "robot-backup-checker", feedback_id: "c7-bad-2", kind: "nope", title: "x", description: "y" },
    ]) {
      const res = await postFeedback(env1, bad);
      assert.equal(res.status, 400);
      assert.equal(gateCount(db), 0, "400 后不得残留占额");
      assert.equal(feedbackCount(db), 0);
    }
    // 非法 JSON 也释放
    const badJson = await postFeedback(env1, "{not-json");
    assert.equal(badJson.status, 400);
    assert.equal(gateCount(db), 0);

    // 2) 设备限流 429 也释放占额
    const env2 = makeEnv(db, {
      FEEDBACK_GATE_PER_DAY: "2",
      FEEDBACK_DEVICE_LIMIT_PER_HOUR: "1",
    });
    const devA = "22222222-2222-4222-8222-222222222231";
    const first = await postFeedback(env2, feedbackBody({ feedback_id: "c7-dev-1", device_id: devA }));
    assert.equal(first.status, 201);
    assert.equal(gateCount(db), 1);
    const devLimited = await postFeedback(env2, feedbackBody({ feedback_id: "c7-dev-2", device_id: devA }));
    assert.equal(devLimited.status, 429);
    assert.equal((await devLimited.json() as { error?: string }).error, "rate_limited");
    assert.equal(gateCount(db), 1, "设备限流 429 必须释放刚才占用的日名额");
    assert.equal(feedbackCount(db), 1);

    // 3) 另一个设备仍能用掉第 2 个名额
    const otherDev = await postFeedback(env2, feedbackBody({
      feedback_id: "c7-dev-3",
      device_id: "22222222-2222-4222-8222-222222222232",
    }));
    assert.equal(otherDev.status, 201);
    assert.equal(gateCount(db), 2);
    assert.equal(feedbackCount(db), 2);
  } finally {
    db.close();
  }
});

test("C7 失败补偿：主表 INSERT 抛错（503）释放占额，重试成功且不超限", async () => {
  const { db } = makeD1(schemaSql, { interleave: true });
  let failNextFeedbackInsert = true;
  // 只让下一次 INSERT INTO feedbacks 的 run() 抛错；其余语句走真实 SQLite。
  const flakyDb = {
    prepare(sql: string) {
      if (failNextFeedbackInsert && /INSERT\s+INTO\s+feedbacks\b/i.test(sql)) {
        return {
          bind() { return this; },
          async run() {
            failNextFeedbackInsert = false;
            throw new Error("D1_ERROR: simulated feedback insert failure");
          },
        };
      }
      return db.prepare(sql);
    },
    batch(statements: Parameters<D1Memory["batch"]>[0]) {
      return db.batch(statements);
    },
  } as unknown as D1Database;
  const env: Env = { ...makeEnv(db, { FEEDBACK_GATE_PER_DAY: "1" }), DB: flakyDb };
  try {
    const body = feedbackBody({
      feedback_id: "c7-insert-fail",
      device_id: "22222222-2222-4222-8222-222222222241",
    });
    const failed = await postFeedback(env, body);
    assert.equal(failed.status, 503, "INSERT 抛错应由顶层返回 503");
    assert.equal((await failed.json() as { error?: string }).error, "server_error");
    assert.equal(feedbackCount(db), 0, "失败请求不得入库");
    assert.equal(gateCount(db), 0, "INSERT 失败必须补偿释放占额");

    // 同一请求重试成功
    const retried = await postFeedback(env, body);
    assert.equal(retried.status, 201);
    assert.equal(feedbackCount(db), 1);
    assert.equal(gateCount(db), 1, "重试成功后占额恰为 1");

    // 上限为 1：再来一个新请求必须 429，DB 仍 1 条
    const extra = await postFeedback(env, feedbackBody({
      feedback_id: "c7-insert-fail-2",
      device_id: "22222222-2222-4222-8222-222222222242",
    }));
    assert.equal(extra.status, 429);
    assert.equal(feedbackCount(db), 1);
    assert.equal(gateCount(db), 1);
  } finally {
    db.close();
  }
});
