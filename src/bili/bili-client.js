/**
 * AGY哈基米控制台 —— 原生 Bilibili 连接与交互客户端 (src/bili-client.js)
 *
 * 核心设计原则：
 * 1. 零外部新增依赖，纯 Node.js 原生 crypto / fs / zlib 实现二维码扫码登录、Cookie 导入、WBI 签名与风控熔断保护；
 * 2. 凭据严格隔离保存在 DATA_DIR/state/bili-credentials.json（0o600 权限），任何状态接口绝不回显 SESSDATA / bili_jct 明文；
 * 3. 内置 300ms 串行请求节流与 HTTP 412 / -412 指数退避熔断，保护用户账号安全；
 * 4. 私信发送强制校验白名单 UID（主人 UID + allowMids），公开评论默认关闭且受每日配额硬限制。
 */

import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import { renderQrDataUrl } from './bili-qr.js';

export function createMemoryStateStore(initial = {}) {
  const map = new Map(Object.entries(initial));
  const dirty = new Set();
  return {
    getJson(key, fallback = null) {
      if (!map.has(key)) return fallback;
      const v = map.get(key);
      if (v === undefined || v === null) return fallback;
      try {
        return typeof v === 'string' ? JSON.parse(v) : structuredClone(v);
      } catch {
        return fallback;
      }
    },
    setJson(key, data) {
      map.set(key, JSON.stringify(data, null, 2));
      dirty.add(key);
    },
    getText(key, fallback = '') {
      if (!map.has(key)) return fallback;
      const v = map.get(key);
      return typeof v === 'string' ? v : fallback;
    },
    // Already persisted by a conditional write. A later flush must never replay it.
    acceptText(key, text) {
      map.set(key, text);
      dirty.delete(key);
    },
    updateJson(key, change) {
      const next = change(this.getJson(key, {}));
      if (next !== undefined) this.setJson(key, next);
      return next;
    },
    setText(key, text) {
      map.set(key, String(text));
      dirty.add(key);
    },
    deleteKey(key) {
      map.delete(key);
      dirty.add(key);
    },
    entries() {
      return map.entries();
    },
    getDirtyKeys() {
      return [...dirty];
    },
    clearDirty() {
      dirty.clear();
    },
  };
}

export class BiliAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BiliAuthError';
  }
}

const PASSPORT_ORIGIN = 'https://passport.bilibili.com';
const API_ORIGIN = 'https://api.bilibili.com';
const VC_ORIGIN = 'https://api.vc.bilibili.com';
const QR_TTL_MS = 180_000;
const QR_POLL_INTERVAL_MS = 2_000;
const NAV_TTL_MS = 10 * 60 * 1000;
const META_CACHE_TTL_MS = 30 * 60 * 1000;
const THROTTLE_GAP_MS = 300;
const BAN_CODES = new Set([-412, -352, -799, -509, -10403]);

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const WBI_MIXIN_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

const BV_RE = /\b(BV[0-9A-Za-z]{10})\b/;
const AV_RE = /\bav(\d{1,15})\b/i;
const SAFE_MID_RE = /^[1-9]\d{0,19}$/;

export const DEFAULT_BILI_CONFIG = Object.freeze({
  enabled: false,
  ownerMid: '',
  ownerName: '主人',
  allowMids: [],
  listenDm: true,
  listenMentions: false,
  pollIntervalSec: 25,
  allowSendDm: true,
  allowPublicComment: false,
  dailyCommentLimit: 10,
  roamEnabled: false,
  roamWindow: '20:00-23:30',
  roamDailyMax: 1,
  roamKeywords: ['哈基米', '猫咪', '鬼畜'],
  roamBlacklist: ['带货', '擦边', '标题党', '纯搬运'],
  roamShareTarget: '',
});

function parseTagList(raw, fallback = []) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((x) => String(x ?? '').trim()).filter(Boolean))].slice(0, 20);
  }
  if (typeof raw === 'string') {
    const arr = raw.split(/[,，;；\r\n]+/).map((x) => x.trim()).filter(Boolean);
    return [...new Set(arr)].slice(0, 20);
  }
  return [...fallback];
}

export function isTimeInWindow(windowStr, dateObj = new Date()) {
  const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(String(windowStr || '').trim());
  if (!m) return false;
  const sh = Number(m[1]);
  const sm = Number(m[2]);
  const eh = Number(m[3]);
  const em = Number(m[4]);
  if (sh > 23 || sm > 59 || eh > 24 || (eh === 24 && em > 0) || em > 59) return false;
  const startMin = sh * 60 + sm;
  const endMin = eh * 60 + em;
  const bj = new Date(dateObj.getTime() + 8 * 3600_000);
  const curMin = bj.getUTCHours() * 60 + bj.getUTCMinutes();
  if (startMin <= endMin) {
    return curMin >= startMin && curMin <= endMin;
  }
  // 支持跨零点窗口（如 07:00-01:00、23:00-01:30）
  return curMin >= startMin || curMin <= endMin;
}

export function normalizeBiliConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const ownerMid = String(src.ownerMid ?? '').trim();
  const cleanAllow = Array.isArray(src.allowMids)
    ? [...new Set(src.allowMids.map((x) => String(x ?? '').trim()).filter((x) => SAFE_MID_RE.test(x)))]
    : String(src.allowMids ?? '')
        .split(/[\s,，;；]+/)
        .map((x) => x.trim())
        .filter((x) => SAFE_MID_RE.test(x));
  const pollSecRaw = Number(src.pollIntervalSec);
  const pollIntervalSec = Number.isFinite(pollSecRaw)
    ? Math.min(600, Math.max(10, Math.round(pollSecRaw)))
    : DEFAULT_BILI_CONFIG.pollIntervalSec;
  const dailyRaw = Number(src.dailyCommentLimit);
  const dailyCommentLimit = Number.isFinite(dailyRaw)
    ? Math.min(50, Math.max(0, Math.round(dailyRaw)))
    : DEFAULT_BILI_CONFIG.dailyCommentLimit;
  const roamMaxRaw = Number(src.roamDailyMax);
  const roamDailyMax = Number.isFinite(roamMaxRaw)
    ? Math.min(5, Math.max(0, Math.round(roamMaxRaw)))
    : DEFAULT_BILI_CONFIG.roamDailyMax;
  const roamWinRaw = String(src.roamWindow ?? DEFAULT_BILI_CONFIG.roamWindow).trim();
  const roamWindow = /^\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2}$/.test(roamWinRaw)
    ? roamWinRaw.replace(/\s+/g, '')
    : DEFAULT_BILI_CONFIG.roamWindow;

  return {
    enabled: Boolean(src.enabled),
    ownerMid: SAFE_MID_RE.test(ownerMid) ? ownerMid : '',
    ownerName: String(src.ownerName ?? '主人').trim().slice(0, 32) || '主人',
    allowMids: cleanAllow,
    listenDm: src.listenDm !== undefined ? Boolean(src.listenDm) : true,
    listenMentions: Boolean(src.listenMentions),
    pollIntervalSec,
    allowSendDm: src.allowSendDm !== undefined ? Boolean(src.allowSendDm) : true,
    allowPublicComment: Boolean(src.allowPublicComment),
    dailyCommentLimit,
    roamEnabled: Boolean(src.roamEnabled),
    roamWindow,
    roamDailyMax,
    roamKeywords: src.roamKeywords !== undefined
      ? parseTagList(src.roamKeywords, DEFAULT_BILI_CONFIG.roamKeywords)
      : [...DEFAULT_BILI_CONFIG.roamKeywords],
    roamBlacklist: src.roamBlacklist !== undefined
      ? parseTagList(src.roamBlacklist, DEFAULT_BILI_CONFIG.roamBlacklist)
      : [...DEFAULT_BILI_CONFIG.roamBlacklist],
    roamShareTarget: String(src.roamShareTarget ?? '').trim().slice(0, 64),
  };
}

function unescapeJsonStringBody(body) {
  try {
    return JSON.parse(`"${body}"`);
  } catch {
    return String(body || '').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
}

function parseShellQuotedValue(text, startIdx) {
  let i = startIdx;
  while (i < text.length && /\s/.test(text[i])) i += 1;
  if (i >= text.length) return '';

  // ANSI-C quoting: $'...'
  if (text[i] === '$' && text[i + 1] === "'") {
    i += 2;
    let out = '';
    while (i < text.length) {
      if (text[i] === '\\' && i + 1 < text.length) {
        const nxt = text[i + 1];
        if (nxt === "'" || nxt === '\\' || nxt === '"') out += nxt;
        else out += text[i] + nxt;
        i += 2;
        continue;
      }
      if (text[i] === "'") break;
      out += text[i++];
    }
    return out;
  }

  // POSIX single-quoted string with optional '\'' segments
  if (text[i] === "'") {
    let out = '';
    while (i < text.length && text[i] === "'") {
      i += 1;
      while (i < text.length && text[i] !== "'") {
        out += text[i++];
      }
      if (text[i] === "'") i += 1;
      if (text.slice(i, i + 2) === "\\'") {
        out += "'";
        i += 2;
      } else {
        break;
      }
    }
    return out;
  }

  // Double-quoted string (supports \" and cmd ^" escapes)
  if (text[i] === '"') {
    i += 1;
    let out = '';
    while (i < text.length) {
      if ((text[i] === '\\' || text[i] === '^') && i + 1 < text.length) {
        const nxt = text[i + 1];
        if (nxt === '"' || nxt === '\\' || nxt === '^') {
          out += nxt;
          i += 2;
          continue;
        }
      }
      if (text[i] === '"') break;
      out += text[i++];
    }
    return out;
  }

  return '';
}

function extractFromRequestSnippet(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return { cookie: '', gaiaBin: '', isBrowserFetchWithoutCookie: false };

  let cookie = '';
  let gaiaBin = '';

  // 1) Chrome / Edge DevTools "Copy as fetch (Node.js)" or JSON header object
  if (/\bfetch\s*\(/.test(text) || /"x-bili-metadata-gaia-bin"\s*:/i.test(text) || /"cookie"\s*:/i.test(text)) {
    const cookieMatch = text.match(/"cookie"\s*:\s*"((?:\\.|[^"\\])*)"/i);
    if (cookieMatch) cookie = unescapeJsonStringBody(cookieMatch[1]).trim();
    const gaiaMatch = text.match(/"x-bili-metadata-gaia-bin"\s*:\s*"((?:\\.|[^"\\])*)"/i);
    if (gaiaMatch) gaiaBin = unescapeJsonStringBody(gaiaMatch[1]).trim();
    const isBrowserFetchWithoutCookie = !cookie && /\bfetch\s*\(/.test(text) && /"credentials"\s*:\s*"include"/i.test(text);
    return { cookie, gaiaBin, isBrowserFetchWithoutCookie };
  }

  // 2) Chrome / Edge / Firefox DevTools "Copy as cURL (bash / cmd)"
  if (/^\s*curl\b/i.test(text) || /(?:^|\s)(?:-H|--header|-b|--cookie)\s+['"$]/i.test(text)) {
    const flagRe = /(?:^|\s)(-b|--cookie|-H|--header)\s+/gi;
    let m;
    while ((m = flagRe.exec(text)) !== null) {
      const flag = m[1].toLowerCase();
      const val = parseShellQuotedValue(text, m.index + m[0].length);
      if (!val) continue;
      if (flag === '-b' || flag === '--cookie') {
        if (!cookie) cookie = val.trim();
      } else {
        const cookieHdr = val.match(/^cookie\s*:\s*([\s\S]+)$/i);
        if (cookieHdr && !cookie) cookie = cookieHdr[1].trim();
        const gaiaHdr = val.match(/^x-bili-metadata-gaia-bin\s*:\s*([\s\S]+)$/i);
        if (gaiaHdr && !gaiaBin) gaiaBin = gaiaHdr[1].trim();
      }
    }
    return { cookie, gaiaBin, isBrowserFetchWithoutCookie: false };
  }

  return { cookie: '', gaiaBin: '', isBrowserFetchWithoutCookie: false };
}

/**
 * 解析手动粘贴的 Cookie（支持整串 Cookie、Chrome Copy as fetch (Node.js) / Copy as cURL 或分字段传入），防 CRLF/分号注入
 */
