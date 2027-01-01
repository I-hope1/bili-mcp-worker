// No real accounts, network calls or persistent databases.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import worker from '../src/worker.js';
import { createBiliFetch } from '../src/proxy-fetch.js';
import { createBiliClient } from '../src/bili/bili-client.js';
import { createBiliMcpHandler } from '../src/mcp-server.js';
import { TOOL_ANNOTATIONS_KV_KEY } from '../src/tool-annotations.js';
import { createKvBackedStateStore } from '../src/kv-store.js';
import { createNetlifyBlobsStores } from '../src/netlify-blobs-adapter.js';
import { createFirestoreStores } from '../src/firestore-adapter.js';

process.env.TZ = 'UTC';
globalThis.fetch = async () => { throw new Error('此测试仅允许模拟请求'); };

const bv = 'BV11R3G6VEtu';
const noon = Date.parse('2026-12-10T04:00:00Z');
const part2 = 'https://www.bilibili.com/video/' + bv + '?p=2';
const message = { target: bv, message: '测试' };
const roam = { date: '2026-12-10', count: 3, seenBvids: [] };
function blobs() {
  const data = new Map();
  let revision = 0;
  return {
    async get(key) { return data.get(key)?.data ?? null; },
    async getWithMetadata(key) { return data.get(key) ?? null; },
    async set(key, value, { onlyIfMatch, onlyIfNew } = {}) {
      const prev = data.get(key);
      if ((onlyIfNew && prev) || (onlyIfMatch && prev?.etag !== onlyIfMatch)) return { modified: false };
      data.set(key, { data: value, etag: String(++revision) });
      return { modified: true };
    },
  };
}

function memory() {
  const map = new Map();
  const set = (k, v) => { map.set(k, v); };
  return { get: async k => map.get(k) ?? null, put: set, set, delete: async k => map.delete(k) };
}
function fixture({ db, post } = {}) {
  const kv = memory();
  const calls = [];
  const ok = data => Response.json({ code: 0, data });
  kv.put('bili-credentials.json', JSON.stringify({
    sessdata: 'dummy_sess_1234567890', bili_jct: '0123456789abcdef0123456789abcdef',
    mid: '123456', uname: '测试号', buvid3: 'mock'
  }));
  async function fake(url) {
    const u = new URL(url);
    calls.push(u);
    const p = u.pathname;
    if (p.endsWith('/nav')) return ok({ mid: 123456, isLogin: true, uname: '测试号', wbi_img: {
      img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
      sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png'
    } });
    if (p.endsWith('/search/type')) return ok({ result: [{ bvid: bv, title: '测试视频' }] });
    if (p.endsWith('/view')) return ok({ bvid: bv, aid: 111, cid: 101, title: '测试视频',
      pages: Array.from({length: 25}, (_, i) => ({page: i+1, cid: 101+i, duration: 30, part: String(i+1)})) });
    if (p.endsWith('/playurl')) return ok({ dash: { audio: [{baseUrl:'https://mock.bilivideo.com/mock.m4s',bandwidth:64000}] } });
    if (p.endsWith('/list.so')) return new Response('<i><d p="1,1,25,1,0,0,abc,1">测试</d></i>');
    if (p.endsWith('/reply/add')) return post ? post() : ok({ rpid_str: '8888' });
    if (p.endsWith('/fetch_session_msgs')) return ok({ messages: [
      { sender_uid: 123456, msg_key: 1, timestamp: 1750000000, content:'{"content":"我发的"}' },
      { sender_uid: 654321, msg_key: 2, timestamp: 1750000001, content:'{"content":"对方发的"}' }
    ] });
    if (p.endsWith('/msgfeed/like')) return ok({ total: { items: [{
      users: [{ mid: 321, nickname: '测试点赞' }], like_time: 1750000000, item: { title: '视频' }
    }] } });
    if (p.includes('/msgfeed/')) return ok({ items: [{ user:{mid:123}, item:{source_content:'测试'} }] });
    return ok({});
  }
  async function request(now = noon) {
    const {store,flush} = await createKvBackedStateStore(kv, { db });
    const bili = createBiliClient({ storage:store, fetchImpl:fake, directFetchImpl:fake, now:()=>now, throttleGapMs:0 });
    const handle = createBiliMcpHandler({bili, env:{BILI_ALLOW_PUBLIC_COMMENT:'true',BILI_HOURLY_COMMENT_LIMIT:'1'},
      signAudioUrl: async ()=>'https://mock.invalid/media/audio?exp=1893456000000' });
    async function call(name, args = {}) {
      const res = await handle(new Request('https://mock.invalid/mcp', { method:'POST',
        body:JSON.stringify({jsonrpc:'2.0', id:1,method:'tools/call',params:{name,arguments:args}}) }));
      const {result} = await res.json();
      assert.ok(result && !result.isError, JSON.stringify(result));
      return result.content[0].text;
    }
    return {bili, call, flush};
  }
  return {kv,calls,request};
}
test('对照组：显式 force=false 达到日限额后停止', async () => {
  const f=fixture();
  await f.kv.put('bili-roam.json',JSON.stringify(roam));
  assert.match(await (await f.request()).call('bili_roam_pick',{dailyMax:3,force:false}), /daily_quota_reached/);
});

