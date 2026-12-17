#!/usr/bin/env node
/**
 * 仅用于本地调试：检测 B 站评论是否触发折叠 / 仅自己可见（阿瓦隆）风控。
 * 不会暴露为 MCP 工具，也不修改任何线上状态。
 *
 * 用法示例：
 *   node scripts/check-comment-fold.mjs                    # 自动读取 D1 最近 6 条记忆中的评论记录检测
 *   node scripts/check-comment-fold.mjs --limit 10         # 读取最近 10 条 D1 记忆
 *   node scripts/check-comment-fold.mjs --bvid BV11R3G6VEtu --rpid 326393723312
 *   node scripts/check-comment-fold.mjs --bvid BV11R3G6VEtu --no-kv
 *   node scripts/check-comment-fold.mjs --json             # 输出结构化 JSON
 *
 * 可选环境变量（直连遇 HTTP 412 时可走代理）：
 *   BILI_PROXY_URL=https://... BILI_PROXY_TOKEN=... node scripts/check-comment-fold.mjs
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBiliFetch } from '../src/proxy-fetch.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');

const XOR_CODE = 23442827791579n;
const MASK_CODE = 2251799813685247n;
const BASE = 58n;
const ALPHABET = 'FcwAPNKTMug3GV5Lj7EJnHpWsx4tb8haYeviqBz6rkCy12mUSDQX9RdoZf';

const ATTR_BIT_UP_LIKED = 1n << 8n; // 256
const ATTR_BIT_FOLDED = 1n << 38n;  // 274877906944

const DEFAULT_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Referer: 'https://www.bilibili.com/',
};

function bv2av(bvid) {
  const m = String(bvid || '').match(/BV[0-9A-Za-z]{10}/);
  if (!m) throw new Error(`无效 BV 号: ${bvid}`);
  const arr = [...m[0]];
  [arr[3], arr[9]] = [arr[9], arr[3]];
  [arr[4], arr[7]] = [arr[7], arr[4]];
  arr.splice(0, 3);
  let tmp = 0n;
  for (const ch of arr) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error(`无效 BV 字符: ${ch}`);
    tmp = tmp * BASE + BigInt(idx);
  }
  return Number((tmp & MASK_CODE) ^ XOR_CODE);
}

function parseAttrFlags(attr) {
  const n = BigInt(attr ?? 0);
  return {
    raw: Number(attr ?? 0),
    foldedBit38: (n & ATTR_BIT_FOLDED) !== 0n,
    upLikedBit8: (n & ATTR_BIT_UP_LIKED) !== 0n,
  };
}

function parseArgs(argv) {
  const opts = {
    limit: 6,
    delay: 600,
    bvid: '',
    rpid: '',
    rootRpid: '',
    mid: '',
    noKv: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--limit' && argv[i + 1]) opts.limit = Math.max(1, Math.min(Number(argv[++i]) || 6, 30));
    else if (a === '--delay' && argv[i + 1]) opts.delay = Math.max(100, Number(argv[++i]) || 600);
    else if (a === '--bvid' && argv[i + 1]) opts.bvid = String(argv[++i]).trim();
    else if (a === '--rpid' && argv[i + 1]) opts.rpid = String(argv[++i]).trim();
    else if (a === '--root' && argv[i + 1]) opts.rootRpid = String(argv[++i]).trim();
    else if (a === '--mid' && argv[i + 1]) opts.mid = String(argv[++i]).trim();
    else if (a === '--no-kv') opts.noKv = true;
    else if (a === '--json') opts.json = true;
    else if (a === '-h' || a === '--help') {
      console.log(`用法:
  node scripts/check-comment-fold.mjs [选项]

选项:
  --limit <N>       从 D1 读取最近 N 条 bili_video 记忆（默认 6）
  --bvid <BV号>     只检测指定视频
  --rpid <评论ID>   配合 --bvid 检测指定 rpid
  --root <根评论ID> 配合 --bvid --rpid 检测楼中楼子评论
  --mid <UID>       按指定 UID 匹配评论（默认从 KV 账号读取）
  --delay <ms>      每次接口请求间隔毫秒数（默认 600，防 412）
  --no-kv           不从 KV 读取登录态（纯匿名检测）
  --json            输出 JSON 格式`);
      process.exit(0);
    }
  }
  return opts;
}

function runWrangler(args) {
  const localCfg = resolve(PROJECT_ROOT, 'wrangler.local.toml');
  const cfgArgs = fs.existsSync(localCfg) ? ['-c', 'wrangler.local.toml'] : [];
  return execFileSync('npx', ['wrangler', ...args, ...cfgArgs], {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function loadKvCredentials() {
  const raw = runWrangler(['kv', 'key', 'get', 'bili-credentials.json', '--binding', 'BILI_KV', '--remote', '--text']);
  const cred = JSON.parse(raw);
  const parts = [];
  if (cred.sessdata) parts.push(`SESSDATA=${cred.sessdata}`);
  if (cred.bili_jct) parts.push(`bili_jct=${cred.bili_jct}`);
  if (cred.mid) parts.push(`DedeUserID=${cred.mid}`);
  if (cred.buvid3) parts.push(`buvid3=${cred.buvid3}`);
  return {
    mid: String(cred.mid || ''),
    uname: String(cred.uname || ''),
    cookie: parts.join('; '),
  };
}

function loadRecentTargetsFromD1(limit) {
  const sql = `SELECT id, created_at, content FROM memories WHERE category IN ('bili_video', 'task_log') ORDER BY id DESC LIMIT ${limit};`;
  const raw = runWrangler(['d1', 'execute', 'bili-memory-db', '--remote', '--command', sql, '--json']);
  const parsed = JSON.parse(raw);
  const rows = parsed?.[0]?.results || [];

  const targets = [];
  const seen = new Set();

  for (const row of rows) {
    const content = String(row.content || '');
    // 按每个 BV 号切分，再截断到句末（；或。或换行），避免跨视频错配 rpid
    const chunks = content.split(/(?=BV[0-9A-Za-z]{10})/);
    for (const rawChunk of chunks) {
      const bvMatch = rawChunk.match(/^(BV[0-9A-Za-z]{10})/);
      if (!bvMatch) continue;
      const bvid = bvMatch[1];
      const seg = rawChunk.split(/[；。\n]/)[0];
      if (/不(?:要)?(?:对\s*BV[0-9A-Za-z]{10}\s*)?(?:重复)?(?:刷\/)?评/.test(seg)) continue;
      if (/此前已评论过|未重复评论|未互动|纯看|跳过/.test(seg)) continue;

      const commentRpidMatch = seg.match(/(?:评论|回复)[^。\n]*?rpid\s*[=:]\s*(\d{6,})/);
      const allRpids = [...seg.matchAll(/rpid\s*[=:]\s*(\d{6,})/g)];
      const rpid = commentRpidMatch ? commentRpidMatch[1] : (allRpids.length > 0 ? allRpids[allRpids.length - 1][1] : '');
      const hasComment = Boolean(commentRpidMatch) || /(?:[+＋]\s*评论|留.*?评论|已评论|评论玩梗|评论调侃|并评论|发表.*?评论|留言)/.test(seg);
      if (!hasComment) continue;
      const key = `${bvid}:${rpid}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const titleMatch = seg.match(/《([^》]{1,24})》/);
      const isSubReply = /收件箱|追问|回复\s*\(rpid=/.test(seg);
      targets.push({
        memoryId: row.id,
        createdAt: row.created_at,
        bvid,
        rpid,
        isSubReply,
        title: titleMatch ? titleMatch[1] : '',
      });
    }
  }
  return targets;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(fetchImpl, url, headers) {
  const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15_000) });
  const text = await res.text();
  try {
    const json = JSON.parse(text);
    return { httpStatus: res.status, ok: res.ok, json };
  } catch {
    return { httpStatus: res.status, ok: false, json: null, nonJson: true };
  }
}

function formatBjt(tsSec) {
  if (!tsSec) return '';
  const d = new Date(tsSec * 1000 + 8 * 3600 * 1000);
  return d.toISOString().replace('T', ' ').slice(5, 16);
}

async function checkTarget(fetchImpl, target, { botMid, authHeaders, delay }) {
  const aid = bv2av(target.bvid);
  const anonHeaders = { ...DEFAULT_HEADERS };

  // 1. 匿名拉取「按时间排序」第一页评论
  const anonMain = await fetchJson(
    fetchImpl,
    `https://api.bilibili.com/x/v2/reply/main?type=1&oid=${aid}&mode=2&next=0`,
    anonHeaders,
  );
  if (anonMain.httpStatus === 412 || anonMain.nonJson) {
    return {
      ...target,
      aid,
      verdict: 'rate_limited',
      label: `⚠️ 限流 (HTTP ${anonMain.httpStatus})`,
      detail: `匿名请求触发 HTTP ${anonMain.httpStatus}`,
    };
  }
  await sleep(delay);

  const anonReplies = anonMain.json?.data?.replies || [];
  let anonHit = anonReplies.find(
    (r) => (target.rpid && String(r.rpid_str) === target.rpid) || (botMid && String(r.mid) === botMid),
  );

  // 2. 如果有登录态且未拿到 rpid 或匿名未命中，用本人登录态检查
  let selfHit = null;
  if (authHeaders && (!anonHit || !target.rpid)) {
    const selfMain = await fetchJson(
      fetchImpl,
      `https://api.bilibili.com/x/v2/reply/main?type=1&oid=${aid}&mode=2&next=0`,
      authHeaders,
    );
    if (selfMain.json?.code === 0) {
      const selfReplies = selfMain.json?.data?.replies || [];
      selfHit = selfReplies.find(
        (r) => (target.rpid && String(r.rpid_str) === target.rpid) || (botMid && String(r.mid) === botMid),
      ) || null;
    }
    await sleep(delay);
  }

  const resolvedRpid = target.rpid || anonHit?.rpid_str || selfHit?.rpid_str || '';

  // 3. 如需检测楼中楼或直链 jump 状态
  let jumpHit = null;
  let jumpCode = null;
  let subAnonHit = null;

  if (target.rootRpid && resolvedRpid) {
    const subAnon = await fetchJson(
      fetchImpl,
      `https://api.bilibili.com/x/v2/reply/reply?type=1&oid=${aid}&root=${target.rootRpid}&pn=1&ps=20`,
      anonHeaders,
    );
    subAnonHit = (subAnon.json?.data?.replies || []).find((r) => String(r.rpid_str) === resolvedRpid) || null;
    await sleep(delay);
  } else if (resolvedRpid && (!anonHit || target.isSubReply)) {
    const jumpRes = await fetchJson(
      fetchImpl,
      `https://api.bilibili.com/x/v2/reply/jump?type=1&oid=${aid}&rpid=${resolvedRpid}`,
      anonHeaders,
    );
    jumpCode = jumpRes.json?.code ?? jumpRes.httpStatus;
    const jList = jumpRes.json?.data?.replies || [];
    for (const r of jList) {
      if (String(r.rpid_str) === resolvedRpid) {
        jumpHit = r;
        break;
      }
      const sub = (r.replies || []).find((sr) => String(sr.rpid_str) === resolvedRpid);
      if (sub) {
        jumpHit = sub;
        subAnonHit = sub;
        break;
      }
    }
    await sleep(delay);
  }

  const sample = subAnonHit || anonHit || jumpHit || selfHit;
  const attr = sample ? parseAttrFlags(sample.attr) : null;
  const state = sample?.state ?? null;

  let verdict = 'not_found';
  let label = '⚫ 未找到';

  if (state === 17) {
    verdict = 'shadowban';
    label = '🔴 仅自己可见 (state=17)';
  } else if (state === 11) {
    verdict = 'pending_audit';
    label = '🟠 审核中 (state=11)';
  } else if (state === 18) {
    verdict = 'deleted';
    label = '⚫ 恶意/已删 (state=18)';
  } else if (attr?.foldedBit38) {
    verdict = 'folded';
    label = '🟡 被折叠 (attr bit38)';
  } else if (subAnonHit || anonHit) {
    verdict = 'visible';
    label = attr?.upLikedBit8 ? '✅ 正常公开 (UP赞)' : '✅ 正常公开';
  } else if (selfHit && !anonHit && !jumpHit) {
    verdict = 'shadowban';
    label = '🔴 仅自己可见 (匿名不可见)';
  } else if (selfHit && !anonHit && jumpHit) {
    verdict = 'folded';
    label = '🟡 疑似折叠 (匿名时间流不可见)';
  } else if (jumpHit) {
    verdict = 'visible';
    label = '✅ 直链可见 (可能已沉出首屏)';
  }

  return {
    memoryId: target.memoryId ?? null,
    bvid: target.bvid,
    title: target.title || '',
    aid,
    rpid: resolvedRpid || null,
    ctimeBjt: sample?.ctime ? formatBjt(sample.ctime) : '',
    anonVisibleInLatest: Boolean(subAnonHit || anonHit),
    selfVisibleInLatest: authHeaders ? Boolean(selfHit) : null,
    anonJumpFound: jumpHit ? true : (jumpCode !== null ? false : null),
    state,
    attr,
    like: sample?.like ?? null,
    rcount: sample?.rcount ?? null,
    verdict,
    label,
    preview: sample?.content?.message ? sample.content.message.replace(/\s+/g, ' ').slice(0, 42) : '',
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const fetchImpl = createBiliFetch(process.env);

  let botMid = opts.mid;
  let botUname = '';
  let authHeaders = null;

  if (!opts.noKv) {
    try {
      const cred = loadKvCredentials();
      if (!botMid) botMid = cred.mid;
      botUname = cred.uname;
      if (cred.cookie) {
        authHeaders = { ...DEFAULT_HEADERS, Cookie: cred.cookie };
      }
    } catch (err) {
      if (!opts.json) {
        console.warn(`[warn] 读取 KV 凭据失败，退回纯匿名检测: ${err.message}`);
      }
    }
  }

  let targets;
  if (opts.bvid) {
    targets = [{ bvid: opts.bvid, rpid: opts.rpid, rootRpid: opts.rootRpid, title: '' }];
  } else {
    targets = loadRecentTargetsFromD1(opts.limit);
  }

  if (targets.length === 0) {
    console.log('未找到待检测的评论记录。');
    return;
  }

  const results = [];
  for (const t of targets) {
    const res = await checkTarget(fetchImpl, t, { botMid, authHeaders, delay: opts.delay });
    results.push(res);
  }

  const summary = {
    account: botUname ? `${botUname} (${botMid})` : (botMid || 'anonymous'),
    total: results.length,
    visible: results.filter((r) => r.verdict === 'visible').length,
    folded: results.filter((r) => r.verdict === 'folded').length,
    shadowban: results.filter((r) => r.verdict === 'shadowban').length,
    pendingAudit: results.filter((r) => r.verdict === 'pending_audit').length,
    notFound: results.filter((r) => r.verdict === 'not_found' || r.verdict === 'deleted').length,
    rateLimited: results.filter((r) => r.verdict === 'rate_limited').length,
  };

  if (opts.json) {
    console.log(JSON.stringify({ summary, results }, null, 2));
    return;
  }

  console.log(`\n账号: ${summary.account} | 检测 ${summary.total} 条评论`);
  console.log('─'.repeat(96));
  for (const r of results) {
    const idTag = r.memoryId ? `#${r.memoryId}` : 'CLI';
    const timeStr = r.ctimeBjt || '未知时间';
    const titleStr = r.title ? `《${r.title}》` : '';
    const attrStr = r.attr ? `attr=${r.attr.raw}` : 'attr=-';
    const labelStr = String(r.label || r.verdict || '-');
    console.log(
      `${idTag.padEnd(4)} | ${timeStr.padEnd(11)} | ${r.bvid} | ${(r.rpid || '-').padEnd(12)} | ${labelStr.padEnd(20)} | ${attrStr}`,
    );
    if (titleStr || r.preview) {
      console.log(`     ${[titleStr, r.preview].filter(Boolean).join(' ')}`);
    }
  }
  console.log('─'.repeat(96));
  const checked = summary.total - summary.rateLimited;
  const foldRate = checked > 0 ? ((summary.folded / checked) * 100).toFixed(1) : '0.0';
  console.log(
    `汇总: ✅ 正常 ${summary.visible} | 🟡 被折叠 ${summary.folded} (${foldRate}%) | 🔴 仅自己可见 ${summary.shadowban} | ⚫ 未找到 ${summary.notFound} | ⚠️ 限流 ${summary.rateLimited}\n`,
  );
  if (summary.rateLimited > 0 && !process.env.BILI_PROXY_URL) {
    console.log('提示: 当前出口 IP 触发 B 站 412 限流，可稍后重试或通过环境变量 BILI_PROXY_URL / BILI_PROXY_TOKEN 走家宽代理检测。\n');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
