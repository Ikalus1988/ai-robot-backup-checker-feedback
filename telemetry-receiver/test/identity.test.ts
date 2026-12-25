import test from "node:test";
import assert from "node:assert/strict";
import { parseIdentityFields } from "../src/index.ts";

test("未登录事件允许缺省或空身份", () => {
  assert.deepEqual(parseIdentityFields({}, false), {
    ok: true,
    identity: { userName: "", userEmail: "" },
  });
  assert.deepEqual(parseIdentityFields({ user_name: " ", user_email: "" }, false), {
    ok: true,
    identity: { userName: "", userEmail: "" },
  });
});

test("登录身份保留中文并独立传递姓名与邮箱", () => {
  assert.deepEqual(
    parseIdentityFields({ user_name: " 张伟 ", user_email: " zhangwei@example.com " }, true),
    { ok: true, identity: { userName: "张伟", userEmail: "zhangwei@example.com" } },
  );
});

test("user_login 必须至少带姓名或邮箱", () => {
  assert.deepEqual(parseIdentityFields({}, true), { ok: false, error: "bad_user_identity" });
  assert.equal(parseIdentityFields({ user_name: "张伟" }, true).ok, true);
  assert.equal(parseIdentityFields({ user_email: "z@example.com" }, true).ok, true);
});

test("拒绝非法类型、控制字符和超长身份，中文按 Unicode 字符计数", () => {
  assert.deepEqual(parseIdentityFields({ user_name: 123 }, false), { ok: false, error: "bad_user_identity" });
  assert.deepEqual(parseIdentityFields({ user_name: null }, false), { ok: false, error: "bad_user_identity" });
  assert.deepEqual(parseIdentityFields({ user_email: ["x"] }, false), { ok: false, error: "bad_user_identity" });
  assert.deepEqual(parseIdentityFields({ user_name: "张\n伟" }, false), { ok: false, error: "bad_user_identity" });
  assert.deepEqual(parseIdentityFields({ user_name: "\n张伟" }, false), { ok: false, error: "bad_user_identity" });
  assert.deepEqual(parseIdentityFields({ user_name: "张\u0085伟" }, false), { ok: false, error: "bad_user_identity" });
  assert.equal(parseIdentityFields({ user_name: "张".repeat(24) }, false).ok, true);
  assert.deepEqual(parseIdentityFields({ user_name: "张".repeat(25) }, false), {
    ok: false,
    error: "bad_user_identity",
  });
  assert.equal(parseIdentityFields({ user_email: "x".repeat(64) }, false).ok, true);
  assert.equal(parseIdentityFields({ user_email: "x".repeat(65) }, false).ok, false);
});