test('省略 force 也应遵守 dailyMax=3', async () => {
  const f=fixture();
  await f.kv.put('bili-roam.json',JSON.stringify(roam));
  const text=await (await f.request()).call('bili_roam_pick',{dailyMax:3,keywords:['科技']});
  assert.match(text.split('\n')[0],/daily_quota_reached/);
});

test('北京时间 00:30 应读取当天巡站计数', async () => {
  const f=fixture();
  await f.kv.put('bili-roam.json',JSON.stringify(roam));
  const {bili}=await f.request(Date.parse('2026-12-09T16:30:00Z'));
  assert.equal((await bili.getStatus()).capabilities.roamUsedToday,3);
});

test('巡站与直接读视频使用同一音频中转服务', async () => {
  const {call}=await fixture().request();
  const direct=await call('bili_read_video',{target:bv,visual:'none'});
  const picked=await call('bili_roam_pick',{keywords:['测试']});
  assert.match(direct,/mock.invalid\/media\/audio/);
  assert.match(picked.split('\n').find(x=>x.startsWith('[音频]')) || '',/mock.invalid\/media\/audio/);
});

test('两个并发请求只有一个评论名额时，模拟上游只应收到一次提交', async () => {
  const f=fixture();
  const both=await Promise.all([f.request(),f.request()]);
  const receipts=await Promise.allSettled(both.map(x=>x.call('bili_reply_comment',message)));
  for (const x of both) await x.flush();
  const posts=f.calls.filter(u=>u.pathname.endsWith('/reply/add')).length;
  const recorded=JSON.parse(await f.kv.get('bili-quota.json'))?.comments;
  assert.deepEqual({posts,recorded,success:receipts.filter(r=>r.status==='fulfilled' && r.value.includes('[评论已发送]')).length},{posts:1,recorded:1,success:1});
});

test('对照组：前一个请求已经持久化后，下一次评论会被拦下',async()=>{
  const f=fixture(), first=await f.request();
  await first.call('bili_reply_comment',message);
  await first.flush();
  const next=await f.request();
  await assert.rejects(next.bili.sendComment({bvid:bv,oid:'111',message:'测试'}),/冷却/);
});

test('私信双方的消息应分别标明发送人',async()=>{
  const {call}=await fixture().request();
  const txt=await call('bili_get_dm_messages',{talkerMid:'654321'});
  assert.match(txt,/我: 我发的/);
  assert.match(txt,/对方.*: 对方发的/);
});

test('私信 limit=1 只返回最新一条，上游仍至少拉取五条', async () => {
  const f = fixture();
  const { call } = await f.request();
  const text = await call('bili_get_dm_messages', { talkerMid: '654321', limit: 1 });
  assert.match(text, /对方发的/);
  assert.doesNotMatch(text, /我发的/);
  assert.equal(f.calls.find(u => u.pathname.endsWith('/fetch_session_msgs')).searchParams.get('size'), '5');
});

test('只查询点赞通知时，不应混入回复和 @', async()=>{
  const f=fixture();
  const txt=await (await f.request()).call('bili_get_inbox',{kind:'like'});
  assert.match(txt, /\[like\].*测试点赞/);
  assert.doesNotMatch(txt,/\[(reply|at)\]/);
});

test('URL 中的分 P 应在视频详情与弹幕查询中一致', async()=>{
  const {call}=await fixture().request();
  assert.match(await call('bili_read_video',{target:part2,visual:'none'}),/cid:102/);
  const f=fixture();
  await (await f.request()).call('bili_get_danmaku',{target:part2});
  assert.equal(f.calls.find(u=>u.pathname.endsWith('/list.so'))?.searchParams.get('oid'),'102');
});

test('超过 20 P 的视频仍应显示真实总数', async()=>{
  const {call}=await fixture().request();
  const txt=await call('bili_read_video',{target:part2.replace('p=2','p=25'),visual:'none'});
  assert.match(txt.split('\n').find(x=>x.startsWith('[分P'))||'',/当前P25\/共25P/);
});

test('未进行在线校验时不能报告已验证有效',async()=>{
  const f=fixture();
  const text=await (await f.request()).call('bili_status',{verifyOnline:false});
  if(!f.calls.some(u=>u.pathname.endsWith('/nav'))) assert.doesNotMatch(text,/在线校验:有效/);
});

