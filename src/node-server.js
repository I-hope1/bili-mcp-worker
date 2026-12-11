/**
 * Node.js HTTP entrypoint for Google Cloud Run (and self-hosted Docker/VPS).
 * Reuses the exact same `worker.fetch(request, env)` handler as Cloudflare Workers,
 * backed by Google Cloud Firestore (or `STORAGE_MODE=memory` for local testing).
 */

import http from 'node:http';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import worker from './worker.js';
import { createFirestoreStores, createInMemoryStores } from './firestore-adapter.js';

function createNodeFfmpegCropper() {
  return async function cropWithFfmpeg({ bytes, left, top, width, height }) {
    return new Promise((resolve) => {
      const child = spawn(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          'pipe:0',
          '-vf',
          `crop=${width}:${height}:${left}:${top}`,
          '-frames:v',
          '1',
          '-f',
          'image2pipe',
          '-vcodec',
          'mjpeg',
          '-q:v',
          '3',
          'pipe:1',
        ],
        { stdio: ['pipe', 'pipe', 'ignore'] },
      );
      const chunks = [];
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        done(null);
      }, 15_000);
      child.stdout.on('data', (c) => chunks.push(c));
      child.on('error', () => done(null));
      child.on('close', (code) => {
        if (code === 0 && chunks.length > 0) {
          done({ buffer: Buffer.concat(chunks), contentType: 'image/jpeg', transformedBy: 'node-ffmpeg' });
        } else {
          done(null);
        }
      });
      child.stdin.on('error', () => {});
      child.stdin.end(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));
    });
  };
}

function buildExternalUrl(req) {
  const protoHeader = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = protoHeader || 'http';
  const hostHeader = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost').split(',')[0].trim();
  const path = req.url || '/';
  return `${proto}://${hostHeader}${path}`;
}

const MAX_REQUEST_BODY_BYTES = 8 * 1024 * 1024; // 8 MB (supports 5 MB base64 image payloads)

export function createNodeServer({ env = process.env, stores = null, maxBodyBytes = MAX_REQUEST_BODY_BYTES } = {}) {
  const storageMode = String(env.STORAGE_MODE || 'firestore').trim().toLowerCase();
  const resolvedStores = stores || (storageMode === 'memory' ? createInMemoryStores() : createFirestoreStores({ env }));

  const workerEnv = {
    ...env,
    BILI_KV: resolvedStores.kv,
    BILI_DB: resolvedStores.db,
    __NODE_IMAGE_CROP: createNodeFfmpegCropper(),
  };

  return http.createServer(async (req, res) => {
    try {
      const method = (req.method || 'GET').toUpperCase();
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else {
          headers.set(k, v);
        }
      }

      let body;
      if (method !== 'GET' && method !== 'HEAD') {
        const contentLen = Number(req.headers['content-length'] || '0');
        if (contentLen > maxBodyBytes) {
          res.statusCode = 413;
          res.setHeader('content-type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ error: `Payload Too Large (max ${maxBodyBytes} bytes)` }));
          req.resume();
          return;
        }
        const chunks = [];
        let total = 0;
        for await (const chunk of req) {
          total += chunk.length;
          if (total > maxBodyBytes) {
            res.statusCode = 413;
            res.setHeader('content-type', 'application/json; charset=utf-8');
            res.end(JSON.stringify({ error: `Payload Too Large (max ${maxBodyBytes} bytes)` }));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        }
        if (chunks.length > 0) body = Buffer.concat(chunks);
      }

      const webReq = new Request(buildExternalUrl(req), {
        method,
        headers,
        body,
      });

      const webRes = await worker.fetch(webReq, workerEnv);

      res.statusCode = webRes.status;
      for (const [k, v] of webRes.headers.entries()) {
        if (k.toLowerCase() === 'set-cookie') continue;
        res.setHeader(k, v);
      }
      if (typeof webRes.headers.getSetCookie === 'function') {
        const cookies = webRes.headers.getSetCookie();
        if (cookies.length > 0) res.setHeader('set-cookie', cookies);
      }

      if (method === 'HEAD' || !webRes.body) {
        res.end();
        return;
      }

      const nodeStream = Readable.fromWeb(webRes.body);
      nodeStream.on('error', () => {
        if (!res.headersSent) res.statusCode = 500;
        res.end();
      });
      nodeStream.pipe(res);
    } catch (err) {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: err?.message || String(err) }));
      } else {
        res.end();
      }
    }
  });
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const PORT = Number(process.env.PORT || 8080);
  const HOST = process.env.HOST || '0.0.0.0';
  const server = createNodeServer({ env: process.env });
  server.listen(PORT, HOST, () => {
    console.log(`bili-mcp-worker (Cloud Run / Node) listening on http://${HOST}:${PORT}`);
  });
}