export function parseBiliCookieInput(input = {}) {
  const rawObj = typeof input === 'string' ? { rawCookie: input } : (input || {});
  const rawText = String(rawObj.rawCookie || rawObj.cookie || '').trim();
  const snippet = extractFromRequestSnippet(rawText);
  if (snippet.isBrowserFetchWithoutCookie && !rawObj.sessdata && !rawObj.SESSDATA) {
    throw new BiliAuthError('检测到浏览器 Copy as fetch 片段不含 Cookie（credentials: include）；请在 F12 中右键改选「Copy as fetch (Node.js)」或「Copy as cURL」，或直接粘贴请求头里的 Cookie。');
  }
  const fullCookie = snippet.cookie || rawText;

  const pickField = (explicitVal, cookieKey) => {
    const base = String(explicitVal || fullCookie || '').trim();
    if (!base) return '';
    const match = base.match(new RegExp(`(?:^|;)\\s*${cookieKey}\\s*=\\s*([^;]+)`, 'i'));
    const extracted = match
      ? match[1]
      : (explicitVal ? base.replace(new RegExp(`^${cookieKey}\\s*=`, 'i'), '') : '');
    return extracted.replace(/^["'\s]+|["';\s]+$/g, '').trim();
  };

  const sessdata = pickField(rawObj.sessdata ?? rawObj.SESSDATA, 'SESSDATA');
  const bili_jct = pickField(rawObj.bili_jct ?? rawObj.csrf, 'bili_jct');
  const buvid3 = pickField(rawObj.buvid3, 'buvid3');
  const dedeUserId = pickField(rawObj.dedeUserId ?? rawObj.DedeUserID, 'DedeUserID');
  const dedeUserIdCkMd5 = pickField(rawObj.dedeUserIdCkMd5 ?? rawObj.DedeUserID__ckMd5, 'DedeUserID__ckMd5');
  const bili_ticket = pickField(rawObj.bili_ticket, 'bili_ticket');
  const bili_ticket_expires = pickField(rawObj.bili_ticket_expires, 'bili_ticket_expires');
  const buvid4 = pickField(rawObj.buvid4, 'buvid4');
  const buvid_fp = pickField(rawObj.buvid_fp, 'buvid_fp');
  const b_nut = pickField(rawObj.b_nut, 'b_nut');
  const user_site = pickField(rawObj.user_site, 'user_site');
  const _uuid = pickField(rawObj._uuid, '_uuid');
  const rpdid = pickField(rawObj.rpdid, 'rpdid');
  const sid = pickField(rawObj.sid, 'sid');
  const gaia_bin = String(rawObj.gaia_bin ?? rawObj['x-bili-metadata-gaia-bin'] ?? snippet.gaiaBin ?? '').replace(/^["'\s]+|["';\s]+$/g, '').trim();

  const fields = [sessdata, bili_jct, buvid3, dedeUserId, dedeUserIdCkMd5, bili_ticket, bili_ticket_expires, buvid4, buvid_fp, b_nut, user_site, _uuid, rpdid, sid, gaia_bin];
  if (
    sessdata.length < 16
    || sessdata.length > 8192
    || !/^[0-9a-fA-F]{32}$/.test(bili_jct)
    || fields.some((v) => /[\r\n;\x00-\x1f\x7f]/.test(v) || v.length > 8192)
  ) {
    throw new BiliAuthError('Cookie 凭据不完整或格式无效：请确保同时包含有效的 SESSDATA 与 32 位十六进制 bili_jct。');
  }

  return {
    sessdata,
    bili_jct,
    buvid3,
    ...(SAFE_MID_RE.test(dedeUserId) ? { dedeUserId } : {}),
    ...(dedeUserIdCkMd5 ? { dedeUserIdCkMd5 } : {}),
    ...(bili_ticket ? { bili_ticket } : {}),
    ...(bili_ticket_expires ? { bili_ticket_expires } : {}),
    ...(buvid4 ? { buvid4 } : {}),
    ...(buvid_fp ? { buvid_fp } : {}),
    ...(b_nut ? { b_nut } : {}),
    ...(user_site ? { user_site } : {}),
    ...(_uuid ? { _uuid } : {}),
    ...(rpdid ? { rpdid } : {}),
    ...(sid ? { sid } : {}),
    ...(gaia_bin ? { gaia_bin } : {}),
  };
}

function wbiKeyPart(urlStr) {
  const clean = String(urlStr || '').split('?')[0];
  const file = clean.slice(clean.lastIndexOf('/') + 1);
  const dot = file.indexOf('.');
  return dot >= 0 ? file.slice(0, dot) : file;
}

/**
 * 标准 Bilibili WBI 参数签名
 */
export function signWbi(params = {}, wbiImg = {}, nowMs = Date.now()) {
  const raw = wbiKeyPart(wbiImg.img_url) + wbiKeyPart(wbiImg.sub_url);
  if (raw.length < 64) {
    throw new Error('WBI 签名密钥无效或未就绪');
  }
  const mixinKey = WBI_MIXIN_TAB.map((idx) => raw[idx]).join('').slice(0, 32);
  const nextParams = { ...params, wts: Math.floor(nowMs / 1000) };
  delete nextParams.w_rid;

  const query = Object.keys(nextParams)
    .filter((k) => nextParams[k] !== undefined && nextParams[k] !== null)
    .sort()
    .map((k) => {
      const cleanedVal = String(nextParams[k]).replace(/[!'()*]/g, '');
      return `${encodeURIComponent(k)}=${encodeURIComponent(cleanedVal)}`;
    })
    .join('&');

  const wRid = crypto.createHash('md5').update(query + mixinKey).digest('hex');
  return `${query}&w_rid=${wRid}`;
}

/**
 * 从 BV 号、av 号或 bilibili URL 提取视频标识及可选分 P 页码 (?p=N)
 */
export function parseVideoIdentifier(input) {
  const text = String(input || '').trim();
  if (!text) return null;
  let page = 0;
  const pageMatch = text.match(/[?&]p=(\d{1,4})\b/i);
  if (pageMatch) {
    const pNum = Number(pageMatch[1]);
    if (Number.isInteger(pNum) && pNum >= 1) page = pNum;
  }
  const bvMatch = text.match(BV_RE);
  if (bvMatch) return { bvid: bvMatch[1], aid: '', ...(page ? { page } : {}) };
  const avMatch = text.match(AV_RE);
  if (avMatch) return { bvid: '', aid: avMatch[1], ...(page ? { page } : {}) };
  if (/^\d{1,15}$/.test(text)) return { bvid: '', aid: text };
  return null;
}

function atomicWriteSecretJson(storage, key, data) {
  storage.setJson(key, data);
}

function readJsonSafe(storage, key, fallback = null) {
  return storage.getJson(key, fallback);
}

/**
 * 词法级 64 位大整数无损 JSON 解析器：
 * 扫描并跳过 JSON 字符串字面量（含转义符），仅将双引号外部超过 15 位的纯整数包裹为字符串再执行 JSON.parse，
 * 彻底防止 Bilibili 接口中 19 位 msg_key / msg_seqno / rpid / subject_id 因 IEEE-754 双精度截断丢失末三位变成 000。
 */
export function parseExactJson(rawText) {
  const src = String(rawText ?? '');
  let out = '';
  let i = 0;
  const len = src.length;
  let inString = false;

  while (i < len) {
    const ch = src[i];
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += src[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if ((ch === '-' && i + 1 < len && src[i + 1] >= '0' && src[i + 1] <= '9') || (ch >= '0' && ch <= '9')) {
      let end = i + (ch === '-' ? 1 : 0);
      while (end < len && src[end] >= '0' && src[end] <= '9') end += 1;
      const isFloat = end < len && (src[end] === '.' || src[end] === 'e' || src[end] === 'E');
      if (isFloat) {
        while (end < len && /[0-9.eE+-]/.test(src[end])) end += 1;
        out += src.slice(i, end);
        i = end;
        continue;
      }
      const token = src.slice(i, end);
      const digits = ch === '-' ? token.slice(1) : token;
      if (digits.length >= 16 || (digits.length === 16 && BigInt(digits) > 9007199254740991n)) {
        out += `"${token}"`;
      } else {
        out += token;
      }
      i = end;
      continue;
    }

    out += ch;
    i += 1;
  }

  return JSON.parse(out);
}

async function readResponseExactJson(res) {
  const text = await res.text();
  return parseExactJson(text);
}

function formatSec(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function normalizeDmRow(row) {
  const ts = Number(row?.timestamp ?? 0);
  const sender = String(row?.sender_uid ?? '');
  const type = Number(row?.msg_type ?? 1);
  const seq = String(row?.msg_seqno ?? '');
  const key = String(row?.msg_key ?? (seq || crypto.createHash('sha1').update(`${ts}:${sender}:${row?.content ?? ''}`).digest('hex')));
  const rawContent = String(row?.content ?? '');

  let withdrawnKey = '';
  if (type === 5) {
    try {
      const parsed = parseExactJson(rawContent);
      withdrawnKey = String(parsed?.msg_key ?? parsed?.msg_key_str ?? parsed ?? '');
    } catch {
      withdrawnKey = rawContent;
    }
  }

  let text = rawContent;
  let imageUrl = '';
  let share = null;

  if (type === 7) {
    try {
      const parsed = parseExactJson(rawContent);
      const title = String(parsed?.title || parsed?.headline || '').trim().slice(0, 200);
      const author = String(parsed?.author || '').trim().slice(0, 80);
      const bvid = BV_RE.exec(String(parsed?.bvid || parsed?.url || parsed?.uri || ''))?.[1] || '';
      share = { title, author, bvid };
      text = `[视频分享] ${title || '未知标题'}${author ? `（UP：${author}）` : ''}${bvid ? ` ${bvid}` : ''}`;
    } catch {
      text = '[视频分享卡片]';
    }
  } else {
    try {
      const parsed = parseExactJson(rawContent);
      if (type === 2 && parsed?.url) {
        imageUrl = String(parsed.url);
        text = '[图片]';
      } else if (parsed && typeof parsed === 'object') {
        text = String(parsed.content ?? parsed.text ?? rawContent);
      }
    } catch {}
  }

  return {
    key,
    seq: /^\d+$/.test(seq) ? seq : '',
    ts,
    timeText: ts > 0 ? new Date(ts * 1000).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }) : '',
    sender,
    type,
    text: String(text || '').trim(),
    imageUrl,
    share,
    withdrawnKey,
  };
}

const IMAGE_MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

const IMAGE_SHORT_TYPE = {
  '.png': 'png',
  '.jpg': 'jpeg',
  '.jpeg': 'jpeg',
  '.gif': 'gif',
  '.webp': 'webp',
};

const SAFE_BILI_MEDIA_HOST_RE = /(?:^|\.)(?:hdslb\.com|bilivideo\.com|bilivideo\.cn|akamaized\.net|biliimg\.com)$/i;

export function detectFfmpegBinary() {
  return '';
}

export function createBiliClient({
  storage = createMemoryStateStore(),
  fetchImpl = globalThis.fetch,
  directFetchImpl = globalThis.fetch,
  transcodeAudioImpl = null,
  cropImageImpl = null,
  now = () => Date.now(),
  throttleGapMs = THROTTLE_GAP_MS,
} = {}) {
  const credFile = () => 'bili-credentials.json';
  const buvidFile = () => 'bili-buvid.json';
  const devIdFile = () => 'bili-dev-id';
  const cursorFile = () => 'bili-cursors.json';
  const quotaFile = () => 'bili-quota.json';
  const videoLikeQuotaFile = () => 'bili-video-like-quota.json';
  const commentLikeQuotaFile = () => 'bili-comment-like-quota.json';
  const runtimeStateFile = () => 'bili-runtime-state.json';
  const picCacheFile = () => 'bili-pic-uploads.json';
  const roamFile = () => 'bili-roam.json';
  const qrFile = () => 'bili-qr-session.json';

  let qrSession = null;
  let nextQrStartAt = 0;
  let navCache = { at: 0, mid: '', data: null };
  const metaCache = new Map();
  const persistedRuntime = readJsonSafe(storage, runtimeStateFile(), null);
  let banState = {
    until: Number(persistedRuntime?.banState?.until) || 0,
    streak: Number(persistedRuntime?.banState?.streak) || 0,
    why: String(persistedRuntime?.banState?.why || ''),
  };
  let lastLikeAt = Number(persistedRuntime?.lastLikeAt) || 0;
  let lastReqAt = 0;
  let reqChain = Promise.resolve();
  let writeTail = Promise.resolve();

  function persistRuntimeState() {
    atomicWriteSecretJson(storage, runtimeStateFile(), {
      banState: {
        until: Number(banState.until) || 0,
        streak: Number(banState.streak) || 0,
        why: String(banState.why || ''),
      },
      lastLikeAt: Number(lastLikeAt) || 0,
    });
  }

  function throttle() {
    if (throttleGapMs <= 0) return Promise.resolve();
    const step = reqChain.then(async () => {
      const elapsed = now() - lastReqAt;
      if (elapsed < throttleGapMs) {
        await new Promise((r) => setTimeout(r, throttleGapMs - elapsed));
      }
      lastReqAt = now();
    });
    reqChain = step.catch(() => {});
    return step;
  }

  function loadStoredCred() {
    const raw = readJsonSafe(storage, credFile(), null);
    if (!raw || typeof raw !== 'object') return null;
    try {
      const parsed = parseBiliCookieInput(raw);
      return {
        ...parsed,
        mid: SAFE_MID_RE.test(String(raw.mid ?? '')) ? String(raw.mid) : (parsed.dedeUserId || ''),
        uname: String(raw.uname ?? '').slice(0, 120),
        face: String(raw.face ?? '').slice(0, 500),
        level: Number(raw.level) || 0,
        savedAt: String(raw.savedAt ?? ''),
      };
    } catch {
      return null;
    }
  }

  function getStableDevId() {
    const fp = devIdFile();
    const v = storage.getText(fp, '').trim();
    if (/^WEB-[0-9A-F-]{20,}$/i.test(v)) return v;
    const generated = `WEB-${crypto.randomUUID().toUpperCase()}`;
    storage.setText(fp, generated);
    return generated;
  }

  const BILI_TICKET_HMAC_KEY = 'XgwSnGZ1p';
  const RETRYABLE_HTTP_STATUSES = new Set([502, 503, 504, 520, 522, 524]);
  let ticketMemCache = { ticket: '', expires: 0, csrf: '' };
  let ticketFailUntil = 0;

  function isRetryableFetchError(err, externalSignal = null) {
    if (externalSignal?.aborted) return false;
    if (!err) return false;
    const name = String(err.name || '');
    const msg = String(err.message || '').toLowerCase();
    if (name === 'TimeoutError' || name === 'AbortError') return true;
    if (msg.includes('timeout') || msg.includes('timed out') || msg.includes('aborted')) return true;
    if (name === 'TypeError' || msg.includes('network') || msg.includes('fetch failed') || msg.includes('socket') || msg.includes('reset') || msg.includes('econn')) return true;
    return false;
  }

  async function fetchWithRetry(url, init = {}, {
    maxAttempts = 2,
    timeoutMs = 15_000,
    retryDelayMs = 400,
    externalSignal = null,
  } = {}) {
    let lastErr = null;
    let lastRes = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0 && retryDelayMs > 0) {
        await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
      }
      const attemptSignal = externalSignal
        ? AbortSignal.any([externalSignal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);
      try {
        await throttle();
        const res = await fetchImpl(url, { ...init, signal: attemptSignal });
        if (attempt + 1 < maxAttempts && RETRYABLE_HTTP_STATUSES.has(res.status) && !externalSignal?.aborted) {
          lastRes = res;
          lastErr = null;
          try { await res.body?.cancel(); } catch {}
          continue;
        }
        return { res };
      } catch (err) {
        lastErr = err;
        lastRes = null;
        if (attempt + 1 >= maxAttempts || !isRetryableFetchError(err, externalSignal)) {
          throw err;
        }
      }
    }
    if (lastRes) return { res: lastRes };
    throw lastErr || new Error('请求失败');
  }

  async function ensureBuvidBundle(existingB3 = '') {
    const trimmed = String(existingB3 || '').trim();
    const cached = readJsonSafe(storage, buvidFile(), null);
    if (trimmed) {
      return {
        buvid3: trimmed,
        buvid4: (cached && typeof cached.buvid4 === 'string') ? cached.buvid4 : '',
        bNut: (cached && cached.bNut) ? String(cached.bNut) : String(Math.floor(now() / 1000)),
      };
    }
    if (cached && typeof cached.buvid3 === 'string' && cached.buvid3) {
      return {
        buvid3: cached.buvid3,
        buvid4: typeof cached.buvid4 === 'string' ? cached.buvid4 : '',
        bNut: cached.bNut ? String(cached.bNut) : String(Math.floor(now() / 1000)),
      };
    }
    try {
      await throttle();
      const res = await fetchImpl(`${API_ORIGIN}/x/frontend/finger/spi`, {
        headers: { 'user-agent': DEFAULT_UA, referer: 'https://www.bilibili.com/' },
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) return { buvid3: '', buvid4: '', bNut: '' };
      const j = await readResponseExactJson(res);
      const b3 = String(j?.data?.b_3 ?? '').trim();
      const b4 = String(j?.data?.b_4 ?? '').trim();
      const bNut = String(Math.floor(now() / 1000));
      if (j?.code === 0 && b3) {
        const prev = (cached && typeof cached === 'object') ? cached : {};
        atomicWriteSecretJson(storage, buvidFile(), { ...prev, buvid3: b3, buvid4: b4, bNut, at: new Date(now()).toISOString() });
        return { buvid3: b3, buvid4: b4, bNut };
      }
    } catch {}
    return { buvid3: '', buvid4: '', bNut: '' };
  }

  async function ensureBiliTicket(cred) {
    if (!cred || !cred.sessdata) return { ticket: '', expires: '' };
    const nowSec = Math.floor(now() / 1000);
    const credCsrf = String(cred.bili_jct || '').trim();

    if (cred.bili_ticket) {
      const credExp = Number(cred.bili_ticket_expires) || 0;
      if (!credExp || credExp > nowSec + 3600) {
        return { ticket: String(cred.bili_ticket), expires: credExp ? String(credExp) : '' };
      }
    }

    if (
      ticketMemCache.ticket
      && ticketMemCache.expires > nowSec + 6 * 3600
      && (!credCsrf || !ticketMemCache.csrf || ticketMemCache.csrf === credCsrf)
    ) {
      return { ticket: ticketMemCache.ticket, expires: String(ticketMemCache.expires) };
    }

    const cached = readJsonSafe(storage, buvidFile(), null);
    if (
      cached
      && typeof cached.biliTicket === 'string'
      && cached.biliTicket
      && Number(cached.biliTicketExpires) > nowSec + 6 * 3600
      && (!credCsrf || !cached.biliTicketCsrf || cached.biliTicketCsrf === credCsrf)
    ) {
      ticketMemCache = {
        ticket: cached.biliTicket,
        expires: Number(cached.biliTicketExpires),
        csrf: String(cached.biliTicketCsrf || ''),
      };
      return { ticket: cached.biliTicket, expires: String(cached.biliTicketExpires) };
    }

    if (ticketFailUntil > now()) {
      return { ticket: '', expires: '' };
    }

    try {
      const hexsign = crypto.createHmac('sha256', BILI_TICKET_HMAC_KEY).update(`ts${nowSec}`).digest('hex');
      const u = new URL(`${API_ORIGIN}/bapis/bilibili.api.ticket.v1.Ticket/GenWebTicket`);
      u.searchParams.set('key_id', 'ec02');
      u.searchParams.set('hexsign', hexsign);
      u.searchParams.set('context[ts]', String(nowSec));
      u.searchParams.set('csrf', credCsrf);

      const { res } = await fetchWithRetry(
        u.toString(),
        {
          method: 'POST',
          headers: {
            'user-agent': DEFAULT_UA,
            referer: 'https://www.bilibili.com/',
            origin: 'https://www.bilibili.com',
            'content-type': 'application/x-www-form-urlencoded',
            'x-bili-proxy-mode': 'fast',
          },
          body: new URLSearchParams({ csrf: credCsrf }).toString(),
        },
        { maxAttempts: 2, timeoutMs: 6_000, retryDelayMs: 300 },
      );
      if (!res.ok) {
        ticketFailUntil = now() + 5 * 60_000;
        return { ticket: '', expires: '' };
      }
      const j = await readResponseExactJson(res);
      const ticket = String(j?.data?.ticket ?? '').trim();
      if (j?.code === 0 && ticket) {
        const createdAt = Number(j?.data?.created_at) || nowSec;
        const ttl = Number(j?.data?.ttl) || 259200;
        const expires = createdAt + ttl;
        ticketMemCache = { ticket, expires, csrf: credCsrf };
        ticketFailUntil = 0;
        const prev = (cached && typeof cached === 'object') ? cached : {};
        atomicWriteSecretJson(storage, buvidFile(), {
          ...prev,
          biliTicket: ticket,
          biliTicketExpires: String(expires),
          biliTicketCsrf: credCsrf,
          biliTicketAt: new Date(now()).toISOString(),
        });
        return { ticket, expires: String(expires) };
      }
    } catch {}
    ticketFailUntil = now() + 5 * 60_000;
    return { ticket: '', expires: '' };
  }

  async function ensureBuvid(existing = '') {
    const b = await ensureBuvidBundle(existing);
    return b.buvid3;
  }

  function withWebIQuery(urlStr, { spmid = '333.788', alwaysTranslate = false } = {}) {
    const u = new URL(urlStr);
    u.searchParams.set('x-bili-locale-json', JSON.stringify({ c_locale: { language: 'zh', script: 'Hans' }, always_translate: alwaysTranslate }));
    u.searchParams.set('x-bili-device-req-json', JSON.stringify({ platform: 'web', device: 'pc', spmid, mobi_app: 'web_i' }));
    return u.toString();
  }

  function buildWebIQrUrl(pathname) {
    const u = new URL(pathname, PASSPORT_ORIGIN);
    u.searchParams.set('source', 'main-fe-header');
    u.searchParams.set('web_location', '333.1007');
    u.searchParams.set('x-bili-redirect', '1');
    return withWebIQuery(u.href, { spmid: '333.1007', alwaysTranslate: true });
  }

  function generateBiliUuid(nowMs) {
    const hex = (len) => crypto.randomBytes(Math.ceil(len / 2)).toString('hex').slice(0, len).toUpperCase();
    const tail = String(Math.floor(nowMs % 100000)).padStart(5, '0');
    return `${hex(8)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)}${tail}infoc`;
  }

  function generateBLsid(nowMs) {
    const prefix = crypto.randomBytes(4).toString('hex').toUpperCase();
    return `${prefix}_${Math.floor(nowMs).toString(16).toUpperCase()}`;
  }

  let webFpMemCache = null;
  let sessionBLsid = '';
  let sessionBLsidAt = 0;

  function ensureWebFingerprint() {
    const cached = readJsonSafe(storage, buvidFile(), null);
    if (cached && typeof cached.webUuid === 'string' && cached.webUuid && typeof cached.buvidFp === 'string' && cached.buvidFp) {
      webFpMemCache = { uuid: cached.webUuid, buvidFp: cached.buvidFp };
      return webFpMemCache;
    }
    if (webFpMemCache) return webFpMemCache;
    const uuid = generateBiliUuid(now());
    const buvidFp = crypto.randomBytes(16).toString('hex');
    webFpMemCache = { uuid, buvidFp };
    const prev = (cached && typeof cached === 'object') ? cached : {};
    atomicWriteSecretJson(storage, buvidFile(), {
      ...prev,
      webUuid: uuid,
      buvidFp,
    });
    return webFpMemCache;
  }

  function getSessionBLsid() {
    if (!sessionBLsid || now() - sessionBLsidAt > 30 * 60_000) {
      sessionBLsid = generateBLsid(now());
      sessionBLsidAt = now();
    }
    return sessionBLsid;
  }

  function buildDmImgParams(nowMs) {
    const seed = Math.abs(Math.floor(nowMs)) % 10000;
    const baseTs = 18000 + (seed % 25000);
    let x = 2600 + (seed % 1400);
    let y = -400 + (seed % 1200);
    let z = 120 + (seed % 400);
    const list = [];
    for (let i = 0; i < 8; i++) {
      x += ((seed + i * 197) % 520) - 240;
      y += ((seed + i * 149) % 440) - 210;
      z = Math.max(0, z + ((seed + i * 83) % 260) - 90);
      list.push({
        x,
        y,
        z,
        timestamp: baseTs + i * 115 + ((seed + i * 31) % 70),
        k: 62 + ((seed + i * 19) % 60),
        type: i === 6 ? 1 : 0,
      });
    }
    return {
      dm_img_list: JSON.stringify(list),
      dm_img_str: 'V2ViR0wgMS4wIChPcGVuR0wgRVMgMi4wIENocm9taXVtKQ',
      dm_cover_img_str: 'QU5HTEUgKEludGVsLCBJbnRlbChSKSBJcmlzKFIpIFhlIEdyYXBoaWNzICgweDAwMDA5QTQ5KSBEaXJlY3QzRDExIHZzXzVfMCBwc181XzAsIEQzRDExKUdvb2dsZSBJbmMuIChJbnRlbC',
      dm_img_inter: JSON.stringify({
        ds: [{ t: 0, c: '', p: [1320, 42, 1715], s: [68, 11605, -11728] }],
        wh: [5851, 6582, 75],
        of: [2234, 3068, 134],
      }),
    };
  }

  async function buildHeaders(cred, referer = 'https://www.bilibili.com/') {
    const headers = {
      'user-agent': DEFAULT_UA,
      referer,
    };
    const bundle = await ensureBuvidBundle(cred?.buvid3 || '');
    const ticketBundle = cred?.sessdata ? await ensureBiliTicket(cred) : { ticket: '', expires: '' };
    const webFp = ensureWebFingerprint();
    const parts = [];
    const b3 = cred?.buvid3 || bundle.buvid3;
    const b4 = cred?.buvid4 || bundle.buvid4;
    const bNut = cred?.b_nut || bundle.bNut;
    const uuidVal = cred?._uuid || webFp.uuid;
    if (b3) parts.push(`buvid3=${b3}`);
    if (bNut) parts.push(`b_nut=${bNut}`);
    if (uuidVal) parts.push(`_uuid=${uuidVal}`);
    if (b4) parts.push(`buvid4=${b4}`);
    const buvidFp = cred?.buvid_fp || webFp.buvidFp;
    if (buvidFp) parts.push(`buvid_fp=${buvidFp}`);
    if (cred && cred.sessdata) {
      const userSite = cred.user_site || 'OVERSEAS';
      parts.push(`user_site=${userSite}`);
      parts.push(`SESSDATA=${cred.sessdata}`, `bili_jct=${cred.bili_jct}`);
      const uid = cred.mid || cred.dedeUserId || '';
      if (uid) parts.push(`DedeUserID=${uid}`);
      if (cred.dedeUserIdCkMd5) parts.push(`DedeUserID__ckMd5=${cred.dedeUserIdCkMd5}`);
      parts.push('default_sites=%5B%22OVERSEAS%22%5D');
      if (cred.sid) parts.push(`sid=${cred.sid}`);
      if (ticketBundle.ticket) parts.push(`bili_ticket=${ticketBundle.ticket}`);
      if (ticketBundle.expires) parts.push(`bili_ticket_expires=${ticketBundle.expires}`);
      parts.push('CURRENT_FNVAL=4048');
      parts.push('browser_resolution=1864-949');
      if (cred.rpdid) parts.push(`rpdid=${cred.rpdid}`);
      parts.push(`b_lsid=${getSessionBLsid()}`);
      if (cred.gaia_bin) {
        headers['x-bili-metadata-gaia-bin'] = cred.gaia_bin;
      }
    }
    if (parts.length > 0) {
      headers.cookie = parts.join('; ');
    }
    return headers;
  }

  function recordBan(why) {
    banState.streak += 1;
    const mins = Math.min(30, 5 * (2 ** (banState.streak - 1)));
    banState.until = now() + mins * 60_000;
    banState.why = why;
    persistRuntimeState();
    return mins;
  }

  async function apiGetJson(urlStr, { cred = loadStoredCred(), referer = 'https://www.bilibili.com/', useCache = false, signal } = {}) {
    if (banState.until > now()) {
      const leftMin = Math.max(1, Math.ceil((banState.until - now()) / 60_000));
      return { code: -412, message: `B站风控退避保护中（${banState.why}），约 ${leftMin} 分钟后自动恢复` };
    }
    if (useCache) {
      const hit = metaCache.get(urlStr);
      if (hit && now() - hit.at < META_CACHE_TTL_MS) {
        return hit.data;
      }
    }
    const headers = await buildHeaders(cred, referer);
    const { res } = await fetchWithRetry(
      urlStr,
      { headers },
      { maxAttempts: 2, timeoutMs: 15_000, retryDelayMs: 350, externalSignal: signal || null },
    );
    if (res.status === 412 || res.status === 429) {
      const mins = recordBan(`HTTP ${res.status}`);
      return { code: -412, message: `触发 B 站限流（HTTP ${res.status}），已自动熔断保护 ${mins} 分钟` };
    }
    if (!res.ok) {
      return { code: -1, message: `HTTP ${res.status}` };
    }
    const text = await res.text();
    let json;
    try {
      json = parseExactJson(text);
    } catch {
      return { code: -1, message: 'B站返回非 JSON 响应' };
    }
    if (BAN_CODES.has(Number(json?.code))) {
      const mins = recordBan(`code=${json.code}`);
      return { ...json, message: `${json.message || '风控限制'}（已自动退避 ${mins} 分钟）` };
    }
    if (Number(json?.code) === 0) {
      if (banState.streak > 0 || banState.until > 0) {
        banState.streak = 0;
        banState.until = 0;
        banState.why = '';
        persistRuntimeState();
      }
      if (useCache) {
        metaCache.set(urlStr, { at: now(), data: json });
        if (metaCache.size > 200) {
          const firstKey = metaCache.keys().next().value;
          if (firstKey) metaCache.delete(firstKey);
        }
      }
    }
    return json;
  }

  async function getNav({ cred = loadStoredCred(), force = false, signal } = {}) {
    const credMidKey = cred ? `${cred.sessdata.slice(0, 12)}` : 'anon';
    if (!force && navCache.data && navCache.mid === credMidKey && now() - navCache.at < NAV_TTL_MS) {
      return navCache.data;
    }
    const j = await apiGetJson(`${API_ORIGIN}/x/web-interface/nav`, { cred, signal });
    if (j?.code === 0 || j?.data?.wbi_img) {
      navCache = { at: now(), mid: credMidKey, data: j };
    }
    return j;
  }

  function clearStateCacheOnAccountChange() {
    navCache = { at: 0, mid: '', data: null };
    metaCache.clear();
    storage.deleteKey(cursorFile());
  }

  async function verifyAndPersistCredentials(rawInput, { signal } = {}) {
    const task = writeTail.then(async () => {
      const prevMid = loadStoredCred()?.mid || '';
      const parsed = parseBiliCookieInput(rawInput);
      const nav = await getNav({ cred: parsed, force: true, signal });
      const d = nav?.data;
      if (nav?.code !== 0 || d?.isLogin !== true || !SAFE_MID_RE.test(String(d?.mid ?? ''))) {
        throw new BiliAuthError('B站登录态校验未通过（Cookie 可能已失效或不完整），原有登录态保持不变。');
      }
      const nextMid = String(d.mid);
      if (prevMid && prevMid !== nextMid) {
        clearStateCacheOnAccountChange();
      }
      const buvid3 = await ensureBuvid(parsed.buvid3);
      const account = {
        mid: nextMid,
        uname: String(d.uname ?? '').slice(0, 120),
        face: String(d.face ?? '').replace(/^http:\/\//i, 'https://').slice(0, 500),
        level: Number(d.level_info?.current_level ?? 0) || 0,
        money: Number(d.money ?? 0) || 0,
        vipLabel: String(d.vip_label?.text ?? ''),
      };
      atomicWriteSecretJson(storage, credFile(), {
        sessdata: parsed.sessdata,
        bili_jct: parsed.bili_jct,
        buvid3,
        mid: account.mid,
        uname: account.uname,
        face: account.face,
        level: account.level,
        ...(parsed.dedeUserIdCkMd5 ? { dedeUserIdCkMd5: parsed.dedeUserIdCkMd5 } : {}),
        ...(parsed.bili_ticket ? { bili_ticket: parsed.bili_ticket } : {}),
        ...(parsed.bili_ticket_expires ? { bili_ticket_expires: parsed.bili_ticket_expires } : {}),
        ...(parsed.buvid4 ? { buvid4: parsed.buvid4 } : {}),
        ...(parsed.buvid_fp ? { buvid_fp: parsed.buvid_fp } : {}),
        ...(parsed.b_nut ? { b_nut: parsed.b_nut } : {}),
        ...(parsed.user_site ? { user_site: parsed.user_site } : {}),
        ...(parsed._uuid ? { _uuid: parsed._uuid } : {}),
        ...(parsed.rpdid ? { rpdid: parsed.rpdid } : {}),
        ...(parsed.sid ? { sid: parsed.sid } : {}),
        ...(parsed.gaia_bin ? { gaia_bin: parsed.gaia_bin } : {}),
        savedAt: new Date(now()).toISOString(),
      });
      navCache = { at: now(), mid: parsed.sessdata.slice(0, 12), data: nav };
      return account;
    });
    writeTail = task.catch(() => {});
    return task;
  }

  // ── 扫码登录流程 ───────────────────────────────────────────────────────────
  function formatQrState(s) {
    return {
      id: s.id,
      status: s.status,
      expiresAt: s.expiresAt,
      ...(s.status === 'waiting' || s.status === 'scanned' ? { image: s.image } : {}),
      ...(s.account ? { account: s.account } : {}),
      ...(s.error ? { error: s.error } : {}),
    };
  }

  async function qrStart() {
    if (now() < nextQrStartAt) {
      throw new BiliAuthError('二维码生成过于频繁，请稍等 2 秒再试。');
    }
    nextQrStartAt = now() + QR_POLL_INTERVAL_MS;
    qrCancel();

    const session = {
      id: crypto.randomUUID(),
      status: 'waiting',
      controller: new AbortController(),
      expiresAt: now() + QR_TTL_MS,
      nextPollAt: now() + QR_POLL_INTERVAL_MS,
      key: '',
      image: '',
      account: null,
      error: '',
      inFlight: null,
    };
    qrSession = session;

    try {
      await throttle();
      const res = await fetchImpl(buildWebIQrUrl('/x/passport-login/web/qrcode/generate'), {
        redirect: 'error',
        headers: {
          'user-agent': DEFAULT_UA,
          origin: 'https://www.bilibili.com',
          referer: 'https://www.bilibili.com/zh-Hans',
        },
        signal: AbortSignal.any([AbortSignal.timeout(15_000), session.controller.signal]),
      });
      if (!res.ok) throw new BiliAuthError(`请求二维码失败（HTTP ${res.status}）`);
      const body = await res.json();
      if (body?.code !== 0 || !body?.data?.url || !body?.data?.qrcode_key) {
        throw new BiliAuthError(body?.message || '二维码接口返回无效数据');
      }
      const qrUrl = new URL(String(body.data.url));
      if (![PASSPORT_ORIGIN, 'https://account.bilibili.com'].includes(qrUrl.origin) || qrUrl.username || qrUrl.password) {
        throw new BiliAuthError('二维码链接安全校验未通过');
      }
      const qrKey = String(body.data.qrcode_key);
      if (!/^[A-Za-z0-9_-]{8,256}$/.test(qrKey)) {
        throw new BiliAuthError('二维码密钥格式异常');
      }
      session.key = qrKey;
      session.image = renderQrDataUrl(qrUrl.href, { width: 232, margin: 2 });
      atomicWriteSecretJson(storage, qrFile(), {
        id: session.id,
        status: session.status,
        createdAt: session.createdAt,
        expiresAt: session.expiresAt,
        lastPollAt: session.lastPollAt,
        key: session.key,
        image: session.image,
        account: session.account,
        error: session.error,
      });
      return formatQrState(session);
    } catch (err) {
      session.status = session.controller.signal.aborted ? 'cancelled' : 'error';
      session.error = err instanceof BiliAuthError ? err.message : `二维码生成失败：${err?.message || err}`;
      throw err instanceof BiliAuthError ? err : new BiliAuthError(session.error);
    }
  }

  async function qrPoll(id) {
    let s = qrSession;
    if (!s || (id && s.id !== id)) {
      const saved = readJsonSafe(storage, qrFile(), null);
      if (saved && (!id || saved.id === id)) {
        s = {
          ...saved,
          controller: new AbortController(),
          inFlight: null,
        };
        qrSession = s;
      }
    }
    if (!s || (id && s.id !== id)) {
      throw new BiliAuthError('当前扫码会话已失效，请重新点击生成二维码。');
    }
    if (['success', 'expired', 'cancelled', 'error'].includes(s.status)) {
      return formatQrState(s);
    }
    if (now() >= s.expiresAt) {
      s.status = 'expired';
      s.controller.abort();
      s.key = '';
      s.image = '';
      return formatQrState(s);
    }
    if (s.inFlight) return s.inFlight;
    if (now() < s.nextPollAt) return formatQrState(s);

    s.nextPollAt = now() + QR_POLL_INTERVAL_MS;
    s.inFlight = (async () => {
      try {
        const pollUrl = new URL(buildWebIQrUrl('/x/passport-login/web/qrcode/poll'));
        pollUrl.searchParams.set('qrcode_key', s.key);
        const res = await fetchImpl(pollUrl.href, {
          redirect: 'error',
          headers: {
            'user-agent': DEFAULT_UA,
            origin: 'https://www.bilibili.com',
            referer: 'https://www.bilibili.com/zh-Hans',
          },
          signal: AbortSignal.any([AbortSignal.timeout(15_000), s.controller.signal]),
        });
        if (!res.ok) throw new BiliAuthError(`扫码轮询失败（HTTP ${res.status}）`);
        const body = await res.json();
        if (body?.code !== 0) throw new BiliAuthError(body?.message || '扫码状态异常');

        const statusCode = Number(body?.data?.code);
        if (statusCode === 86101) {
          s.status = 'waiting';
        } else if (statusCode === 86090) {
          s.status = 'scanned';
        } else if (statusCode === 86038) {
          s.status = 'expired';
          s.key = '';
          s.image = '';
        } else if (statusCode === 0) {
          const cookieMap = {};
          const hasGetSetCookie = typeof res.headers?.getSetCookie === 'function';
          const setCookies = hasGetSetCookie
            ? res.headers.getSetCookie()
            : (res.headers?.get?.('set-cookie') ? [res.headers.get('set-cookie')] : []);
          for (const item of setCookies) {
            const segments = hasGetSetCookie
              ? [String(item)]
              : String(item).split(/,(?=\s*(?:SESSDATA|bili_jct|buvid3|DedeUserID|DedeUserID__ckMd5|user_site)=)/);
            for (const seg of segments) {
              const pair = seg.split(';', 1)[0];
              const eq = pair.indexOf('=');
              if (eq <= 0) continue;
              const k = pair.slice(0, eq).trim();
              const v = pair.slice(eq + 1).trim();
              if (['SESSDATA', 'bili_jct', 'buvid3', 'DedeUserID', 'DedeUserID__ckMd5', 'user_site'].includes(k)) {
                cookieMap[k] = v;
              }
            }
          }
          // 兼容部分环境下 body.data.url 查询串中也携带 SESSDATA / bili_jct
          if ((!cookieMap.SESSDATA || !cookieMap.bili_jct) && typeof body?.data?.url === 'string') {
            try {
              const u = new URL(body.data.url);
              if (!cookieMap.SESSDATA && u.searchParams.get('SESSDATA')) cookieMap.SESSDATA = u.searchParams.get('SESSDATA');
              if (!cookieMap.bili_jct && u.searchParams.get('bili_jct')) cookieMap.bili_jct = u.searchParams.get('bili_jct');
              if (!cookieMap.DedeUserID && u.searchParams.get('DedeUserID')) cookieMap.DedeUserID = u.searchParams.get('DedeUserID');
            } catch {}
          }
          s.account = await verifyAndPersistCredentials(
            {
              sessdata: cookieMap.SESSDATA,
              bili_jct: cookieMap.bili_jct,
              buvid3: cookieMap.buvid3,
              dedeUserId: cookieMap.DedeUserID,
              dedeUserIdCkMd5: cookieMap.DedeUserID__ckMd5,
              user_site: cookieMap.user_site,
            },
            { signal: s.controller.signal },
          );
          s.status = 'success';
          s.key = '';
          s.image = '';
        } else {
          throw new BiliAuthError(`未知扫码状态码：${statusCode}`);
        }
      } catch (err) {
        if (!['success', 'expired', 'cancelled'].includes(s.status)) {
          s.status = s.controller.signal.aborted ? 'cancelled' : 'error';
          s.error = err instanceof BiliAuthError ? err.message : `扫码验证失败：${err?.message || err}`;
          s.key = '';
          s.image = '';
        }
      } finally {
        s.inFlight = null;
        atomicWriteSecretJson(storage, qrFile(), {
          id: s.id,
          status: s.status,
          createdAt: s.createdAt,
          expiresAt: s.expiresAt,
          lastPollAt: s.lastPollAt,
          key: s.key,
          image: s.image,
          account: s.account,
          error: s.error,
        });
      }
      return formatQrState(s);
    })();

    return s.inFlight;
  }

  function qrCancel(id = '') {
    const s = qrSession;
    if (!s || (id && s.id !== id)) return { status: 'cancelled' };
    if (!['success', 'expired', 'cancelled', 'error'].includes(s.status)) {
      s.status = 'cancelled';
    }
    try { s.controller.abort(); } catch {}
    s.key = '';
    s.image = '';
    return formatQrState(s);
  }

  async function loginWithCookie(input) {
    qrCancel();
    return verifyAndPersistCredentials(input);
  }

  function logout() {
    qrCancel();
    clearStateCacheOnAccountChange();
    storage.deleteKey(credFile());
    return { ok: true };
  }

  function getBeijingTimeInfo(ms = now()) {
    const bj = new Date(ms + 8 * 3600_000);
    const date = bj.toISOString().slice(0, 10);
    const hour = bj.getUTCHours();
    const minute = bj.getUTCMinutes();
    const hourKey = `${date}T${String(hour).padStart(2, '0')}`;
    const hhmm = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    const isQuietHours = hour >= 1 && hour < 7;
    return { date, hour, minute, hourKey, hhmm, isQuietHours };
  }

  let likeChain = Promise.resolve();
  function likeThrottle(gapMs = 3000) {
    const step = likeChain.then(async () => {
      const slotAt = Number(readJsonSafe(storage, 'bili-like-slot.json', null)?.at) || 0;
      const latestAt = Math.max(lastLikeAt, slotAt);
      const elapsed = now() - latestAt;
      if (elapsed >= 0 && elapsed < gapMs) {
        await new Promise((r) => setTimeout(r, gapMs - elapsed));
      }
      const slot = await storage.updateJson('bili-like-slot.json', current => {
        const at = now();
        if (at - (current.at || 0) < gapMs) throw new Error('点赞冷却中，请稍后再试');
        return { at };
      });
      lastLikeAt = slot.at;
      persistRuntimeState();
    });
    likeChain = step.catch(() => {});
    return step;
  }

  function getLikeQuotaState(limits = {}) {
    const bj = getBeijingTimeInfo();
    const videoRaw = readJsonSafe(storage, videoLikeQuotaFile(), {}) || {};
    const commentRaw = readJsonSafe(storage, commentLikeQuotaFile(), {}) || {};
    return {
      bj,
      videoDailyUsed: videoRaw.daily?.date === bj.date ? (Number(videoRaw.daily.count) || 0) : 0,
      videoHourlyUsed: videoRaw.hourly?.hourKey === bj.hourKey ? (Number(videoRaw.hourly.count) || 0) : 0,
      commentDailyUsed: commentRaw.daily?.date === bj.date ? (Number(commentRaw.daily.count) || 0) : 0,
      commentHourlyUsed: commentRaw.hourly?.hourKey === bj.hourKey ? (Number(commentRaw.hourly.count) || 0) : 0,
      videoHourlyLimit: Number(limits.videoHourlyLimit) || 3,
      videoDailyLimit: Number(limits.videoDailyLimit) || 25,
      commentHourlyLimit: Number(limits.commentHourlyLimit) || 5,
      commentDailyLimit: Number(limits.commentDailyLimit) || 40,
      raw: { videoRaw, commentRaw },
    };
  }

  // ── 状态与互关体检 ─────────────────────────────────────────────────────────
  function getTodayQuota(dailyLimit = 50, hourlyLimit = 10, current) {
    const bj = getBeijingTimeInfo();
    const today = bj.date;
    const q = current ?? readJsonSafe(storage, quotaFile(), { date: today, comments: 0, hourKey: bj.hourKey, hourlyComments: 0, lastCommentAt: 0 });
    const used = q?.date === today ? (Number(q.comments) || 0) : 0;
    const hourlyUsed = q?.hourKey === bj.hourKey ? (Number(q.hourlyComments) || 0) : 0;
    const lastCommentAt = Number(q?.lastCommentAt) || 0;
    return {
      date: today,
      hourKey: bj.hourKey,
      commentsUsed: used,
      commentsLimit: dailyLimit,
      commentsHourlyUsed: hourlyUsed,
      commentsHourlyLimit: hourlyLimit,
      lastCommentAt,
    };
  }

  function checkCommentQuota(quota, dailyLimit, hourlyLimit, cooldownSec) {
    if (hourlyLimit <= 0 || quota.commentsHourlyUsed >= hourlyLimit) {
      throw new Error(`已达本小时 B 站评论发送上限（${quota.commentsHourlyUsed}/${hourlyLimit}），已拦截发送`);
    }
    if (dailyLimit <= 0 || quota.commentsUsed >= dailyLimit) {
      throw new Error(`已达今日 B 站评论发送上限（${quota.commentsUsed}/${dailyLimit}），已拦截发送`);
    }
    if (cooldownSec > 0 && quota.lastCommentAt > 0) {
      const elapsedMs = now() - quota.lastCommentAt;
      const cooldownMs = cooldownSec * 1000;
      if (elapsedMs < cooldownMs) {
        const waitSec = Math.ceil((cooldownMs - elapsedMs) / 1000);
        throw new Error(`评论冷却中：距上次发表评论仅过去 ${Math.floor(elapsedMs / 1000)} 秒，需至少间隔 ${cooldownSec} 秒（请等待约 ${waitSec} 秒后再试）`);
      }
    }
  }

  // Retain charged IDs for the current Beijing day only. A late rejection can
  // refund its own slot even after a newer request has completed.
  function reserveQuota(current, next, id) {
    const isComment = next.date !== undefined;
    const sameDay = isComment ? current.date === next.date : current.daily?.date === next.daily.date;
    const charges = sameDay ? current.charges ?? {} : {};
    if (isComment) {
      // Preserve the cooldown from the previous day or a pre-upgrade record.
      next.baseCommentAt = Number((sameDay ? current.baseCommentAt : undefined) ?? current.lastCommentAt) || 0;
    }
    return { ...next, charges: { ...charges, [id]: next.lastCommentAt ?? true } };
  }

  function refundQuota(current, reserved, id) {
    // A day rollover already discarded this charge.
    if (!Object.hasOwn(current.charges ?? {}, id)) return;
    const charges = { ...current.charges };
    delete charges[id];
    if (reserved.date !== undefined) {
      return {
        ...current, charges, comments: current.comments - 1,
        hourlyComments: current.hourlyComments - Number(current.hourKey === reserved.hourKey),
        lastCommentAt: Math.max(current.baseCommentAt, ...Object.values(charges)),
      };
    }
    return {
      ...current, charges,
      daily: { ...current.daily, count: current.daily.count - 1 },
      hourly: {
        ...current.hourly,
        count: current.hourly.count - Number(current.hourly.hourKey === reserved.hourly.hourKey),
      },
    };
  }

  async function postWithQuota(key, reserve, url, headers, body, {
    retry = false,
    verifyAfterRetryableError = null,
    timeoutMs = 15_000,
    retryDelayMs = 400,
  } = {}) {
    const reservationId = crypto.randomUUID();
    const reserved = await storage.updateJson(key, current => {
      if (getBeijingTimeInfo().isQuietHours) throw new Error('已进入夜间静默时段');
      return reserveQuota(current, reserve(current), reservationId);
    });

    let res;
    try {
      ({ res } = await fetchWithRetry(url, { method: 'POST', headers, body }, {
        maxAttempts: retry ? 2 : 1, timeoutMs, retryDelayMs,
      }));
    } catch (err) {
      if (!verifyAfterRetryableError || !isRetryableFetchError(err)) throw err;
      return recoverComment();
    }
    if (verifyAfterRetryableError && RETRYABLE_HTTP_STATUSES.has(res.status)) {
      try { await res.body?.cancel(); } catch {}
      return recoverComment();
    }

    async function recoverComment() {
      const check = await verifyAfterRetryableError();
      if (check.status === 'found') return { res: null, j: null, reserved, recovered: check };
      throw new Error('评论发送结果未知，已保留配额，请核实后再操作');
    }

    const j = await readResponseExactJson(res).catch(() => ({}));
    const limited = res.status === 412 || res.status === 429;
    const alreadyLiked = key === videoLikeQuotaFile() && j?.code === 65006;
    if (limited || (typeof j?.code === 'number' && j.code !== 0 && !alreadyLiked)) {
      await storage.updateJson(key, current => refundQuota(current, reserved, reservationId));
    }
    if (limited) {
      const mins = recordBan(`HTTP ${res.status}`);
      throw new Error(`触发 B 站限流（HTTP ${res.status}），已自动熔断 ${mins} 分钟`);
    }
    return { res, j, reserved, recovered: null };
  }

  async function postLike(key, url, headers, form, hourlyLimit, dailyLimit) {
    await likeThrottle();
    const { res, j, reserved } = await postWithQuota(key, current => {
      const { date, hourKey } = getBeijingTimeInfo();
      const daily = current.daily?.date === date ? Number(current.daily.count) : 0;
      const hourly = current.hourly?.hourKey === hourKey ? Number(current.hourly.count) : 0;
      if (hourly >= hourlyLimit || daily >= dailyLimit) throw new Error('已达点赞配额上限');
      return { daily: { date, count: daily + 1 }, hourly: { hourKey, count: hourly + 1 } };
    }, url, headers, form.toString(), { retry: true });
    const alreadyLiked = key === videoLikeQuotaFile() && j?.code === 65006;
    if (!res.ok || (j?.code !== 0 && !alreadyLiked)) {
      throw new Error(`点赞失败：${j?.message || `HTTP ${res.status} code=${j?.code}`}`);
    }
    return { alreadyLiked, hourlyUsed: reserved.hourly.count, hourlyLimit, dailyUsed: reserved.daily.count, dailyLimit };
  }

  async function checkRelation(targetMid) {
    const mid = String(targetMid || '').trim();
    if (!SAFE_MID_RE.test(mid)) return null;
    const cred = loadStoredCred();
    if (!cred) return null;
    const j = await apiGetJson(`${API_ORIGIN}/x/relation?fid=${mid}`, { cred });
    if (j?.code !== 0) {
      return { ok: false, mid, error: j?.message || `code=${j?.code}` };
    }
    const attr = Number(j.data?.attribute ?? 0);
    return {
      ok: true,
      mid,
      attribute: attr,
      mutual: attr === 6,
      following: attr === 2 || attr === 6,
      label: attr === 6 ? '已互关（可自由收发私信）' : attr === 2 ? '已单向关注对方（建议对方回关以免私信受限）' : '尚未关注',
    };
  }

  async function getStatus({ verifyOnline = false, ownerMid = '', dailyCommentLimit = 10 } = {}) {
    const cred = loadStoredCred();
    const banLeftMin = banState.until > now() ? Math.ceil((banState.until - now()) / 60_000) : 0;
    const quota = getTodayQuota(dailyCommentLimit);
    const resolvedFfmpeg = '';
    const todayStr = getBeijingTimeInfo().date;
    const roamStore = readJsonSafe(storage, roamFile(), { date: todayStr, count: 0, seenBvids: [] }) || {};
    const roamUsedToday = roamStore.date === todayStr ? (Number(roamStore.count) || 0) : 0;
    const capabilities = {
      ffmpegAvailable: Boolean(resolvedFfmpeg),
      roamUsedToday,
      seenVideosCount: Array.isArray(roamStore.seenBvids) ? roamStore.seenBvids.length : 0,
    };

    if (!cred) {
      return {
        loggedIn: false,
        credentials: { present: false, hasSess: false, hasJct: false, hasBuvid: false },
        account: null,
        relation: null,
        ban: { active: banLeftMin > 0, minutesLeft: banLeftMin, why: banState.why || '' },
        quota,
        capabilities,
      };
    }

    let account = {
      mid: cred.mid || '',
      uname: cred.uname || '',
      face: cred.face || '',
      level: cred.level || 0,
      savedAt: cred.savedAt || '',
    };
    let onlineValid = null;
    let onlineError = '';

    if (verifyOnline || !account.mid || !account.uname) {
      const nav = await getNav({ cred, force: verifyOnline });
      if (nav?.code === 0 && nav?.data?.isLogin) {
        onlineValid = true;
        account = {
          mid: String(nav.data.mid),
          uname: String(nav.data.uname ?? ''),
          face: String(nav.data.face ?? '').replace(/^http:\/\//i, 'https://'),
          level: Number(nav.data.level_info?.current_level ?? account.level ?? 0) || 0,
          money: Number(nav.data.money ?? 0) || 0,
          vipLabel: String(nav.data.vip_label?.text ?? ''),
          savedAt: cred.savedAt || '',
        };
      } else if (nav?.code === -101 || nav?.data?.isLogin === false) {
        onlineValid = false;
        onlineError = 'B站 Cookie 已过期，请重新扫码登录';
      } else if (nav?.code && nav.code !== 0) {
        onlineError = nav.message || `校验异常 (${nav.code})`;
      }
    }

    let relation = null;
    if (verifyOnline && onlineValid && SAFE_MID_RE.test(String(ownerMid || '').trim()) && String(ownerMid).trim() !== account.mid) {
      relation = await checkRelation(ownerMid);
    }

    return {
      loggedIn: onlineValid !== false && Boolean(account.mid),
      onlineValid,
      onlineError,
      credentials: {
        present: true,
        hasSess: Boolean(cred.sessdata),
        hasJct: Boolean(cred.bili_jct),
        hasBuvid: Boolean(cred.buvid3),
      },
      account,
      relation,
      ban: { active: banLeftMin > 0, minutesLeft: banLeftMin, why: banState.why || '' },
      quota,
      capabilities,
    };
  }

  // ── 安全下载受限体积媒体流 & FFmpeg 3×3 九宫格雪碧图提取 ─────────────────
  async function fetchSafeBiliBytes(rawUrl, { referer = 'https://www.bilibili.com/', maxBytes = 20 * 1024 * 1024, rangeBytes = 0 } = {}) {
    const targetUrl = String(rawUrl || '').startsWith('//') ? `https:${rawUrl}` : String(rawUrl || '');
    const u = new URL(targetUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') {
      throw new Error('不支持的媒体协议');
    }
    if (!SAFE_BILI_MEDIA_HOST_RE.test(u.hostname)) {
      throw new Error(`安全拦截：非 B 站官方媒体域名 (${u.hostname})`);
    }
    u.protocol = 'https:';
    const headers = {
      'user-agent': DEFAULT_UA,
      referer,
      ...(rangeBytes > 0 ? { range: `bytes=0-${rangeBytes - 1}` } : {}),
    };
    await throttle();
    const res = await fetchImpl(u.href, {
      headers,
      signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok && res.status !== 206) {
      throw new Error(`媒体拉取失败 HTTP ${res.status}`);
    }
    const contentType = String(res.headers?.get?.('content-type') || '');
    if (!res.body || typeof res.body.getReader !== 'function') {
      const ab = await res.arrayBuffer();
      const buf = Buffer.from(ab);
      return { buffer: buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf, contentType };
    }
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        if (total + buf.length >= maxBytes) {
          chunks.push(buf.subarray(0, maxBytes - total));
          total = maxBytes;
          break;
        }
        chunks.push(buf);
        total += buf.length;
      }
    } finally {
      try { await reader.cancel(); } catch {}
    }
    return { buffer: Buffer.concat(chunks), contentType };
  }

  function formatSecLabel(sec) {
    const n = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(n / 3600);
    const m = Math.floor((n % 3600) / 60);
    const s = n % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(s).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function normalizeVideoshotIndex(rawIndex) {
    if (!Array.isArray(rawIndex) || rawIndex.length === 0) return [];
    const nums = rawIndex.map((v) => Number(v)).filter((v) => Number.isFinite(v) && v >= 0);
    if (nums.length >= 2 && nums[0] === 0 && nums[1] === 0) {
      return nums.slice(1);
    }
    return nums;
  }

  async function buildVideoVisual({
    bvid = '',
    cid = '',
    coverUrl,
    cred,
    referer,
    mode = 'cover',
    gridSheetStart = 1,
    gridSheetCount = 1,
    trimBlackBars = true,
  }) {
    const normCoverUrl = coverUrl ? (String(coverUrl).startsWith('//') ? `https:${coverUrl}` : String(coverUrl).replace(/^http:\/\//i, 'https://')) : '';
    if (mode === 'grid' && bvid) {
      try {
        const qs = new URLSearchParams({ bvid: String(bvid), index: '1' });
        if (cid) qs.set('cid', String(cid));
        await throttle();
        const res = await fetchImpl(`${API_ORIGIN}/x/player/videoshot?${qs.toString()}`, {
          headers: await buildHeaders(cred, referer),
          signal: AbortSignal.timeout(12_000),
        });
        const j = await readResponseExactJson(res).catch(() => ({}));
        const rawSheets = j?.code === 0 && Array.isArray(j?.data?.image) ? j.data.image : [];
        const gridUrls = rawSheets
          .map((u) => String(u || '').trim())
          .filter(Boolean)
          .map((u) => (u.startsWith('//') ? `https:${u}` : u.replace(/^http:\/\//i, 'https://')));
        if (gridUrls.length > 0) {
          const cols = Math.max(1, Number(j.data.img_x_len || 10));
          const rows = Math.max(1, Number(j.data.img_y_len || 10));
          const cellW = Math.max(1, Number(j.data.img_x_size || 480));
          const cellH = Math.max(1, Number(j.data.img_y_size || 270));
          const srcW = cols * cellW;
          const srcH = rows * cellH;
          const cellsPerSheet = cols * rows;
          const allTimestamps = normalizeVideoshotIndex(j?.data?.index);
          const sheetsSummary = gridUrls.map((_, idx) => {
            const slice = allTimestamps.slice(idx * cellsPerSheet, (idx + 1) * cellsPerSheet);
            const startSec = slice.length > 0 ? slice[0] : null;
            const endSec = slice.length > 0 ? slice[slice.length - 1] : null;
            return {
              sheet: idx + 1,
              ...(slice.length > 0 ? { frames: slice.length, startSec, endSec, range: `${formatSecLabel(startSec)}-${formatSecLabel(endSec)}` } : {}),
            };
          });
          const startIdx = Math.max(0, Math.min(gridUrls.length - 1, Math.trunc(Number(gridSheetStart) || 1) - 1));
          const wantCount = Math.max(1, Math.min(3, Math.trunc(Number(gridSheetCount) || 1)));
          const endIdx = Math.min(gridUrls.length, startIdx + wantCount);

          const images = [];
          for (let idx = startIdx; idx < endIdx; idx += 1) {
            const sheetUrl = gridUrls[idx];
            const { buffer: gridBuf, contentType } = await fetchSafeBiliBytes(sheetUrl, {
              referer,
              maxBytes: 3 * 1024 * 1024,
            });
            if (gridBuf.length > 0) {
              let finalBuf = gridBuf;
              let finalMime = contentType.includes('png') ? 'image/png' : contentType.includes('webp') ? 'image/webp' : 'image/jpeg';
              const tsSlice = allTimestamps.slice(idx * cellsPerSheet, (idx + 1) * cellsPerSheet);
              const startSec = tsSlice.length > 0 ? tsSlice[0] : null;
              const endSec = tsSlice.length > 0 ? tsSlice[tsSlice.length - 1] : null;
              const usedRows = tsSlice.length > 0 ? Math.min(rows, Math.ceil(tsSlice.length / cols)) : rows;
              let trimmedMeta = null;

              if (trimBlackBars && typeof cropImageImpl === 'function' && usedRows > 0 && usedRows < rows) {
                try {
                  const targetH = usedRows * cellH;
                  const cropped = await cropImageImpl({
                    imageUrl: sheetUrl,
                    bytes: finalBuf,
                    left: 0,
                    top: 0,
                    width: srcW,
                    height: targetH,
                    srcWidth: srcW,
                    srcHeight: srcH,
                    format: 'image/jpeg',
                    quality: 85,
                  });
                  if (cropped?.buffer && cropped.buffer.length > 0) {
                    finalBuf = cropped.buffer;
                    finalMime = cropped.contentType || finalMime;
                    trimmedMeta = {
                      rowsKept: usedRows,
                      width: srcW,
                      height: targetH,
                      transformedBy: cropped.transformedBy || 'server',
                    };
                  }
                } catch {}
              }

              images.push({
                sheet: idx + 1,
                mimeType: finalMime,
                bytes: finalBuf.length,
                base64: finalBuf.toString('base64'),
                ...(trimmedMeta ? { trimmedBlackBars: trimmedMeta } : {}),
                ...(tsSlice.length > 0
                  ? {
                      frames: tsSlice.length,
                      startSec,
                      endSec,
                      range: `${formatSecLabel(startSec)}-${formatSecLabel(endSec)}`,
                      timestampsSec: tsSlice,
                    }
                  : {}),
              });
            }
          }

          if (images.length > 0) {
            const totalBytes = images.reduce((acc, item) => acc + item.bytes, 0);
            return {
              mode: 'grid',
              mimeType: images[0].mimeType,
              bytes: totalBytes,
              base64: images[0].base64,
              images,
              gridUrls,
              ...(normCoverUrl ? { coverUrl: normCoverUrl } : {}),
              gridInfo: {
                cols,
                rows,
                cellWidth: cellW,
                cellHeight: cellH,
                totalSheets: gridUrls.length,
                returnedSheets: images.map((item) => item.sheet),
                ...(allTimestamps.length > 0 ? { totalFrames: allTimestamps.length } : {}),
                sheets: sheetsSummary,
              },
              note: `视频关键帧雪碧图（每格 ${cellW}×${cellH}，每张最多 ${cols}×${rows}，按时间从左到右、从上到下排列；第 r 行第 c 格对应 timestampsSec[(r-1)*${cols}+(c-1)] 秒；共 ${gridUrls.length} 张，可用 gridSheetStart/gridSheetCount 翻页；如需看清细节，可优先利用本地工具按每格 ${cellW}×${cellH} 像素裁剪放大，无本地裁剪能力时可调用 bili_crop_video_frame 服务端裁剪）`,
            };
          }
        }
      } catch {}
    }

    if (normCoverUrl) {
      try {
        const { buffer: covBuf, contentType } = await fetchSafeBiliBytes(normCoverUrl, {
          referer,
          maxBytes: 3 * 1024 * 1024,
        });
        if (covBuf.length > 0) {
          const mime = contentType.includes('png')
            ? 'image/png'
            : contentType.includes('webp')
              ? 'image/webp'
              : 'image/jpeg';
          return {
            mode: 'cover',
            mimeType: mime,
            bytes: covBuf.length,
            base64: covBuf.toString('base64'),
            coverUrl: normCoverUrl,
            note: '视频高清封面图',
          };
        }
      } catch {}
    }
    return null;
  }

  // ── 视频阅读（元信息 + WBI 字幕 + 热评） ───────────────────────────────────
  async function resolveShortUrlIfNeeded(rawInput) {
    const text = String(rawInput || '').trim();
    const m = text.match(/https?:\/\/b23\.tv\/[A-Za-z0-9_-]+/i);
    if (!m) return text;
    try {
      await throttle();
      const res = await fetchImpl(m[0], {
        method: 'GET',
        redirect: 'manual',
        headers: { 'user-agent': DEFAULT_UA },
        signal: AbortSignal.timeout(10_000),
      });
      const loc = res.headers?.get?.('location') || '';
      if (loc) {
        const u = new URL(loc, m[0]);
        if (u.hostname === 'bilibili.com' || u.hostname.endsWith('.bilibili.com')) {
          return u.href;
        }
      }
    } catch {}
    return text;
  }

  // ── 弹幕拉取与摘要分析（XML /x/v1/dm/list.so，兼容三端无第三方依赖） ──────────
  function decodeXmlEntities(str) {
    return String(str || '')
      .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
        const cp = parseInt(hex, 16);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
      })
      .replace(/&#(\d+);/g, (_, dec) => {
        const cp = parseInt(dec, 10);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
      })
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
  }

  async function decompressBytesToUtf8(bytes, format) {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('DecompressionStream unavailable');
    }
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format));
    return await new Response(stream).text();
  }

  async function decodeDanmakuXmlResponse(res) {
    const rawBytes = new Uint8Array(await res.arrayBuffer());
    if (rawBytes.length === 0) return '';
    const plain = new TextDecoder('utf-8').decode(rawBytes);
    if (plain.includes('<d p=') || plain.includes('<i>')) {
      return plain;
    }
    for (const fmt of ['deflate-raw', 'deflate', 'gzip']) {
      try {
        const inflated = await decompressBytesToUtf8(rawBytes, fmt);
        if (inflated.includes('<d p=') || inflated.includes('<i>')) {
          return inflated;
        }
      } catch {}
    }
    return plain;
  }

  function parseDanmakuXml(xml) {
    if (!xml || typeof xml !== 'string') return [];
    const items = [];
    const re = /<d\s+p="([^"]+)">([\s\S]*?)<\/d>/g;
    let m;
    while ((m = re.exec(xml)) !== null) {
      const attrs = m[1].split(',');
      const timeSec = Math.max(0, Math.round((Number(attrs[0]) || 0) * 10) / 10);
      const mode = Number(attrs[1]) || 1;
      const text = decodeXmlEntities(m[2]).replace(/\s+/g, ' ').trim();
      if (!text) continue;
      items.push({
        timeSec,
        time: formatSecLabel(timeSec),
        mode,
        text: text.slice(0, 120),
      });
    }
    items.sort((a, b) => a.timeSec - b.timeSec);
    return items;
  }

  function canonicalizeDanmakuText(raw) {
    let nfkc = String(raw || '').normalize('NFKC').toLowerCase().trim();
    if (!nfkc) return '';
    // Drop parenthetical annotations: `▬▬◙▆▅(前方高能)` and `▬▬◙▆▅` are the same meme.
    nfkc = nfkc.replace(/\([^)]*\)/g, '').replace(/（[^）]*）/g, '').trim();
    if (!nfkc) return '';
    const stripped = nfkc
      .replace(/[\s!?,.;:~`'"()\[\]{}<>《》【】「」『』、。，！？；：·…—\-_+*\/\\|]+/g, '')
      .replace(/(.)\1{2,}/gu, '$1$1');
    if (stripped.length > 0) {
      // Pure box-drawing / symbol art (e.g. ▬▬◙▆▅ and its stroke/length variants) carries no
      // text semantics: fold every such variant into one bucket so they merge instead of
      // each occupying its own expensive token line.
      if (!/[\p{L}\p{N}]/u.test(stripped)) return '__art__';
      return stripped;
    }
    const sym = nfkc.replace(/\s+/g, '');
    if (/^[?]+$/.test(sym)) return '?';
    if (/^[!]+$/.test(sym)) return '!';
    if (/^[.。…]+$/.test(sym)) return '.';
    if (/^[~～]+$/.test(sym)) return '~';
    if (!/[\p{L}\p{N}]/u.test(sym)) return '__art__';
    return sym.replace(/(.)\1{2,}/gu, '$1$1');
  }

  function pickCleanerDanmakuDisplay(curText, nextText) {
    const a = String(curText || '').trim();
    const b = String(nextText || '').trim();
    if (!a) return b;
    if (!b) return a;
    // Prefer concise readable variants (avoid 50-char "??????..." walls while keeping >=2 chars when possible)
    const aGood = a.length >= 2 && a.length <= 24;
    const bGood = b.length >= 2 && b.length <= 24;
    if (aGood && !bGood) return a;
    if (bGood && !aGood) return b;
    return b.length < a.length ? b : a;
  }

  function summarizeDanmakuList(items, { sampleLimit = 30, sampling = 'even', topPhrasesLimit = 8, peaksLimit = 3 } = {}) {
    const list = Array.isArray(items) ? items : [];
    const enriched = list.map((it) => ({
      ...it,
      canon: canonicalizeDanmakuText(it.text) || it.text.trim().toLowerCase(),
    }));

    // 1. High-frequency repeated phrases (memes / 刷屏梗，含标点与重复字变体合并)
    const freqMap = new Map();
    for (const it of enriched) {
      if (!it.canon) continue;
      const entry = freqMap.get(it.canon);
      if (entry) {
        entry.count += 1;
        entry.text = pickCleanerDanmakuDisplay(entry.text, it.text);
      } else {
        freqMap.set(it.canon, { text: it.text, count: 1 });
      }
    }
    const hotPhraseCandidates = [...freqMap.values()]
      .filter((x) => x.count >= 3)
      .sort((a, b) => b.count - a.count);
    const hotPhrases = hotPhraseCandidates.slice(0, topPhrasesLimit);

    // 2. High-energy dense 15-second peak windows (with per-window canonical deduplication & folding)
    const bucketSec = 15;
    const buckets = new Map();
    for (const it of enriched) {
      const bIdx = Math.floor(it.timeSec / bucketSec);
      let b = buckets.get(bIdx);
      if (!b) {
        b = { bIdx, count: 0, groups: new Map() };
        buckets.set(bIdx, b);
      }
      b.count += 1;
      const g = b.groups.get(it.canon);
      if (g) {
        g.count += 1;
        g.text = pickCleanerDanmakuDisplay(g.text, it.text);
      } else {
        b.groups.set(it.canon, { text: it.text, count: 1, firstTimeSec: it.timeSec });
      }
    }
    const peakMoments = [...buckets.values()]
      .filter((b) => b.count >= 4)
      .sort((a, b) => b.count - a.count)
      .slice(0, peaksLimit)
      .map((b) => {
        const startSec = b.bIdx * bucketSec;
        const endSec = startSec + bucketSec;
        const rankedSamples = [...b.groups.values()]
          .sort((a, b) => (b.count - a.count) || (a.firstTimeSec - b.firstTimeSec))
          .slice(0, 4)
          .map((g) => (g.count > 1 ? `${g.text}×${g.count}` : g.text));
        return {
          range: `${formatSecLabel(startSec)}-${formatSecLabel(endSec)}`,
          startSec,
          endSec,
          count: b.count,
          samples: rankedSamples,
        };
      });

    // 3. Fold local spam variants (same canonical key within 20s window -> 1 entry with repeat count)
    const foldWindowSec = 20;
    const folded = [];
    const recentByCanon = new Map();
    for (const it of enriched) {
      const prev = recentByCanon.get(it.canon);
      if (prev && (it.timeSec - prev.lastTimeSec) <= foldWindowSec) {
        prev.repeat += 1;
        prev.lastTimeSec = it.timeSec;
        prev.text = pickCleanerDanmakuDisplay(prev.text, it.text);
      } else {
        const node = {
          time: it.time,
          timeSec: it.timeSec,
          lastTimeSec: it.timeSec,
          text: it.text,
          canon: it.canon,
          repeat: 1,
        };
        folded.push(node);
        recentByCanon.set(it.canon, node);
      }
    }

    // 4. Timeline sampling over folded stream (even coverage deduplicating global canonical spam, or chronological)
    const cap = Math.max(0, Math.min(200, Math.trunc(Number(sampleLimit) || 0)));
    let picked = [];
    if (cap > 0 && folded.length > 0) {
      if (sampling === 'chronological' || folded.length <= cap) {
        picked = folded.slice(0, cap);
      } else {
        const seenCanon = new Set();
        const step = folded.length / cap;
        for (let i = 0; i < cap; i += 1) {
          const baseIdx = Math.min(folded.length - 1, Math.floor(i * step));
          let chosen = null;
          const searchRadius = Math.max(4, Math.ceil(step));
          for (let offset = 0; offset <= searchRadius && baseIdx + offset < folded.length; offset += 1) {
            const cand = folded[baseIdx + offset];
            if (!seenCanon.has(cand.canon)) {
              chosen = cand;
              seenCanon.add(cand.canon);
              break;
            }
          }
          if (!chosen) {
            for (let offset = 1; offset <= searchRadius && baseIdx - offset >= 0; offset += 1) {
              const cand = folded[baseIdx - offset];
              if (!seenCanon.has(cand.canon)) {
                chosen = cand;
                seenCanon.add(cand.canon);
                break;
              }
            }
          }
          if (chosen) {
            picked.push(chosen);
          }
        }
        picked.sort((a, b) => a.timeSec - b.timeSec);
      }
    }

    return {
      totalFetched: list.length,
      foldedCount: folded.length,
      ...(hotPhrases.length > 0 ? { hotPhrases, hotPhrasesTotal: hotPhraseCandidates.length } : {}),
      ...(peakMoments.length > 0 ? { peakMoments } : {}),
      samples: picked.map((x) => ({
        time: x.time,
        timeSec: x.timeSec,
        text: x.text,
        ...(x.repeat > 1 ? { repeat: x.repeat } : {}),
      })),
    };
  }

  async function fetchRawDanmakuByCid(cid, { cred, referer = 'https://www.bilibili.com/' } = {}) {
    await throttle();
    const res = await fetchImpl(`${API_ORIGIN}/x/v1/dm/list.so?oid=${encodeURIComponent(cid)}`, {
      headers: await buildHeaders(cred, referer),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 412 || res.status === 429) {
      const mins = recordBan(`HTTP ${res.status}`);
      throw new Error(`触发 B 站限流（HTTP ${res.status}），已自动熔断 ${mins} 分钟`);
    }
    if (!res.ok) {
      throw new Error(`拉取弹幕失败 HTTP ${res.status}`);
    }
    const xml = await decodeDanmakuXmlResponse(res);
    return parseDanmakuXml(xml);
  }

  async function getDanmaku(rawInput, {
    page,
    startSec = null,
    endSec = null,
    keyword = '',
    limit = 60,
    sampling = 'even',
  } = {}) {
    const resolvedText = await resolveShortUrlIfNeeded(rawInput);
    const idObj = parseVideoIdentifier(resolvedText);
    if (!idObj) {
      throw new Error('未识别到有效的 B 站 BV 号或 av 号（示例：BV1xx411c7mD）');
    }
    const cred = loadStoredCred();
    const nav = await getNav({ cred });
    const wbiImg = nav?.data?.wbi_img;
    const viewParams = idObj.bvid ? { bvid: idObj.bvid } : { aid: idObj.aid };
    const viewUrl = wbiImg
      ? `${API_ORIGIN}/x/web-interface/wbi/view?${signWbi(viewParams, wbiImg, now())}`
      : `${API_ORIGIN}/x/web-interface/view?${new URLSearchParams(viewParams).toString()}`;
    const viewRes = await apiGetJson(viewUrl, { cred, useCache: true });
    if (viewRes?.code !== 0 || !viewRes?.data) {
      throw new Error(`读取视频信息失败：${viewRes?.message || `code=${viewRes?.code}`}`);
    }
    const d = viewRes.data;
    const bvid = String(d.bvid || idObj.bvid || '');
    const pages = Array.isArray(d.pages) ? d.pages : [];
    const desired = parseBoundedInt(page, idObj.page || 1, 1, 9999);
    const pageObj = pages.find(p => Number(p.page) === desired) || pages[0] || null;
    const pageNum = Number(pageObj?.page || 1);
    const cid = String(pageObj?.cid || d.cid || '');
    if (!cid) {
      throw new Error('未获取到该视频的弹幕 cid');
    }
    const referer = bvid ? `https://www.bilibili.com/video/${bvid}/` : 'https://www.bilibili.com/';
    const allItems = await fetchRawDanmakuByCid(cid, { cred, referer });

    const hasStart = startSec !== null && startSec !== undefined && startSec !== '' && Number.isFinite(Number(startSec));
    const hasEnd = endSec !== null && endSec !== undefined && endSec !== '' && Number.isFinite(Number(endSec));
    const minSec = hasStart ? Math.max(0, Number(startSec)) : null;
    const maxSec = hasEnd ? Math.max(0, Number(endSec)) : null;
    const kwLower = String(keyword || '').trim().toLowerCase();

    const filtered = allItems.filter((it) => {
      if (minSec !== null && it.timeSec < minSec) return false;
      if (maxSec !== null && it.timeSec > maxSec) return false;
      if (kwLower && !it.text.toLowerCase().includes(kwLower)) return false;
      return true;
    });

    const normSampling = sampling === 'chronological' ? 'chronological' : 'even';
    const cap = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 60)));
    const summary = summarizeDanmakuList(filtered, { sampleLimit: cap, sampling: normSampling });

    return {
      ok: true,
      bvid,
      cid,
      title: String(d.title || ''),
      durationSec: Number(pageObj?.duration || d.duration || 0),
      page: pageNum,
      totalFetched: allItems.length,
      matchedCount: filtered.length,
      sampling: normSampling,
      ...(minSec !== null || maxSec !== null ? { timeFilter: { startSec: minSec, endSec: maxSec } } : {}),
      ...(kwLower ? { keyword: String(keyword).trim() } : {}),
      ...(summary.hotPhrases ? { hotPhrases: summary.hotPhrases, hotPhrasesTotal: summary.hotPhrasesTotal } : {}),
      ...(summary.peakMoments ? { peakMoments: summary.peakMoments } : {}),
      items: summary.samples,
    };
  }

  function parseBoundedInt(val, defaultVal, min, max) {
    if (val === null || val === undefined || val === '') return defaultVal;
    const n = Number(val);
    if (!Number.isFinite(n)) return defaultVal;
    return Math.min(max, Math.max(min, Math.trunc(n)));
  }

  async function readVideo(rawInput, {
    page = 0,
    includeSubtitles = true,
    includeComments = true,
    includeDanmaku = true,
    includeAudio = true,
    visual = 'none',
    gridSheetStart = 1,
    gridSheetCount = 1,
    trimBlackBars = true,
    maxSubtitleLines = 120,
    subtitleOffset = 0,
    subtitleStartSec = null,
    maxComments = 10,
    maxDanmaku = 30,
    includeTags = true,
  } = {}) {
    const resolvedText = await resolveShortUrlIfNeeded(rawInput);
    const idObj = parseVideoIdentifier(resolvedText);
    if (!idObj) {
      throw new Error('未识别到有效的 B 站 BV 号或 av 号（示例：BV1xx411c7mD）');
    }

    const cred = loadStoredCred();
    const nav = await getNav({ cred });
    const wbiImg = nav?.data?.wbi_img;

    const viewParams = idObj.bvid ? { bvid: idObj.bvid } : { aid: idObj.aid };
    const viewUrl = wbiImg
      ? `${API_ORIGIN}/x/web-interface/wbi/view?${signWbi(viewParams, wbiImg, now())}`
      : `${API_ORIGIN}/x/web-interface/view?${new URLSearchParams(viewParams).toString()}`;

    const viewRes = await apiGetJson(viewUrl, { cred, useCache: true });
    if (viewRes?.code !== 0 || !viewRes?.data) {
      throw new Error(`读取视频信息失败：${viewRes?.message || `code=${viewRes?.code}`}`);
    }

    const d = viewRes.data;
    const bvid = String(d.bvid || idObj.bvid || '');
    const aid = String(d.aid || idObj.aid || '');
    const desiredPage = Number(page) > 0 ? Number(page) : (idObj.page || 1);
    const pagesArr = Array.isArray(d.pages) ? d.pages : [];
    const matchedPageObj = pagesArr.find((p) => Number(p.page) === desiredPage) || pagesArr[0] || null;
    const cid = String(matchedPageObj?.cid || d.cid || '');
    const activePageNum = Number(matchedPageObj?.page || 1);
    const referer = bvid ? `https://www.bilibili.com/video/${bvid}/` : 'https://www.bilibili.com/';
    const coverUrl = String(d.pic ?? '').replace(/^http:\/\//i, 'https://');

    const summary = {
      ok: true,
      bvid,
      aid,
      cid,
      page: activePageNum,
      partTitle: matchedPageObj?.part ? String(matchedPageObj.part) : '',
      url: bvid
        ? `https://www.bilibili.com/video/${bvid}${activePageNum > 1 ? `?p=${activePageNum}` : ''}`
        : `https://www.bilibili.com/video/av${aid}`,
      coverUrl,
      title: String(d.title ?? ''),
      tname: String(d.tname ?? '').trim(),
      desc: String(d.desc ?? '').slice(0, 1500),
      durationSec: Number(matchedPageObj?.duration ?? d.duration ?? 0) || 0,
      durationText: formatSec(matchedPageObj?.duration ?? d.duration),
      pubdate: d.pubdate ? new Date(Number(d.pubdate) * 1000 + 8 * 3600_000).toISOString().slice(0, 10) : '',
      owner: {
        mid: String(d.owner?.mid ?? ''),
        name: String(d.owner?.name ?? ''),
      },
      stat: {
        view: Number(d.stat?.view ?? 0),
        danmaku: Number(d.stat?.danmaku ?? 0),
        reply: Number(d.stat?.reply ?? 0),
        like: Number(d.stat?.like ?? 0),
        coin: Number(d.stat?.coin ?? 0),
        favorite: Number(d.stat?.favorite ?? 0),
        share: Number(d.stat?.share ?? 0),
      },
      totalPages: pagesArr.length,
      pages: pagesArr
        .slice(0, 20)
        .map((p) => ({ page: p.page, cid: String(p.cid), part: String(p.part ?? ''), duration: p.duration })),
      subtitle: null,
      comments: [],
    };

    // Creator-provided tags (free-form text, hence rendered inside the UGC fence). Best-effort:
    // tags materially help "what is this video about" without spending danmaku token budget.
    if (includeTags && bvid) {
      try {
        const tagRes = await apiGetJson(`${API_ORIGIN}/x/tag/archive/tags?bvid=${encodeURIComponent(bvid)}`, {
          cred,
          referer,
          useCache: true,
        });
        if (tagRes?.code === 0 && Array.isArray(tagRes.data)) {
          summary.tags = tagRes.data
            .map((t) => String(t?.tag_name || '').trim())
            .filter(Boolean)
            .slice(0, 10);
        }
      } catch {}
    }

    const subLimit = parseBoundedInt(maxSubtitleLines, 120, 0, 1000);
    if (includeSubtitles && subLimit > 0 && cid && wbiImg) {
      try {
        const pUrl = `${API_ORIGIN}/x/player/wbi/v2?${signWbi({ bvid, cid }, wbiImg, now())}`;
        const pRes = await apiGetJson(pUrl, { cred, referer });
        let tracks = Array.isArray(pRes?.data?.subtitle?.subtitles) ? pRes.data.subtitle.subtitles : [];
        if (!tracks.length && aid && activePageNum === 1) {
          const ext = encodeURIComponent(JSON.stringify({ video_type: 1 }));
          const p2 = await apiGetJson(
            `${API_ORIGIN}/x/v2/subtitle/web/view?oid=${encodeURIComponent(aid)}&pid=${encodeURIComponent(aid)}&context_ext=${ext}&type=1&cur_production_type=0&preferred_language=ai-zh&playlist_switch=0`,
            { cred, referer },
          );
          if (Array.isArray(p2?.data?.subtitle?.subtitles) && p2.data.subtitle.subtitles.length > 0) {
            tracks = p2.data.subtitle.subtitles;
          }
        }
        const picked = tracks.find((t) => /^zh/i.test(String(t.lan)))
          || tracks.find((t) => /ai-zh/i.test(String(t.lan)))
          || tracks[0];
        if (picked && picked.subtitle_url) {
          const subUrl = String(picked.subtitle_url).startsWith('http')
            ? String(picked.subtitle_url)
            : `https:${picked.subtitle_url}`;
          const parsedSubUrl = new URL(subUrl);
          if (parsedSubUrl.hostname.endsWith('.hdslb.com') || parsedSubUrl.hostname.endsWith('.bilibili.com')) {
            await throttle();
            const subResp = await fetchImpl(parsedSubUrl.href, {
              headers: { 'user-agent': DEFAULT_UA, referer },
              signal: AbortSignal.timeout(15_000),
            });
            if (subResp.ok) {
              const subJson = await subResp.json().catch(() => null);
              const bodyArr = Array.isArray(subJson?.body) ? subJson.body : [];
              if (bodyArr.length > 0) {
                const rawOffset = Number(subtitleOffset);
                let startIdx = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.trunc(rawOffset) : 0;
                const hasStartSec = subtitleStartSec !== null && subtitleStartSec !== undefined && subtitleStartSec !== '' && Number.isFinite(Number(subtitleStartSec));
                if (hasStartSec && startIdx === 0) {
                  const targetSec = Math.max(0, Number(subtitleStartSec));
                  const foundIdx = bodyArr.findIndex((item) => Number(item?.from ?? 0) >= targetSec);
                  startIdx = foundIdx >= 0 ? foundIdx : bodyArr.length;
                }
                startIdx = Math.min(bodyArr.length, Math.max(0, startIdx));
                const sliced = bodyArr.slice(startIdx, startIdx + subLimit);
                const nextOffset = startIdx + sliced.length < bodyArr.length ? startIdx + sliced.length : null;
                summary.subtitle = {
                  lan: String(picked.lan || ''),
                  lanDoc: String(picked.lan_doc || ''),
                  totalLines: bodyArr.length,
                  offset: startIdx,
                  returnedLines: sliced.length,
                  nextOffset,
                  truncated: nextOffset !== null,
                  lines: sliced.map((item) => `[${formatSec(item.from)}] ${String(item.content ?? '').trim()}`),
                };
              }
            }
          }
        }
      } catch {}
    }

    const commentsLimit = parseBoundedInt(maxComments, 10, 0, 30);
    if (includeComments && commentsLimit > 0 && aid) {
      try {
        const ps = commentsLimit;
        const repRes = await apiGetJson(`${API_ORIGIN}/x/v2/reply?type=1&oid=${encodeURIComponent(aid)}&sort=2&ps=${ps}&pn=1`, {
          cred,
          referer,
        });
        if (repRes?.code === 0 && repRes?.data) {
          const mapSubReply = (sub) => ({
            rpid: String(sub?.rpid_str ?? sub?.rpid ?? ''),
            mid: String(sub?.member?.mid ?? ''),
            uname: String(sub?.member?.uname ?? ''),
            like: Number(sub?.like ?? 0),
            message: String(sub?.content?.message ?? '').replace(/\s+/g, ' ').trim().slice(0, 240),
          });
          const mapComment = (r, tag = '') => {
            const subReplies = Array.isArray(r?.replies)
              ? r.replies.slice(0, 3).map(mapSubReply).filter((s) => s.rpid && s.message)
              : [];
            return {
              rpid: String(r?.rpid_str ?? r?.rpid ?? ''),
              mid: String(r?.member?.mid ?? ''),
              uname: String(r?.member?.uname ?? ''),
              like: Number(r?.like ?? 0),
              rcount: Number(r?.rcount ?? 0),
              message: String(r?.content?.message ?? '').replace(/\s+/g, ' ').trim().slice(0, 300),
              ...(tag ? { tag } : {}),
              ...(subReplies.length > 0 ? { replies: subReplies } : {}),
            };
          };
          const tops = [
            ...(Array.isArray(repRes.data.top_replies) ? repRes.data.top_replies.map((r) => mapComment(r, '置顶')) : []),
            ...(repRes.data.upper?.top ? [mapComment(repRes.data.upper.top, 'UP置顶')] : []),
          ];
          const normal = Array.isArray(repRes.data.replies) ? repRes.data.replies.map((r) => mapComment(r)) : [];
          summary.comments = [...tops, ...normal].slice(0, ps);
        }
      } catch {}
    }

    const dmCap = parseBoundedInt(maxDanmaku, 30, 0, 80);
    if (includeDanmaku && dmCap > 0 && cid) {
      try {
        const rawDm = await fetchRawDanmakuByCid(cid, { cred, referer });
        if (rawDm.length > 0) {
          summary.danmaku = summarizeDanmakuList(rawDm, { sampleLimit: dmCap, sampling: 'even' });
        }
      } catch {}
    }

    const normVisual = String(visual || 'none').toLowerCase();
    if (normVisual === 'grid' || normVisual === 'auto') {
      summary.visual = await buildVideoVisual({
        bvid,
        cid,
        durationSec: summary.durationSec,
        coverUrl,
        cred,
        wbiImg,
        referer,
        mode: 'grid',
        gridSheetStart,
        gridSheetCount,
        trimBlackBars,
      });
    } else if (normVisual === 'cover') {
      summary.visual = await buildVideoVisual({
        bvid,
        cid,
        durationSec: summary.durationSec,
        coverUrl,
        cred,
        wbiImg,
        referer,
        mode: 'cover',
      });
    } else {
      summary.visual = null;
    }

    if (includeAudio && bvid && cid) {
      try {
        await throttle();
        const playRes = await fetchImpl(`${API_ORIGIN}/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${encodeURIComponent(cid)}&fnval=16`, {
          headers: await buildHeaders(cred, referer),
          signal: AbortSignal.timeout(12_000),
        });
        const playJson = await readResponseExactJson(playRes).catch(() => ({}));
        const audios = Array.isArray(playJson?.data?.dash?.audio) ? playJson.data.dash.audio : [];
        if (audios.length > 0) {
          const picked = [...audios].sort((a, b) => Number(a.bandwidth || 0) - Number(b.bandwidth || 0))[0];
          const bw = Number(picked.bandwidth || 0);
          const estimatedBytes = summary.durationSec > 0 && bw > 0 ? Math.round((summary.durationSec * bw) / 8) : 0;
          const estimatedMB = estimatedBytes > 0 ? Number((estimatedBytes / (1024 * 1024)).toFixed(2)) : 0;
          summary.audio = {
            url: String(picked.baseUrl || picked.base_url || ''),
            ...(Array.isArray(picked.backupUrl) && picked.backupUrl[0] ? { backupUrl: String(picked.backupUrl[0]) } : {}),
            mimeType: String(picked.mimeType || 'audio/mp4'),
            codecs: String(picked.codecs || 'mp4a.40.2'),
            bandwidth: bw,
            ...(estimatedBytes > 0 ? { estimatedBytes, estimatedMB } : {}),
            headers: {
              Referer: 'https://www.bilibili.com/',
              'User-Agent': DEFAULT_UA,
            },
            note: 'B站 DASH 纯音频流（m4s/AAC），沙盒下载时需附带 headers 里的 Referer 与 User-Agent',
          };
        }
      } catch {}
    }

    return summary;
  }

  async function getCommentReplies(rawTarget, { rootRpid = '', page = 1, limit = 20 } = {}) {
    const cleanRoot = String(rootRpid || '').trim();
    if (!/^\d{1,25}$/.test(cleanRoot)) {
      throw new Error('缺少有效的根评论 rootRpid（请从 bili_read_video 返回的 comments[].rpid 获取）');
    }
    const resolvedText = await resolveShortUrlIfNeeded(rawTarget);
    const parsed = parseVideoIdentifier(resolvedText);
    let bvid = parsed?.bvid || '';
    let aid = parsed?.aid || '';
    if (!aid && /^\d{1,15}$/.test(resolvedText.trim())) {
      aid = resolvedText.trim();
    }
    if (!aid && bvid) {
      const v = await readVideo(bvid, { includeSubtitles: false, includeComments: false, includeDanmaku: false, includeAudio: false });
      aid = v.aid;
      bvid = v.bvid || bvid;
    }
    if (!aid) {
      throw new Error('未识别到有效的视频 BV 号、av 号或链接');
    }
    const cred = loadStoredCred();
    const pn = Math.max(1, Math.trunc(Number(page) || 1));
    const ps = Math.min(30, Math.max(1, Math.trunc(Number(limit) || 20)));
    const referer = bvid ? `https://www.bilibili.com/video/${bvid}/` : 'https://www.bilibili.com/';
    const res = await apiGetJson(
      `${API_ORIGIN}/x/v2/reply/reply?type=1&oid=${encodeURIComponent(aid)}&root=${encodeURIComponent(cleanRoot)}&ps=${ps}&pn=${pn}`,
      { cred, referer },
    );
    if (res?.code !== 0 || !res?.data) {
      throw new Error(`拉取楼中楼评论失败：${res?.message || `code=${res?.code}`}`);
    }
    const mapItem = (r) => ({
      rpid: String(r?.rpid_str ?? r?.rpid ?? ''),
      mid: String(r?.member?.mid ?? ''),
      uname: String(r?.member?.uname ?? ''),
      like: Number(r?.like ?? 0),
      message: String(r?.content?.message ?? '').replace(/\s+/g, ' ').trim().slice(0, 300),
      ...(r?.ctime ? { createdAt: new Date(Number(r.ctime) * 1000).toISOString() } : {}),
      ...(r?.parent_str || r?.parent ? { parent: String(r.parent_str ?? r.parent) } : {}),
    });
    const list = Array.isArray(res.data.replies) ? res.data.replies : [];
    const total = Number(res.data.page?.count ?? list.length);
    return {
      ok: true,
      bvid,
      aid,
      rootRpid: cleanRoot,
      page: pn,
      limit: ps,
      total,
      ...(res.data.root ? { rootComment: mapItem(res.data.root) } : {}),
      items: list.slice(0, ps).map(mapItem),
    };
  }

  async function cropVideoFrame(rawTarget, {
    timeSec = null,
    sheet = null,
    row = null,
    col = null,
    spanCols = 1,
    spanRows = 1,
    page,
  } = {}) {
    const v = await readVideo(rawTarget, {
      page: parseBoundedInt(page, 0, 1, 9999),
      includeSubtitles: false,
      includeComments: false,
      includeDanmaku: false,
      includeAudio: false,
      includeTags: false,
      visual: 'none',
    });
    const bvid = v.bvid;
    const cid = v.cid;
    if (!bvid) throw new Error('未能解析到视频 BV 号');
    const cred = loadStoredCred();
    const referer = `https://www.bilibili.com/video/${bvid}/`;
    const qs = new URLSearchParams({ bvid: String(bvid), index: '1' });
    if (cid) qs.set('cid', String(cid));
    await throttle();
    const res = await fetchImpl(`${API_ORIGIN}/x/player/videoshot?${qs.toString()}`, {
      headers: await buildHeaders(cred, referer),
      signal: AbortSignal.timeout(12_000),
    });
    const j = await readResponseExactJson(res).catch(() => ({}));
    const rawSheets = j?.code === 0 && Array.isArray(j?.data?.image) ? j.data.image : [];
    const gridUrls = rawSheets
      .map((u) => String(u || '').trim())
      .filter(Boolean)
      .map((u) => (u.startsWith('//') ? `https:${u}` : u.replace(/^http:\/\//i, 'https://')));
    if (gridUrls.length === 0) {
      throw new Error('该视频暂无关键帧雪碧图');
    }

    const cols = Math.max(1, Number(j.data.img_x_len || 10));
    const rows = Math.max(1, Number(j.data.img_y_len || 10));
    const cellW = Math.max(1, Number(j.data.img_x_size || 480));
    const cellH = Math.max(1, Number(j.data.img_y_size || 270));
    const srcW = cols * cellW;
    const srcH = rows * cellH;
    const cellsPerSheet = cols * rows;
    const allTimestamps = normalizeVideoshotIndex(j?.data?.index);

    const sCols = parseBoundedInt(spanCols, 1, 1, Math.min(4, cols));
    const sRows = parseBoundedInt(spanRows, 1, 1, Math.min(4, rows));

    let sheetIdx = 0;
    let targetRow = 1;
    let targetCol = 1;
    let matchedTimeSec = null;

    const hasTime = timeSec !== null && timeSec !== undefined && timeSec !== '' && Number.isFinite(Number(timeSec));
    if (hasTime && allTimestamps.length > 0) {
      const want = Math.max(0, Number(timeSec));
      let bestIdx = 0;
      let bestDiff = Math.abs(allTimestamps[0] - want);
      for (let i = 1; i < allTimestamps.length; i += 1) {
        const diff = Math.abs(allTimestamps[i] - want);
        if (diff < bestDiff) {
          bestDiff = diff;
          bestIdx = i;
        }
      }
      sheetIdx = Math.min(gridUrls.length - 1, Math.floor(bestIdx / cellsPerSheet));
      const localIdx = bestIdx % cellsPerSheet;
      targetRow = Math.floor(localIdx / cols) + 1;
      targetCol = (localIdx % cols) + 1;
      matchedTimeSec = allTimestamps[bestIdx];
    } else {
      sheetIdx = parseBoundedInt(sheet, 1, 1, gridUrls.length) - 1;
      targetRow = parseBoundedInt(row, 1, 1, rows);
      targetCol = parseBoundedInt(col, 1, 1, cols);
    }

    const startCol = Math.max(1, Math.min(cols - sCols + 1, targetCol));
    const startRow = Math.max(1, Math.min(rows - sRows + 1, targetRow));
    const left = (startCol - 1) * cellW;
    const top = (startRow - 1) * cellH;
    const width = sCols * cellW;
    const height = sRows * cellH;

    const tsSlice = allTimestamps.slice(sheetIdx * cellsPerSheet, (sheetIdx + 1) * cellsPerSheet);
    const frames = [];
    for (let r = startRow; r < startRow + sRows; r += 1) {
      for (let c = startCol; c < startCol + sCols; c += 1) {
        const idxInSheet = (r - 1) * cols + (c - 1);
        const sec = idxInSheet < tsSlice.length ? tsSlice[idxInSheet] : null;
        frames.push({
          row: r,
          col: c,
          ...(sec !== null ? { timeSec: sec, time: formatSecLabel(sec) } : {}),
        });
      }
    }

    const sheetUrl = gridUrls[sheetIdx];
    const { buffer: sheetBuf, contentType } = await fetchSafeBiliBytes(sheetUrl, {
      referer,
      maxBytes: 3 * 1024 * 1024,
    });
    if (sheetBuf.length === 0) {
      throw new Error('雪碧图下载失败');
    }

    const cropBox = {
      sheet: sheetIdx + 1,
      row: startRow,
      col: startCol,
      spanRows: sRows,
      spanCols: sCols,
      left,
      top,
      width,
      height,
      srcWidth: srcW,
      srcHeight: srcH,
    };

    if (typeof cropImageImpl === 'function') {
      const cropped = await cropImageImpl({
        imageUrl: sheetUrl,
        bytes: sheetBuf,
        left,
        top,
        width,
        height,
        srcWidth: srcW,
        srcHeight: srcH,
        format: 'image/jpeg',
        quality: 88,
      });
      if (cropped?.buffer && cropped.buffer.length > 0) {
        return {
          ok: true,
          bvid,
          cid,
          title: v.title,
          cropped: true,
          transformedBy: cropped.transformedBy || 'server',
          ...(matchedTimeSec !== null ? { matchedTimeSec, matchedTime: formatSecLabel(matchedTimeSec) } : {}),
          cropBox,
          frames,
          visual: {
            mode: 'crop',
            mimeType: cropped.contentType || 'image/jpeg',
            bytes: cropped.buffer.length,
            base64: cropped.buffer.toString('base64'),
          },
        };
      }
    }

    // Fallback when arbitrary crop isn't supported (e.g., Netlify Image CDN or CF quota exceeded):
    // Still attempt bottom black-bar top-trim if available, and return full sheet + exact cropBox coordinates.
    let fallbackBuf = sheetBuf;
    let fallbackMime = contentType.includes('png') ? 'image/png' : contentType.includes('webp') ? 'image/webp' : 'image/jpeg';
    let trimmedBy = '';
    const usedRows = tsSlice.length > 0 ? Math.min(rows, Math.ceil(tsSlice.length / cols)) : rows;
    if (typeof cropImageImpl === 'function' && usedRows > 0 && usedRows < rows) {
      const trimmed = await cropImageImpl({
        imageUrl: sheetUrl,
        bytes: sheetBuf,
        left: 0,
        top: 0,
        width: srcW,
        height: usedRows * cellH,
        srcWidth: srcW,
        srcHeight: srcH,
        format: 'image/jpeg',
        quality: 85,
      });
      if (trimmed?.buffer && trimmed.buffer.length > 0) {
        fallbackBuf = trimmed.buffer;
        fallbackMime = trimmed.contentType || fallbackMime;
        trimmedBy = trimmed.transformedBy || '';
      }
    }

    return {
      ok: true,
      bvid,
      cid,
      title: v.title,
      cropped: false,
      fallback: 'full_sheet',
      ...(trimmedBy ? { trimmedBlackBarsBy: trimmedBy } : {}),
      ...(matchedTimeSec !== null ? { matchedTimeSec, matchedTime: formatSecLabel(matchedTimeSec) } : {}),
      cropBox,
      frames,
      sheetUrl,
      note: '当前部署环境未启用服务端任意区域裁剪（Cloudflare Workers 需配置 [images] binding = "IMAGES"，或使用带 FFmpeg 的 Cloud Run），已回退返回雪碧图与目标区域精确坐标 cropBox，可直接利用本地工具按 cropBox（left/top/width/height）裁剪放大',
      visual: {
        mode: 'grid_fallback',
        mimeType: fallbackMime,
        bytes: fallbackBuf.length,
        base64: fallbackBuf.toString('base64'),
      },
    };
  }

  async function fetchAudioStream({ bvid = '', cid = '', compress = false } = {}) {
    const cleanBvid = String(bvid || '').trim();
    const cleanCid = String(cid || '').trim();
    if (!/^BV[0-9A-Za-z]{6,16}$/.test(cleanBvid) || !/^\d{1,15}$/.test(cleanCid)) {
      throw new Error('bvid 或 cid 参数无效');
    }
    const cred = loadStoredCred();
    const referer = `https://www.bilibili.com/video/${cleanBvid}/`;
    const playRes = await fetchImpl(`${API_ORIGIN}/x/player/playurl?bvid=${encodeURIComponent(cleanBvid)}&cid=${encodeURIComponent(cleanCid)}&fnval=16`, {
      headers: await buildHeaders(cred, referer),
      signal: AbortSignal.timeout(12_000),
    });
    const playJson = await readResponseExactJson(playRes).catch(() => ({}));
    const audios = Array.isArray(playJson?.data?.dash?.audio) ? playJson.data.dash.audio : [];
    if (!audios.length) {
      throw new Error('未获取到该视频的 DASH 音频流');
    }
    const picked = [...audios].sort((a, b) => Number(a.bandwidth || 0) - Number(b.bandwidth || 0))[0];
    const candidates = [picked.baseUrl || picked.base_url, ...(Array.isArray(picked.backupUrl) ? picked.backupUrl : [])].filter(Boolean).map(String);

    const timelengthMs = Number(playJson?.data?.timelength || 0);
    const bandwidthBps = Number(picked.bandwidth || 0);
    const estimatedBytes = timelengthMs > 0 && bandwidthBps > 0
      ? Math.round((timelengthMs / 1000) * (bandwidthBps / 8))
      : 0;
    const DIRECT_MAX_BYTES = 12 * 1024 * 1024;
    const preferCompress = Boolean(compress) || (estimatedBytes > DIRECT_MAX_BYTES && typeof transcodeAudioImpl === 'function');

    // 1) Normal/short videos: try direct CDN passthrough first (zero Cloud Run egress)
    if (!preferCompress) {
      for (const cdnUrl of candidates) {
        try {
          const directRes = await directFetchImpl(cdnUrl, {
            headers: {
              'user-agent': DEFAULT_UA,
              referer: 'https://www.bilibili.com/',
              range: 'bytes=0-26214399',
            },
            signal: AbortSignal.timeout(20_000),
          });
          if (directRes.ok || directRes.status === 206) {
            return new Response(directRes.body, {
              status: 200,
              headers: {
                'content-type': String(picked.mimeType || 'audio/mp4'),
                'cache-control': 'private, max-age=300',
                'x-bili-audio-mode': 'direct',
              },
            });
          }
          try { await directRes.body?.cancel(); } catch {}
        } catch {}
      }
    }

    // 2) Fallback (direct CDN failed) or large audio (>12MB) or explicit compress=1:
    //    transcode on Cloud Run with FFmpeg (24k mono AAC in fragmented MP4 / .m4a)
    if (typeof transcodeAudioImpl === 'function') {
      try {
        const tcRes = await transcodeAudioImpl({
          urls: candidates,
          referer: 'https://www.bilibili.com/',
          bitrate: '24k',
        });
        if (tcRes && tcRes.ok) {
          return new Response(tcRes.body, {
            status: 200,
            headers: {
              'content-type': String(tcRes.headers.get('content-type') || 'audio/mp4'),
              'cache-control': 'private, max-age=300',
              'x-bili-audio-mode': 'cloudrun-ffmpeg',
            },
          });
        }
      } catch {}
    }

    // 3) Final fallback: raw proxied stream via fetchImpl (Read Proxy / Home Proxy)
    let lastStatus = 502;
    for (const cdnUrl of candidates) {
      const res = await fetchImpl(cdnUrl, {
        headers: {
          'user-agent': DEFAULT_UA,
          referer: 'https://www.bilibili.com/',
          range: 'bytes=0-26214399',
          'x-bili-proxy-mode': 'proxy',
        },
        signal: AbortSignal.timeout(25_000),
      });
      if (res.ok || res.status === 206) {
        return new Response(res.body, {
          status: 200,
          headers: {
            'content-type': String(picked.mimeType || 'audio/mp4'),
            'cache-control': 'private, max-age=300',
            'x-bili-audio-mode': 'proxy-raw',
          },
        });
      }
      lastStatus = res.status;
      try { await res.body?.cancel(); } catch {}
    }
    throw new Error(`拉取 B 站音频流失败（HTTP ${lastStatus}）`);
  }

  const VIDEO_SEARCH_ORDERS = new Set(['totalrank', 'click', 'pubdate', 'dm', 'stow']);
  const USER_SEARCH_ORDERS = new Set(['default', 'fans', 'level']);
  const USER_VIDEO_ORDERS = new Set(['pubdate', 'click', 'stow']);

  function normalizeImageUrl(raw) {
    const u = String(raw || '').trim();
    if (!u) return '';
    if (u.startsWith('//')) return `https:${u}`;
    return u.replace(/^http:\/\//i, 'https://');
  }

  function parseUserMid(target) {
    const raw = String(target || '').trim();
    const spaceMatch = raw.match(/space\.bilibili\.com\/(\d{1,20})/i);
    const mid = spaceMatch ? spaceMatch[1] : raw.replace(/^uid\s*[:：]?\s*/i, '').trim();
    if (!SAFE_MID_RE.test(mid)) {
      throw new Error('无效的用户 UID 或空间链接（示例：123456 或 https://space.bilibili.com/123456）');
    }
    return mid;
  }

  async function searchVideos(keyword, { page = 1, limit = 10, order = 'totalrank' } = {}) {
    const kw = String(keyword || '').trim();
    if (!kw) throw new Error('搜索关键词不能为空');
    const cred = loadStoredCred();
    const nav = await getNav({ cred });
    if (!nav?.data?.wbi_img) {
      throw new Error(`无法获取 B 站 WBI 签名密钥：${nav?.message || '请先在控制台扫码登录 B 站账号'}`);
    }
    const pn = Math.max(1, Math.round(Number(page) || 1));
    const ps = Math.min(25, Math.max(1, Math.round(Number(limit) || 10)));
    const normOrder = VIDEO_SEARCH_ORDERS.has(String(order || '').trim()) ? String(order).trim() : 'totalrank';
    const q = signWbi(
      {
        search_type: 'video',
        keyword: kw.slice(0, 80),
        page: pn,
        page_size: ps,
        order: normOrder,
      },
      nav.data.wbi_img,
      now(),
    );
    const res = await apiGetJson(`${API_ORIGIN}/x/web-interface/wbi/search/type?${q}`, {
      cred,
      referer: 'https://search.bilibili.com/',
    });
    if (res?.code !== 0) {
      throw new Error(`搜索失败：${res?.message || `code=${res?.code}`}`);
    }
    const list = Array.isArray(res?.data?.result) ? res.data.result : [];
    return {
      ok: true,
      keyword: kw,
      page: pn,
      order: normOrder,
      items: list.slice(0, ps).map((row) => ({
        bvid: String(row.bvid ?? ''),
        aid: String(row.aid ?? ''),
        title: String(row.title ?? '').replace(/<[^>]+>/g, '').trim(),
        author: String(row.author ?? ''),
        mid: String(row.mid ?? ''),
        play: Number(row.play ?? 0),
        danmaku: Number(row.video_review ?? row.danmaku ?? 0),
        duration: String(row.duration ?? ''),
        description: String(row.description ?? '').slice(0, 200),
        url: row.bvid ? `https://www.bilibili.com/video/${row.bvid}` : '',
      })),
    };
  }

  async function searchUsers(keyword, { page = 1, limit = 8, order = 'default' } = {}) {
    const kw = String(keyword || '').trim();
    if (!kw) throw new Error('搜索关键词不能为空');
    const cred = loadStoredCred();
    const nav = await getNav({ cred });
    if (!nav?.data?.wbi_img) {
      throw new Error(`无法获取 B 站 WBI 签名密钥：${nav?.message || '请先在控制台扫码登录 B 站账号'}`);
    }
    const pn = Math.max(1, Math.round(Number(page) || 1));
    const ps = Math.min(25, Math.max(1, Math.round(Number(limit) || 8)));
    const normOrder = USER_SEARCH_ORDERS.has(String(order || '').trim()) ? String(order).trim() : 'default';
    const wbiParams = {
      search_type: 'bili_user',
      keyword: kw.slice(0, 80),
      page: pn,
      page_size: ps,
      order_sort: 0,
      user_type: 0,
      ...(normOrder !== 'default' ? { order: normOrder } : {}),
    };
    const q = signWbi(wbiParams, nav.data.wbi_img, now());
    const res = await apiGetJson(`${API_ORIGIN}/x/web-interface/wbi/search/type?${q}`, {
      cred,
      referer: 'https://search.bilibili.com/',
    });
    if (res?.code !== 0) {
      throw new Error(`搜索用户失败：${res?.message || `code=${res?.code}`}`);
    }
    const list = Array.isArray(res?.data?.result) ? res.data.result : [];
    return {
      ok: true,
      keyword: kw,
      page: pn,
      order: normOrder,
      items: list.slice(0, ps).map((row) => {
        const mid = String(row.mid ?? '');
        const officialDesc = String(row.official_verify?.desc || '').trim();
        const recentVideos = Array.isArray(row.res)
          ? row.res.slice(0, 3).map((v) => ({
              bvid: String(v.bvid ?? ''),
              title: String(v.title ?? '').replace(/<[^>]+>/g, '').trim(),
              play: String(v.play ?? ''),
              duration: String(v.duration ?? ''),
            }))
          : [];
        return {
          mid,
          name: String(row.uname ?? '').replace(/<[^>]+>/g, '').trim(),
          sign: String(row.usign ?? '').trim(),
          level: Number(row.level ?? 0),
          fans: Number(row.fans ?? 0),
          videos: Number(row.videos ?? 0),
          face: normalizeImageUrl(row.upic),
          spaceUrl: mid ? `https://space.bilibili.com/${mid}` : '',
          ...(officialDesc ? { official: officialDesc } : {}),
          ...(recentVideos.length > 0 ? { recentVideos } : {}),
        };
      }),
    };
  }

  async function getUserVideos(target, { page = 1, limit = 10, order = 'pubdate', keyword = '' } = {}) {
    const mid = parseUserMid(target);
    const cred = loadStoredCred();
    const nav = await getNav({ cred });
    if (!nav?.data?.wbi_img) {
      throw new Error(`无法获取 B 站 WBI 签名密钥：${nav?.message || '请先在控制台扫码登录 B 站账号'}`);
    }
    const pn = Math.max(1, Math.round(Number(page) || 1));
    const ps = Math.min(30, Math.max(1, Math.round(Number(limit) || 10)));
    const normOrder = USER_VIDEO_ORDERS.has(String(order || '').trim()) ? String(order).trim() : 'pubdate';
    const kw = String(keyword || '').trim().slice(0, 80);
    const q = signWbi(
      {
        mid,
        ps,
        pn,
        tid: 0,
        order: normOrder,
        keyword: kw,
        platform: 'web',
        web_location: '1550101',
        order_avoided: 'true',
        dm_img_list: '[]',
        dm_img_str: 'V2ViR0wgMS4wIChPcGVuR0wgRVMgMi4wIENocm9taXVtKQ',
        dm_cover_img_str: 'QU5HTEUgKEdvb2dsZSwgVnVsa2FuIDEuMy4wIChTd2lmdFNoYWRlciBEZXZpY2UgKFN1Ynplcm8pICgweDAwMDBDMERFKSksIFN3aWZ0U2hhZGVyIGRyaXZlcilHb29nbGUgSW5jLiAoR29vZ2xlKQ',
      },
      nav.data.wbi_img,
      now(),
    );
    const res = await apiGetJson(`${API_ORIGIN}/x/space/wbi/arc/search?${q}`, {
      cred,
      referer: `https://space.bilibili.com/${mid}/video`,
    });
    if (res?.code !== 0) {
      throw new Error(`获取 UP 主投稿列表失败：${res?.message || `code=${res?.code}`}`);
    }
    const vlist = Array.isArray(res?.data?.list?.vlist) ? res.data.list.vlist : [];
    const total = Number(res?.data?.page?.count ?? vlist.length);
    return {
      ok: true,
      mid,
      page: pn,
      limit: ps,
      order: normOrder,
      ...(kw ? { keyword: kw } : {}),
      total,
      spaceUrl: `https://space.bilibili.com/${mid}/video`,
      items: vlist.slice(0, ps).map((row) => ({
        bvid: String(row.bvid ?? ''),
        aid: String(row.aid ?? ''),
        title: String(row.title ?? '').trim(),
        author: String(row.author ?? ''),
        play: Number(row.play ?? 0),
        danmaku: Number(row.video_review ?? 0),
        comment: Number(row.comment ?? 0),
        duration: String(row.length ?? ''),
        createdAt: row.created ? new Date(Number(row.created) * 1000).toISOString() : '',
        description: String(row.description ?? '').slice(0, 200),
        url: row.bvid ? `https://www.bilibili.com/video/${row.bvid}` : '',
      })),
    };
  }

  // ── 收件箱（回复我的 / @我的）与私信读写 ───────────────────────────────────
  async function resolveCommentTextFromThread({ cred, businessId, oid, root, parent, mid }) {
    if (!oid || !mid) return '';
    const replyType = [11, 17].includes(Number(businessId)) ? Number(businessId) : 1;
    const threadRoot = root && String(root) !== '0' ? String(root) : String(parent || '');
    if (!threadRoot) return '';
    const url = `${API_ORIGIN}/x/v2/reply/reply?type=${replyType}&oid=${encodeURIComponent(oid)}&root=${encodeURIComponent(threadRoot)}&ps=20&pn=1`;
    const res = await apiGetJson(url, { cred });
    if (res?.code !== 0 || !res?.data) return '';
    const list = [];
    if (res.data.root) list.push(res.data.root);
    if (Array.isArray(res.data.replies)) list.push(...res.data.replies);
    const byUser = list.filter((r) => String(r?.mid ?? r?.member?.mid ?? '') === String(mid));
    if (!byUser.length) return '';
    const exactHit = parent
      ? (byUser.find((r) => String(r?.rpid_str ?? r?.rpid ?? '') === String(parent))
        || [...byUser].reverse().find((r) => String(r?.parent_str ?? r?.parent ?? '') === String(parent)))
      : null;
    const picked = exactHit || byUser[byUser.length - 1];
    return String(picked?.content?.message ?? '').trim().slice(0, 400);
  }

  async function getInbox({ kind = 'all', limit = 15 } = {}) {
    const cred = loadStoredCred();
    if (!cred) throw new BiliAuthError('尚未连接 B 站账号，请先在控制台「B站接入」页扫码登录');
    const kinds = kind === 'all' ? ['reply', 'at', 'like'] : [kind];
    if (!kinds.every(k => ['reply', 'at', 'like'].includes(k))) throw new Error('未知通知类型');
    const items = [];
    for (const k of kinds) {
      const res = await apiGetJson(`${API_ORIGIN}/x/msgfeed/${k}?platform=web&build=0&mobi_app=web`, { cred });
      if (res?.code !== 0) {
        throw new Error(`读取收件箱(${k})失败：${res?.message || `code=${res?.code}`}`);
      }
      const rows = k === 'like' ? res.data?.total?.items ?? res.data?.items : res.data?.items;
      for (const it of Array.isArray(rows) ? rows : []) {
        const user = it.user ?? it.users?.[0];
        const ts = Number(it.reply_time ?? it.at_time ?? it.like_time ?? 0);
        const uri = String(it.item?.native_uri || it.item?.uri || '');
        let rootId = String(it.item?.root_id ?? '');
        if ((!rootId || rootId === '0') && k === 'at' && uri.includes('?')) {
          try {
            rootId = String(new URLSearchParams(uri.split('?')[1]).get('comment_root_id') || '');
          } catch {}
        }
        const oid = String(it.item?.subject_id ?? '');
        const parent = String(it.item?.source_id ?? '');
        const mid = String(user?.mid ?? '');
        const businessId = Number(it.item?.business_id ?? 1);
        let content = String(it.item?.source_content ?? '').trim().slice(0, 400);
        if (k === 'like') {
          content = [it.item?.business || '点赞', content].filter(Boolean).join(' · ');
        } else if (!content && oid && mid) {
          try {
            content = await resolveCommentTextFromThread({ cred, businessId, oid, root: rootId, parent, mid });
          } catch {}
        }
        items.push({
          kind: k,
          id: String(it.id ?? ''),
          ts,
          timeText: ts
            ? new Date(ts * 1000).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' })
            : '',
          mid,
          uname: String(user?.nickname ?? user?.name ?? ''),
          content: content || '（请回读原帖评论楼层查看详情）',
          targetTitle: String(it.item?.title ?? '').trim().slice(0, 160),
          businessId,
          oid,
          root: rootId,
          parent,
          bvid: BV_RE.exec(uri)?.[1] || '',
          uri: String(it.item?.uri ?? ''),
        });
      }
    }
    items.sort((a, b) => b.ts - a.ts);
    const maxItems = Math.min(40, Math.max(1, Number(limit) || 15));
    return { ok: true, count: Math.min(items.length, maxItems), items: items.slice(0, maxItems) };
  }

  async function getDmHistory(talkerMid, { limit = 20 } = {}) {
    const mid = String(talkerMid || '').trim();
    if (!SAFE_MID_RE.test(mid)) throw new Error('对方 B 站 UID 格式无效');
    const cred = loadStoredCred();
    if (!cred) throw new BiliAuthError('尚未连接 B 站账号，请先在控制台「B站接入」页扫码登录');
    const nav = await getNav({ cred });
    if (!nav?.data?.wbi_img) {
      throw new Error(`无法获取私信签名密钥：${nav?.message || '登录态可能已失效'}`);
    }
    const count = Math.min(50, Math.max(1, Math.trunc(Number(limit) || 20)));
    const size = Math.max(5, count);
    const q = signWbi({ talker_id: mid, session_type: 1, size, begin_seqno: 0 }, nav.data.wbi_img, now());
    const headers = await buildHeaders(cred, 'https://message.bilibili.com/');
    await throttle();
    const res = await fetchImpl(`${VC_ORIGIN}/svr_sync/v1/svr_sync/fetch_session_msgs?${q}`, {
      headers,
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`读取私信失败（HTTP ${res.status}）`);
    const body = await readResponseExactJson(res);
    if (body?.code !== 0) {
      throw new Error(`读取私信失败：${body?.message || `code=${body?.code}`}`);
    }
    const rawList = Array.isArray(body?.data?.messages) ? body.data.messages : [];
    const normalized = rawList.map(normalizeDmRow);
    const withdrawnSet = new Set(normalized.filter((r) => r.type === 5 && r.withdrawnKey).map((r) => r.withdrawnKey));
    const visible = normalized
      .filter((r) => r.type !== 5 && !withdrawnSet.has(r.key))
      .sort((a, b) => a.ts - b.ts);
    return {
      ok: true,
      talkerMid: mid,
      selfMid: String(nav.data?.mid || cred.mid || ''),
      messages: visible.slice(-count),
    };
  }

  function validateExternalImageUrl(rawUrl) {
    let u;
    try {
      u = new URL(String(rawUrl || '').trim());
    } catch {
      throw new Error('图片 URL 格式无效');
    }
    if (u.protocol !== 'https:') {
      throw new Error('安全限制：图片 URL 仅允许 https:// 协议');
    }
    if (u.username || u.password) {
      throw new Error('安全限制：图片 URL 不允许包含认证凭据');
    }
    const host = u.hostname.toLowerCase().replace(/\.+$/, '');
    if (
      !host
      || !host.includes('.')
      || host === 'localhost'
      || host.endsWith('.localhost')
      || host.endsWith('.local')
      || host.endsWith('.internal')
      || host.endsWith('.arpa')
      || host.includes(':')
      || host.startsWith('[')
    ) {
      throw new Error(`安全限制：禁止访问内网或本地主机 (${host || 'unknown'})`);
    }
    // Reject all IPv4 literals (and decimal/octal/hex numeric IP forms) to prevent direct private/metadata IP SSRF
    if (/^\d+(?:\.\d+){0,3}$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
      throw new Error(`安全限制：禁止直接通过 IP 地址拉取图片 (${host})`);
    }
    return u;
  }

  async function fetchExternalImageSafe(initialUrl, maxBytes = 5 * 1024 * 1024) {
    let currentUrl = validateExternalImageUrl(initialUrl).href;
    let res;
    for (let hop = 0; hop < 4; hop++) {
      res = await fetch(currentUrl, {
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        try { await res.body?.cancel(); } catch {}
        if (!loc || hop === 3) {
          throw new Error('图片 URL 重定向次数过多或目标无效');
        }
        const nextUrl = new URL(loc, currentUrl).href;
        currentUrl = validateExternalImageUrl(nextUrl).href;
        continue;
      }
      break;
    }

    if (!res || !res.ok) {
      try { await res?.body?.cancel(); } catch {}
      throw new Error(`拉取图片 URL 失败（HTTP ${res?.status || 'unknown'}）`);
    }
    const ct = (res.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
    if (!ct || !ct.startsWith('image/')) {
      try { await res.body?.cancel(); } catch {}
      throw new Error(`目标 URL 不是图片类型（${ct || 'unknown'}）`);
    }
    const cl = Number(res.headers.get('content-length') || '0');
    if (cl > maxBytes) {
      try { await res.body?.cancel(); } catch {}
      throw new Error(`图片体积过大（${(cl / 1024 / 1024).toFixed(2)} MB），请压缩到 5 MB 以内`);
    }

    if (!res.body) {
      const ab = await res.arrayBuffer();
      if (ab.byteLength > maxBytes) {
        throw new Error(`图片体积过大（${(ab.byteLength / 1024 / 1024).toFixed(2)} MB），请压缩到 5 MB 以内`);
      }
      return { bytes: new Uint8Array(ab), mimeType: ct };
    }

    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error('图片体积超过 5 MB 上限，已中止下载');
        }
        chunks.push(value);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }

    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return { bytes: out, mimeType: ct };
  }

  async function uploadImage(source) {
    const raw = String(source || '').trim();
    if (!raw) throw new Error('图片输入为空');

    const cred = loadStoredCred();
    if (!cred || !cred.sessdata || !cred.bili_jct) {
      throw new BiliAuthError('尚未连接 B 站账号，请先登录');
    }

    let bytes;
    let mimeType = 'image/png';
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
      const fetched = await fetchExternalImageSafe(raw, 5 * 1024 * 1024);
      bytes = fetched.bytes;
      mimeType = fetched.mimeType;
    } else {
      let b64 = raw;
      const dataMatch = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/i.exec(raw);
      if (dataMatch) {
        mimeType = dataMatch[1].toLowerCase();
        b64 = dataMatch[2];
      }
      const cleanB64 = b64.replace(/\s+/g, '');
      if (Math.ceil((cleanB64.length * 3) / 4) > 5 * 1024 * 1024 + 4) {
        throw new Error('图片 Base64 体积超过 5 MB 上限，请压缩后重试');
      }
      const bin = atob(cleanB64);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    }

    if (!bytes.length) throw new Error('图片内容为空');
    if (bytes.length > 5 * 1024 * 1024) {
      throw new Error(`图片体积过大（${(bytes.length / 1024 / 1024).toFixed(2)} MB），请压缩到 5 MB 以内`);
    }

    const ext = mimeType.includes('jpeg') || mimeType.includes('jpg') ? 'jpg' : mimeType.includes('webp') ? 'webp' : mimeType.includes('gif') ? 'gif' : 'png';
    const form = new FormData();
    form.append('file_up', new Blob([bytes], { type: mimeType }), `upload.${ext}`);
    form.append('biz', 'new_dyn');
    form.append('category', 'daily');
    form.append('csrf', cred.bili_jct);

    const headers = {
      ...(await buildHeaders(cred, 'https://www.bilibili.com/zh-Hans/')),
      origin: 'https://www.bilibili.com',
      'x-bili-proxy-mode': 'fast',
    };

    await throttle();
    let res;
    let lastUploadErr;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        res = await fetchImpl(withWebIQuery(`${API_ORIGIN}/x/dynamic/feed/draw/upload_bfs`), {
          method: 'POST',
          headers,
          body: form,
          signal: AbortSignal.timeout(15_000),
        });
        if (attempt === 0 && (res.status === 502 || res.status === 503 || res.status === 504)) {
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }
        lastUploadErr = null;
        break;
      } catch (err) {
        lastUploadErr = err;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }
      }
    }
    if (lastUploadErr) throw lastUploadErr;
    const j = await readResponseExactJson(res).catch(() => ({}));
    if (!res.ok || j?.code !== 0 || !j?.data?.image_url) {
      throw new Error(`B站图床上传失败：${j?.message || `HTTP ${res.status} code=${j?.code}`}`);
    }

    return {
      image_url: String(j.data.image_url),
      image_width: Number(j.data.image_width || 0),
      image_height: Number(j.data.image_height || 0),
      img_size: Number(j.data.img_size || Math.ceil(bytes.length / 1024)),
      bytes: bytes.length,
      imageType: ext,
    };
  }

  async function sendDm({ toMid, text = '', imagePath = '', imageUrl = '', imageBase64 = '', allowedMids = [], allowAll = false } = {}) {
    const receiver = String(toMid || '').trim();
    if (!SAFE_MID_RE.test(receiver)) {
      throw new Error('收信人 B 站 UID 格式无效');
    }
    if (!allowAll) {
      const allowSet = new Set(
        (Array.isArray(allowedMids) ? allowedMids : [])
          .map((x) => String(x || '').trim())
          .filter(Boolean),
      );
      if (allowSet.size === 0) {
        throw new Error('安全白名单拦截：尚未配置 BILI_OWNER_MID 或 BILI_ALLOW_MIDS，已拒绝发送私信');
      }
      if (!allowSet.has(receiver)) {
        throw new Error(`安全白名单拦截：目标 UID (${receiver}) 不在已授权的 B 站私信白名单内`);
      }
    }

    const msgText = String(text || '').trim();
    const imgPath = String(imagePath || imageUrl || imageBase64 || '').trim();
    if (!msgText && !imgPath) {
      throw new Error('私信文字与图片不能同时为空');
    }
    if (msgText.length > 500) {
      throw new Error(`私信单条不能超过 500 字（当前 ${msgText.length} 字）`);
    }

    const cred = loadStoredCred();
    if (!cred) throw new BiliAuthError('尚未连接 B 站账号，请先扫码登录');
    const nav = await getNav({ cred });
    const senderMid = String(nav?.data?.mid || cred.mid || '');
    if (!SAFE_MID_RE.test(senderMid)) {
      throw new BiliAuthError('B站登录态已失效，请重新扫码登录');
    }
    if (senderMid === receiver) {
      throw new Error('B站不支持给当前登录账号自己发送私信，请填写你自己的另一个主人 UID');
    }

    const headers = {
      ...(await buildHeaders(cred, 'https://message.bilibili.com/')),
      origin: 'https://message.bilibili.com',
      'content-type': 'application/x-www-form-urlencoded',
    };
    const devId = getStableDevId();
    const receipts = [];

    const postSingleMsg = async (msgType, contentJson) => {
      const form = new URLSearchParams();
      form.set('msg[sender_uid]', senderMid);
      form.set('msg[receiver_id]', receiver);
      form.set('msg[receiver_type]', '1');
      form.set('msg[msg_type]', String(msgType));
      form.set('msg[msg_status]', '0');
      form.set('msg[timestamp]', String(Math.floor(now() / 1000)));
      form.set('msg[dev_id]', devId);
      form.set('msg[new_face_version]', '1');
      form.set('msg[content]', contentJson);
      form.set('csrf', cred.bili_jct);
      form.set('csrf_token', cred.bili_jct);

      await throttle();
      const res = await fetchImpl(withWebIQuery(`${VC_ORIGIN}/web_im/v1/web_im/send_msg`), {
        method: 'POST',
        headers,
        body: form.toString(),
        signal: AbortSignal.timeout(20_000),
      });
      const j = await readResponseExactJson(res).catch(() => ({}));
      if (!res.ok || j?.code !== 0) {
        throw new Error(`B站私信发送失败：${j?.message || `HTTP ${res.status} code=${j?.code}`}`);
      }
      return String(j?.data?.msg_key ?? j?.data?.msg_seqno ?? 'ok');
    };

    if (msgText) {
      receipts.push(await postSingleMsg(1, JSON.stringify({ content: msgText })));
    }
    if (imgPath) {
      const pic = await uploadImage(imgPath);
      receipts.push(
        await postSingleMsg(
          2,
          JSON.stringify({
            url: pic.image_url,
            width: pic.image_width,
            height: pic.image_height,
            imageType: pic.imageType,
            original: 1,
            size: pic.bytes,
          }),
        ),
      );
    }

    return {
      ok: true,
      senderMid,
      toMid: receiver,
      receipts,
    };
  }

  async function reportVideoWatch({ aid = '', bvid = '', cid = '', durationSec = 0, cred } = {}) {
    if (!cred?.sessdata || !cred?.bili_jct) return false;
    let resolvedAid = String(aid || '').trim();
    let resolvedBvid = String(bvid || '').trim();
    let resolvedCid = String(cid || '').trim();
    let resolvedDuration = Number(durationSec) || 0;

    if (!resolvedCid && (resolvedBvid || resolvedAid)) {
      try {
        const viewQuery = resolvedBvid
          ? `bvid=${encodeURIComponent(resolvedBvid)}`
          : `aid=${encodeURIComponent(resolvedAid)}`;
        const viewRes = await apiGetJson(`${API_ORIGIN}/x/web-interface/view?${viewQuery}`, {
          cred,
          referer: resolvedBvid ? `https://www.bilibili.com/video/${resolvedBvid}/` : 'https://www.bilibili.com/',
          useCache: true,
        });
        if (viewRes?.code === 0 && viewRes?.data) {
          resolvedAid = resolvedAid || String(viewRes.data.aid || '');
          resolvedBvid = resolvedBvid || String(viewRes.data.bvid || '');
          resolvedCid = String(viewRes.data.cid || viewRes.data.pages?.[0]?.cid || '');
          resolvedDuration = resolvedDuration || Number(viewRes.data.duration || viewRes.data.pages?.[0]?.duration || 0);
        }
      } catch {
        return false;
      }
    }

    if (!resolvedAid || !resolvedCid) return false;

    const playedTime = resolvedDuration > 0
      ? Math.max(5, Math.min(Math.floor(resolvedDuration * 0.35), 45))
      : 20;
    const startTs = Math.max(1, Math.floor(now() / 1000) - playedTime);
    const referer = resolvedBvid ? `https://www.bilibili.com/video/${resolvedBvid}/` : 'https://www.bilibili.com/';

    try {
      const headers = {
        ...(await buildHeaders(cred, referer)),
        origin: 'https://www.bilibili.com',
        'content-type': 'application/x-www-form-urlencoded',
      };
      const form = new URLSearchParams({
        aid: resolvedAid,
        cid: resolvedCid,
        ...(resolvedBvid ? { bvid: resolvedBvid } : {}),
        ...(cred.mid || cred.dedeUserId ? { mid: String(cred.mid || cred.dedeUserId) } : {}),
        csrf: cred.bili_jct,
        played_time: String(playedTime),
        real_played_time: String(playedTime),
        realtime: String(playedTime),
        start_ts: String(startTs),
        type: '3',
        dt: '2',
        play_type: '0',
      });
      await throttle();
      const res = await fetchImpl(`${API_ORIGIN}/x/click-interface/web/heartbeat`, {
        method: 'POST',
        headers,
        body: form.toString(),
        signal: AbortSignal.timeout(5_000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async function verifyCommentAfterTimeout({ type = '1', oid, root = '', mid = '', message = '', cred, referer = 'https://www.bilibili.com/', sinceSec = 0 }) {
    if (!oid || !message) return { status: 'unknown' };
    try {
      const headers = await buildHeaders(cred, referer);
      const url = root
        ? `${API_ORIGIN}/x/v2/reply/reply?type=${encodeURIComponent(type)}&oid=${encodeURIComponent(oid)}&root=${encodeURIComponent(root)}&pn=1&ps=20`
        : `${API_ORIGIN}/x/v2/reply/main?type=${encodeURIComponent(type)}&oid=${encodeURIComponent(oid)}&mode=2&next=0`;
      const res = await fetchImpl(url, {
        headers,
        signal: AbortSignal.timeout(6_000),
      });
      if (!res.ok) return { status: 'unknown' };
      const j = await readResponseExactJson(res).catch(() => null);
      if (j?.code !== 0 || !Array.isArray(j?.data?.replies)) {
        return { status: 'unknown' };
      }
      const cleanMid = String(mid || '').trim();
      const cleanMsg = String(message || '').trim();
      const hit = j.data.replies.find((r) => {
        if (cleanMid && String(r?.mid ?? '') !== cleanMid) return false;
        if (Number(r?.ctime || 0) < sinceSec) return false;
        return String(r?.content?.message ?? '').trim() === cleanMsg;
      });
      if (hit) {
        const rpid = String(hit.rpid_str ?? hit.rpid ?? '');
        if (rpid) return { status: 'found', rpid };
      }
      // A first page can be incomplete or lag behind a successful write.
      return { status: 'unknown' };
    } catch {
      return { status: 'unknown' };
    }
  }

  async function sendComment({
    bvid = '',
    oid = '',
    type = 1,
    root = '',
    parent = '',
    message = '',
    imagePath = '',
    imageUrl = '',
    imageBase64 = '',
    dailyLimit = 50,
    hourlyLimit = 10,
    cooldownSec = 300,
  } = {}) {
    const msg = String(message || '').trim();
    if (!msg) throw new Error('评论内容不能为空');
    if (msg.length > 1000) throw new Error(`评论长度不能超过 1000 字（当前 ${msg.length} 字）`);

    const quota = getTodayQuota(dailyLimit, hourlyLimit);
    checkCommentQuota(quota, dailyLimit, hourlyLimit, cooldownSec);

    const cred = loadStoredCred();
    if (!cred) throw new BiliAuthError('尚未连接 B 站账号，请先扫码登录');
    const nav = await getNav({ cred });
    if (!nav?.data?.isLogin || !nav?.data?.wbi_img) {
      throw new BiliAuthError('B站登录态已失效，请重新扫码登录');
    }

    let resolvedOid = String(oid || '').trim();
    let resolvedBvid = String(bvid || '').trim();
    let resolvedCid = '';
    let resolvedDuration = 0;
    if (!resolvedOid && resolvedBvid) {
      const v = await readVideo(resolvedBvid, { includeSubtitles: false, includeComments: false, includeDanmaku: false, includeAudio: false });
      resolvedOid = v.aid;
      resolvedBvid = v.bvid;
      resolvedCid = String(v.cid || '');
      resolvedDuration = Number(v.durationSec || 0);
    }
    if (!resolvedOid) {
      throw new Error('缺少目标视频 BV 号或评论区 oid');
    }

    if (String(type || 1) === '1') {
      await reportVideoWatch({
        aid: resolvedOid,
        bvid: resolvedBvid,
        cid: resolvedCid,
        durationSec: resolvedDuration,
        cred,
      });
    }

    let resolvedRoot = String(root || '').trim();
    const resolvedParent = String(parent || '').trim();
    if (resolvedParent && (!resolvedRoot || resolvedRoot === '0')) {
      resolvedRoot = resolvedParent;
    }

    const params = {
      plat: '1',
      oid: resolvedOid,
      type: String(type || 1),
      message: msg,
      at_name_to_mid: '{}',
      gaia_source: 'main_web',
      csrf: cred.bili_jct,
      statistics: JSON.stringify({ appId: 182, platform: 5 }),
    };
    if (resolvedRoot) params.root = resolvedRoot;
    if (resolvedParent) params.parent = resolvedParent;

    const imgPath = String(imagePath || imageUrl || imageBase64 || '').trim();
    if (imgPath) {
      const pic = await uploadImage(imgPath);
      params.pictures = JSON.stringify([
        {
          img_src: pic.image_url,
          img_width: pic.image_width,
          img_height: pic.image_height,
          img_size: pic.img_size,
        },
      ]);
    }

    const replyQueryParams = {
      'x-bili-locale-json': JSON.stringify({ c_locale: { language: 'zh', script: 'Hans' }, always_translate: false }),
      'x-bili-device-req-json': JSON.stringify({ platform: 'web', device: 'pc', spmid: '333.788', mobi_app: 'web_i' }),
      ...buildDmImgParams(now()),
    };
    const signedReplyQuery = signWbi(replyQueryParams, nav.data.wbi_img, now());
    const postUrl = `${API_ORIGIN}/x/v2/reply/add?${signedReplyQuery}`;

    const referer = resolvedBvid ? `https://www.bilibili.com/zh-Hans/video/${resolvedBvid}/` : 'https://www.bilibili.com/zh-Hans';
    const headers = {
      ...(await buildHeaders(cred, referer)),
      accept: '*/*',
      'accept-language': 'zh-CN,zh;q=0.9',
      origin: 'https://www.bilibili.com',
      'content-type': 'application/x-www-form-urlencoded',
    };

    const sendStartSec = Math.floor(now() / 1000) - 10;
    const { res, j, reserved, recovered } = await postWithQuota(
      quotaFile(),
      current => {
        const latest = getTodayQuota(dailyLimit, hourlyLimit, current);
        checkCommentQuota(latest, dailyLimit, hourlyLimit, cooldownSec);
        const at = now();
        return {
          date: latest.date, comments: latest.commentsUsed + 1,
          hourKey: latest.hourKey, hourlyComments: latest.commentsHourlyUsed + 1,
          lastCommentAt: at, updatedAt: new Date(at).toISOString(),
        };
      },
      postUrl,
      headers,
      new URLSearchParams(params).toString(),
      {
        verifyAfterRetryableError: () => verifyCommentAfterTimeout({
          type: String(type || 1),
          oid: resolvedOid,
          root: resolvedRoot,
          mid: cred.mid || cred.dedeUserId || '',
          message: msg,
          cred,
          referer,
          sinceSec: sendStartSec,
        }),
      },
    );
    let rpid = recovered?.rpid || '';
    if (!rpid) {
      if (!res?.ok || j?.code !== 0) {
        throw new Error(`评论发送失败：${j?.message || `HTTP ${res?.status} code=${j?.code}`}`);
      }
      rpid = String(j?.data?.rpid_str ?? j?.data?.rpid ?? '');
    }
    return {
      ok: true,
      rpid,
      oid: resolvedOid,
      bvid: resolvedBvid,
      url: resolvedBvid && rpid ? `https://www.bilibili.com/video/${resolvedBvid}/#reply${rpid}` : '',
      commentsUsed: reserved.comments,
      commentsLimit: dailyLimit,
      commentsHourlyUsed: reserved.hourlyComments,
      commentsHourlyLimit: hourlyLimit,
    };
  }

  // ── 后台增量轮询（带游标基线防历史重放） ───────────────────────────────────
  async function pollNewEvents(biliCfg = {}) {
    const cfg = normalizeBiliConfig(biliCfg);
    if (!cfg.enabled) return { dms: [], mentions: [] };
    const cred = loadStoredCred();
    if (!cred || banState.until > now()) return { dms: [], mentions: [] };

    const cursors = readJsonSafe(storage, cursorFile(), { dm: {}, inbox: { initialized: false, lastTs: 0, seenIds: [] } }) || {
      dm: {},
      inbox: { initialized: false, lastTs: 0, seenIds: [] },
    };
    cursors.dm = cursors.dm && typeof cursors.dm === 'object' ? cursors.dm : {};
    cursors.inbox = cursors.inbox && typeof cursors.inbox === 'object'
      ? cursors.inbox
      : { initialized: false, lastTs: 0, seenIds: [] };

    let dirty = false;
    const newDms = [];
    const newMentions = [];

    if (cfg.listenDm) {
      const watchMids = [...new Set([cfg.ownerMid, ...cfg.allowMids].filter((x) => SAFE_MID_RE.test(x)))];
      for (const mid of watchMids) {
        if (cred.mid && mid === cred.mid) continue;
        try {
          const hist = await getDmHistory(mid, { limit: 20 });
          const incoming = hist.messages.filter((m) => m.sender === mid);
          const cur = cursors.dm[mid];
          if (!cur || typeof cur.lastTs !== 'number') {
            // 首次为该 UID 建立静默游标基线：严格以服务端现有消息的最大时间戳为准（空会话设为 0），
            // 防止用户本机时钟快于 B 站服务器时钟时漏掉开启监听后刚收到的新消息！
            const maxTs = incoming.reduce((acc, m) => Math.max(acc, m.ts), 0);
            cursors.dm[mid] = {
              lastTs: maxTs,
              seenKeys: incoming.slice(-30).map((m) => m.key),
            };
            dirty = true;
            continue;
          }
          const seenSet = new Set(Array.isArray(cur.seenKeys) ? cur.seenKeys : []);
          const fresh = incoming.filter((m) => m.ts > cur.lastTs || (m.ts === cur.lastTs && !seenSet.has(m.key)));
          if (fresh.length > 0) {
            for (const m of fresh) {
              newDms.push({ talkerMid: mid, ...m });
              seenSet.add(m.key);
              if (m.ts > cur.lastTs) cur.lastTs = m.ts;
            }
            cur.seenKeys = [...seenSet].slice(-50);
            dirty = true;
          }
        } catch {}
      }
    }

    if (cfg.listenMentions) {
      try {
        const allowSet = new Set([cfg.ownerMid, ...cfg.allowMids].filter(Boolean));
        if (allowSet.size > 0) {
          const inbox = await getInbox({ kind: 'all', limit: 15 });
          const selfMid = cred.mid || '';
          const relevant = inbox.items.filter((it) => it.kind !== 'like' && it.mid && it.mid !== selfMid && allowSet.has(it.mid));
          if (!cursors.inbox.initialized) {
            const maxTs = relevant.reduce((acc, it) => Math.max(acc, it.ts), 0);
            cursors.inbox = {
              initialized: true,
              lastTs: maxTs,
              seenIds: relevant.slice(0, 30).map((it) => `${it.kind}:${it.id}`),
            };
            dirty = true;
          } else {
            const seenSet = new Set(Array.isArray(cursors.inbox.seenIds) ? cursors.inbox.seenIds : []);
            const fresh = relevant
              .filter((it) => {
                const uidKey = `${it.kind}:${it.id}`;
                return it.ts > cursors.inbox.lastTs || (it.ts === cursors.inbox.lastTs && !seenSet.has(uidKey));
              })
              .reverse();
            if (fresh.length > 0) {
              for (const it of fresh) {
                newMentions.push(it);
                seenSet.add(`${it.kind}:${it.id}`);
                if (it.ts > cursors.inbox.lastTs) cursors.inbox.lastTs = it.ts;
              }
              cursors.inbox.seenIds = [...seenSet].slice(-80);
              dirty = true;
            }
          }
        }
      } catch {}
    }

    if (dirty) {
      try { atomicWriteSecretJson(storage, cursorFile(), cursors); } catch {}
    }

    return { dms: newDms, mentions: newMentions };
  }

  /**
   * 0-Token 本地静默选题器：
   * 仅在作息时间窗内且未超日配额时搜索候选，过滤黑名单与历史已读视频后，
   * 预先提取好字幕 + 热评 + 九宫格雪碧图，最后一次性交付给上层唤醒大模型（绝不空转烧 Token，绝不自动点赞）。
   */
  async function runSilentRoamPick(biliCfg = {}, { force = false } = {}) {
    const cfg = normalizeBiliConfig(biliCfg);
    if (!force && !cfg.roamEnabled) {
      return { triggered: false, reason: 'roam_disabled' };
    }
    if (cfg.roamDailyMax <= 0) {
      return { triggered: false, reason: 'daily_max_zero' };
    }
    const nowDate = new Date(now());
    const bj = getBeijingTimeInfo();
    const todayStr = bj.date;
    if (!force && !isTimeInWindow(cfg.roamWindow, nowDate)) {
      return { triggered: false, reason: 'outside_window', window: cfg.roamWindow, beijingTime: bj.hhmm };
    }

    const store = readJsonSafe(storage, roamFile(), { date: todayStr, count: 0, seenBvids: [] }) || {
      date: todayStr,
      count: 0,
      seenBvids: [],
    };
    const usedToday = store.date === todayStr ? (Number(store.count) || 0) : 0;
    if (usedToday >= cfg.roamDailyMax) {
      return { triggered: false, reason: 'daily_quota_reached' };
    }
    if (banState.until > now()) {
      return { triggered: false, reason: 'ban_cooldown' };
    }

    const keywords = cfg.roamKeywords.length > 0 ? cfg.roamKeywords : ['哈基米'];
    const pickedKw = keywords[Math.floor(Math.random() * keywords.length)];
    const searchRes = await searchVideos(pickedKw, { page: 1, limit: 15 });
    const seenSet = new Set(Array.isArray(store.seenBvids) ? store.seenBvids : []);
    const blackLower = cfg.roamBlacklist.map((w) => w.toLowerCase());

    const candidates = (searchRes.items || []).filter((item) => {
      if (!item.bvid || seenSet.has(item.bvid)) return false;
      const hay = `${item.title} ${item.description || ''}`.toLowerCase();
      if (blackLower.some((bw) => bw && hay.includes(bw))) return false;
      return true;
    });

    if (candidates.length === 0) {
      return { triggered: false, reason: 'no_fresh_candidates', keyword: pickedKw };
    }

    const chosen = candidates[0];
    const detail = await readVideo(chosen.bvid, {
      visual: 'auto',
      maxSubtitleLines: 90,
      maxComments: 8,
    });

    // Recheck after the slow video fetch. Only the winning request returns the pick.
    let reason;
    const saved = await storage.updateJson(roamFile(), current => {
      const bjNow = getBeijingTimeInfo();
      const count = current.date === bjNow.date ? Number(current.count) || 0 : 0;
      const seen = Array.isArray(current.seenBvids) ? current.seenBvids : [];
      if (bjNow.isQuietHours) reason = 'outside_window';
      else if (count >= cfg.roamDailyMax) reason = 'daily_quota_reached';
      else if (seen.includes(chosen.bvid)) reason = 'no_fresh_candidates';
      else return {
        date: bjNow.date, count: count + 1, lastRoamAt: new Date(now()).toISOString(),
        lastBvid: chosen.bvid, seenBvids: [...seen, chosen.bvid].slice(-300),
      };
    });
    if (!saved) return { triggered: false, reason, keyword: pickedKw };
    return { triggered: true, keyword: pickedKw, video: detail, roamUsedToday: saved.count };
  }

  async function likeVideo({ target = '', bvid = '', hourlyLimit = 3, dailyLimit = 25 } = {}) {
    const cred = loadStoredCred();
    if (!cred) throw new BiliAuthError('尚未连接 B 站账号');
    const st = getLikeQuotaState({ videoHourlyLimit: hourlyLimit, videoDailyLimit: dailyLimit });
    if (st.videoHourlyUsed >= st.videoHourlyLimit) {
      throw new Error(`已达本小时视频点赞上限（${st.videoHourlyUsed}/${st.videoHourlyLimit}）`);
    }
    if (st.videoDailyUsed >= st.videoDailyLimit) {
      throw new Error(`已达今日视频点赞上限（${st.videoDailyUsed}/${st.videoDailyLimit}）`);
    }

    const parsed = parseVideoIdentifier(bvid || target);
    let resolvedBvid = parsed?.bvid || '';
    let resolvedAid = parsed?.aid || '';
    if (!resolvedBvid && resolvedAid) {
      const v = await readVideo(resolvedAid, { includeSubtitles: false, includeComments: false, includeDanmaku: false, includeAudio: false });
      resolvedBvid = v.bvid;
      resolvedAid = v.aid;
    }
    if (!resolvedBvid && !resolvedAid) {
      throw new Error('缺少有效视频 BV 号或 av 号');
    }

    await throttle();
    const headers = await buildHeaders(cred, resolvedBvid ? `https://www.bilibili.com/zh-Hans/video/${resolvedBvid}/` : 'https://www.bilibili.com/zh-Hans');
    headers.origin = 'https://www.bilibili.com';
    headers['content-type'] = 'application/x-www-form-urlencoded';
    const form = new URLSearchParams({ like: '1', csrf: cred.bili_jct });
    if (resolvedBvid) form.set('bvid', resolvedBvid);
    else form.set('aid', resolvedAid);

    const receipt = await postLike(videoLikeQuotaFile(), withWebIQuery(`${API_ORIGIN}/x/web-interface/archive/like`),
      headers, form, st.videoHourlyLimit, st.videoDailyLimit);
    return { ok: true, bvid: resolvedBvid, aid: resolvedAid, ...receipt };
  }

  async function likeComment({ target = '', oid = '', rpid = '', type = 1, hourlyLimit = 5, dailyLimit = 40 } = {}) {
    const cred = loadStoredCred();
    if (!cred) throw new BiliAuthError('尚未连接 B 站账号');
    const cleanRpid = String(rpid || '').trim();
    if (!/^\d{1,25}$/.test(cleanRpid)) {
      throw new Error('缺少有效的评论 rpid');
    }

    const st = getLikeQuotaState({ commentHourlyLimit: hourlyLimit, commentDailyLimit: dailyLimit });
    if (st.commentHourlyUsed >= st.commentHourlyLimit) {
      throw new Error(`已达本小时评论点赞上限（${st.commentHourlyUsed}/${st.commentHourlyLimit}）`);
    }
    if (st.commentDailyUsed >= st.commentDailyLimit) {
      throw new Error(`已达今日评论点赞上限（${st.commentDailyUsed}/${st.commentDailyLimit}）`);
    }

    let resolvedOid = String(oid || '').trim();
    if (!resolvedOid && target) {
      const v = await readVideo(target, { includeSubtitles: false, includeComments: false, includeDanmaku: false, includeAudio: false });
      resolvedOid = v.aid;
    }
    if (!resolvedOid) {
      throw new Error('缺少视频 aid 或 BV 号以解析评论区 oid');
    }

    await throttle();
    const headers = await buildHeaders(cred, 'https://www.bilibili.com/zh-Hans');
    headers.origin = 'https://www.bilibili.com';
    headers['content-type'] = 'application/x-www-form-urlencoded';
    const form = new URLSearchParams({
      type: String(type || 1),
      oid: resolvedOid,
      rpid: cleanRpid,
      action: '1',
      csrf: cred.bili_jct,
      statistics: JSON.stringify({ appId: 182, platform: 5 }),
    });

    const receipt = await postLike(commentLikeQuotaFile(), withWebIQuery(`${API_ORIGIN}/x/v2/reply/action`),
      headers, form, st.commentHourlyLimit, st.commentDailyLimit);
    return { ok: true, oid: resolvedOid, rpid: cleanRpid, ...receipt };
  }

  async function getUserProfile(target) {
    const mid = parseUserMid(target);
    const cred = loadStoredCred();
    const res = await apiGetJson(`${API_ORIGIN}/x/web-interface/card?mid=${encodeURIComponent(mid)}&photo=false`, {
      cred,
      referer: `https://space.bilibili.com/${mid}/`,
      useCache: true,
    });
    if (res?.code !== 0 || !res?.data?.card) {
      throw new Error(`读取用户信息失败：${res?.message || `code=${res?.code}`}`);
    }
    const c = res.data.card;
    const officialTitle = String(c.Official?.title || c.official_verify?.desc || '').trim();
    const officialDesc = String(c.Official?.desc || '').trim();
    return {
      ok: true,
      mid: String(c.mid || mid),
      name: String(c.name || ''),
      sign: String(c.sign || '').trim(),
      level: Number(c.level_info?.current_level ?? 0),
      sex: String(c.sex || ''),
      face: String(c.face || '').replace(/^http:\/\//i, 'https://'),
      spaceUrl: `https://space.bilibili.com/${String(c.mid || mid)}`,
      ...(officialTitle || officialDesc ? { official: { title: officialTitle, desc: officialDesc } } : {}),
      stat: {
        fans: Number(res.data.follower ?? c.fans ?? 0),
        following: Number(c.attention ?? c.friend ?? 0),
        archiveCount: Number(res.data.archive_count ?? 0),
        likeNum: Number(res.data.like_num ?? 0),
      },
    };
  }

  return {
    qrStart,
    qrPoll,
    qrCancel,
    loginWithCookie,
    logout,
    getStatus,
    getUserProfile,
    getUserVideos,
    checkRelation,
    readVideo,
    cropVideoFrame,
    getCommentReplies,
    getDanmaku,
    fetchAudioStream,
    searchVideos,
    searchUsers,
    getInbox,
    getDmHistory,
    uploadImage,
    sendDm,
    sendComment,
    likeVideo,
    likeComment,
    getBeijingTimeInfo,
    getTodayQuota,
    getLikeQuotaState,
    pollNewEvents,
    runSilentRoamPick,
  };
}