test('Netlify 同时保存两条记忆应保留两条',async()=>{
  const stores={kvStore:blobs(),memStore:blobs()};
  const writes=await Promise.all(['甲','乙'].map(content=>createNetlifyBlobsStores(stores).db.saveMemory({content})));
  const rows=await createNetlifyBlobsStores(stores).db.searchMemories({});
  assert.deepEqual({distinct:new Set(writes.map(x=>x.id)).size,rows:rows.length},{distinct:2,rows:2});
});

test('Firestore 两个实例在同一毫秒写入不应覆盖',async t=>{
  t.mock.method(Date,'now',()=>noon);
  const docs=new Map();
  const fetchImpl=async(url,init)=>{
    const u=new URL(url);
    if(init.method!=='PATCH') throw Error('需要扩展模拟 Firestore 的实现');
    if(u.searchParams.get('currentDocument.exists')==='false' && docs.has(u.pathname)) return new Response('',{status:409});
    docs.set(u.pathname,JSON.parse(init.body));
    return Response.json({});
  };
  const opts={env:{GOOGLE_CLOUD_PROJECT:'demo',GOOGLE_ACCESS_TOKEN:'mock'},fetchImpl};
  await Promise.all(['甲','乙'].map(content=>createFirestoreStores(opts).db.saveMemory({content})));
  assert.equal(docs.size,2);
});

test('显式 force=false 时，两次并发巡站只能占用最后一个名额一次',async()=>{
  const f=fixture();
  await f.kv.put('bili-roam.json',JSON.stringify({...roam,count:2}));
  const both=await Promise.all([f.request(),f.request()]);
  const results=await Promise.all(both.map(x=>x.call('bili_roam_pick',{keywords:['科技'],dailyMax:3,force:false})));
  for(const x of both) await x.flush();
  const stored=JSON.parse(await f.kv.get('bili-roam.json'));
  assert.deepEqual({returned:results.filter(r=>r.startsWith('[漫游选题]')).length,stored:stored.count,seen:stored.seenBvids},
    {returned:1,stored:3,seen:[bv]});
});

test('裁图请求的 cid 应匹配 URL 的分 P，即使该分 P 暂无雪碧图',async()=>{
  const f=fixture();
  const {bili}=await f.request();
  await assert.rejects(bili.cropVideoFrame(part2,{timeSec:2}),/暂无关键帧雪碧图/);
  assert.equal(f.calls.find(u=>u.pathname.endsWith('/videoshot'))?.searchParams.get('cid'),'102');
});

test('两个独立请求不能同时占用最后一个视频点赞名额',async()=>{
  const f=fixture();
  const both=await Promise.all([f.request(),f.request()]);
  const results=await Promise.allSettled(both.map((x,i)=>x.bili.likeVideo({target:i?bv:'BV1YiUpzoEhY',hourlyLimit:1})));
  for (const x of both) await x.flush();
  const posts=f.calls.filter(u=>u.pathname.endsWith('/archive/like')).length;
  const quota=JSON.parse(await f.kv.get('bili-video-like-quota.json'));
  assert.deepEqual({posts,recorded:quota?.hourly?.count,success:results.filter(r=>r.status==='fulfilled').length},
    {posts:1,recorded:1,success:1});
});

test('force=true 仍受每日限额和夜间静默限制', async () => {
  const f = fixture();
  const { call } = await f.request();
  assert.match(await call('bili_roam_pick', { force: true, dailyMax: 0 }), /daily_max_zero/);
  const night = await f.request(Date.parse('2026-12-09T17:00:00Z'));
  assert.match(await night.call('bili_roam_pick', { force: true }), /夜间禁用/);
  assert.equal(f.calls.length, 0);
});

test('明确拒绝时退还评论名额，下一次仍可成功', async () => {
  let count = 0;
  const f = fixture({ post: () => Response.json({ code: ++count === 1 ? -1 : 0 }) });
  const { bili } = await f.request();
  const send = () => bili.sendComment({ oid: '111', message: '测试', hourlyLimit: 1 });
  await assert.rejects(send(), /评论发送失败/);
  assert.equal((await send()).commentsUsed, 1);
  assert.equal(count, 2);
});

