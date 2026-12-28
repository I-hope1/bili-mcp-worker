/**
 * Netlify Blobs adapter for Netlify Edge Functions.
 *
 * Exposes the exact same interfaces expected by `src/worker.js`:
 * - `kv`: Cloudflare KV-compatible `{ get(key, type), put(key, value, { expirationTtl }), delete(key) }`
 * - `db`: Memory-store-compatible `{ saveMemory, searchMemories, deleteMemory }`
 */

import { compareAndUpdate, localUpdate } from './atomic-state.js';
import { filterMemoryItems } from './memory-d1.js';

const MEMORY_LEDGER_KEY = 'memories_ledger_v1.json';
const MAX_STORED_MEMORIES = 1000;

function encodeBlobKey(key) {
  return encodeURIComponent(String(key || ''));
}

function nowIsoUtc() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

function updateBlob(store, key, change) {
  if (!store.getWithMetadata) {
    return localUpdate(store, () => store.get(key, { type: 'text' }), v => store.set(key, v), change);
  }
  return compareAndUpdate(
    async () => {
      const blob = await store.getWithMetadata(key, { type: 'text', consistency: 'strong' });
      if (blob && !blob.etag) throw new Error('存储未返回 ETag');
      return { value: blob?.data, version: blob?.etag };
    },
    async (value, etag) => {
      const result = await store.set(key, value, etag ? { onlyIfMatch: etag } : { onlyIfNew: true });
      return result.modified;
    },
    change,
  );
}

export function createNetlifyBlobsStores({ kvStore, memStore }) {
  if (!kvStore || !memStore) {
    throw new Error('Netlify Blobs store 实例缺失');
  }

  const kv = {
    async get(key) {
      const blobKey = encodeBlobKey(key);
      const raw = await kvStore.get(blobKey, { type: 'text' });
      if (raw === null || raw === undefined) return null;
      try {
        const rec = JSON.parse(raw);
        if (rec && typeof rec === 'object' && 'value' in rec) {
          const expMs = Number(rec.expiresAtMs || 0);
          if (expMs > 0 && Date.now() > expMs) {
            kvStore.delete(blobKey).catch(() => {});
            return null;
          }
          return typeof rec.value === 'string' ? rec.value : String(rec.value);
        }
      } catch {}
      return String(raw);
    },

    async put(key, value, opts = {}) {
      const blobKey = encodeBlobKey(key);
      const ttlSec = Number(opts?.expirationTtl || 0);
      const payload = {
        value: String(value),
        updatedAt: nowIsoUtc(),
        ...(ttlSec > 0 ? { expiresAtMs: Date.now() + Math.floor(ttlSec * 1000) } : {}),
      };
      await kvStore.set(blobKey, JSON.stringify(payload));
    },

    async update(key, change) {
      const raw = await updateBlob(kvStore, encodeBlobKey(key), current => {
        let prev = null;
        if (current != null) {
          try {
            const rec = JSON.parse(current);
            prev = rec && typeof rec === 'object' && 'value' in rec ? rec.value : current;
          } catch {
            prev = current;
          }
        }
        const value = change(prev);
        if (value !== undefined) return JSON.stringify({ value, updatedAt: nowIsoUtc() });
      });
      if (raw !== undefined) return JSON.parse(raw).value;
    },

    async delete(key) {
      await kvStore.delete(encodeBlobKey(key));
    },
  };

  function parseLedger(raw) {
    if (raw == null) return { nextId: 1, items: [] };
    const ledger = JSON.parse(raw);
    if (!Array.isArray(ledger?.items)) throw new Error('记忆账本格式异常，停止写入');
    const maxId = ledger.items.reduce((m, it) => Math.max(m, Number(it.id)), 0);
    ledger.nextId = Math.max(Number(ledger.nextId || 1), maxId + 1);
    return ledger;
  }

  const db = {
    async saveMemory({ content, category = 'general', tags = '' }) {
      const text = String(content || '').trim();
      if (!text) throw new Error('记忆内容不能为空');
      const cat = String(category || 'general').trim().slice(0, 64) || 'general';
      const tagStr = String(tags || '').trim().slice(0, 256);

      const created_at = nowIsoUtc();
      const saved = await updateBlob(memStore, MEMORY_LEDGER_KEY, raw => {
        const ledger = parseLedger(raw);
        ledger.items.unshift({ id: ledger.nextId++, content: text, category: cat, tags: tagStr, created_at });
        ledger.items = ledger.items.slice(0, MAX_STORED_MEMORIES);
        return JSON.stringify(ledger);
      });
      return JSON.parse(saved).items[0];
    },

    async searchMemories({ keyword = '', category = 'all', limit = 20 } = {}) {
      const ledger = parseLedger(await memStore.get(MEMORY_LEDGER_KEY, { type: 'text' }));
      return filterMemoryItems(ledger.items, { keyword, category, limit });
    },

    async deleteMemory(id) {
      const numId = Number(id);
      if (!Number.isInteger(numId) || numId <= 0) {
        throw new Error('无效的记忆 ID');
      }
      const saved = await updateBlob(memStore, MEMORY_LEDGER_KEY, raw => {
        const ledger = parseLedger(raw);
        const idx = ledger.items.findIndex(m => Number(m.id) === numId);
        if (idx < 0) return;
        ledger.items.splice(idx, 1);
        return JSON.stringify(ledger);
      });
      return { deleted: saved !== undefined, id: numId };
    },
  };

  return { kv, db };
}

// Image keys contain the 12-digit hex expiry followed by a random 96-bit ID.
export async function deleteExpiredImages(kvStore, now = Date.now()) {
  // The SDK can list URL-decoded keys even though the adapter encodes them on write.
  for await (const { blobs } of kvStore.list({ prefix: 'img', paginate: true })) {
    const expired = blobs.filter(({ key }) => {
      const match = /^img(?::|%3A)([a-f0-9]{12})[a-f0-9]{24}$/.exec(key);
      return match && Number.parseInt(match[1], 16) <= now;
    });
    for (let i = 0; i < expired.length; i += 10) {
      await Promise.all(expired.slice(i, i + 10).map(({ key }) => kvStore.delete(key)));
    }
  }
}
