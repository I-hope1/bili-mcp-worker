/**
 * Node.js HTTP entrypoint for Google Cloud Run (and self-hosted Docker/VPS).
 * Reuses the exact same `worker.fetch(request, env)` handler as Cloudflare Workers,
 * backed by Google Cloud Firestore (or `STORAGE_MODE=memory` for local testing).
 */

import http from 'node:http';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import worker from './worker.js';
import { createFirestoreStores, createInMemoryStores } from './firestore-adapter.js';

function buildExternalUrl(req) {
  const protoHeader = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = protoHeader || 'http';
  const hostHeader = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost').split(',')[0].trim();
  const path = req.url || '/';
  return `${proto}://${hostHeader}${path}`;
}

export function createNodeServer({ env = process.env, stores = null } = {}) {
  const storageMode = String(env.STORAGE_MODE || 'firestore').trim().toLowerCase();
  const resolvedStores = stores || (storageMode === 'memory' ? createInMemoryStores() : createFirestoreStores({ env }));

  const workerEnv = {
    ...env,
    BILI_KV: resolvedStores.kv,
    BILI_DB: resolvedStores.db,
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
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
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
