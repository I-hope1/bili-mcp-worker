export const ANNOTATION_FIELDS = Object.freeze([
  'readOnlyHint',
  'destructiveHint',
  'idempotentHint',
  'openWorldHint',
]);

export const TOOL_ANNOTATIONS_KV_KEY = 'mcp-tool-annotations.json';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export class AnnotationValidationError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'AnnotationValidationError';
    this.status = status;
  }
}

export function normalizeAnnotationPatch(rawPatch, { strict = false, toolName = '' } = {}) {
  if (!isPlainObject(rawPatch)) {
    if (strict) {
      throw new AnnotationValidationError(
        `工具 ${toolName || '(unknown)'} 的 annotations 必须是对象或 null`,
      );
    }
    return {};
  }
  const normalized = {};
  for (const [key, value] of Object.entries(rawPatch)) {
    if (!ANNOTATION_FIELDS.includes(key)) {
      if (strict) {
        throw new AnnotationValidationError(
          `不支持的 annotation 字段 "${key}"（仅允许: ${ANNOTATION_FIELDS.join(', ')}）`,
        );
      }
      continue;
    }
    if (typeof value !== 'boolean') {
      if (strict) {
        throw new AnnotationValidationError(
          `工具 ${toolName} 的 ${key} 必须是布尔值 (true/false)`,
        );
      }
      continue;
    }
    normalized[key] = value;
  }
  return normalized;
}

export function normalizeToolAnnotationOverrides(
  rawOverrides,
  validToolNames,
  { strict = false, preserveNull = false } = {},
) {
  if (!isPlainObject(rawOverrides)) {
    if (strict) {
      throw new AnnotationValidationError('overrides 必须是以工具名为键的对象');
    }
    return {};
  }
  const validSet = validToolNames instanceof Set ? validToolNames : new Set(validToolNames);
  const out = {};
  for (const [toolName, patch] of Object.entries(rawOverrides)) {
    if (!validSet.has(toolName)) {
      if (strict) {
        throw new AnnotationValidationError(`未知的 MCP 工具名: ${toolName}`);
      }
      continue;
    }
    if (patch === null) {
      if (preserveNull) out[toolName] = null;
      continue;
    }
    const normalized = normalizeAnnotationPatch(patch, { strict, toolName });
    if (Object.keys(normalized).length > 0) {
      out[toolName] = normalized;
    }
  }
  return out;
}

export function parseEnvToolAnnotationOverrides(rawEnvValue, validToolNames) {
  if (!rawEnvValue) return {};
  let parsed = null;
  if (typeof rawEnvValue === 'string') {
    const trimmed = rawEnvValue.trim();
    if (!trimmed) return {};
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return {};
    }
  } else if (isPlainObject(rawEnvValue)) {
    parsed = rawEnvValue;
  } else {
    return {};
  }
  if (!isPlainObject(parsed)) return {};
  const source = isPlainObject(parsed.overrides) ? parsed.overrides : parsed;
  return normalizeToolAnnotationOverrides(source, validToolNames, { strict: false });
}