for (const gap of [1000, 3600000, 86400000]) {
  test(`较早评论被拒绝只退还原时段配额，间隔 ${gap}ms`, async () => {
    const started = Promise.withResolvers();
    const firstResponse = Promise.withResolvers();
    let posts = 0;
    const f = fixture({ post: () => {
      if (++posts > 1) return Response.json({ code: 0, data: { rpid_str: '99' } });
      started.resolve();
      return firstResponse.promise;
    } });
    const send = async at => (await f.request(at)).bili.sendComment({
      oid: '111', message: '测试', cooldownSec: 0, hourlyLimit: 2,
    });
    const first = send(noon);
    await started.promise;
    const later = noon + gap;
    await send(later);
    firstResponse.resolve(Response.json({ code: -1 }));
    await assert.rejects(first, /评论发送失败/);
    const quota = (await f.request(later)).bili.getTodayQuota();
    assert.equal(quota.commentsUsed, 1);
    assert.equal(quota.commentsHourlyUsed, 1);
    assert.equal(quota.lastCommentAt, later);
    assert.equal((await send(later + 1000)).commentsUsed, 2);
  });
}

test('网关超时且无法确认评论时只提交一次', async () => {
  const f = fixture({ post: () => new Response(null, { status: 504 }) });
  const { bili } = await f.request();
  await assert.rejects(bili.sendComment({ oid: '111', message: '测试' }), /结果未知/);
  assert.equal(f.calls.filter(u => u.pathname.endsWith('/reply/add')).length, 1);
  assert.equal(bili.getTodayQuota().commentsUsed, 1);
});

test('结果未知时保留预占，超时不重发', async () => {
  const f = fixture({ post: () => { throw new Error('timeout'); } });
  const send = async () => (await f.request()).bili.sendComment({ oid: '111', message: '测试' });
  await assert.rejects(send(), /结果未知/);
  await assert.rejects(send(), /冷却/);
  assert.equal(f.calls.filter(u => u.pathname.endsWith('/reply/add')).length, 1);
});

test('视频和评论点赞共享时间间隔，分别计数', async () => {
  const f = fixture();
  const [first, second] = await Promise.all([f.request(), f.request()]);
  await first.bili.likeVideo({ target: bv });
  await assert.rejects(second.bili.likeComment({ oid: '111', rpid: '222' }), /点赞冷却/);
  const third = await f.request(noon + 3000);
  assert.equal((await third.bili.likeComment({ oid: '111', rpid: '222' })).hourlyUsed, 1);
});

test('时间间隔结束后仍须对最新点赞计数检查上限', async () => {
  const f = fixture();
  const stale = await f.request(noon + 5000);
  await (await f.request()).bili.likeVideo({ target: bv, hourlyLimit: 1 });
  await assert.rejects(stale.bili.likeVideo({ target: bv, hourlyLimit: 1 }), /上限/);
  assert.equal(f.calls.filter(u => u.pathname.endsWith('/archive/like')).length, 1);
});

test('Netlify 删除和新增并发，不会恢复已删除的记录', async () => {
  const stores = { kvStore: blobs(), memStore: blobs() };
  const { db } = createNetlifyBlobsStores(stores);
  const { id } = await db.saveMemory({ content: '旧' });
  await Promise.all([db.deleteMemory(id), db.saveMemory({ content: '新' })]);
  assert.deepEqual((await db.searchMemories()).map(row => row.content), ['新']);
});

async function concurrentUpdates(makeKv) {
  const key = 'bili-roam.json';
  const requests = await Promise.all(Array.from({ length: 6 }, () => createKvBackedStateStore(makeKv())));
  const results = await Promise.all(requests.map(({ store }) =>
    store.updateJson(key, row => ({ count: (row.count ?? 0) + 1 }))));
  assert.deepEqual(results.map(x => x.count).sort(), [1, 2, 3, 4, 5, 6]);
  for (const request of requests.reverse()) await request.flush();
  assert.equal(JSON.parse(await makeKv().get(key)).count, 6);
}

test('Netlify 多实例重新读取 ETag 后重算配额', async () => {
  const stores = { kvStore: blobs(), memStore: blobs() };
  await concurrentUpdates(() => createNetlifyBlobsStores(stores).kv);
});

test('Firestore 并发创建与更新均校验版本', async () => {
  const docs = new Map();
  let version = 0;
  const opts = {
    env: { GOOGLE_CLOUD_PROJECT: 'demo', GOOGLE_ACCESS_TOKEN: 'mock' },
    async fetchImpl(url, init) {
      const { pathname, searchParams } = new URL(url);
      const current = docs.get(pathname);
      if (init.method === 'GET') return current ? Response.json(current) : new Response('', { status: 404 });
      assert.equal(init.method, 'PATCH');
      if (searchParams.has('currentDocument.exists')) {
        assert.equal(searchParams.get('currentDocument.exists'), 'false');
        if (current) return new Response('', { status: 409 });
      } else if (searchParams.get('currentDocument.updateTime') !== current?.updateTime) {
        return Response.json({ error: { status: 'FAILED_PRECONDITION' } }, { status: 400 });
      }
      docs.set(pathname, { ...JSON.parse(init.body), updateTime: new Date(++version).toISOString() });
      return Response.json({});
    },
  };
  await concurrentUpdates(() => createFirestoreStores(opts).kv);
});

