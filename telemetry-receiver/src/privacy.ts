/**
 * 隐私政策页面（GET /privacy）
 */

const PRIVACY_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>隐私政策 · 机器人程序检查&amp;转换工具</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      margin: 0;
      padding: 32px 16px 56px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      line-height: 1.75;
      color: #1f2937;
      background: #f8fafc;
    }
    main {
      max-width: 760px;
      margin: 0 auto;
      background: #ffffff;
      border: 1px solid #e5e7eb;
      border-radius: 12px;
      padding: 32px 36px;
      box-shadow: 0 2px 12px rgba(15, 23, 42, 0.04);
    }
    h1 { margin: 0 0 8px; font-size: 24px; color: #0f172a; }
    .meta { margin: 0 0 24px; font-size: 13px; color: #64748b; }
    h2 { margin: 24px 0 8px; font-size: 17px; color: #0f172a; border-bottom: 1px solid #f1f5f9; padding-bottom: 6px; }
    p, li { font-size: 14.5px; color: #334155; }
    ul { padding-left: 20px; margin: 8px 0 12px; }
    li { margin: 4px 0; }
    .note {
      background: #f1f5f9;
      border-left: 3px solid #2563eb;
      padding: 12px 14px;
      border-radius: 6px;
      font-size: 14px;
      margin: 12px 0;
    }
    @media (prefers-color-scheme: dark) {
      body { background: #0f172a; color: #e2e8f0; }
      main { background: #1e293b; border-color: #334155; box-shadow: none; }
      h1, h2 { color: #f8fafc; border-color: #334155; }
      p, li { color: #cbd5e1; }
      .meta { color: #94a3b8; }
      .note { background: #0f172a; border-left-color: #60a5fa; }
    }
  </style>
</head>
<body>
  <main>
    <h1>隐私政策</h1>
    <p class="meta">适用产品：机器人程序检查&amp;转换工具（桌面客户端） · 生效日期：2026-12-25</p>

    <p>我们重视您的隐私与数据安全。本政策说明「机器人程序检查&amp;转换工具」在提供账号登录、离线许可、使用统计与应用内反馈服务时，如何收集、使用、存储和保护您的数据。</p>

    <h2>一、我们收集的数据项</h2>
    <ul>
      <li><strong>账号基础信息</strong>：您用于登录的邮箱地址、昵称，以及您主动填写的手机号和上传的头像（可选，头像上限 150KB）。</li>
      <li><strong>安全与会话凭证</strong>：验证码仅在服务端以单向 HMAC-SHA256 哈希形式短期保存（5 分钟过期）；登录凭证（Access Token）仅保存 SHA-256 哈希，不保存明文。</li>
      <li><strong>设备与使用统计</strong>：客户端本地生成的匿名设备标识（UUID）、软件版本号、操作系统类型及功能使用计数，用于版本质量监控与故障排查。</li>
      <li><strong>应用内反馈</strong>：您主动通过「我要反馈」提交的问题描述、可选联系方式及最多 3 张截图。未登录状态下亦可提交反馈。</li>
    </ul>
    <div class="note">我们<strong>不会</strong>上传或收集您在本地处理的任何机器人程序代码、工艺参数、备份压缩包或项目文件内容。</div>

    <h2>二、数据用途</h2>
    <ul>
      <li>完成邮箱验证码登录、身份识别与个人资料（昵称、头像）同步；</li>
      <li>为已登录设备签发可离线校验的授权许可，保障无网环境正常使用；</li>
      <li>定位软件缺陷、评估版本升级健康度与响应用户反馈。</li>
    </ul>

    <h2>三、14 天离线许可机制</h2>
    <p>登录成功后，服务端会为当前设备签发一份有效期为 <strong>14 天</strong>的加密签名离线许可（ECDSA P-256）。在无网络环境（如工厂车间、内网调试）下，客户端可在有效期内离线验签并正常使用；当设备重新联网时，客户端会自动向服务端刷新并续期新的 14 天离线许可。</p>

    <h2>四、数据存储与保留</h2>
    <ul>
      <li>数据存储于 Cloudflare D1 数据库（HTTPS 加密传输），服务端不向第三方出售或共享您的个人信息。</li>
      <li>匿名使用统计明细默认保留 90 天，超期由定时任务自动清理。</li>
      <li>您通过客户端「我要反馈」提交的正文与截图（其中可能包含姓名、邮箱、联系方式等）保留不超过 90 天，超期由定时任务清理；如需提前删除可联系我们。</li>
    </ul>

    <h2>五、退出登录与账号/数据删除</h2>
    <ul>
      <li><strong>退出登录</strong>：您可以在客户端「个人中心」随时退出登录，客户端会清除本地凭证，服务端会立即吊销当前会话的 Access Token。</li>
      <li><strong>账号与数据删除</strong>：如需永久删除账号、头像或关联反馈记录，请通过下方联系入口告知您的注册邮箱，我们将在核验身份后及时完成删除。</li>
    </ul>

    <h2>六、联系我们</h2>
    <p>如对本隐私政策有任何疑问、建议或数据删除请求，请通过客户端内「我要反馈」功能提交，或访问项目支持页面联系维护团队（服务域名：<code>telemetry.misakanet.org</code>）。</p>
  </main>
</body>
</html>`;

export function handlePrivacy(): Response {
  return new Response(PRIVACY_HTML, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "public, max-age=3600",
    },
  });
}
