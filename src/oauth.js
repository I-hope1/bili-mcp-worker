function jsonRes(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...extraHeaders },
  });
}

function randomHex(bytes = 24) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Base64Url(input) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  const bytes = new Uint8Array(digest);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function buildWwwAuthenticateHeader(origin) {
  return `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
}

export async function verifyOAuthAccessToken(kv, token) {
  if (!kv || !token) return false;
  const raw = await kv.get(`oauth_access:${token}`, 'text');
  if (!raw) return false;
  try {
    const rec = JSON.parse(raw);
    return Boolean(rec && (!rec.expiresAt || rec.expiresAt > Date.now()));
  } catch {
    return false;
  }
}

export async function handleOAuthRequest(request, env, constantTimeEqual) {
  const url = new URL(request.url);
  const path = url.pathname;
  const origin = url.origin;
  const kv = env.BILI_KV;

  if (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp') {
    return jsonRes({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ['header'],
      scopes_supported: ['mcp:tools', 'offline_access'],
    });
  }

  if (path === '/.well-known/oauth-authorization-server') {
    return jsonRes({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: ['mcp:tools', 'offline_access'],
    });
  }

  if (path === '/oauth/register' && request.method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
    const clientId = `mcp_${randomHex(12)}`;
    const record = {
      client_id: clientId,
      client_name: String(body.client_name || 'Gemini App').slice(0, 120),
      redirect_uris: redirectUris,
      created_at: Date.now(),
    };
    if (kv) {
      await kv.put(`oauth_client:${clientId}`, JSON.stringify(record));
    }
    return jsonRes(
      {
        client_id: clientId,
        client_name: record.client_name,
        redirect_uris: redirectUris,
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      },
      201,
    );
  }

  if (path === '/oauth/authorize' && request.method === 'GET') {
    const clientId = url.searchParams.get('client_id') || '';
    const redirectUri = url.searchParams.get('redirect_uri') || '';
    const state = url.searchParams.get('state') || '';
    const codeChallenge = url.searchParams.get('code_challenge') || '';
    const codeChallengeMethod = url.searchParams.get('code_challenge_method') || 'S256';

    const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

    const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>授权连接 Bilibili MCP Connector</title>
  <style>
    body { margin:0; padding:24px; display:flex; justify-content:center; font-family:system-ui,sans-serif; background:#0f172a; color:#e2e8f0; }
    .card { width:100%; max-width:420px; background:#1e293b; border:1px solid #334155; border-radius:16px; padding:24px; }
    h1 { margin:0 0 8px; font-size:19px; }
    p { font-size:13px; color:#94a3b8; line-height:1.5; }
    input { width:100%; box-sizing:border-box; padding:10px; border-radius:8px; border:1px solid #334155; background:#0f172a; color:#e2e8f0; margin:12px 0; font-size:13px; }
    button { width:100%; padding:11px; border-radius:10px; border:none; background:#00aeec; color:#fff; font-weight:600; font-size:14px; cursor:pointer; }
  </style>
</head>
<body>
  <div class="card">
    <h1>📺 授权 Gemini 连接 Bilibili MCP</h1>
    <p>请输入你的 <code>MCP_AUTH_TOKEN</code> 以完成 OAuth 授权并接入 Gemini App。</p>
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="client_id" value="${esc(clientId)}" />
      <input type="hidden" name="redirect_uri" value="${esc(redirectUri)}" />
      <input type="hidden" name="state" value="${esc(state)}" />
      <input type="hidden" name="code_challenge" value="${esc(codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${esc(codeChallengeMethod)}" />
      <input type="password" name="token" placeholder="输入 MCP_AUTH_TOKEN" required autofocus />
      <button type="submit">确认授权并跳转回 Gemini</button>
    </form>
  </div>
</body>
</html>`;
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  }

  if (path === '/oauth/authorize' && request.method === 'POST') {
    const form = await request.formData();
    const token = String(form.get('token') || '').trim();
    const expected = String(env.MCP_AUTH_TOKEN || '').trim();
    if (!expected || !constantTimeEqual(token, expected)) {
      return new Response('Invalid or unconfigured MCP_AUTH_TOKEN', { status: 403 });
    }

    const clientId = String(form.get('client_id') || '');
    const redirectUri = String(form.get('redirect_uri') || '');
    const state = String(form.get('state') || '');
    const codeChallenge = String(form.get('code_challenge') || '');
    const codeChallengeMethod = String(form.get('code_challenge_method') || 'S256');

    if (!redirectUri) {
      return jsonRes({ error: 'missing_redirect_uri' }, 400);
    }

    const code = randomHex(24);
    if (kv) {
      await kv.put(
        `oauth_code:${code}`,
        JSON.stringify({
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: codeChallenge,
          code_challenge_method: codeChallengeMethod,
          created_at: Date.now(),
        }),
        { expirationTtl: 300 },
      );
    }

    const target = new URL(redirectUri);
    target.searchParams.set('code', code);
    if (state) target.searchParams.set('state', state);
    return Response.redirect(target.href, 302);
  }

  if (path === '/oauth/token' && request.method === 'POST') {
    const ct = request.headers.get('content-type') || '';
    let params;
    if (ct.includes('application/x-www-form-urlencoded')) {
      params = new URLSearchParams(await request.text());
    } else if (ct.includes('application/json')) {
      const j = await request.json().catch(() => ({}));
      params = new URLSearchParams(Object.entries(j).map(([k, v]) => [k, String(v)]));
    } else {
      params = new URLSearchParams(await request.text());
    }

      const auth = request.headers.get('authorization') || '';
      if (auth.startsWith('Basic ')) {
        try {
          const decoded = atob(auth.slice(6));
          const idx = decoded.indexOf(':');
          if (idx !== -1) {
            if (!params.get('client_id')) params.set('client_id', decodeURIComponent(decoded.slice(0, idx)));
            if (!params.get('client_secret')) params.set('client_secret', decodeURIComponent(decoded.slice(idx + 1)));
          }
        } catch {}
      }

    const grantType = params.get('grant_type') || '';

    if (grantType === 'authorization_code') {
      const code = params.get('code') || '';
      const codeVerifier = params.get('code_verifier') || '';
      const raw = kv ? await kv.get(`oauth_code:${code}`, 'text') : null;
      if (!raw) {
        return jsonRes({ error: 'invalid_grant', error_description: 'Authorization code expired or invalid' }, 400);
      }
      await kv.delete(`oauth_code:${code}`);
      const rec = JSON.parse(raw);

      if (rec.code_challenge) {
        if (!codeVerifier) {
          return jsonRes({ error: 'invalid_grant', error_description: 'Missing code_verifier' }, 400);
        }
        const computed = await sha256Base64Url(codeVerifier);
        if (!constantTimeEqual(computed, rec.code_challenge)) {
          return jsonRes({ error: 'invalid_grant', error_description: 'PKCE verification failed' }, 400);
        }
      }

      const accessToken = `bili_at_${randomHex(24)}`;
      const refreshToken = `bili_rt_${randomHex(24)}`;
      const ttlSec = 30 * 24 * 3600;
      const expiresAt = Date.now() + ttlSec * 1000;

      if (kv) {
        await Promise.all([
          kv.put(`oauth_access:${accessToken}`, JSON.stringify({ client_id: rec.client_id, expiresAt }), { expirationTtl: ttlSec }),
          kv.put(`oauth_refresh:${refreshToken}`, JSON.stringify({ client_id: rec.client_id }), { expirationTtl: 90 * 24 * 3600 }),
        ]);
      }

      return jsonRes({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: ttlSec,
        refresh_token: refreshToken,
        scope: 'mcp:tools',
      });
    }

    if (grantType === 'refresh_token') {
      const rt = params.get('refresh_token') || '';
      const raw = kv ? await kv.get(`oauth_refresh:${rt}`, 'text') : null;
      if (!raw) {
        return jsonRes({ error: 'invalid_grant' }, 400);
      }
      const rec = JSON.parse(raw);
      const accessToken = `bili_at_${randomHex(24)}`;
      const ttlSec = 30 * 24 * 3600;
      if (kv) {
        await kv.put(`oauth_access:${accessToken}`, JSON.stringify({ client_id: rec.client_id, expiresAt: Date.now() + ttlSec * 1000 }), { expirationTtl: ttlSec });
      }
      return jsonRes({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: ttlSec,
        refresh_token: rt,
        scope: 'mcp:tools',
      });
    }

    return jsonRes({ error: 'unsupported_grant_type' }, 400);
  }

  return null;
}
