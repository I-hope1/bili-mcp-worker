import { createBiliClient } from './bili/bili-client.js';
import { createKvBackedStateStore } from './kv-store.js';
import { createBiliMcpHandler, getMcpToolCatalog } from './mcp-server.js';
import { renderLoginPage } from './login-page.js';
import {
  AnnotationValidationError,
  buildToolAnnotationsView,
  loadToolAnnotationRecord,
  parseEnvToolAnnotationOverrides,
  resetToolAnnotationOverrides,
  saveToolAnnotationOverrides,
} from './tool-annotations.js';
import { createBiliFetch, createAudioTranscoder } from './proxy-fetch.js';
import { createImageCropper } from './image-crop.js';
import { buildWwwAuthenticateHeader, handleOAuthRequest, verifyOAuthAccessToken } from './oauth.js';

const SHORT_IMAGE_TTL_SEC = 30 * 60; // 30 minutes
const MAX_SHORT_IMAGE_B64_LEN_DEFAULT = 4_500_000; // ~3.37 MiB raw (covers bili-client 3 MiB spritesheet ceiling)
const MAX_SHORT_IMAGE_B64_LEN_FIRESTORE = 750_000; // Fits under Firestore 1 MiB document limit
const SAFE_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

function randomHex(byteLength = 12) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function decodeBase64ToBytes(b64) {
  const binary = atob(String(b64 || ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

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

function audioSignPayload({ bvid, cid, compress = false, exp }) {
  return `${bvid}:${cid}:${compress ? '1' : '0'}:${exp}`;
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

    if ((path === '/login' || path === '/annotations') && request.method === 'GET') {
      return new Response(renderLoginPage({ initialTab: path === '/annotations' ? 'annotations' : 'login' }), {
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

      if (path === '/api/annotations') {
        const catalog = getMcpToolCatalog();
        const validToolNames = new Set(catalog.map((t) => t.name));
        const envOverrides = parseEnvToolAnnotationOverrides(env.MCP_TOOL_ANNOTATIONS, validToolNames);
        const storageAvailable = Boolean(env.BILI_KV && typeof env.BILI_KV.put === 'function');

        try {
          if (request.method === 'GET') {
            const { overrides: kvOverrides, updatedAt } = await loadToolAnnotationRecord(env.BILI_KV, validToolNames);
            return jsonResponse(
              buildToolAnnotationsView(catalog, { envOverrides, kvOverrides, updatedAt, storageAvailable }),
            );
          }

          if (request.method === 'PUT' || request.method === 'PATCH') {
            let body;
            try {
              body = await request.json();
            } catch {
              return jsonResponse({ error: '请求体必须是有效的 JSON' }, 400);
            }
            if (!body || typeof body !== 'object' || Array.isArray(body) || !('overrides' in body)) {
              return jsonResponse({ error: '请求体必须包含 overrides 对象' }, 400);
            }
            const mode = request.method === 'PATCH' ? 'merge' : (body.mode || 'replace');
            const { overrides: kvOverrides, updatedAt } = await saveToolAnnotationOverrides(
              env.BILI_KV,
              catalog,
              body.overrides,
              { mode, envOverrides },
            );
            return jsonResponse(
              buildToolAnnotationsView(catalog, { envOverrides, kvOverrides, updatedAt, storageAvailable }),
            );
          }

          if (request.method === 'DELETE') {
            const toolName = String(url.searchParams.get('tool') || '').trim();
            const { overrides: kvOverrides, updatedAt } = await resetToolAnnotationOverrides(
              env.BILI_KV,
              catalog,
              { toolName, envOverrides },
            );
            return jsonResponse(
              buildToolAnnotationsView(catalog, { envOverrides, kvOverrides, updatedAt, storageAvailable }),
            );
          }

          return jsonResponse({ error: 'Method Not Allowed' }, 405);
        } catch (err) {
          const status = err instanceof AnnotationValidationError ? err.status : 400;
          return jsonResponse({ error: err?.message || String(err) }, status);
        }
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
          const gaiaBin = typeof body?.gaia_bin === 'string'
            ? body.gaia_bin
            : (typeof body?.['x-bili-metadata-gaia-bin'] === 'string' ? body['x-bili-metadata-gaia-bin'] : '');
          const payload = typeof body?.cookie === 'string' && gaiaBin
            ? { rawCookie: body.cookie, gaia_bin: gaiaBin }
            : (body?.cookie || body);
          const account = await bili.loginWithCookie(payload);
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

    if (path.startsWith('/media/img/') && (request.method === 'GET' || request.method === 'HEAD')) {
      const m = /^\/media\/img\/([a-f0-9]{16,64})$/.exec(path);
      if (!m) {
        return jsonResponse({ error: '图片链接无效' }, 404);
      }
      if (!env.BILI_KV) {
        return jsonResponse({ error: '图片短链存储未配置' }, 503);
      }
      const raw = await env.BILI_KV.get(`img:${m[1]}`, 'text');
      if (!raw) {
        return jsonResponse({ error: '图片链接不存在或已过期' }, 404);
      }
      let rec;
      try {
        rec = JSON.parse(raw);
      } catch {
        return jsonResponse({ error: '图片数据损坏' }, 404);
      }
      if (!rec?.base64 || !Number.isFinite(rec.expiresAtMs) || Date.now() >= rec.expiresAtMs) {
        return jsonResponse({ error: '图片链接已过期' }, 404);
      }
      const mimeType = SAFE_IMAGE_MIMES.has(rec.mimeType) ? rec.mimeType : 'image/jpeg';
      const bytes = decodeBase64ToBytes(rec.base64);
      return new Response(request.method === 'HEAD' ? null : bytes, {
        status: 200,
        headers: {
          'content-type': mimeType,
          'content-length': String(bytes.byteLength),
          'content-disposition': 'inline',
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
        },
      });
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
      const compress = url.searchParams.get('compress') === '1';
      if (!bvid || !cid || !exp || exp < Date.now() || !sig) {
        return jsonResponse({ error: '音频链接已过期或参数缺失' }, 403);
      }
      const expectedSig = await hmacSign(signingSecret, audioSignPayload({ bvid, cid, compress, exp }));
      if (!constantTimeEqual(sig, expectedSig)) {
        return jsonResponse({ error: '音频签名无效' }, 403);
      }
      const { store, flush } = await createKvBackedStateStore(env.BILI_KV, { encryptionSecret: env.MCP_AUTH_TOKEN });
      const bili = createBiliClient({
        storage: store,
        fetchImpl: createBiliFetch(env),
        transcodeAudioImpl: createAudioTranscoder(env),
      });
      try {
        return await bili.fetchAudioStream({ bvid, cid, compress });
      } catch (err) {
        return jsonResponse({ error: err?.message || String(err) }, 502);
      } finally {
        await flush();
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
        const sig = await hmacSign(signingSecret, audioSignPayload({ bvid, cid, compress: false, exp }));
        return `${url.origin}/media/audio?bvid=${encodeURIComponent(bvid)}&cid=${encodeURIComponent(cid)}&compress=0&exp=${exp}&sig=${sig}`;
      };
      const createShortImageUrl = async ({ base64, mimeType }) => {
        if (!env.BILI_KV) return { shortUrlError: '图片存储未配置' };
        const cleanB64 = String(base64);
        const isFirestore = Boolean(env.__NODE_IMAGE_CROP) && String(env.STORAGE_MODE || 'firestore').trim().toLowerCase() !== 'memory';
        const maxLen = isFirestore ? MAX_SHORT_IMAGE_B64_LEN_FIRESTORE : MAX_SHORT_IMAGE_B64_LEN_DEFAULT;
        if (cleanB64.length > maxLen) {
          return { shortUrlError: isFirestore ? '图片超过 Firestore 短链大小限制' : '图片超过短链大小限制' };
        }
        const safeMime = SAFE_IMAGE_MIMES.has(mimeType) ? mimeType : 'image/jpeg';
        const expiresAtMs = Date.now() + SHORT_IMAGE_TTL_SEC * 1000;
        // Let Netlify sweep expired keys without downloading the image payloads.
        const token = expiresAtMs.toString(16).padStart(12, '0') + randomHex(12);
        await env.BILI_KV.put(
          `img:${token}`,
          JSON.stringify({
            base64: cleanB64,
            mimeType: safeMime,
            expiresAtMs,
          }),
          { expirationTtl: SHORT_IMAGE_TTL_SEC },
        );
        return { shortUrl: `${url.origin}/media/img/${token}` };
      };
      const handleMcp = createBiliMcpHandler({ bili, env, signAudioUrl, createShortImageUrl });

      try {
        return await handleMcp(request);
      } finally {
        await flush();
      }
    }

    return jsonResponse({ error: 'Not Found' }, 404);
  },
};
