/**
 * Netlify Blobs adapter for Netlify Edge Functions.
 *
 * Exposes the exact same interfaces expected by `src/worker.js`:
 * - `kv`: Cloudflare KV-compatible `{ get(key, type), put(key, value, { expirationTtl }), delete(key) }`
 * - `db`: Memory-store-compatible `{ saveMemory, searchMemories, deleteMemory }`
 */

import { filterMemoryItems } from './memory-d1.js';

const MEMORY_LEDGER_KEY = 'memories_ledger_v1.json';
const MAX_STORED_MEMORIES = 1000;

function encodeBlobKey(key) {
  return encodeURIComponent(String(key || ''));
}

function nowIsoUtc() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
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

    async delete(key) {
      await kvStore.delete(encodeBlobKey(key));
    },
  };

  async function readLedger() {
    const raw = await memStore.get(MEMORY_LEDGER_KEY, { type: 'text' });
    if (!raw) return { nextId: 1, items: [] };
    try {
      const parsed = JSON.parse(raw);
      const items = Array.isArray(parsed?.items) ? parsed.items : [];
      const maxId = items.reduce((m, it) => Math.max(m, Number(it?.id || 0)), 0);
      const nextId = Math.max(Number(parsed?.nextId || 1), maxId + 1);
      return { nextId, items };
    } catch {
      return { nextId: 1, items: [] };
    }
  }

  async function writeLedger(ledger) {
    const trimmed = {
      nextId: ledger.nextId,
      items: ledger.items.slice(0, MAX_STORED_MEMORIES),
    };
    await memStore.set(MEMORY_LEDGER_KEY, JSON.stringify(trimmed));
  }

  const db = {
    async saveMemory({ content, category = 'general', tags = '' }) {
      const text = String(content || '').trim();
      if (!text) throw new Error('记忆内容不能为空');
      const cat = String(category || 'general').trim().slice(0, 64) || 'general';
      const tagStr = String(tags || '').trim().slice(0, 256);

      const ledger = await readLedger();
      const item = {
        id: ledger.nextId++,
        content: text,
        category: cat,
        tags: tagStr,
        created_at: nowIsoUtc(),
      };
      ledger.items.unshift(item);
      await writeLedger(ledger);
      return item;
    },

    async searchMemories({ keyword = '', category = 'all', limit = 20 } = {}) {
      const ledger = await readLedger();
      return filterMemoryItems(ledger.items, { keyword, category, limit });
    },

    async deleteMemory(id) {
      const numId = Number(id);
      if (!Number.isInteger(numId) || numId <= 0) {
        throw new Error('无效的记忆 ID');
      }
      const ledger = await readLedger();
      const idx = ledger.items.findIndex((m) => Number(m.id) === numId);
      if (idx < 0) return { deleted: false, id: numId };
      ledger.items.splice(idx, 1);
      await writeLedger(ledger);
      return { deleted: true, id: numId };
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
