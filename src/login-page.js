export function renderLoginPage({ initialTab = 'login' } = {}) {
  const safeInitialTab = initialTab === 'annotations' ? 'annotations' : 'login';
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Bilibili MCP Connector · 管理控制台</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 24px 16px; display: flex; justify-content: center; background: #0f172a; color: #e2e8f0; min-height: 100vh; }
    .card { width: 100%; max-width: 480px; background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 24px; box-shadow: 0 12px 32px rgba(0,0,0,0.35); transition: max-width 0.2s ease; align-self: flex-start; }
    .card.wide { max-width: 920px; }
    h1 { margin: 0 0 6px; font-size: 20px; }
    .sub { font-size: 13px; color: #94a3b8; margin-bottom: 16px; }
    .label { display: block; font-size: 12px; color: #94a3b8; margin-bottom: 6px; }
    .token-row { display: flex; gap: 8px; margin-bottom: 12px; }
    .token-row input { margin-bottom: 0; flex: 1; }
    .token-row button { width: auto; white-space: nowrap; margin-bottom: 0; padding: 10px 14px; }
    .tabs { display: flex; gap: 8px; margin: 14px 0 16px; padding: 4px; background: #0f172a; border-radius: 12px; border: 1px solid #334155; }
    .tab-btn { flex: 1; margin: 0; padding: 9px 12px; border-radius: 9px; background: transparent; color: #94a3b8; font-size: 13px; font-weight: 600; display: flex; align-items: center; justify-content: center; gap: 6px; }
    .tab-btn.active { background: #1e293b; color: #f8fafc; box-shadow: 0 1px 4px rgba(0,0,0,0.3); border: 1px solid #334155; }
    .tab-badge { display: inline-flex; align-items: center; justify-content: center; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px; font-size: 11px; background: #00aeec; color: #0f172a; font-weight: 700; }
    .tab-badge.hidden { display: none; }
    .tab-panel { display: none; }
    .tab-panel.active { display: block; }
    .status { padding: 10px 12px; border-radius: 10px; background: #0f172a; border: 1px solid #334155; font-size: 13px; margin-bottom: 16px; line-height: 1.5; }
    .status.ok { border-color: #166534; color: #86efac; }
    .status.warn { border-color: #854d0e; color: #fde047; }
    .status.err { border-color: #991b1b; color: #fca5a5; }
    .qr-box { display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 240px; background: #0f172a; border-radius: 12px; border: 1px dashed #475569; margin-bottom: 16px; padding: 12px; }
    .qr-box img { width: 220px; height: 220px; border-radius: 8px; background: #fff; padding: 6px; }
    button { width: 100%; padding: 10px 14px; border-radius: 10px; border: none; font-size: 14px; font-weight: 600; cursor: pointer; background: #00aeec; color: #fff; margin-bottom: 10px; transition: opacity 0.15s ease, background 0.15s ease; }
    button:hover:not(:disabled) { opacity: 0.92; }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    button.secondary { background: #334155; color: #e2e8f0; }
    button.danger { background: #dc2626; }
    button.ghost { background: transparent; border: 1px solid #475569; color: #cbd5e1; }
    button.sm { width: auto; padding: 6px 10px; font-size: 12px; border-radius: 8px; margin-bottom: 0; }
    textarea, input { width: 100%; box-sizing: border-box; padding: 10px; border-radius: 8px; border: 1px solid #334155; background: #0f172a; color: #e2e8f0; font-size: 13px; margin-bottom: 10px; }
    details { margin-top: 12px; font-size: 13px; }
    summary { cursor: pointer; color: #94a3b8; margin-bottom: 8px; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; background: rgba(15,23,42,0.85); padding: 1px 5px; border-radius: 5px; color: #7dd3fc; }

    /* Annotations Manager */
    .hint-guide { background: #0f172a; border: 1px solid #334155; border-radius: 12px; padding: 12px 14px; font-size: 12px; color: #94a3b8; line-height: 1.6; margin-bottom: 14px; }
    .hint-guide strong { color: #e2e8f0; }
    .hint-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 6px 14px; margin-top: 6px; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; margin-bottom: 12px; }
    .filter-group { display: flex; flex-wrap: wrap; gap: 6px; }
    .pill { width: auto; margin: 0; padding: 6px 11px; border-radius: 999px; font-size: 12px; font-weight: 600; background: #0f172a; color: #94a3b8; border: 1px solid #334155; }
    .pill.active { background: #00aeec; color: #0f172a; border-color: #00aeec; }
    .search-input { width: 220px; max-width: 100%; margin: 0; padding: 7px 10px; font-size: 12px; }
    .preset-row { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 14px; align-items: center; }
    .preset-label { font-size: 12px; color: #94a3b8; }
    .tool-list { display: flex; flex-direction: column; gap: 10px; margin-bottom: 16px; }
    .tool-item { background: #0f172a; border: 1px solid #334155; border-radius: 12px; padding: 12px 14px; transition: border-color 0.15s ease; }
    .tool-item.customized { border-color: #0284c7; }
    .tool-item.dirty { border-color: #f59e0b; }
    .tool-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; }
    .tool-title-wrap { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
    .tool-name { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; font-weight: 700; color: #f8fafc; }
    .badge { display: inline-flex; align-items: center; padding: 2px 7px; border-radius: 999px; font-size: 11px; font-weight: 600; }
    .badge-read { background: rgba(14,165,233,0.16); color: #38bdf8; }
    .badge-write { background: rgba(245,158,11,0.18); color: #fbbf24; }
    .badge-memory { background: rgba(168,85,247,0.18); color: #c084fc; }
    .badge-custom { background: rgba(34,197,94,0.18); color: #4ade80; }
    .badge-env { background: rgba(99,102,241,0.22); color: #a5b4fc; }
    .badge-dirty { background: rgba(245,158,11,0.25); color: #fde047; }
    .tool-desc { font-size: 12px; color: #94a3b8; line-height: 1.45; margin-bottom: 10px; }
    .ann-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
    @media (max-width: 720px) {
      .ann-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .search-input { width: 100%; }
    }
    .ann-toggle { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border-radius: 9px; background: #1e293b; border: 1px solid #334155; cursor: pointer; user-select: none; font-size: 12px; }
    .ann-toggle input[type="checkbox"] { width: 16px; height: 16px; margin: 0; accent-color: #00aeec; cursor: pointer; flex-shrink: 0; }
    .ann-toggle.is-on { border-color: #0284c7; background: rgba(2,132,199,0.12); }
    .ann-toggle.is-on.is-destructive { border-color: #dc2626; background: rgba(220,38,38,0.14); }
    .ann-toggle.is-on.is-readonly { border-color: #16a34a; background: rgba(22,163,74,0.14); }
    .ann-toggle.is-diff { box-shadow: inset 0 0 0 1px #f59e0b; }
    .ann-meta { display: flex; flex-direction: column; min-width: 0; }
    .ann-key { font-weight: 600; color: #e2e8f0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ann-sub { font-size: 11px; color: #94a3b8; }
    .save-bar { position: sticky; bottom: 12px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; padding: 12px 14px; border-radius: 12px; background: rgba(15,23,42,0.95); border: 1px solid #475569; backdrop-filter: blur(8px); }
    .save-summary { font-size: 12px; color: #cbd5e1; line-height: 1.4; }
    .save-actions { display: flex; flex-wrap: wrap; gap: 8px; }
    .empty-state { text-align: center; padding: 28px 16px; color: #64748b; font-size: 13px; background: #0f172a; border-radius: 12px; border: 1px dashed #334155; }
  </style>
</head>
<body>
  <div class="card${safeInitialTab === 'annotations' ? ' wide' : ''}" id="mainCard">
    <h1>📺 Bilibili MCP Connector</h1>
    <div class="sub">Serverless · 为 Gemini App / MCP 客户端提供 B 站能力与权限管理</div>

    <label class="label" for="tokenInput">管理密钥（仅通过请求头发送，不会出现在 URL 中）</label>
    <div class="token-row">
      <input type="password" id="tokenInput" placeholder="输入 MCP_AUTH_TOKEN" autocomplete="off" autofocus />
      <button id="btnCheck" class="secondary" type="button">查看状态</button>
    </div>

    <div class="tabs" role="tablist">
      <button type="button" class="tab-btn${safeInitialTab === 'login' ? ' active' : ''}" id="tabLogin" data-tab="login" role="tab">
        🔑 B 站账号登录
      </button>
      <button type="button" class="tab-btn${safeInitialTab === 'annotations' ? ' active' : ''}" id="tabAnnotations" data-tab="annotations" role="tab">
        🛡️ MCP 权限注解
        <span class="tab-badge hidden" id="customCountBadge">0</span>
      </button>
    </div>

    <div class="tab-panel${safeInitialTab === 'login' ? ' active' : ''}" id="panelLogin">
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

    <div class="tab-panel${safeInitialTab === 'annotations' ? ' active' : ''}" id="panelAnnotations">
      <div class="status" id="annStatusBox">输入 MCP_AUTH_TOKEN 后点击「加载配置」即可可视化修改全部 MCP 工具的 annotations 权限提示</div>

      <div class="hint-guide">
        <strong>MCP Tool Annotations 说明</strong>（控制 Gemini App / Claude 等客户端的自动放行与确认弹窗；后端环境变量开关与配额保护仍独立生效；保存后部分客户端需刷新或重连 MCP）：
        <div class="hint-grid">
          <div><code>readOnlyHint</code>：只读（通常免确认）</div>
          <div><code>destructiveHint</code>：破坏性（通常强确认）</div>
          <div><code>idempotentHint</code>：幂等（重复调用无副作用）</div>
          <div><code>openWorldHint</code>：外部网络（访问 B 站等）</div>
        </div>
      </div>

      <div class="toolbar">
        <div class="filter-group" id="filterGroup">
          <button type="button" class="pill active" data-filter="all">全部</button>
          <button type="button" class="pill" data-filter="read">只读类</button>
          <button type="button" class="pill" data-filter="write">互动/写入</button>
          <button type="button" class="pill" data-filter="memory">记忆库</button>
          <button type="button" class="pill" data-filter="modified">已修改</button>
        </div>
        <input type="search" id="annSearch" class="search-input" placeholder="按工具名或说明筛选..." />
      </div>

      <div class="preset-row">
        <span class="preset-label">快捷权限预设：</span>
        <button type="button" class="secondary sm" id="btnPresetRelax">写操作标为只读（减少弹窗）</button>
        <button type="button" class="secondary sm" id="btnPresetStrict">写操作严格确认（高安全）</button>
        <button type="button" class="ghost sm" id="btnDiscardDraft" disabled>撤销未保存修改</button>
      </div>

      <div class="tool-list" id="toolList">
        <div class="empty-state">尚未加载工具列表，请先输入 MCP_AUTH_TOKEN 并点击「加载配置」或「查看状态」</div>
      </div>

      <div class="save-bar">
        <div class="save-summary" id="saveSummary">等待加载 MCP 工具 annotations 配置</div>
        <div class="save-actions">
          <button type="button" class="secondary sm" id="btnLoadAnnotations">加载配置</button>
          <button type="button" class="danger sm" id="btnResetAllAnnotations" disabled>全部恢复默认</button>
          <button type="button" class="sm" id="btnSaveAnnotations" disabled>保存配置</button>
        </div>
      </div>
    </div>
  </div>

  <script>
    if (window.location.search) {
      window.history.replaceState(null, '', window.location.pathname);
    }

    const ANNOTATION_META = [
      { key: 'readOnlyHint', label: '只读', sub: 'readOnlyHint' },
      { key: 'destructiveHint', label: '破坏性', sub: 'destructiveHint' },
      { key: 'idempotentHint', label: '幂等', sub: 'idempotentHint' },
      { key: 'openWorldHint', label: '外部网络', sub: 'openWorldHint' },
    ];
    const CATEGORY_LABEL = { read: '只读', write: '写入', memory: '记忆' };

    let pollTimer = null;
    let activeTab = ${JSON.stringify(safeInitialTab)};
    let annState = null;
    let annDraft = {};
    let activeFilter = 'all';
    let searchKeyword = '';

    const mainCard = document.getElementById('mainCard');
    const tokenInput = document.getElementById('tokenInput');
    const statusBox = document.getElementById('statusBox');
    const qrBox = document.getElementById('qrBox');
    const annStatusBox = document.getElementById('annStatusBox');
    const toolListEl = document.getElementById('toolList');
    const saveSummaryEl = document.getElementById('saveSummary');
    const customCountBadge = document.getElementById('customCountBadge');
    const btnLoadAnnotations = document.getElementById('btnLoadAnnotations');
    const btnSaveAnnotations = document.getElementById('btnSaveAnnotations');
    const btnResetAllAnnotations = document.getElementById('btnResetAllAnnotations');
    const btnDiscardDraft = document.getElementById('btnDiscardDraft');

    function setAnnStatus(text, tone = '') {
      annStatusBox.textContent = text;
      annStatusBox.className = 'status' + (tone ? ' ' + tone : '');
    }

    function requireToken(target = 'login') {
      const token = tokenInput.value.trim();
      if (!token) {
        if (target === 'annotations') {
          setAnnStatus('请先输入 MCP_AUTH_TOKEN', 'warn');
        } else {
          statusBox.textContent = '请先输入 MCP_AUTH_TOKEN';
        }
        tokenInput.focus();
        return null;
      }
      return token;
    }

    async function api(path, opts = {}) {
      const token = requireToken(activeTab);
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

    function switchTab(tab) {
      activeTab = tab === 'annotations' ? 'annotations' : 'login';
      document.getElementById('tabLogin').classList.toggle('active', activeTab === 'login');
      document.getElementById('tabAnnotations').classList.toggle('active', activeTab === 'annotations');
      document.getElementById('panelLogin').classList.toggle('active', activeTab === 'login');
      document.getElementById('panelAnnotations').classList.toggle('active', activeTab === 'annotations');
      mainCard.classList.toggle('wide', activeTab === 'annotations');
      if (activeTab === 'annotations' && !annState && tokenInput.value.trim()) {
        loadAnnotations();
      }
    }

    document.getElementById('tabLogin').onclick = () => switchTab('login');
    document.getElementById('tabAnnotations').onclick = () => switchTab('annotations');

    async function checkStatus() {
      if (!requireToken(activeTab)) return;
      if (activeTab === 'annotations') {
        await loadAnnotations();
        return;
      }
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
      if (!requireToken('login')) return;
      statusBox.textContent = '正在请求 B 站二维码...';
      try {
        const s = await api('/api/qr/start', { method: 'POST', body: '{}' });
        qrBox.innerHTML = '';
        const img = document.createElement('img');
        img.src = s.image;
        img.alt = 'Bilibili QR';
        qrBox.appendChild(img);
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
      if (!requireToken('login')) return;
      try {
        await api('/api/logout', { method: 'POST', body: '{}' });
        statusBox.textContent = '已退出登录';
        qrBox.innerHTML = '<span style="color:#64748b;font-size:13px;">已清除持久化的登录凭据</span>';
      } catch (e) {
        statusBox.textContent = '❌ 退出失败：' + e.message;
      }
    };

    document.getElementById('btnCookie').onclick = async () => {
      if (!requireToken('login')) return;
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

    /* ================= MCP Annotations Config ================= */

    function baselineFor(tool) {
      const out = { ...tool.defaultAnnotations };
      if (tool.envOverride) {
        for (const m of ANNOTATION_META) {
          if (typeof tool.envOverride[m.key] === 'boolean') out[m.key] = tool.envOverride[m.key];
        }
      }
      return out;
    }

    function syncDraftFromState(data) {
      annState = data;
      annDraft = {};
      for (const tool of data.tools || []) {
        annDraft[tool.name] = { ...tool.effectiveAnnotations };
      }
    }

    function isToolDirty(tool) {
      const d = annDraft[tool.name];
      if (!d) return false;
      return ANNOTATION_META.some((m) => d[m.key] !== tool.effectiveAnnotations[m.key]);
    }

    function isToolCustomizedInDraft(tool) {
      const d = annDraft[tool.name];
      if (!d) return false;
      const base = baselineFor(tool);
      return ANNOTATION_META.some((m) => d[m.key] !== base[m.key]);
    }

    function getDirtyToolCount() {
      if (!annState) return 0;
      return annState.tools.filter(isToolDirty).length;
    }

    function getSavedCustomCount() {
      if (!annState) return 0;
      return annState.tools.filter((t) => t.isCustomized).length;
    }

    function updateSummaryAndButtons() {
      if (!annState) {
        customCountBadge.classList.add('hidden');
        btnSaveAnnotations.disabled = true;
        btnResetAllAnnotations.disabled = true;
        btnDiscardDraft.disabled = true;
        return;
      }
      const savedCustom = getSavedCustomCount();
      const dirtyCount = getDirtyToolCount();
      customCountBadge.textContent = String(savedCustom);
      customCountBadge.classList.toggle('hidden', savedCustom === 0);

      const parts = ['共 ' + annState.tools.length + ' 个工具', '已保存自定义 ' + savedCustom + ' 项'];
      if (dirtyCount > 0) parts.push('有 ' + dirtyCount + ' 项未保存修改');
      if (annState.updatedAt) {
        try {
          parts.push('上次保存 ' + new Date(annState.updatedAt).toLocaleString('zh-CN'));
        } catch {}
      }
      if (!annState.storageAvailable) {
        parts.push('⚠️ 当前未绑定 BILI_KV，仅只读预览');
      }
      saveSummaryEl.textContent = parts.join(' · ');

      btnSaveAnnotations.disabled = !annState.storageAvailable || dirtyCount === 0;
      btnResetAllAnnotations.disabled = !annState.storageAvailable || (savedCustom === 0 && dirtyCount === 0);
      btnDiscardDraft.disabled = dirtyCount === 0;
    }

    function renderAnnotationsList() {
      if (!annState) return;
      const kw = searchKeyword.trim().toLowerCase();
      const filtered = annState.tools.filter((tool) => {
        if (activeFilter === 'read' && tool.category !== 'read') return false;
        if (activeFilter === 'write' && tool.category !== 'write') return false;
        if (activeFilter === 'memory' && tool.category !== 'memory') return false;
        if (activeFilter === 'modified' && !isToolCustomizedInDraft(tool) && !tool.isCustomized && !tool.envOverride) {
          return false;
        }
        if (kw) {
          const hay = (tool.name + ' ' + tool.description).toLowerCase();
          if (!hay.includes(kw)) return false;
        }
        return true;
      });

      toolListEl.innerHTML = '';
      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'empty-state';
        empty.textContent = '没有符合当前筛选条件的工具';
        toolListEl.appendChild(empty);
        updateSummaryAndButtons();
        return;
      }

      for (const tool of filtered) {
        const draft = annDraft[tool.name] || tool.effectiveAnnotations;
        const dirty = isToolDirty(tool);
        const customizedDraft = isToolCustomizedInDraft(tool);
        const base = baselineFor(tool);

        const item = document.createElement('div');
        item.className = 'tool-item' + (dirty ? ' dirty' : (tool.isCustomized ? ' customized' : ''));
        item.dataset.tool = tool.name;

        const head = document.createElement('div');
        head.className = 'tool-head';

        const titleWrap = document.createElement('div');
        titleWrap.className = 'tool-title-wrap';

        const nameEl = document.createElement('span');
        nameEl.className = 'tool-name';
        nameEl.textContent = tool.name;
        titleWrap.appendChild(nameEl);

        const catBadge = document.createElement('span');
        catBadge.className = 'badge badge-' + (tool.category || 'read');
        catBadge.textContent = CATEGORY_LABEL[tool.category] || '其他';
        titleWrap.appendChild(catBadge);

        if (tool.envOverride) {
          const envBadge = document.createElement('span');
          envBadge.className = 'badge badge-env';
          envBadge.textContent = '环境变量';
          titleWrap.appendChild(envBadge);
        }
        if (tool.isCustomized) {
          const custBadge = document.createElement('span');
          custBadge.className = 'badge badge-custom';
          custBadge.textContent = '已自定义';
          titleWrap.appendChild(custBadge);
        }
        if (dirty) {
          const dirtyBadge = document.createElement('span');
          dirtyBadge.className = 'badge badge-dirty';
          dirtyBadge.textContent = '未保存';
          titleWrap.appendChild(dirtyBadge);
        }

        const resetBtn = document.createElement('button');
        resetBtn.type = 'button';
        resetBtn.className = 'ghost sm';
        resetBtn.textContent = '恢复默认';
        resetBtn.disabled = !customizedDraft;
        resetBtn.onclick = () => {
          annDraft[tool.name] = { ...base };
          renderAnnotationsList();
        };

        head.appendChild(titleWrap);
        head.appendChild(resetBtn);
        item.appendChild(head);

        const descEl = document.createElement('div');
        descEl.className = 'tool-desc';
        descEl.textContent = tool.description;
        item.appendChild(descEl);

        const grid = document.createElement('div');
        grid.className = 'ann-grid';

        for (const m of ANNOTATION_META) {
          const val = Boolean(draft[m.key]);
          const defVal = Boolean(tool.defaultAnnotations[m.key]);
          const lbl = document.createElement('label');
          lbl.className =
            'ann-toggle' +
            (val ? ' is-on' : '') +
            (val && m.key === 'destructiveHint' ? ' is-destructive' : '') +
            (val && m.key === 'readOnlyHint' ? ' is-readonly' : '') +
            (val !== defVal ? ' is-diff' : '');
          lbl.title = m.sub + '（默认: ' + defVal + '）';

          const meta = document.createElement('span');
          meta.className = 'ann-meta';
          const keySpan = document.createElement('span');
          keySpan.className = 'ann-key';
          keySpan.textContent = m.label + ' · ' + (val ? 'true' : 'false');
          const subSpan = document.createElement('span');
          subSpan.className = 'ann-sub';
          subSpan.textContent = m.sub + (val !== defVal ? ' (默认 ' + defVal + ')' : '');
          meta.appendChild(keySpan);
          meta.appendChild(subSpan);

          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = val;
          cb.disabled = !annState.storageAvailable;
          cb.onchange = () => {
            annDraft[tool.name][m.key] = cb.checked;
            renderAnnotationsList();
          };

          lbl.appendChild(meta);
          lbl.appendChild(cb);
          grid.appendChild(lbl);
        }

        item.appendChild(grid);
        toolListEl.appendChild(item);
      }

      updateSummaryAndButtons();
    }

    async function loadAnnotations() {
      if (!requireToken('annotations')) return;
      setAnnStatus('正在加载 MCP 工具 annotations 配置...');
      btnLoadAnnotations.disabled = true;
      try {
        const data = await api('/api/annotations');
        syncDraftFromState(data);
        renderAnnotationsList();
        const customCount = getSavedCustomCount();
        setAnnStatus(
          '✅ 已加载 ' + data.tools.length + ' 个 MCP 工具的 annotations 配置（当前已自定义 ' + customCount + ' 项）',
          'ok',
        );
      } catch (e) {
        setAnnStatus('❌ 加载配置失败：' + e.message, 'err');
      } finally {
        btnLoadAnnotations.disabled = false;
      }
    }

    btnLoadAnnotations.onclick = loadAnnotations;

    btnSaveAnnotations.onclick = async () => {
      if (!annState || !requireToken('annotations')) return;
      const overrides = {};
      for (const tool of annState.tools) {
        const d = annDraft[tool.name];
        const base = baselineFor(tool);
        const diff = {};
        for (const m of ANNOTATION_META) {
          if (d && d[m.key] !== base[m.key]) {
            diff[m.key] = Boolean(d[m.key]);
          }
        }
        if (Object.keys(diff).length > 0) {
          overrides[tool.name] = diff;
        }
      }

      btnSaveAnnotations.disabled = true;
      setAnnStatus('正在保存 MCP annotations 配置...');
      try {
        const data = await api('/api/annotations', {
          method: 'PUT',
          body: JSON.stringify({ mode: 'replace', overrides }),
        });
        syncDraftFromState(data);
        renderAnnotationsList();
        setAnnStatus(
          '✅ 保存成功！当前已自定义 ' + getSavedCustomCount() + ' 项，已对新的 MCP tools/list 请求生效',
          'ok',
        );
      } catch (e) {
        setAnnStatus('❌ 保存失败：' + e.message, 'err');
        updateSummaryAndButtons();
      }
    };

    btnResetAllAnnotations.onclick = async () => {
      if (!annState || !requireToken('annotations')) return;
      if (!window.confirm('确认清除全部自定义的 MCP annotations 覆盖并恢复默认值吗？')) return;
      btnResetAllAnnotations.disabled = true;
      setAnnStatus('正在恢复默认配置...');
      try {
        const data = await api('/api/annotations', { method: 'DELETE' });
        syncDraftFromState(data);
        renderAnnotationsList();
        setAnnStatus('✅ 已全部恢复为默认 MCP annotations 配置', 'ok');
      } catch (e) {
        setAnnStatus('❌ 重置失败：' + e.message, 'err');
        updateSummaryAndButtons();
      }
    };

    btnDiscardDraft.onclick = () => {
      if (!annState) return;
      syncDraftFromState(annState);
      renderAnnotationsList();
      setAnnStatus('已撤销本地未保存的修改');
    };

    document.getElementById('btnPresetRelax').onclick = () => {
      if (!annState) {
        setAnnStatus('请先点击「加载配置」', 'warn');
        return;
      }
      if (!annState.storageAvailable) {
        setAnnStatus('当前未绑定 BILI_KV，无法保存修改', 'warn');
        return;
      }
      for (const tool of annState.tools) {
        if (!tool.defaultAnnotations.readOnlyHint) {
          annDraft[tool.name] = {
            ...annDraft[tool.name],
            readOnlyHint: true,
            destructiveHint: false,
          };
        }
      }
      renderAnnotationsList();
      setAnnStatus('已应用预设「写操作标为只读（减少弹窗）」到草稿，请核对后点击「保存配置」生效', 'warn');
    };

    document.getElementById('btnPresetStrict').onclick = () => {
      if (!annState) {
        setAnnStatus('请先点击「加载配置」', 'warn');
        return;
      }
      if (!annState.storageAvailable) {
        setAnnStatus('当前未绑定 BILI_KV，无法保存修改', 'warn');
        return;
      }
      for (const tool of annState.tools) {
        if (!tool.defaultAnnotations.readOnlyHint) {
          annDraft[tool.name] = {
            ...annDraft[tool.name],
            readOnlyHint: false,
            destructiveHint: true,
          };
        }
      }
      renderAnnotationsList();
      setAnnStatus('已应用预设「写操作严格确认（高安全）」到草稿，请核对后点击「保存配置」生效', 'warn');
    };

    document.getElementById('filterGroup').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-filter]');
      if (!btn) return;
      activeFilter = btn.dataset.filter;
      for (const el of document.querySelectorAll('#filterGroup .pill')) {
        el.classList.toggle('active', el === btn);
      }
      renderAnnotationsList();
    });

    document.getElementById('annSearch').addEventListener('input', (e) => {
      searchKeyword = e.target.value || '';
      renderAnnotationsList();
    });
  </script>
</body>
</html>`;
}
