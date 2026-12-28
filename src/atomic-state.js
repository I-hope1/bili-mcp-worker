// Only the pure, synchronous calculation can be retried. Never retry a Bilibili POST.
export async function compareAndUpdate(read, write, change) {
  for (let attempt = 0; attempt < 12; attempt++) {
    const { value, version } = await read();
    const next = change(value);
    if (next === undefined) return;
    if (await write(next, version)) return next;
  }
  throw new Error('并发写入冲突过多，请稍后重试');
}

// In-memory stores and simple test doubles share one JS object. Hosted adapters
// use backend preconditions instead, including across isolates and cold starts.
const tails = new WeakMap();
export async function localUpdate(owner, read, write, change) {
  const prev = tails.get(owner) ?? Promise.resolve();
  const task = prev.then(async () => {
    const next = change(await read());
    if (next !== undefined) await write(next);
    return next;
  });
  const tail = task.catch(() => {});
  tails.set(owner, tail);
  try { return await task; }
  finally { if (tails.get(owner) === tail) tails.delete(owner); }
}

export function d1State(db) {
  let missingTable = false;
  return {
    async load() {
      try {
        const { results } = await db.prepare('SELECT name, value FROM bili_action_state').all();
        return Object.fromEntries(results.map(r => [r.name, r.value]));
      } catch (err) {
        // Keep unrelated reads available during a rollout, but never write via KV.
        if (!/no such table: (?:main\.)?bili_action_state/i.test(err.message)) throw err;
        missingTable = true;
        return {};
      }
    },
    update(key, legacy, change) {
      if (missingTable) throw new Error('请先应用 D1 迁移 0002_action_state.sql');
      return compareAndUpdate(
        async () => {
          const row = await db.prepare('SELECT value, revision FROM bili_action_state WHERE name = ?').bind(key).first();
          return { value: row?.value ?? legacy, version: row?.revision };
        },
        async (value, revision) => {
          const query = revision === undefined
            ? db.prepare('INSERT OR IGNORE INTO bili_action_state(name, value) VALUES (?, ?)').bind(key, value)
            : db.prepare('UPDATE bili_action_state SET value = ?, revision = revision + 1 WHERE name = ? AND revision = ?')
              .bind(value, key, revision);
          const res = await query.run();
          return res.meta.changes === 1;
        },
        change,
      );
    },
  };
}
