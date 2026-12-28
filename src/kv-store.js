import { d1State, localUpdate } from './atomic-state.js';
import { createMemoryStateStore } from './bili/bili-client.js';

const STATE_KEYS = [
  'bili-credentials.json',
  'bili-buvid.json',
  'bili-dev-id',
  'bili-cursors.json',
  'bili-quota.json',
  'bili-video-like-quota.json',
  'bili-comment-like-quota.json',
  'bili-runtime-state.json',
  'bili-pic-uploads.json',
  'bili-roam.json',
  'bili-qr-session.json',
];

const ENCRYPTED_KEYS = new Set(['bili-credentials.json']);
const ENC_FORMAT = 'aes-256-gcm-v1';

function toBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function fromBase64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function deriveAesKey(secret) {
  const raw = String(secret || '').trim();
  if (!raw) return null;
  const material = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`bili-cred-enc-v1:${raw}`));
  return crypto.subtle.importKey('raw', material, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function encryptText(aesKey, plaintext) {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, new TextEncoder().encode(String(plaintext)));
  return JSON.stringify({
    __enc: ENC_FORMAT,
    iv: toBase64(iv),
    ct: toBase64(new Uint8Array(ct)),
  });
}

async function decryptIfEncrypted(aesKey, storedText) {
  if (typeof storedText !== 'string' || !storedText.trim().startsWith('{')) return storedText;
  let parsed;
  try {
    parsed = JSON.parse(storedText);
  } catch {
    return storedText;
  }
  if (!parsed || parsed.__enc !== ENC_FORMAT || !parsed.iv || !parsed.ct) {
    // Backward-compatible: plaintext JSON from earlier deployments passes through transparently
    return storedText;
  }
  if (!aesKey) {
    throw new Error('凭据已加密存储，但未提供解密密钥 (MCP_AUTH_TOKEN)');
  }
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64(parsed.iv) },
    aesKey,
    fromBase64(parsed.ct),
  );
  return new TextDecoder().decode(plainBuf);
}

function safeParseJson(text) {
  try {
    const obj = JSON.parse(text);
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}

function pickNewerBucket(r, l, field) {
  if (!r) return l;
  if (!l) return r;
  const rf = String(r[field] || '');
  const lf = String(l[field] || '');
  if (rf === lf) {
    return { ...l, count: Math.max(Number(r.count) || 0, Number(l.count) || 0) };
  }
  return rf > lf ? r : l;
}

function mergeQuotaValue(key, remoteText, localText) {
  const remote = safeParseJson(remoteText);
  const local = safeParseJson(localText);
  if (!remote || !local) return localText;

  if (key === 'bili-quota.json') {
    const merged = { ...local, lastCommentAt: Math.max(remote.lastCommentAt || 0, local.lastCommentAt || 0) };
    const rDate = String(remote.date || '');
    const lDate = String(local.date || '');
    if (rDate === lDate) {
      merged.comments = Math.max(Number(remote.comments) || 0, Number(local.comments) || 0);
    } else if (rDate > lDate) {
      merged.date = remote.date;
      merged.comments = Number(remote.comments) || 0;
    }
    const rHour = String(remote.hourKey || '');
    const lHour = String(local.hourKey || '');
    if (rHour === lHour) {
      merged.hourlyComments = Math.max(Number(remote.hourlyComments) || 0, Number(local.hourlyComments) || 0);
    } else if (rHour > lHour) {
      merged.hourKey = remote.hourKey;
      merged.hourlyComments = Number(remote.hourlyComments) || 0;
    }
    return JSON.stringify(merged, null, 2);
  }

  if (key === 'bili-video-like-quota.json' || key === 'bili-comment-like-quota.json') {
    const merged = {
      daily: pickNewerBucket(remote.daily, local.daily, 'date'),
      hourly: pickNewerBucket(remote.hourly, local.hourly, 'hourKey'),
    };
    return JSON.stringify(merged, null, 2);
  }

  if (key === 'bili-runtime-state.json') {
    const rBan = remote.banState || {};
    const lBan = local.banState || {};
    const pickRemoteBan = (Number(rBan.until) || 0) > (Number(lBan.until) || 0);
    const merged = {
      banState: pickRemoteBan ? rBan : lBan,
      lastLikeAt: Math.max(Number(remote.lastLikeAt) || 0, Number(local.lastLikeAt) || 0),
    };
    return JSON.stringify(merged, null, 2);
  }

  return localText;
}

const MERGE_ON_FLUSH_KEYS = new Set([
  'bili-quota.json',
  'bili-video-like-quota.json',
  'bili-comment-like-quota.json',
  'bili-runtime-state.json',
]);

/**
 * Load all Bilibili state keys from KV/Firestore/Blobs into a synchronous in-memory
 * store for the duration of a single request, decrypting secrets on load and
 * re-encrypting/merging dirty keys on flush.
 */
export async function createKvBackedStateStore(kv, { encryptionSecret = '', db = null } = {}) {
  const aesKey = await deriveAesKey(encryptionSecret);
  const initial = {};
  if (kv) {
    const values = await Promise.all(STATE_KEYS.map((k) => kv.get(k, 'text')));
    for (let i = 0; i < STATE_KEYS.length; i++) {
      const key = STATE_KEYS[i];
      if (values[i] !== null && values[i] !== undefined) {
        if (ENCRYPTED_KEYS.has(key)) {
          try {
            initial[key] = await decryptIfEncrypted(aesKey, values[i]);
          } catch {
            // If unreadable/corrupted, omit so user can cleanly re-login
          }
        } else {
          initial[key] = values[i];
        }
      }
    }
  }

  // Workers KV cannot compare versions. D1 becomes authoritative for each
  // migrated counter; the original KV entries only seed the first write.
  const d1 = db?.prepare ? d1State(db) : null;
  if (d1) Object.assign(initial, await d1.load());
  const store = createMemoryStateStore(initial);
  store.updateJson = async (key, change) => {
    const calculate = raw => JSON.stringify(change(raw == null ? {} : JSON.parse(raw)));
    let text;
    if (d1) text = await d1.update(key, initial[key], calculate);
    else if (kv?.update) text = await kv.update(key, calculate);
    else if (kv && !kv.list) {
      text = await localUpdate(kv, () => kv.get(key), v => kv.put(key, v), calculate);
    } else throw new Error('未配置可原子更新的存储，请检查 BILI_DB');
    if (text === undefined) return;
    store.acceptText(key, text);
    return JSON.parse(text);
  };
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
        ops.push(
          (async () => {
            let valueToWrite = current.get(key);
            if (MERGE_ON_FLUSH_KEYS.has(key)) {
              try {
                const latestRemote = await kv.get(key, 'text');
                if (latestRemote) {
                  valueToWrite = mergeQuotaValue(key, latestRemote, valueToWrite);
                }
              } catch {}
            }
            if (ENCRYPTED_KEYS.has(key) && aesKey) {
              valueToWrite = await encryptText(aesKey, valueToWrite);
            }
            await kv.put(key, valueToWrite);
          })(),
        );
      }
    }
    await Promise.all(ops);
    store.clearDirty();
    deleted.clear();
  }

  return { store, flush };
}
