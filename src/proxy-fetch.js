/**
 * Optional outbound proxy wrapper for Cloudflare Workers.
 *
 * Routing policy:
 * - Static media CDNs (`hdslb.com`, `bilivideo.com/cn`, `upos-*.akamaized.net`, `biliimg.com`)
 *   on GET/HEAD try direct Worker fetch FIRST (zero Cloud Run egress cost).
 *   If direct fails (network error or HTTP 403/412/429/5xx), falls back to
 *   `BILI_READ_PROXY_URL` -> `BILI_PROXY_URL`.
 * - API read requests (GET/HEAD or `x-bili-proxy-mode: fast`) prefer `BILI_READ_PROXY_URL`
 *   (authenticated with `BILI_READ_PROXY_TOKEN`, falling back to `BILI_PROXY_TOKEN`).
 *   If `BILI_READ_PROXY_URL` returns HTTP 412/429/502/503/504 or fails on network error,
 *   automatically falls back to `BILI_PROXY_URL` (home/residential proxy) when configured.
 * - Write requests (POST/PUT/DELETE) always go straight to `BILI_PROXY_URL` (home proxy).
 */

const DIRECT_MEDIA_HOST_RE = /(?:(?:^|\.)(?:hdslb\.com|bilivideo\.com|bilivideo\.cn|biliimg\.com)|^upos-[a-z0-9-]+\.akamaized\.net)$/i;
const DIRECT_MEDIA_FALLBACK_STATUSES = new Set([403, 412, 429, 500, 502, 503, 504, 520, 522, 524]);
const READ_PROXY_FALLBACK_STATUSES = new Set([412, 429, 502, 503, 504, 520, 522, 524]);
const SINGLE_PROXY_RETRY_STATUSES = new Set([502, 503, 504, 520, 522, 524]);

function isDirectMediaUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    return u.protocol === 'https:' && DIRECT_MEDIA_HOST_RE.test(u.hostname);
  } catch {
    return false;
  }
}

