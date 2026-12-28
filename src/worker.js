import { createBiliClient } from './bili/bili-client.js';
import { createKvBackedStateStore } from './kv-store.js';
import { createBiliMcpHandler } from './mcp-server.js';
import { renderLoginPage } from './login-page.js';
import { createBiliFetch, createAudioTranscoder } from './proxy-fetch.js';
import { createImageCropper } from './image-crop.js';
import { buildWwwAuthenticateHeader, handleOAuthRequest, verifyOAuthAccessToken } from './oauth.js';

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function constantTimeEqual(a, b) {
  const s1 = String(a || '');
  const s2 = String(b || '');
  if (!s1 || s1.length !== s2.length) return false;
  let diff = 0;
  for (let i = 0; i < s1.length; i++) {
    diff |= s1.charCodeAt(i) ^ s2.charCodeAt(i);
  }
  return diff === 0;
}

async function hmacSign(secret, text) {
  const rawSecret = String(secret || '').trim();
  if (!rawSecret) {
    throw new Error('MCP_AUTH_TOKEN is required for signing');
  }
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(rawSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function checkBearerAuth(request, env, { allowOAuth = false } = {}) {
  const expected = String(env.MCP_AUTH_TOKEN || '').trim();
  if (!expected) return false;

  const authHeader = request.headers.get('authorization') || '';
  const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!m) return false;

  const token = m[1].trim();
  if (constantTimeEqual(token, expected)) return true;
  if (allowOAuth && token.startsWith('bili_at_') && (await verifyOAuthAccessToken(env.BILI_KV, token))) {
    return true;
  }

  return false;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/health') {
      return jsonResponse({ ok: true, service: 'bili-mcp-worker' });
    }

    if (path.startsWith('/.well-known/oauth-') || path.startsWith('/oauth/')) {
      const oauthRes = await handleOAuthRequest(request, env, constantTimeEqual);
      if (oauthRes) return oauthRes;
    }

    if (path === '/login' && request.method === 'GET') {
      return new Response(renderLoginPage(), {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
        },
      });
    }

    if (path.startsWith('/api/')) {
      if (!(await checkBearerAuth(request, env, { allowOAuth: false }))) {
        return jsonResponse({ error: 'Unauthorized: 请通过 Authorization: Bearer 提供有效的 MCP_AUTH_TOKEN' }, 401);
      }

      const { store, flush } = await createKvBackedStateStore(env.BILI_KV, { encryptionSecret: env.MCP_AUTH_TOKEN, db: env.BILI_DB });
      const bili = createBiliClient({
        storage: store,
        fetchImpl: createBiliFetch(env),
        cropImageImpl: createImageCropper(env, { siteOrigin: url.origin }),
      });

      try {
        if (path === '/api/status' && request.method === 'GET') {
          const status = await bili.getStatus({
            verifyOnline: url.searchParams.get('verify') === '1',
            ownerMid: String(env.BILI_OWNER_MID || ''),
          });
          return jsonResponse(status);
        }

        if (path === '/api/qr/start' && request.method === 'POST') {
          const res = await bili.qrStart();
          return jsonResponse(res);
        }

        if (path === '/api/qr/poll' && request.method === 'GET') {
          const id = url.searchParams.get('id') || '';
          const res = await bili.qrPoll(id);
          return jsonResponse(res);
        }

        if (path === '/api/cookie' && request.method === 'POST') {
          const body = await request.json().catch(() => ({}));
          const account = await bili.loginWithCookie(body.cookie || body);
          return jsonResponse({ ok: true, account });
        }

        if (path === '/api/logout' && request.method === 'POST') {
          const res = bili.logout();
          return jsonResponse(res);
        }

        return jsonResponse({ error: 'Not Found' }, 404);
      } catch (err) {
        return jsonResponse({ error: err?.message || String(err) }, 400);
      } finally {
        await flush();
      }
    }

    if (path === '/media/audio' && request.method === 'GET') {
      const signingSecret = String(env.MCP_AUTH_TOKEN || '').trim();
      if (!signingSecret) {
        return jsonResponse({ error: '服务未配置 MCP_AUTH_TOKEN' }, 403);
      }
      const bvid = url.searchParams.get('bvid') || '';
      const cid = url.searchParams.get('cid') || '';
      const exp = Number(url.searchParams.get('exp') || '0');
      const sig = url.searchParams.get('sig') || '';
      if (!bvid || !cid || !exp || exp < Date.now() || !sig) {
        return jsonResponse({ error: '音频链接已过期或参数缺失' }, 403);
      }
      const expectedSig = await hmacSign(signingSecret, `${bvid}:${cid}:${exp}`);
      if (!constantTimeEqual(sig, expectedSig)) {
        return jsonResponse({ error: '音频签名无效' }, 403);
      }
      const { store } = await createKvBackedStateStore(env.BILI_KV, { encryptionSecret: env.MCP_AUTH_TOKEN });
      const bili = createBiliClient({
        storage: store,
        fetchImpl: createBiliFetch(env),
        transcodeAudioImpl: createAudioTranscoder(env),
      });
      const compress = url.searchParams.get('compress') === '1';
      try {
        return await bili.fetchAudioStream({ bvid, cid, compress });
      } catch (err) {
        return jsonResponse({ error: err?.message || String(err) }, 502);
      }
    }

    if (path === '/mcp' || path === '/') {
      if (!(await checkBearerAuth(request, env, { allowOAuth: true }))) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'www-authenticate': buildWwwAuthenticateHeader(url.origin),
          },
        });
      }

      const { store, flush } = await createKvBackedStateStore(env.BILI_KV, { encryptionSecret: env.MCP_AUTH_TOKEN, db: env.BILI_DB });
      const bili = createBiliClient({
        storage: store,
        fetchImpl: createBiliFetch(env),
        cropImageImpl: createImageCropper(env, { siteOrigin: url.origin }),
      });
      const signAudioUrl = async ({ bvid, cid }) => {
        const signingSecret = String(env.MCP_AUTH_TOKEN || '').trim();
        if (!signingSecret) return '';
        const exp = Date.now() + 15 * 60 * 1000;
        const sig = await hmacSign(signingSecret, `${bvid}:${cid}:${exp}`);
        return `${url.origin}/media/audio?bvid=${encodeURIComponent(bvid)}&cid=${encodeURIComponent(cid)}&exp=${exp}&sig=${sig}`;
      };
      const handleMcp = createBiliMcpHandler({ bili, env, signAudioUrl });

      try {
        return await handleMcp(request);
      } finally {
        await flush();
      }
    }

    return jsonResponse({ error: 'Not Found' }, 404);
  },
};