test('D1 首次写入继承 KV，多请求争用一个名额，跨请求读取 D1', async t => {
  const sqlite = await import('node:sqlite').catch(() => null);
  if (!sqlite) return t.skip('需要支持 node:sqlite 的 Node 版本');
  const db = new sqlite.DatabaseSync(':memory:');
  t.after(() => db.close());
  const ddl = readFileSync(new URL('../migrations/0002_action_state.sql', import.meta.url), 'utf8');
  db.exec(ddl);
  db.exec(ddl);
  const d1 = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        async all() { return { results: stmt.all() }; },
        bind(...args) {
          return {
            async first() { return stmt.get(...args); },
            async run() { return { meta: stmt.run(...args) }; },
          };
        },
      };
    },
  };
  const f = fixture({ db: d1 });
  await f.kv.put('bili-roam.json', JSON.stringify({ ...roam, count: 2 }));
  const jobs = await Promise.all(Array.from({ length: 8 }, () => f.request()));
  const picks = await Promise.all(jobs.map(j => j.call('bili_roam_pick', { dailyMax: 3 })));
  assert.equal(picks.filter(s => s.startsWith('[漫游选题]')).length, 1);
  assert.equal((await (await f.request()).bili.getStatus()).capabilities.roamUsedToday, 3);
  const posts = await Promise.allSettled(jobs.map(j => j.call('bili_reply_comment', message)));
  assert.equal(posts.filter(p => p.status === 'fulfilled').length, 1);
  assert.equal(f.calls.filter(u => u.pathname.endsWith('/reply/add')).length, 1);
  const later = await f.request(noon + 3600000);
  await later.call('bili_reply_comment', message);
  assert.equal((await f.request(noon + 3600000)).bili.getTodayQuota().commentsUsed, 2);
});

test('D1 缺少迁移时仍能读取，写入须在 POST 前停止', async () => {
  const db = { prepare() { throw new Error('D1_ERROR: no such table: bili_action_state'); } };
  const f = fixture({ db });
  const { bili, call } = await f.request();
  assert.match(await call('bili_read_video', { target: bv, visual: 'none' }), /测试视频/);
  await assert.rejects(bili.sendComment({ oid: '111', message: '测试' }), /0002_action_state/);
  assert.equal(f.calls.filter(u => u.pathname.endsWith('/reply/add')).length, 0);
});

test('tools/list 为全部工具声明准确完整的 MCP annotations', async () => {
  const handle = createBiliMcpHandler({ bili: {}, env: {} });
  const raw = await handle(new Request('https://mock.invalid/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  }));
  const res = await raw.json();
  const tools = res?.result?.tools ?? [];
  assert.equal(tools.length, 19);

  const byName = new Map(tools.map((t) => [t.name, t]));
  const readOnlyExternal = [
    'bili_status',
    'bili_read_video',
    'bili_crop_video_frame',
    'bili_get_danmaku',
    'bili_get_comment_replies',
    'bili_search_videos',
    'bili_search_users',
    'bili_get_user',
    'bili_get_user_videos',
    'bili_get_inbox',
    'bili_get_dm_messages',
  ];
  for (const name of readOnlyExternal) {
    assert.deepEqual(byName.get(name)?.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    }, name);
  }
  assert.deepEqual(byName.get('memory_search')?.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.deepEqual(byName.get('bili_send_dm')?.annotations, {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  });
  assert.deepEqual(byName.get('bili_reply_comment')?.annotations, {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  });
  assert.deepEqual(byName.get('bili_like_video')?.annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  });
  assert.deepEqual(byName.get('bili_like_comment')?.annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  });
  assert.deepEqual(byName.get('bili_roam_pick')?.annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  });
  assert.deepEqual(byName.get('memory_save')?.annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  });
  assert.deepEqual(byName.get('memory_delete')?.annotations, {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  });
});

test('读代理 412 且家宽回退也失败时，返回的原响应体仍应可读', async () => {
  const proxied = createBiliFetch(
    { BILI_READ_PROXY_URL: 'https://read.example.com', BILI_PROXY_URL: 'https://home.example.com' },
    async (url) => {
      if (url === 'https://read.example.com') return new Response('blocked', { status: 412 });
      throw new Error('home proxy unreachable');
    },
  );
  const res = await proxied('https://api.bilibili.com/x/web-interface/view?bvid=BV11R3G6VEtu');
  assert.equal(res.status, 412);
  assert.equal(await res.text(), 'blocked');
});

function audioSignature(secret, bvid, cid, exp, compress = false) {
  return crypto.createHmac('sha256', secret).update(`${bvid}:${cid}:${compress ? '1' : '0'}:${exp}`).digest('hex');
}

