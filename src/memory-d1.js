function ensureDb(db) {
  if (!db) {
    throw new Error('持久化记忆库 (BILI_DB) 尚未绑定，请先配置存储后端。');
  }
}

export function tokenizeMemoryKeyword(keyword) {
  const raw = String(keyword || '').trim().toLowerCase();
  if (!raw) return [];
  const parts = raw
    .split(/[\s,，;；/、|]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set(parts)].slice(0, 8);
}

export function filterMemoryItems(items, { keyword = '', category = 'all', limit = 20 } = {}) {
  const safeLimit = Math.max(1, Math.min(Number(limit) || 20, 100));
  const cat = String(category || 'all').trim();
  const terms = tokenizeMemoryKeyword(keyword);

  const byCategory = (Array.isArray(items) ? items : []).filter(
    (m) => !cat || cat === 'all' || m.category === cat,
  );
  if (terms.length === 0) {
    return byCategory.slice(0, safeLimit);
  }

  const scored = byCategory
    .map((m) => {
      const hay = `${m.content || ''}\n${m.tags || ''}\n${m.category || ''}`.toLowerCase();
      let hits = 0;
      for (const t of terms) {
        if (hay.includes(t)) hits += 1;
      }
      return { item: m, hits };
    })
    .filter((x) => x.hits > 0);

  const exactAll = scored.filter((x) => x.hits === terms.length);
  const picked = exactAll.length > 0
    ? exactAll
    : scored.sort((a, b) => (b.hits - a.hits) || (Number(b.item.id || 0) - Number(a.item.id || 0)));

  return picked.slice(0, safeLimit).map((x) => x.item);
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
  const cat = String(category || 'all').trim();
  const terms = tokenizeMemoryKeyword(keyword);

  const runSql = async (mode, rowLimit) => {
    const clauses = [];
    const binds = [];
    if (cat && cat !== 'all') {
      clauses.push('category = ?');
      binds.push(cat);
    }
    if (terms.length > 0) {
      const termClauses = [];
      for (const t of terms) {
        termClauses.push('(content LIKE ? OR tags LIKE ?)');
        binds.push(`%${t}%`, `%${t}%`);
      }
      clauses.push(`(${termClauses.join(mode === 'OR' ? ' OR ' : ' AND ')})`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const sql = `SELECT id, content, category, tags, created_at FROM memories ${where} ORDER BY id DESC LIMIT ?`;
    binds.push(rowLimit);
    const { results } = await db.prepare(sql).bind(...binds).all();
    return results || [];
  };

  const andRows = await runSql('AND', safeLimit);
  if (andRows.length > 0 || terms.length <= 1) {
    return andRows;
  }
  const orRows = await runSql('OR', Math.max(safeLimit * 3, 60));
  return filterMemoryItems(orRows, { keyword, category, limit: safeLimit });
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