export function createBiliFetch(env = {}, baseFetchImpl = null) {
  const proxyUrl = String(env.BILI_PROXY_URL || '').trim();
  const readProxyUrl = String(env.BILI_READ_PROXY_URL || '').trim();
  const proxyToken = String(env.BILI_PROXY_TOKEN || '').trim();
  const readProxyToken = String(env.BILI_READ_PROXY_TOKEN || '').trim() || proxyToken;
  const cfAccessClientId = String(env.CF_ACCESS_CLIENT_ID || '').trim();
  const cfAccessClientSecret = String(env.CF_ACCESS_CLIENT_SECRET || '').trim();
  const baseFetch = baseFetchImpl || globalThis.fetch.bind(globalThis);

  if (!proxyUrl && !readProxyUrl) {
    return baseFetch;
  }

  function wrapRelayedCookies(res) {
    const relayedCookies = res.headers.get('x-bili-set-cookie');
    if (!relayedCookies) return res;
    const patchedHeaders = new Headers(res.headers);
    try {
      const list = JSON.parse(relayedCookies);
      if (Array.isArray(list)) {
        for (const c of list) {
          patchedHeaders.append('set-cookie', String(c));
        }
      }
    } catch {}
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers: patchedHeaders,
    });
  }

  async function sendViaProxy({ chosenProxyUrl, chosenToken, isHomeProxy, targetUrl, method, baseHeaders, init }) {
    const headers = new Headers(baseHeaders);
    if (chosenToken) {
      headers.set('x-proxy-token', chosenToken);
    }
    if (isHomeProxy && cfAccessClientId && cfAccessClientSecret) {
      headers.set('CF-Access-Client-Id', cfAccessClientId);
      headers.set('CF-Access-Client-Secret', cfAccessClientSecret);
    }

    let finalUrl;
    if (chosenProxyUrl.includes('{url}')) {
      finalUrl = chosenProxyUrl.replace('{url}', encodeURIComponent(targetUrl));
    } else {
      finalUrl = chosenProxyUrl;
      headers.set('x-target-url', targetUrl);
    }

    return baseFetch(finalUrl, {
      ...init,
      method,
      headers,
    });
  }

  return async function proxiedFetch(input, init = {}) {
    const targetUrl = typeof input === 'string' ? input : input.url;
    const method = (init.method || (typeof input !== 'string' ? input.method : 'GET') || 'GET').toUpperCase();
    const baseHeaders = new Headers(init.headers || (typeof input !== 'string' ? input.headers : undefined));
    const proxyMode = baseHeaders.get('x-bili-proxy-mode');
    if (proxyMode) baseHeaders.delete('x-bili-proxy-mode');

    const isReadMethod = method === 'GET' || method === 'HEAD';

    // 1) Static media CDNs (hdslb images / bilivideo audio) try direct fetch first to avoid Cloud Run egress cost
    if (isReadMethod && proxyMode !== 'proxy' && isDirectMediaUrl(targetUrl)) {
      let directRes = null;
      let directErr = null;
      try {
        directRes = await baseFetch(targetUrl, {
          ...init,
          method,
          headers: baseHeaders,
        });
      } catch (err) {
        directErr = err;
      }

      if (!directErr && directRes && !DIRECT_MEDIA_FALLBACK_STATUSES.has(directRes.status)) {
        return directRes;
      }

      if (init.signal?.aborted) {
        if (directErr) throw directErr;
        return directRes;
      }

      try {
        await directRes?.body?.cancel();
      } catch {}
      // Fall through to read-proxy -> home-proxy fallback below
    }

    const isRead = isReadMethod || proxyMode === 'fast';
    const useReadProxyFirst = Boolean(isRead && readProxyUrl);
    const hasFallbackHome = Boolean(useReadProxyFirst && proxyUrl && proxyUrl !== readProxyUrl);

    if (useReadProxyFirst) {
      let readRes = null;
      let readErr = null;
      try {
        readRes = await sendViaProxy({
          chosenProxyUrl: readProxyUrl,
          chosenToken: readProxyToken,
          isHomeProxy: false,
          targetUrl,
          method,
          baseHeaders,
          init,
        });
      } catch (err) {
        readErr = err;
      }

      const shouldFallback = hasFallbackHome && !init.signal?.aborted && (
        Boolean(readErr) || (readRes && READ_PROXY_FALLBACK_STATUSES.has(readRes.status))
      );

      if (!shouldFallback) {
        if (readErr) throw readErr;
        return wrapRelayedCookies(readRes);
      }

      let homeRes = null;
      let homeErr = null;
      try {
        homeRes = await sendViaProxy({
          chosenProxyUrl: proxyUrl,
          chosenToken: proxyToken,
          isHomeProxy: true,
          targetUrl,
          method,
          baseHeaders,
          init,
        });
      } catch (err) {
        homeErr = err;
      }

      // Only discard the read-proxy response once the fallback actually succeeded.
      // Canceling before the home-proxy attempt made the returned fallback body unreadable.
      if (homeRes) {
        try {
          await readRes?.body?.cancel();
        } catch {}
        return wrapRelayedCookies(homeRes);
      }
      if (readRes) return wrapRelayedCookies(readRes);
      throw homeErr;
    }

    // Write requests (or read requests when only BILI_PROXY_URL is configured)
    const chosenProxyUrl = proxyUrl || readProxyUrl;
    const chosenToken = proxyUrl ? proxyToken : readProxyToken;
    const isHomeProxy = Boolean(proxyUrl);
    const canRetry = isReadMethod;
    const maxAttempts = canRetry ? 2 : 1;

    let res;
    let lastErr;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        res = await sendViaProxy({
          chosenProxyUrl,
          chosenToken,
          isHomeProxy,
          targetUrl,
          method,
          baseHeaders,
          init,
        });
        if (canRetry && attempt + 1 < maxAttempts && SINGLE_PROXY_RETRY_STATUSES.has(res.status)) {
          try { await res.body?.cancel(); } catch {}
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (!canRetry || attempt + 1 >= maxAttempts || init.signal?.aborted) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    if (lastErr) throw lastErr;
    return wrapRelayedCookies(res);
  };
}

/**
 * Creates a Cloud Run FFmpeg audio transcode helper (`POST /transcode-audio`)
 * used as fallback when direct CDN audio fails or when an audio track is large (>12MB).
 */
export function createAudioTranscoder(env = {}, baseFetchImpl = null) {
  const readProxyUrl = String(env.BILI_READ_PROXY_URL || '').trim();
  if (!readProxyUrl || readProxyUrl.includes('{url}')) {
    return null;
  }
  const token = String(env.BILI_READ_PROXY_TOKEN || '').trim() || String(env.BILI_PROXY_TOKEN || '').trim();
  const baseFetch = baseFetchImpl || globalThis.fetch.bind(globalThis);
  const endpoint = `${readProxyUrl.replace(/\/+$/, '')}/transcode-audio`;

  return async function transcodeAudio({ urls = [], referer = 'https://www.bilibili.com/', bitrate = '24k' } = {}) {
    const cleanUrls = (Array.isArray(urls) ? urls : []).map((u) => String(u || '').trim()).filter(Boolean);
    if (!cleanUrls.length) return null;
    const headers = { 'content-type': 'application/json' };
    if (token) headers['x-proxy-token'] = token;

    const res = await baseFetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ urls: cleanUrls, referer, bitrate }),
      signal: AbortSignal.timeout(55_000),
    });
    if (!res.ok) {
      try { await res.body?.cancel(); } catch {}
      return null;
    }
    return res;
  };
}