test('/media/audio 应写回设备状态，并拒绝篡改 compress 的旧签名', async () => {
  const token = 'audio-route-secret';
  const bvid = 'BV11R3G6VEtu';
  const cid = '123456';
  const exp = Date.now() + 60_000;

  const tamperKv = memory();
  const legacySig = crypto.createHmac('sha256', token).update(`${bvid}:${cid}:${exp}`).digest('hex');
  const tampered = await worker.fetch(
    new Request(`https://example.com/media/audio?bvid=${bvid}&cid=${cid}&exp=${exp}&compress=1&sig=${legacySig}`),
    { BILI_KV: tamperKv, MCP_AUTH_TOKEN: token },
  );
  assert.equal(tampered.status, 403);

  const originalFetch = globalThis.fetch;
  const kv = memory();
  await kv.put('bili-credentials.json', JSON.stringify({
    sessdata: 'dummy_sess_audio_12345',
    bili_jct: '0123456789abcdef0123456789abcdef',
    mid: '123456',
  }));
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes('/x/frontend/finger/spi')) {
      return Response.json({ code: 0, data: { b_3: 'B3-FROM-API', b_4: 'B4-FROM-API' } });
    }
    if (s.includes('GenWebTicket')) {
      return Response.json({ code: 0, data: { ticket: 'ticket-from-api', created_at: 1700000000, ttl: 259200 } });
    }
    if (s.includes('/x/player/playurl')) {
      return Response.json({
        code: 0,
        data: {
          timelength: 60_000,
          dash: { audio: [{ bandwidth: 64000, mimeType: 'audio/mp4', baseUrl: 'https://upos-test.bilivideo.com/a.m4s' }] },
        },
      });
    }
    if (s.includes('a.m4s')) {
      return new Response('audio-bytes', { status: 200, headers: { 'content-type': 'audio/mp4' } });
    }
    throw new Error(`unexpected fetch: ${s}`);
  };
  try {
    const sig = audioSignature(token, bvid, cid, exp);
    const res = await worker.fetch(
      new Request(`https://example.com/media/audio?bvid=${bvid}&cid=${cid}&exp=${exp}&sig=${sig}`),
      { BILI_KV: kv, MCP_AUTH_TOKEN: token },
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-bili-audio-mode'), 'direct');
    assert.equal(await res.text(), 'audio-bytes');
    const buvid = JSON.parse(await kv.get('bili-buvid.json'));
    assert.equal(buvid.buvid3, 'B3-FROM-API');
    assert.equal(buvid.biliTicket, 'ticket-from-api');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('bili_read_video 签发的音频链接携带 compress=0 并可被 /media/audio 验证', async () => {
  const token = 'audio-e2e-secret';
  const kv = memory();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes('/x/frontend/finger/spi')) {
      return Response.json({ code: 0, data: { b_3: 'B3-E2E', b_4: 'B4-E2E' } });
    }
    if (s.includes('/x/web-interface/nav')) {
      return Response.json({
        code: 0,
        data: {
          isLogin: false,
          wbi_img: {
            img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
            sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
          },
        },
      });
    }
    if (s.includes('/x/web-interface/wbi/view')) {
      return Response.json({
        code: 0,
        data: {
          bvid: 'BV11R3G6VEtu', aid: 111, cid: 101, title: '音频测试',
          duration: 60, pubdate: 1750000000,
          owner: { mid: 123, name: 'UP' },
          stat: { view: 1, like: 2, reply: 0, danmaku: 0, coin: 0, favorite: 0, share: 0 },
          pages: [{ page: 1, cid: 101, duration: 60, part: 'P1' }],
        },
      });
    }
    if (s.includes('/x/tag/archive/tags')) return Response.json({ code: 0, data: [] });
    if (s.includes('/x/player/playurl')) {
      return Response.json({
        code: 0,
        data: {
          timelength: 60_000,
          dash: { audio: [{ bandwidth: 64000, mimeType: 'audio/mp4', baseUrl: 'https://upos-test.bilivideo.com/e2e.m4s' }] },
        },
      });
    }
    if (s.includes('e2e.m4s')) {
      return new Response('audio-e2e-bytes', { status: 200, headers: { 'content-type': 'audio/mp4' } });
    }
    throw new Error(`unexpected fetch: ${s}`);
  };
  try {
    const res = await worker.fetch(new Request('https://example.com/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: {
          name: 'bili_read_video',
          arguments: {
            target: 'BV11R3G6VEtu', visual: 'none', includeAudio: true,
            maxSubtitleLines: 0, maxComments: 0, maxDanmaku: 0,
          },
        },
      }),
    }), { BILI_KV: kv, MCP_AUTH_TOKEN: token });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(!body.result.isError, JSON.stringify(body));
    const text = body.result.content[0].text;
    const match = text.match(/https:\/\/example\.com\/media\/audio\S+/);
    assert.ok(match, text);
    assert.ok(match[0].includes('compress=0'));
    const audioRes = await worker.fetch(new Request(match[0]), { BILI_KV: kv, MCP_AUTH_TOKEN: token });
    assert.equal(audioRes.status, 200);
    assert.equal(audioRes.headers.get('x-bili-audio-mode'), 'direct');
    assert.equal(await audioRes.text(), 'audio-e2e-bytes');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function makeAnnotationsKv() {
  const map = new Map();
  return {
    map,
    async get(k) { return map.get(k) ?? null; },
    async put(k, v) { map.set(k, String(v)); },
    async delete(k) { map.delete(k); },
  };
}

