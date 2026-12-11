import { Buffer } from 'node:buffer';

const SAFE_HDSLB_HOST_RE = /(?:^|\.)hdslb\.com$/i;

function bytesToReadableStream(bytes) {
  const chunk = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return new ReadableStream({
    start(controller) {
      controller.enqueue(chunk);
      controller.close();
    },
  });
}

function isAllowedNetlifyRemoteImage(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    return u.protocol === 'https:' && SAFE_HDSLB_HOST_RE.test(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Create a cross-platform image cropper for spritesheet trimming & regional frame zoom:
 * 1. Cloudflare Workers (`env.IMAGES` binding): supports arbitrary `(left, top, width, height)` trim & top-trim.
 * 2. Node.js / Cloud Run (`env.__NODE_IMAGE_CROP` via local ffmpeg when installed): supports arbitrary crop & top-trim.
 * 3. Netlify Image CDN (`env.__NETLIFY_IMAGE_CDN === '1'` + `/.netlify/images`): supports top-aligned bottom-bar trimming.
 *
 * Returns `null` cleanly if no compatible backend is available or if quota/errors occur (caller falls back to original image).
 */
export function createImageCropper(env = {}, { siteOrigin = '', baseFetch = null } = {}) {
  const fetchFn = baseFetch || globalThis.fetch.bind(globalThis);
  const cfImages = env?.IMAGES && typeof env.IMAGES.input === 'function' ? env.IMAGES : null;
  const nodeCropFn = typeof env?.__NODE_IMAGE_CROP === 'function' ? env.__NODE_IMAGE_CROP : null;
  const netlifyImageCdnEnabled = String(env?.__NETLIFY_IMAGE_CDN || '') === '1' && Boolean(siteOrigin);

  if (!cfImages && !nodeCropFn && !netlifyImageCdnEnabled) {
    return null;
  }

  return async function cropImage({
    imageUrl = '',
    bytes = null,
    left = 0,
    top = 0,
    width = 0,
    height = 0,
    srcWidth = 0,
    srcHeight = 0,
    format = 'image/jpeg',
    quality = 85,
  } = {}) {
    const l = Math.max(0, Math.trunc(Number(left) || 0));
    const t = Math.max(0, Math.trunc(Number(top) || 0));
    const w = Math.max(1, Math.trunc(Number(width) || 0));
    const h = Math.max(1, Math.trunc(Number(height) || 0));
    const sw = Math.max(w, Math.trunc(Number(srcWidth) || 0));
    const sh = Math.max(h, Math.trunc(Number(srcHeight) || 0));
    const r = Math.max(0, sw - (l + w));
    const b = Math.max(0, sh - (t + h));

    if (l === 0 && t === 0 && r === 0 && b === 0) {
      return null;
    }

    const isTopTrimOnly = l === 0 && t === 0 && r === 0 && b > 0;
    const normQuality = Math.min(95, Math.max(40, Math.trunc(Number(quality) || 85)));

    // 1) Cloudflare Images Workers Binding (arbitrary crop + top-trim)
    if (cfImages && bytes && bytes.length > 0) {
      try {
        const trimOpts = { top: t, right: r, bottom: b, left: l };
        const transformed = await cfImages
          .input(bytesToReadableStream(bytes))
          .transform({ trim: trimOpts })
          .output({ format, quality: normQuality });
        const resp = typeof transformed?.response === 'function' ? transformed.response() : transformed;
        if (resp && resp.ok) {
          const outBuf = Buffer.from(await resp.arrayBuffer());
          if (outBuf.length > 0) {
            return {
              buffer: outBuf,
              contentType: String(resp.headers?.get?.('content-type') || format),
              transformedBy: 'cloudflare-images',
            };
          }
        }
      } catch {
        // Gracefully fall through (e.g., error 9422 free-tier limit exceeded or binding unavailable)
      }
    }

    // 2) Node.js / Cloud Run FFmpeg cropper (arbitrary crop + top-trim)
    if (nodeCropFn && bytes && bytes.length > 0) {
      try {
        const out = await nodeCropFn({ bytes, left: l, top: t, width: w, height: h, quality: normQuality });
        if (out?.buffer && out.buffer.length > 0) {
          return {
            buffer: out.buffer,
            contentType: out.contentType || 'image/jpeg',
            transformedBy: out.transformedBy || 'node-ffmpeg',
          };
        }
      } catch {}
    }

    // 3) Netlify Image CDN (top-aligned black-bar trimming via fit=cover&position=top)
    if (netlifyImageCdnEnabled && isTopTrimOnly && isAllowedNetlifyRemoteImage(imageUrl)) {
      try {
        const qs = new URLSearchParams({
          url: imageUrl,
          w: String(w),
          h: String(h),
          fit: 'cover',
          position: 'top',
          fm: 'jpg',
          q: String(normQuality),
        });
        const cdnUrl = `${siteOrigin.replace(/\/+$/, '')}/.netlify/images?${qs.toString()}`;
        const resp = await fetchFn(cdnUrl, {
          headers: { accept: 'image/jpeg,image/webp,*/*' },
          signal: AbortSignal.timeout(15_000),
        });
        const ct = String(resp.headers?.get?.('content-type') || '').toLowerCase();
        if (resp.ok && ct.startsWith('image/')) {
          const outBuf = Buffer.from(await resp.arrayBuffer());
          if (outBuf.length > 0) {
            return {
              buffer: outBuf,
              contentType: ct.split(';')[0].trim(),
              transformedBy: 'netlify-image-cdn',
            };
          }
        }
      } catch {}
    }

    return null;
  };
}