export async function loadToolAnnotationRecord(kv, validToolNames) {
  if (!kv || typeof kv.get !== 'function') {
    return { overrides: {}, updatedAt: null };
  }
  let raw;
  try {
    raw = await kv.get(TOOL_ANNOTATIONS_KV_KEY, 'text');
  } catch {
    return { overrides: {}, updatedAt: null };
  }
  if (!raw) {
    return { overrides: {}, updatedAt: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { overrides: {}, updatedAt: null };
  }
  if (!isPlainObject(parsed)) {
    return { overrides: {}, updatedAt: null };
  }
  const source = isPlainObject(parsed.overrides) ? parsed.overrides : parsed;
  const overrides = normalizeToolAnnotationOverrides(source, validToolNames, { strict: false });
  const updatedAt = typeof parsed.updatedAt === 'string' && parsed.updatedAt ? parsed.updatedAt : null;
  return { overrides, updatedAt };
}

export function resolveToolAnnotations(defaultAnnotations, envOverride = null, kvOverride = null) {
  const merged = {};
  for (const field of ANNOTATION_FIELDS) {
    if (kvOverride && typeof kvOverride[field] === 'boolean') {
      merged[field] = kvOverride[field];
    } else if (envOverride && typeof envOverride[field] === 'boolean') {
      merged[field] = envOverride[field];
    } else if (defaultAnnotations && typeof defaultAnnotations[field] === 'boolean') {
      merged[field] = defaultAnnotations[field];
    }
  }
  return merged;
}

export function computeMinimalOverrides(catalog, candidateOverrides, envOverrides = {}) {
  const byName = new Map(catalog.map((t) => [t.name, t]));
  const minimal = {};
  for (const [toolName, patch] of Object.entries(candidateOverrides || {})) {
    const meta = byName.get(toolName);
    if (!meta || !isPlainObject(patch)) continue;
    const baseline = resolveToolAnnotations(meta.defaultAnnotations, envOverrides[toolName], null);
    const diff = {};
    for (const field of ANNOTATION_FIELDS) {
      if (typeof patch[field] === 'boolean' && patch[field] !== baseline[field]) {
        diff[field] = patch[field];
      }
    }
    if (Object.keys(diff).length > 0) {
      minimal[toolName] = diff;
    }
  }
  return minimal;
}

async function persistMinimalOverrides(kv, minimal) {
  if (Object.keys(minimal).length === 0) {
    if (typeof kv.delete === 'function') {
      await kv.delete(TOOL_ANNOTATIONS_KV_KEY);
    } else {
      await kv.put(
        TOOL_ANNOTATIONS_KV_KEY,
        JSON.stringify({ version: 1, updatedAt: null, overrides: {} }),
      );
    }
    return { overrides: {}, updatedAt: null };
  }
  const updatedAt = new Date().toISOString();
  await kv.put(
    TOOL_ANNOTATIONS_KV_KEY,
    JSON.stringify({ version: 1, updatedAt, overrides: minimal }, null, 2),
  );
  return { overrides: minimal, updatedAt };
}

export async function saveToolAnnotationOverrides(
  kv,
  catalog,
  incomingOverrides,
  { mode = 'replace', envOverrides = {} } = {},
) {
  if (!kv || typeof kv.put !== 'function') {
    throw new AnnotationValidationError('持久化存储 (BILI_KV) 未配置，无法保存 MCP annotations 配置', 503);
  }
  if (mode !== 'replace' && mode !== 'merge') {
    throw new AnnotationValidationError('mode 仅支持 replace 或 merge', 400);
  }

  const validToolNames = new Set(catalog.map((t) => t.name));
  const validated = normalizeToolAnnotationOverrides(incomingOverrides, validToolNames, {
    strict: true,
    preserveNull: mode === 'merge',
  });

  let combined;
  if (mode === 'merge') {
    const { overrides: existing } = await loadToolAnnotationRecord(kv, validToolNames);
    combined = {};
    for (const [k, v] of Object.entries(existing)) {
      combined[k] = { ...v };
    }
    for (const [toolName, patch] of Object.entries(validated)) {
      if (patch === null) {
        delete combined[toolName];
      } else {
        combined[toolName] = { ...(combined[toolName] || {}), ...patch };
      }
    }
  } else {
    combined = validated;
  }

  const minimal = computeMinimalOverrides(catalog, combined, envOverrides);
  return persistMinimalOverrides(kv, minimal);
}

export async function resetToolAnnotationOverrides(
  kv,
  catalog,
  { toolName = '', envOverrides = {} } = {},
) {
  if (!kv || typeof kv.put !== 'function') {
    throw new AnnotationValidationError('持久化存储 (BILI_KV) 未配置，无法重置 MCP annotations 配置', 503);
  }
  const validToolNames = new Set(catalog.map((t) => t.name));
  if (toolName) {
    if (!validToolNames.has(toolName)) {
      throw new AnnotationValidationError(`未知的 MCP 工具名: ${toolName}`, 400);
    }
    const { overrides: existing } = await loadToolAnnotationRecord(kv, validToolNames);
    delete existing[toolName];
    const minimal = computeMinimalOverrides(catalog, existing, envOverrides);
    return persistMinimalOverrides(kv, minimal);
  }
  return persistMinimalOverrides(kv, {});
}

export function buildToolAnnotationsView(
  catalog,
  { envOverrides = {}, kvOverrides = {}, updatedAt = null, storageAvailable = false } = {},
) {
  const tools = catalog.map((item) => {
    const envOverride = envOverrides[item.name] ? { ...envOverrides[item.name] } : null;
    const override = kvOverrides[item.name] ? { ...kvOverrides[item.name] } : null;
    const effectiveAnnotations = resolveToolAnnotations(item.defaultAnnotations, envOverride, override);
    return {
      name: item.name,
      category: item.category,
      description: item.description,
      defaultAnnotations: { ...item.defaultAnnotations },
      envOverride,
      override,
      effectiveAnnotations,
      isCustomized: Boolean(override && Object.keys(override).length > 0),
    };
  });

  return {
    ok: true,
    storageAvailable: Boolean(storageAvailable),
    updatedAt,
    fields: [...ANNOTATION_FIELDS],
    overrides: kvOverrides,
    tools,
  };
}