async function listToolsViaWorker(env) {
  const res = await worker.fetch(
    new Request('https://mock.invalid/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.MCP_AUTH_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }),
    env,
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  return new Map((data?.result?.tools || []).map((t) => [t.name, t]));
}

test('MCP annotations 配置 API 支持鉴权、读写、合并、单工具与全量重置并即时生效于 tools/list', async () => {
  const kv = makeAnnotationsKv();
  const env = { BILI_KV: kv, MCP_AUTH_TOKEN: 'admin-secret-token' };
  const authHeaders = {
    authorization: 'Bearer admin-secret-token',
    'content-type': 'application/json',
  };

  // 1. 未鉴权与 OAuth token 均被拒绝
  const unauthRes = await worker.fetch(new Request('https://mock.invalid/api/annotations'), env);
  assert.equal(unauthRes.status, 401);
  await kv.put('oauth_at:bili_at_test', JSON.stringify({ expiresAt: Date.now() + 60_000 }));
  const oauthRes = await worker.fetch(
    new Request('https://mock.invalid/api/annotations', {
      headers: { authorization: 'Bearer bili_at_test' },
    }),
    env,
  );
  assert.equal(oauthRes.status, 401);

  // 2. GET /api/annotations 返回全部 19 个工具及其默认 annotations
  const getRes = await worker.fetch(
    new Request('https://mock.invalid/api/annotations', { headers: authHeaders }),
    env,
  );
  assert.equal(getRes.status, 200);
  const initial = await getRes.json();
  assert.equal(initial.ok, true);
  assert.equal(initial.storageAvailable, true);
  assert.equal(initial.tools.length, 19);
  assert.deepEqual(initial.overrides, {});

  // 3. PUT /api/annotations 保存覆盖后立即生效于 MCP tools/list，且自动裁剪与默认值相同的字段
  const putRes = await worker.fetch(
    new Request('https://mock.invalid/api/annotations', {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        overrides: {
          bili_like_video: { readOnlyHint: true, destructiveHint: false }, // destructiveHint 与默认相同应被裁剪
          memory_save: { destructiveHint: true },
        },
      }),
    }),
    env,
  );
  assert.equal(putRes.status, 200);
  const afterPut = await putRes.json();
  assert.deepEqual(afterPut.overrides, {
    bili_like_video: { readOnlyHint: true },
    memory_save: { destructiveHint: true },
  });
  assert.ok(afterPut.updatedAt);

  const toolsAfterPut = await listToolsViaWorker(env);
  assert.deepEqual(toolsAfterPut.get('bili_like_video')?.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  });
  assert.deepEqual(toolsAfterPut.get('memory_save')?.annotations, {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  });
  // 未修改的工具保持默认
  assert.deepEqual(toolsAfterPut.get('bili_reply_comment')?.annotations, {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  });

  // 4. PATCH /api/annotations 支持增量合并以及使用 null 清除单个工具覆盖
  const patchRes = await worker.fetch(
    new Request('https://mock.invalid/api/annotations', {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({
        overrides: {
          bili_reply_comment: { destructiveHint: false },
          memory_save: null,
        },
      }),
    }),
    env,
  );
  assert.equal(patchRes.status, 200);
  const afterPatch = await patchRes.json();
  assert.deepEqual(afterPatch.overrides, {
    bili_like_video: { readOnlyHint: true },
    bili_reply_comment: { destructiveHint: false },
  });

  // 5. DELETE /api/annotations?tool=... 仅重置指定工具
  const delOneRes = await worker.fetch(
    new Request('https://mock.invalid/api/annotations?tool=bili_like_video', {
      method: 'DELETE',
      headers: authHeaders,
    }),
    env,
  );
  assert.equal(delOneRes.status, 200);
  const afterDelOne = await delOneRes.json();
  assert.deepEqual(afterDelOne.overrides, {
    bili_reply_comment: { destructiveHint: false },
  });

  // 6. DELETE /api/annotations 全量恢复默认并清理 KV 键
  const delAllRes = await worker.fetch(
    new Request('https://mock.invalid/api/annotations', {
      method: 'DELETE',
      headers: authHeaders,
    }),
    env,
  );
  assert.equal(delAllRes.status, 200);
  const afterDelAll = await delAllRes.json();
  assert.deepEqual(afterDelAll.overrides, {});
  assert.equal(kv.map.has(TOOL_ANNOTATIONS_KV_KEY), false);

  const toolsAfterReset = await listToolsViaWorker(env);
  assert.deepEqual(toolsAfterReset.get('bili_reply_comment')?.annotations, {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  });
});

