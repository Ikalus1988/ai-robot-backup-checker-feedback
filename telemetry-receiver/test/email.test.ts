/**
 * 验证码邮件发信地址（MAIL_FROM / MAIL_REPLY_TO）的离线单测。
 *
 * 只验 Resend 请求体的形态，不发真邮件：fetcher 注入内存桩。
 * 缺省值按字面量钉死 —— 改缺省发件人必须是「有意为之」，不能顺手改掉。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { ResendEmailSender } from "../src/email.ts";

const DEFAULT_FROM = "机器人程序检查&转换工具 <noreply@misakanet.org>";
const SUBDOMAIN_FROM = "机器人程序检查&转换工具 <login@mail.misakanet.org>";
const REPLY_HINT = "如有疑问或需举报滥用，可直接回复本邮件。";

interface Captured {
  url: string;
  init: RequestInit;
}

function stubFetcher() {
  const calls: Captured[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify({ id: "stub" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { calls, fetcher };
}

async function send(from?: string, replyTo?: string) {
  const { calls, fetcher } = stubFetcher();
  const sender = new ResendEmailSender("test-key", from, replyTo, fetcher);
  const result = await sender.sendOtp("user@example.com", "123456", 5);
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.resend.com/emails");
  assert.equal(calls[0].init.method, "POST");
  const body = JSON.parse(String(calls[0].init.body)) as Record<string, unknown>;
  return { body, text: String(body.text), html: String(body.html) };
}

test("缺省：from 保持 no-reply 根域、body 不含 reply_to、正文不声称可回复", async () => {
  const { body, text, html } = await send();
  assert.equal(body.from, DEFAULT_FROM);
  assert.ok(!("reply_to" in body), "未配置 reply_to 时不能带这个字段");
  assert.deepEqual(body.to, ["user@example.com"]);
  assert.equal(body.subject, "机器人程序检查&转换工具 登录验证码");
  assert.match(text, /您的登录验证码为：123456/);
  assert.match(text, /验证码 5 分钟内有效/);
  assert.ok(text.includes("如非本人操作，请忽略此邮件。"));
  assert.ok(html.includes("如非本人操作，请直接忽略此邮件。"));
  assert.ok(!text.includes(REPLY_HINT));
  assert.ok(!html.includes(REPLY_HINT));
});

test("配置 MAIL_FROM + MAIL_REPLY_TO：from/reply_to 用配置值，正文改为可回复（text 与 html 一致）", async () => {
  const { body, text, html } = await send(SUBDOMAIN_FROM, "support@misakanet.org");
  assert.equal(body.from, SUBDOMAIN_FROM);
  assert.equal(body.reply_to, "support@misakanet.org");
  const expected = `如非本人操作，请忽略此邮件；${REPLY_HINT}`;
  assert.ok(text.includes(expected), "text 正文应含可回复提示");
  assert.ok(html.includes(expected), "html 正文应含同一句可回复提示");
});

test("只配 MAIL_FROM（非 no-reply 子域）、不配 reply_to：不带 reply_to，正文仍提示可回复", async () => {
  const { body, text, html } = await send(SUBDOMAIN_FROM);
  assert.equal(body.from, SUBDOMAIN_FROM);
  assert.ok(!("reply_to" in body), "未配置 reply_to 时不能带这个字段");
  assert.ok(text.includes(REPLY_HINT));
  assert.ok(html.includes(REPLY_HINT));
});

test("只配 MAIL_REPLY_TO、from 仍为缺省 no-reply：带 reply_to，正文提示可回复", async () => {
  const { body, text, html } = await send(undefined, "support@misakanet.org");
  assert.equal(body.from, DEFAULT_FROM);
  assert.equal(body.reply_to, "support@misakanet.org");
  assert.ok(text.includes(REPLY_HINT));
  assert.ok(html.includes(REPLY_HINT));
});

test("reply_to 传空串 = 未配置：不带该字段（不传空串）", async () => {
  const { body } = await send(SUBDOMAIN_FROM, "");
  assert.ok(!("reply_to" in body));
});

test("Resend 拒发（如 from 指向未验证域名）时返回 ok:false，不抛异常", async () => {
  const fetcher = (async () =>
    new Response('{"message":"The from address is not verified"}', { status: 403 })) as typeof fetch;
  const result = await new ResendEmailSender("test-key", SUBDOMAIN_FROM, undefined, fetcher)
    .sendOtp("user@example.com", "123456", 5);
  assert.equal(result.ok, false);
  assert.equal(result.error, "Resend HTTP 403");
});
