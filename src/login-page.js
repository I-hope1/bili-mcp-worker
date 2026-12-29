export function renderLoginPage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Bilibili MCP Connector · 扫码授权</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
    body { margin: 0; padding: 24px; display: flex; justify-content: center; background: #0f172a; color: #e2e8f0; }
    .card { width: 100%; max-width: 440px; background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 24px; box-shadow: 0 12px 32px rgba(0,0,0,0.35); }
    h1 { margin: 0 0 8px; font-size: 20px; }
    .sub { font-size: 13px; color: #94a3b8; margin-bottom: 16px; }
    .label { display: block; font-size: 12px; color: #94a3b8; margin-bottom: 6px; }
    .token-row { display: flex; gap: 8px; margin-bottom: 12px; }
    .token-row input { margin-bottom: 0; flex: 1; }
    .token-row button { width: auto; white-space: nowrap; margin-bottom: 0; padding: 10px 12px; }
    .status { padding: 10px 12px; border-radius: 10px; background: #0f172a; border: 1px solid #334155; font-size: 13px; margin-bottom: 16px; }
    .qr-box { display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 240px; background: #0f172a; border-radius: 12px; border: 1px dashed #475569; margin-bottom: 16px; padding: 12px; }
    .qr-box img { width: 220px; height: 220px; border-radius: 8px; background: #fff; padding: 6px; }
    button { width: 100%; padding: 10px 14px; border-radius: 10px; border: none; font-size: 14px; font-weight: 600; cursor: pointer; background: #00aeec; color: #fff; margin-bottom: 10px; }
    button.secondary { background: #334155; color: #e2e8f0; }
    button.danger { background: #dc2626; }
    textarea, input { width: 100%; box-sizing: border-box; padding: 10px; border-radius: 8px; border: 1px solid #334155; background: #0f172a; color: #e2e8f0; font-size: 13px; margin-bottom: 10px; }
    details { margin-top: 12px; font-size: 13px; }
    summary { cursor: pointer; color: #94a3b8; margin-bottom: 8px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>📺 Bilibili MCP Connector</h1>
    <div class="sub">Serverless · 为 Gemini App 提供 B 站能力</div>

    <label class="label" for="tokenInput">管理密钥（仅通过请求头发送，不会出现在 URL 中）</label>
    <div class="token-row">
      <input type="password" id="tokenInput" placeholder="输入 MCP_AUTH_TOKEN" autocomplete="off" autofocus />
      <button id="btnCheck" class="secondary" type="button">查看状态</button>
    </div>

    <div class="status" id="statusBox">请先输入 MCP_AUTH_TOKEN 后操作</div>

    <div class="qr-box" id="qrBox">
      <span style="color:#64748b;font-size:13px;">输入密钥后点击下方按钮生成哔哩哔哩扫码二维码</span>
    </div>

    <button id="btnStart" type="button">生成扫码二维码</button>
    <button id="btnLogout" class="danger" type="button">退出当前 B 站登录</button>

    <details>
      <summary>备用：手动导入 B 站 Cookie（开启公开评论防风控推荐）</summary>
      <div style="font-size:12px;color:#94a3b8;margin-bottom:8px;line-height:1.5;">
        纯扫码登录对只读/点赞足够；若开启公开评论后遇到「仅自己可见 (state=17)」，建议登录 <code>bilibili.com/zh-Hans/</code> 刷新首页（无需发测试评），在 F12 → Network 搜 <code>entrance</code>，右键 <b>Copy as fetch (Node.js)</b> 或 <b>Copy as cURL</b> 直接粘贴到下方，会自动提取 <code>Cookie</code> 与 <code>x-bili-metadata-gaia-bin</code>。
      </div>
      <textarea id="cookieInput" rows="4" placeholder="粘贴 Copy as fetch (Node.js) / Copy as cURL 片段，或完整 Cookie 字符串（SESSDATA=...; bili_jct=...;）"></textarea>
      <input type="text" id="gaiaBinInput" placeholder="可选：单独粘贴 x-bili-metadata-gaia-bin（若上面粘贴了 fetch/cURL 可留空自动提取）" autocomplete="off" />
      <button id="btnCookie" class="secondary" type="button">验证并保存 Cookie</button>
    </details>
  </div>

  <script>
    if (window.location.search) {
      window.history.replaceState(null, '', window.location.pathname);
    }

    let pollTimer = null;
    const tokenInput = document.getElementById('tokenInput');
    const statusBox = document.getElementById('statusBox');
    const qrBox = document.getElementById('qrBox');

    function requireToken() {
      const token = tokenInput.value.trim();
      if (!token) {
        statusBox.textContent = '请先输入 MCP_AUTH_TOKEN';
        tokenInput.focus();
        return null;
      }
      return token;
    }

    async function api(path, opts = {}) {
      const token = requireToken();
      if (!token) throw new Error('未填写 MCP_AUTH_TOKEN');
      const res = await fetch(path, {
        ...opts,
        headers: {
          authorization: 'Bearer ' + token,
          'content-type': 'application/json',
          ...(opts.headers || {}),
        },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      return data;
    }

    function stopPoll() {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    }

    async function checkStatus() {
      if (!requireToken()) return;
      statusBox.textContent = '正在检查当前 B 站登录状态...';
      try {
        const s = await api('/api/status');
        statusBox.textContent = s.loggedIn
          ? '✅ 已连接：' + (s.account?.uname || '') + ' (UID: ' + (s.account?.mid || '') + ')'
          : '尚未登录 B 站账号，可点击下方按钮扫码登录';
      } catch (e) {
        statusBox.textContent = '❌ 校验失败：' + e.message;
      }
    }

    document.getElementById('btnCheck').onclick = checkStatus;
    tokenInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') checkStatus();
    });

    document.getElementById('btnStart').onclick = async () => {
      stopPoll();
      if (!requireToken()) return;
      statusBox.textContent = '正在请求 B 站二维码...';
      try {
        const s = await api('/api/qr/start', { method: 'POST', body: '{}' });
        qrBox.innerHTML = '<img src="' + s.image + '" alt="Bilibili QR" />';
        statusBox.textContent = '请打开手机「哔哩哔哩」App 扫一扫';
        pollTimer = setInterval(async () => {
          try {
            const p = await api('/api/qr/poll?id=' + encodeURIComponent(s.id));
            if (p.status === 'scanned') {
              statusBox.textContent = '已扫码，请在手机上点击确认登录...';
            } else if (p.status === 'success') {
              stopPoll();
              statusBox.textContent = '✅ 登录成功：' + (p.account?.uname || '') + ' (UID: ' + (p.account?.mid || '') + ')';
              qrBox.innerHTML = '<span style="color:#4ade80;">授权完成，凭据已加密存入持久化存储</span>';
            } else if (p.status === 'expired' || p.status === 'error' || p.status === 'cancelled') {
              stopPoll();
              statusBox.textContent = '❌ 扫码状态：' + (p.error || p.status);
            }
          } catch (e) {
            stopPoll();
            statusBox.textContent = '❌ 轮询出错：' + e.message;
          }
        }, 2500);
      } catch (e) {
        statusBox.textContent = '❌ 生成二维码失败：' + e.message;
      }
    };

    document.getElementById('btnLogout').onclick = async () => {
      stopPoll();
      if (!requireToken()) return;
      try {
        await api('/api/logout', { method: 'POST', body: '{}' });
        statusBox.textContent = '已退出登录';
        qrBox.innerHTML = '<span style="color:#64748b;font-size:13px;">已清除持久化的登录凭据</span>';
      } catch (e) {
        statusBox.textContent = '❌ 退出失败：' + e.message;
      }
    };

    document.getElementById('btnCookie').onclick = async () => {
      if (!requireToken()) return;
      const cookie = document.getElementById('cookieInput').value.trim();
      const gaia_bin = document.getElementById('gaiaBinInput').value.trim();
      if (!cookie) return;
      statusBox.textContent = '正在校验 Cookie...';
      try {
        const payload = gaia_bin ? { cookie, gaia_bin } : { cookie };
        const res = await api('/api/cookie', { method: 'POST', body: JSON.stringify(payload) });
        statusBox.textContent = '✅ Cookie 登录成功：' + (res.account?.uname || '') + ' (UID: ' + (res.account?.mid || '') + ')';
      } catch (e) {
        statusBox.textContent = '❌ Cookie 校验失败：' + e.message;
      }
    };
  </script>
</body>
</html>`;
}