test('MCP annotations 分层优先级（默认 < 环境变量 < KV 覆盖）与严格参数校验', async () => {
  const kv = makeAnnotationsKv();
  const env = {
    BILI_KV: kv,
    MCP_AUTH_TOKEN: 'admin-secret-token',
    MCP_TOOL_ANNOTATIONS: JSON.stringify({
      bili_like_video: { readOnlyHint: true },
      bili_roam_pick: { readOnlyHint: true },
    }),
  };
  const authHeaders = {
    authorization: 'Bearer admin-secret-token',
    'content-type': 'application/json',
  };

  // 环境变量生效
  const toolsFromEnv = await listToolsViaWorker(env);
  assert.equal(toolsFromEnv.get('bili_like_video')?.annotations?.readOnlyHint, true);
  assert.equal(toolsFromEnv.get('bili_roam_pick')?.annotations?.readOnlyHint, true);

  // KV 可将环境变量修改过的字段显式覆盖回代码默认值（不应被误裁剪）
  const putRes = await worker.fetch(
    new Request('https://mock.invalid/api/annotations', {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        overrides: {
          bili_like_video: { readOnlyHint: false },
        },
      }),
    }),
    env,
  );
  assert.equal(putRes.status, 200);
  const putData = await putRes.json();
  assert.deepEqual(putData.overrides, { bili_like_video: { readOnlyHint: false } });
  const toolsAfterKv = await listToolsViaWorker(env);
  assert.equal(toolsAfterKv.get('bili_like_video')?.annotations?.readOnlyHint, false);
  assert.equal(toolsAfterKv.get('bili_roam_pick')?.annotations?.readOnlyHint, true);

  // 严格校验非法输入
  for (const badBody of [
    { overrides: { unknown_tool: { readOnlyHint: true } } },
    { overrides: { bili_like_video: { unknownHint: true } } },
    { overrides: { bili_like_video: { readOnlyHint: 'true' } } },
    { notOverrides: {} },
  ]) {
    const res = await worker.fetch(
      new Request('https://mock.invalid/api/annotations', {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify(badBody),
      }),
      env,
    );
    assert.equal(res.status, 400);
  }

  // 未配置 BILI_KV 时保存返回 503
  const noKvRes = await worker.fetch(
    new Request('https://mock.invalid/api/annotations', {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ overrides: { bili_like_video: { readOnlyHint: true } } }),
    }),
    { MCP_AUTH_TOKEN: 'admin-secret-token' },
  );
  assert.equal(noKvRes.status, 503);

  // KV 损坏数据不会导致 tools/list 崩溃
  await kv.put(TOOL_ANNOTATIONS_KV_KEY, '{invalid-json');
  const toolsCorrupted = await listToolsViaWorker(env);
  assert.equal(toolsCorrupted.get('bili_like_video')?.annotations?.readOnlyHint, true); // 回退到环境变量
});

test('前端 /login 与 /annotations 均渲染 MCP annotations 配置界面且不泄露密钥', async () => {
  const env = { BILI_KV: makeAnnotationsKv(), MCP_AUTH_TOKEN: 'super-secret-do-not-leak' };

  const loginRes = await worker.fetch(new Request('https://mock.invalid/login'), env);
  assert.equal(loginRes.status, 200);
  const loginHtml = await loginRes.text();
  assert.ok(loginHtml.includes('id="panelAnnotations"'));
  assert.ok(loginHtml.includes('id="btnSaveAnnotations"'));
  assert.ok(loginHtml.includes('/api/annotations'));
  assert.ok(!loginHtml.includes('super-secret-do-not-leak'));

  const annRes = await worker.fetch(new Request('https://mock.invalid/annotations'), env);
  assert.equal(annRes.status, 200);
  const annHtml = await annRes.text();
  assert.ok(annHtml.includes('class="card wide"'));
  assert.ok(annHtml.includes('id="tabAnnotations"'));
  assert.ok(annHtml.includes('let activeTab = "annotations"'));
  assert.ok(!annHtml.includes('super-secret-do-not-leak'));
});
