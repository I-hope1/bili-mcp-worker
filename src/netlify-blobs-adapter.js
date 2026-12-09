/**
 * Netlify Blobs adapter for Netlify Edge Functions.
 *
 * Exposes the exact same interfaces expected by `src/worker.js`:
 * - `kv`: Cloudflare KV-compatible `{ get(key, type), put(key, value, { expirationTtl }), delete(key) }`
 * - `db`: Memory-store-compatible `{ saveMemory, searchMemories, deleteMemory }`
 */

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
      const safeLimit = Math.max(1, Math.min(Number(limit) || 20, 100));
      const kw = String(keyword || '').trim().toLowerCase();
      const cat = String(category || 'all').trim();
      const ledger = await readLedger();
      return ledger.items
        .filter((m) => (!cat || cat === 'all' || m.category === cat))
        .filter((m) => (!kw || String(m.content || '').toLowerCase().includes(kw) || String(m.tags || '').toLowerCase().includes(kw)))
        .slice(0, safeLimit);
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
