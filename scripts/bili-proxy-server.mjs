/**
 * 极简 B 站 HTTP 转发服务（可运行在 Cloud Run / 任意 VPS / 家宽电脑上）
 * 额外提供 POST /transcode-audio（使用 ffmpeg 将 B 站 DASH 音频流式压缩为 24k 单声道 .m4a）
 *
 * 用法：
 *   PROXY_TOKEN=your-secret PORT=8787 node scripts/bili-proxy-server.mjs
 *   若本机已有 HTTP/HTTPS 代理，可配合 Node 24+ 原生代理变量：
 *   NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://127.0.0.1:7890 PROXY_TOKEN=your-secret node scripts/bili-proxy-server.mjs
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const PROXY_TOKEN = String(process.env.PROXY_TOKEN || '').trim();
const REQUIRE_TOKEN = String(process.env.REQUIRE_TOKEN || '').trim() === '1';
const ALLOWED_HOSTS = /(?:(?:^|\.)(?:bilibili\.com|bilivideo\.com|bilivideo\.cn|hdslb\.com|b23\.tv)|^upos-[a-z0-9-]+\.akamaized\.net)$/i;
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const ALLOWED_BITRATES = new Set(['16k', '24k', '32k', '48k', '64k']);
const COMPRESSIBLE_CT_RE = /^(?:text\/|application\/(?:json|javascript|xml|x-javascript|xhtml\+xml))/i;
const MIN_COMPRESS_BYTES = 512;

function timingSafeMatch(a, b) {
  const s1 = String(a || '');
  const s2 = String(b || '');
  if (!s1 || !s2) return false;
  const b1 = Buffer.from(s1);
  const b2 = Buffer.from(s2);
  if (b1.length !== b2.length) return false;
  return crypto.timingSafeEqual(b1, b2);
}

function isAllowedTarget(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    return u.protocol === 'https:' && ALLOWED_HOSTS.test(u.hostname) ? u : null;
  } catch {
    return null;
  }
}

async function readBodyBuffer(req, maxBytes = 10 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  return chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0);
}

async function handleTranscodeAudio(req, res) {
  let payload;
  try {
    const raw = await readBodyBuffer(req, 256 * 1024);
    payload = JSON.parse(raw.toString('utf8') || '{}');
  } catch {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    return;
  }

  const rawUrls = Array.isArray(payload.urls) ? payload.urls : (payload.url ? [payload.url] : []);
  const validUrls = rawUrls.map(isAllowedTarget).filter(Boolean);
  if (validUrls.length === 0) {
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'No allowed Bilibili audio URL provided' }));
    return;
  }

  const bitrate = ALLOWED_BITRATES.has(String(payload.bitrate || '').trim())
    ? String(payload.bitrate).trim()
    : '24k';
  const referer = String(payload.referer || 'https://www.bilibili.com/').startsWith('https://www.bilibili.com/')
    ? String(payload.referer)
    : 'https://www.bilibili.com/';

  let upstream = null;
  let lastStatus = 502;
  for (const u of validUrls) {
    try {
      const r = await fetch(u.href, {
        headers: {
          'user-agent': DEFAULT_UA,
          referer,
          range: 'bytes=0-125829119', // up to ~120MB input audio
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(45_000),
      });
      if ((r.ok || r.status === 206) && r.body) {
        upstream = r;
        break;
      }
      lastStatus = r.status;
      try { await r.body?.cancel(); } catch {}
    } catch {
      lastStatus = 502;
    }
  }

  if (!upstream) {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: `Failed to fetch upstream audio (HTTP ${lastStatus})` }));
    return;
  }

  const ff = spawn(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel', 'error',
      '-i', 'pipe:0',
      '-vn',
      '-ac', '1',
      '-ar', '22050',
      '-c:a', 'aac',
      '-b:a', bitrate,
      '-movflags', 'frag_keyframe+empty_moov',
      '-f', 'mp4',
      'pipe:1',
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );

  let stderrBuf = '';
  let headersSent = false;
  let settled = false;

  const cleanup = () => {
    try { ff.kill('SIGKILL'); } catch {}
    try { upstream.body?.cancel(); } catch {}
  };

  res.on('close', () => {
    if (!res.writableEnded) cleanup();
  });

  ff.stderr.on('data', (d) => {
    if (stderrBuf.length < 1024) stderrBuf += d.toString('utf8');
  });

  ff.stdin.on('error', () => {
    // Ignore benign EPIPE if ffmpeg exits before input drains
  });

  const inputStream = Readable.fromWeb(upstream.body);
  inputStream.on('error', () => {
    try { ff.stdin.end(); } catch {}
  });
  inputStream.pipe(ff.stdin);

  ff.on('error', (err) => {
    if (settled) return;
    settled = true;
    cleanup();
    if (!headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `ffmpeg spawn error: ${err.message}` }));
    } else {
      res.end();
    }
  });

  ff.stdout.once('data', (firstChunk) => {
    if (settled) return;
    headersSent = true;
    res.writeHead(200, {
      'content-type': 'audio/mp4',
      'x-audio-transcoded': `ffmpeg-aac-${bitrate}`,
      'cache-control': 'private, max-age=300',
    });
    res.write(firstChunk);
    ff.stdout.pipe(res);
  });

  ff.on('close', (code) => {
    if (settled) return;
    settled = true;
    if (!headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `ffmpeg failed (code=${code}): ${stderrBuf.trim().slice(0, 200)}` }));
    } else if (!res.writableEnded) {
      res.end();
    }
  });
}

const server = http.createServer(async (req, res) => {
  const reqPath = (req.url || '/').split('?')[0];

  if ((reqPath === '/healthz' || reqPath === '/health') && (req.method === 'GET' || req.method === 'HEAD')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ ok: true }));
    return;
  }

  if ((REQUIRE_TOKEN || PROXY_TOKEN) && !timingSafeMatch(req.headers['x-proxy-token'], PROXY_TOKEN)) {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return;
  }

  if (reqPath === '/transcode-audio' && req.method === 'POST') {
    await handleTranscodeAudio(req, res);
    return;
  }

  const targetRaw = String(req.headers['x-target-url'] || '').trim();
  const targetUrl = isAllowedTarget(targetRaw);
  if (!targetRaw) {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Missing or invalid x-target-url' }));
    return;
  }
  if (!targetUrl) {
    let badHost = targetRaw;
    try { badHost = new URL(targetRaw).hostname; } catch {}
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: `Host not allowed: ${badHost}` }));
    return;
  }

  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;

  const forwardHeaders = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (!v) continue;
    const lk = k.toLowerCase();
    if (['host', 'connection', 'content-length', 'x-target-url', 'x-proxy-token', 'cf-connecting-ip', 'cf-ipcountry', 'cf-ray', 'cf-visitor', 'x-forwarded-for', 'x-forwarded-proto', 'x-real-ip'].includes(lk)) {
      continue;
    }
    forwardHeaders.set(k, Array.isArray(v) ? v.join(', ') : v);
  }

  try {
    const upstream = await fetch(targetUrl.href, {
      method: req.method,
      headers: forwardHeaders,
      body: ['GET', 'HEAD'].includes(req.method || 'GET') ? undefined : body,
      redirect: 'manual',
    });

    const respHeaders = {};
    for (const [k, v] of upstream.headers.entries()) {
      const lk = k.toLowerCase();
      if (['content-encoding', 'content-length', 'transfer-encoding', 'set-cookie'].includes(lk)) continue;
      respHeaders[k] = v;
    }
    const setCookies = typeof upstream.headers.getSetCookie === 'function' ? upstream.headers.getSetCookie() : [];
    if (setCookies.length > 0) {
      respHeaders['x-bili-set-cookie'] = JSON.stringify(setCookies);
    }

    let outBuf = Buffer.from(await upstream.arrayBuffer());
    const ct = String(respHeaders['content-type'] || '');
    const ae = String(req.headers['accept-encoding'] || '').toLowerCase();
    if (req.method !== 'HEAD' && outBuf.length >= MIN_COMPRESS_BYTES && COMPRESSIBLE_CT_RE.test(ct)) {
      if (/\bbr\b/.test(ae)) {
        const compressed = zlib.brotliCompressSync(outBuf, {
          params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
        });
        if (compressed.length < outBuf.length) {
          outBuf = compressed;
          respHeaders['content-encoding'] = 'br';
          respHeaders['vary'] = respHeaders['vary'] ? `${respHeaders['vary']}, Accept-Encoding` : 'Accept-Encoding';
        }
      } else if (/\bgzip\b/.test(ae)) {
        const compressed = zlib.gzipSync(outBuf);
        if (compressed.length < outBuf.length) {
          outBuf = compressed;
          respHeaders['content-encoding'] = 'gzip';
          respHeaders['vary'] = respHeaders['vary'] ? `${respHeaders['vary']}, Accept-Encoding` : 'Accept-Encoding';
        }
      }
    }
    respHeaders['content-length'] = String(outBuf.length);
    res.writeHead(upstream.status, respHeaders);
    res.end(req.method === 'HEAD' ? undefined : outBuf);
  } catch (err) {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: err?.message || String(err) }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Bilibili proxy listening on http://${HOST}:${PORT}`);
});
