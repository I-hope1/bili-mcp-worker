function ensureDb(db) {
  if (!db) {
    throw new Error('D1 数据库 (BILI_DB) 尚未绑定，请先在 wrangler.toml 配置并执行 migrations。');
  }
}

export async function saveMemory(db, { content, category = 'general', tags = '' }) {
  ensureDb(db);
  if (typeof db.saveMemory === 'function') {
    return db.saveMemory({ content, category, tags });
  }
  const text = String(content || '').trim();
  if (!text) throw new Error('记忆内容不能为空');
  const cat = String(category || 'general').trim().slice(0, 64) || 'general';
  const tagStr = String(tags || '').trim().slice(0, 256);

  const res = await db
    .prepare('INSERT INTO memories (content, category, tags) VALUES (?, ?, ?) RETURNING id, content, category, tags, created_at')
    .bind(text, cat, tagStr)
    .first();

  return res;
}

export async function searchMemories(db, { keyword = '', category = 'all', limit = 20 }) {
  ensureDb(db);
  if (typeof db.searchMemories === 'function') {
    return db.searchMemories({ keyword, category, limit });
  }
  const safeLimit = Math.max(1, Math.min(Number(limit) || 20, 100));
  const kw = String(keyword || '').trim();
  const cat = String(category || 'all').trim();

  const clauses = [];
  const binds = [];

  if (cat && cat !== 'all') {
    clauses.push('category = ?');
    binds.push(cat);
  }
  if (kw) {
    clauses.push('(content LIKE ? OR tags LIKE ?)');
    binds.push(`%${kw}%`, `%${kw}%`);
  }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const sql = `SELECT id, content, category, tags, created_at FROM memories ${where} ORDER BY id DESC LIMIT ?`;
  binds.push(safeLimit);

  const { results } = await db.prepare(sql).bind(...binds).all();
  return results || [];
}

export async function deleteMemory(db, id) {
  ensureDb(db);
  if (typeof db.deleteMemory === 'function') {
    return db.deleteMemory(id);
  }
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) {
    throw new Error('无效的记忆 ID');
  }
  const res = await db.prepare('DELETE FROM memories WHERE id = ?').bind(numId).run();
  return { deleted: (res?.meta?.changes || 0) > 0, id: numId };
}
