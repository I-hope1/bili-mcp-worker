import { createMemoryStateStore } from './bili/bili-client.js';

const STATE_KEYS = [
  'bili-credentials.json',
  'bili-buvid.json',
  'bili-dev-id',
  'bili-cursors.json',
  'bili-quota.json',
  'bili-like-quota.json',
  'bili-pic-uploads.json',
  'bili-roam.json',
  'bili-qr-session.json',
];

/**
 * Load all Bilibili state keys from Cloudflare KV into a synchronous in-memory
 * store for the duration of a single Worker request, then flush dirty keys back.
 */
export async function createKvBackedStateStore(kv) {
  const initial = {};
  if (kv) {
    const values = await Promise.all(STATE_KEYS.map((k) => kv.get(k, 'text')));
    for (let i = 0; i < STATE_KEYS.length; i++) {
      if (values[i] !== null && values[i] !== undefined) {
        initial[STATE_KEYS[i]] = values[i];
      }
    }
  }

  const store = createMemoryStateStore(initial);
  const baseDelete = store.deleteKey;
  const deleted = new Set();

  store.deleteKey = (key) => {
    baseDelete(key);
    deleted.add(key);
  };

  const baseSetJson = store.setJson;
  store.setJson = (key, data) => {
    deleted.delete(key);
    baseSetJson(key, data);
  };

  const baseSetText = store.setText;
  store.setText = (key, text) => {
    deleted.delete(key);
    baseSetText(key, text);
  };

  async function flush() {
    if (!kv) return;
    const dirtyKeys = store.getDirtyKeys();
    if (dirtyKeys.length === 0) return;

    const ops = [];
    const current = new Map(store.entries());
    for (const key of dirtyKeys) {
      if (deleted.has(key) || !current.has(key)) {
        ops.push(kv.delete(key));
      } else {
        ops.push(kv.put(key, current.get(key)));
      }
    }
    await Promise.all(ops);
    store.clearDirty();
    deleted.clear();
  }

  return { store, flush };
}
