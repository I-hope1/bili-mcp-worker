/**
 * Zero-dependency Google Cloud Firestore REST v1 adapter for Cloud Run.
 *
 * Exposes the exact same interfaces expected by `src/worker.js`:
 * - `kv`: Cloudflare KV-compatible `{ get(key, type), put(key, value, { expirationTtl }), delete(key) }`
 * - `db`: Memory-store-compatible `{ saveMemory, searchMemories, deleteMemory }`
 *
 * Authentication uses Cloud Run's built-in Metadata Server ADC token
 * (or `GOOGLE_ACCESS_TOKEN` / `GOOGLE_CLOUD_PROJECT` overrides for local testing).
 */

import { compareAndUpdate } from './atomic-state.js';
import { filterMemoryItems } from './memory-d1.js';

const METADATA_BASE = 'http://metadata.google.internal/computeMetadata/v1';

function encodeDocId(key) {
  return encodeURIComponent(String(key || ''));
}

function nowIsoUtc() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

function createMetadataAuth({ env = process.env, fetchImpl = globalThis.fetch.bind(globalThis) } = {}) {
  let cachedProjectId = String(env.GOOGLE_CLOUD_PROJECT || env.GCP_PROJECT || env.GCLOUD_PROJECT || '').trim();
  let cachedToken = '';
  let tokenExpiresAt = 0;

  async function getProjectId() {
    if (cachedProjectId) return cachedProjectId;
    const res = await fetchImpl(`${METADATA_BASE}/project/project-id`, {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      throw new Error(`无法获取 GCP Project ID（HTTP ${res.status}），请设置 GOOGLE_CLOUD_PROJECT 环境变量`);
    }
    cachedProjectId = (await res.text()).trim();
    return cachedProjectId;
  }

  async function getAccessToken() {
    const manual = String(env.GOOGLE_ACCESS_TOKEN || '').trim();
    if (manual) return manual;

    if (cachedToken && Date.now() < tokenExpiresAt - 60_000) {
      return cachedToken;
    }

    const res = await fetchImpl(`${METADATA_BASE}/instance/service-accounts/default/token`, {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      throw new Error(`无法从 GCP Metadata Server 获取访问令牌（HTTP ${res.status}）`);
    }
    const data = await res.json();
    cachedToken = String(data.access_token || '');
    const expiresInSec = Number(data.expires_in || 300);
    tokenExpiresAt = Date.now() + expiresInSec * 1000;
    return cachedToken;
  }

  return { getProjectId, getAccessToken };
}

export function createFirestoreStores({
  env = process.env,
  fetchImpl = globalThis.fetch.bind(globalThis),
  auth = null,
} = {}) {
  const databaseId = String(env.FIRESTORE_DATABASE_ID || '(default)').trim() || '(default)';
  const prefix = String(env.FIRESTORE_COLLECTION_PREFIX || 'bili_mcp').trim().replace(/[^a-zA-Z0-9_-]/g, '') || 'bili_mcp';
  const kvCollection = `${prefix}_kv`;
  const memCollection = `${prefix}_memories`;
  const authProvider = auth || createMetadataAuth({ env, fetchImpl });

  async function baseDocumentsUrl() {
    const projectId = await authProvider.getProjectId();
    return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents`;
  }

  async function fsFetch(url, init = {}) {
    const token = await authProvider.getAccessToken();
    const headers = {
      authorization: `Bearer ${token}`,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers || {}),
    };
    return fetchImpl(url, {
      ...init,
      headers,
      signal: init.signal || AbortSignal.timeout(15_000),
    });
  }

  async function conditionalPatch(url, fields, version) {
    const query = version ? 'currentDocument.updateTime=' + encodeURIComponent(version) : 'currentDocument.exists=false';
    const res = await fsFetch(url + '?' + query, {
      method: 'PATCH',
      body: JSON.stringify({ fields }),
    });
    if (res.ok) return true;
    const msg = await res.text();
    if (res.status === 409 || res.status === 412 ||
        (res.status === 400 && msg.includes('FAILED_PRECONDITION'))) return false;
    throw new Error(`Firestore 条件写入失败: HTTP ${res.status} ${msg.slice(0, 180)}`);
  }

  const kv = {
    async update(key, change) {
      const url = `${await baseDocumentsUrl()}/${kvCollection}/${encodeDocId(key)}`;
      return compareAndUpdate(
        async () => {
          const res = await fsFetch(url, { method: 'GET' });
          if (res.status === 404) return { value: null };
          if (!res.ok) throw new Error(`Firestore 读取配额失败: HTTP ${res.status}`);
          const doc = await res.json();
          if (!doc.updateTime) throw new Error('Firestore 缺少版本号');
          return { value: doc.fields?.value?.stringValue ?? null, version: doc.updateTime };
        },
        (value, version) => conditionalPatch(url, {
          key: { stringValue: key },
          value: { stringValue: value },
          updatedAt: { stringValue: nowIsoUtc() },
        }, version),
        change,
      );
    },

    async get(key) {
      const base = await baseDocumentsUrl();
      const docUrl = `${base}/${kvCollection}/${encodeDocId(key)}`;
      const res = await fsFetch(docUrl, { method: 'GET' });
      if (res.status === 404) return null;
      if (!res.ok) {
        const msg = await res.text().catch(() => '');
        throw new Error(`Firestore KV get(${key}) 失败: HTTP ${res.status} ${msg.slice(0, 180)}`);
      }
      const doc = await res.json();
      const fields = doc?.fields || {};
      const expMs = fields.expiresAtMs?.integerValue ? Number(fields.expiresAtMs.integerValue) : 0;
      if (expMs > 0 && Date.now() > expMs) {
        fsFetch(docUrl, { method: 'DELETE' }).catch(() => {});
        return null;
      }
      return typeof fields.value?.stringValue === 'string' ? fields.value.stringValue : null;
    },

    async put(key, value, opts = {}) {
      const base = await baseDocumentsUrl();
      const docUrl = `${base}/${kvCollection}/${encodeDocId(key)}`;
      const fields = {
        key: { stringValue: String(key) },
        value: { stringValue: String(value) },
        updatedAt: { stringValue: nowIsoUtc() },
      };
      const ttlSec = Number(opts?.expirationTtl || 0);
      if (ttlSec > 0) {
        const expiresAtMs = Date.now() + Math.floor(ttlSec * 1000);
        fields.expiresAtMs = { integerValue: String(expiresAtMs) };
        if (key.startsWith('img:')) {
          fields.imageExpiresAt = { timestampValue: new Date(expiresAtMs).toISOString() };
        }
      }
      const res = await fsFetch(docUrl, {
        method: 'PATCH',
        body: JSON.stringify({ fields }),
      });
      if (!res.ok) {
        const msg = await res.text().catch(() => '');
        throw new Error(`Firestore KV put(${key}) 失败: HTTP ${res.status} ${msg.slice(0, 180)}`);
      }
    },

    async delete(key) {
      const base = await baseDocumentsUrl();
      const docUrl = `${base}/${kvCollection}/${encodeDocId(key)}`;
      const res = await fsFetch(docUrl, { method: 'DELETE' });
      if (res.status === 404) return;
      if (!res.ok) {
        const msg = await res.text().catch(() => '');
        throw new Error(`Firestore KV delete(${key}) 失败: HTTP ${res.status} ${msg.slice(0, 180)}`);
      }
    },
  };

  let lastMemId = 0;

  const db = {
    async saveMemory({ content, category = 'general', tags = '' }) {
      const text = String(content || '').trim();
      if (!text) throw new Error('记忆内容不能为空');
      const cat = String(category || 'general').trim().slice(0, 64) || 'general';
      const tagStr = String(tags || '').trim().slice(0, 256);

      const createdAt = nowIsoUtc();
      const base = await baseDocumentsUrl();
      for (let attempt = 0; attempt < 12; attempt++) {
        const id = lastMemId = Math.max(Date.now(), lastMemId + 1);
        const saved = await conditionalPatch(`${base}/${memCollection}/${id}`, {
          id: { integerValue: String(id) },
          content: { stringValue: text },
          category: { stringValue: cat },
          tags: { stringValue: tagStr },
          created_at: { stringValue: createdAt },
          updated_at: { stringValue: createdAt },
        });
        if (saved) return { id, content: text, category: cat, tags: tagStr, created_at: createdAt };
      }
      throw new Error('记忆 ID 冲突过多，请稍后重试');
    },

    async searchMemories({ keyword = '', category = 'all', limit = 20 } = {}) {
      const safeLimit = Math.max(1, Math.min(Number(limit) || 20, 100));
      const kw = String(keyword || '').trim().toLowerCase();
      const cat = String(category || 'all').trim();
      const needsFilter = Boolean(kw || (cat && cat !== 'all'));
      const scanLimit = needsFilter ? Math.min(500, Math.max(safeLimit * 10, 200)) : safeLimit;

      const base = await baseDocumentsUrl();
      const res = await fsFetch(`${base}:runQuery`, {
        method: 'POST',
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: memCollection }],
            orderBy: [{ field: { fieldPath: 'id' }, direction: 'DESCENDING' }],
            limit: scanLimit,
          },
        }),
      });
      if (!res.ok) {
        const msg = await res.text().catch(() => '');
        throw new Error(`Firestore searchMemories 失败: HTTP ${res.status} ${msg.slice(0, 180)}`);
      }
      const rows = await res.json();
      const items = [];
      for (const row of Array.isArray(rows) ? rows : []) {
        const f = row?.document?.fields;
        if (!f) continue;
        items.push({
          id: Number(f.id?.integerValue || 0),
          content: String(f.content?.stringValue || ''),
          category: String(f.category?.stringValue || 'general'),
          tags: String(f.tags?.stringValue || ''),
          created_at: String(f.created_at?.stringValue || ''),
        });
      }
      return filterMemoryItems(items, { keyword, category, limit: safeLimit });
    },

    async deleteMemory(id) {
      const numId = Number(id);
      if (!Number.isInteger(numId) || numId <= 0) {
        throw new Error('无效的记忆 ID');
      }
      const base = await baseDocumentsUrl();
      const docUrl = `${base}/${memCollection}/${numId}`;
      const check = await fsFetch(docUrl, { method: 'GET' });
      if (check.status === 404) {
        return { deleted: false, id: numId };
      }
      if (!check.ok) {
        const msg = await check.text().catch(() => '');
        throw new Error(`Firestore deleteMemory 检查失败: HTTP ${check.status} ${msg.slice(0, 180)}`);
      }
      const del = await fsFetch(docUrl, { method: 'DELETE' });
      if (!del.ok && del.status !== 404) {
        const msg = await del.text().catch(() => '');
        throw new Error(`Firestore deleteMemory 删除失败: HTTP ${del.status} ${msg.slice(0, 180)}`);
      }
      return { deleted: true, id: numId };
    },
  };

  return { kv, db };
}

/**
 * In-memory fallback stores for local development & automated tests (`STORAGE_MODE=memory`).
 */
export function createInMemoryStores() {
  const kvMap = new Map();
  const memories = [];
  let nextId = 1;

  const kv = {
    async get(key) {
      const rec = kvMap.get(String(key));
      if (!rec) return null;
      if (rec.expiresAtMs > 0 && Date.now() > rec.expiresAtMs) {
        kvMap.delete(String(key));
        return null;
      }
      return rec.value;
    },
    async put(key, value, opts = {}) {
      const ttlSec = Number(opts?.expirationTtl || 0);
      const rec = {
        value: String(value),
        expiresAtMs: ttlSec > 0 ? Date.now() + Math.floor(ttlSec * 1000) : 0,
      };
      kvMap.set(String(key), rec);
      if (ttlSec > 0 && key.startsWith('img:')) {
        setTimeout(() => {
          if (kvMap.get(key) === rec) kvMap.delete(key);
        }, ttlSec * 1000).unref();
      }
    },
    async delete(key) {
      kvMap.delete(String(key));
    },
  };

  const db = {
    async saveMemory({ content, category = 'general', tags = '' }) {
      const text = String(content || '').trim();
      if (!text) throw new Error('记忆内容不能为空');
      const cat = String(category || 'general').trim().slice(0, 64) || 'general';
      const tagStr = String(tags || '').trim().slice(0, 256);
      const item = { id: nextId++, content: text, category: cat, tags: tagStr, created_at: nowIsoUtc() };
      memories.unshift(item);
      return item;
    },
    async searchMemories({ keyword = '', category = 'all', limit = 20 } = {}) {
      return filterMemoryItems(memories, { keyword, category, limit });
    },
    async deleteMemory(id) {
      const numId = Number(id);
      if (!Number.isInteger(numId) || numId <= 0) throw new Error('无效的记忆 ID');
      const idx = memories.findIndex((m) => m.id === numId);
      if (idx < 0) return { deleted: false, id: numId };
      memories.splice(idx, 1);
      return { deleted: true, id: numId };
    },
  };

  return { kv, db };
}
