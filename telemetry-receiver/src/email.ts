/**
 * 邮件发送抽象（零 Node 依赖，纯 fetch 直调 Resend HTTP API）
 */

export interface EmailSendResult {
  ok: boolean;
  error?: string;
}

export interface EmailSender {
  sendOtp(to: string, code: string, expiresMinutes: number): Promise<EmailSendResult>;
}

const RESEND_ENDPOINT = "https://api.resend.com/emails";
/**
 * 缺省发件人。⚠️ 线上仍在用它，**不要**直接把这里改成子域地址：
 * 发信子域（如 mail.misakanet.org）的 SPF/DKIM/DMARC 配好并在 Resend 验证之前，
 * from 指向未验证域名会被 Resend 拒发 → 生产验证码邮件全量失败。
 * 切换由 owner 通过 `[vars] MAIL_FROM` 完成（先配 DNS/验证 → 再设变量 → 再部署）。
 */
const DEFAULT_FROM = "机器人程序检查&转换工具 <noreply@misakanet.org>";
const OTP_SUBJECT = "机器人程序检查&转换工具 登录验证码";

export class ResendEmailSender implements EmailSender {
  constructor(
    private readonly apiKey: string,
    /** 发件人；不传 = DEFAULT_FROM。目标形态：可收信的非 no-reply 地址，如 `… <login@mail.misakanet.org>` */
    private readonly from: string = DEFAULT_FROM,
    /** 回信地址；不传则请求体里不带 reply_to（不传空串），保持现有行为 */
    private readonly replyTo?: string,
    // Cloudflare Workers 的 fetch 必须带着正确的 this（globalThis）调用；
    // 直接保存裸 fetch 再以 this.fetcher(...) 调用会触发
    // "Illegal invocation: function called with incorrect `this` reference"。
    private readonly fetcher: typeof fetch = (input, init) => globalThis.fetch(input, init),
  ) {}

  async sendOtp(to: string, code: string, expiresMinutes: number): Promise<EmailSendResult> {
    // 只有回信真能到人时才告诉收件人「可以直接回复」：
    // 配了 reply_to，或发件人本身不是 no-reply 地址。缺省（no-reply + 无 reply_to）保持原文案，
    // 否则等于承诺一个收不到回信的通道。
    const canReply = Boolean(this.replyTo) || !/no[-_.]?reply/i.test(this.from);
    const replyHint = "如有疑问或需举报滥用，可直接回复本邮件。";
    // 可回信时 text 与 html 用同一句话；否则各自保持原文案（缺省路径逐字不变）
    const tailText = canReply ? `如非本人操作，请忽略此邮件；${replyHint}` : "如非本人操作，请忽略此邮件。";
    const tailHtml = canReply ? tailText : "如非本人操作，请直接忽略此邮件。";

    const text =
      `您的登录验证码为：${code}\n\n` +
      `验证码 ${expiresMinutes} 分钟内有效，请勿向他人泄露。\n` +
      `${tailText}\n\n` +
      `—— 机器人程序检查&转换工具`;

    const html = `<!doctype html>
<html lang="zh-CN">
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1f2937;line-height:1.6;margin:0;padding:24px;background:#f9fafb;">
  <div style="max-width:480px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:10px;padding:28px;">
    <h2 style="margin:0 0 12px;font-size:18px;color:#111827;">机器人程序检查&amp;转换工具 · 登录验证码</h2>
    <p style="margin:0 0 16px;font-size:14px;color:#4b5563;">您正在使用邮箱验证码登录，请在客户端输入以下 6 位验证码：</p>
    <div style="font-size:32px;font-weight:700;letter-spacing:8px;text-align:center;padding:16px;background:#f3f4f6;border-radius:8px;color:#111827;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">${code}</div>
    <p style="margin:16px 0 0;font-size:13px;color:#6b7280;">验证码将在 <strong>${expiresMinutes} 分钟</strong>后失效，仅限单次使用，请勿转发给他人。${tailHtml}</p>
  </div>
</body>
</html>`;

    try {
      const resp = await this.fetcher(RESEND_ENDPOINT, {
        method: "POST",
        headers: {
          "authorization": `Bearer ${this.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from: this.from,
          to: [to],
          subject: OTP_SUBJECT,
          // 未配置 reply_to 时不带这个字段（不是空串），与现有行为一致
          ...(this.replyTo ? { reply_to: this.replyTo } : {}),
          text,
          html,
        }),
      });
      if (!resp.ok) {
        const errBody = await resp.text().catch(() => "");
        console.error(`[email] Resend 返回 ${resp.status}: ${errBody.slice(0, 300)}`);
        return { ok: false, error: `Resend HTTP ${resp.status}` };
      }
      return { ok: true };
    } catch (err) {
      console.error("[email] Resend 请求异常：", err);
      return { ok: false, error: err instanceof Error ? err.message : "network_error" };
    }
  }
}
