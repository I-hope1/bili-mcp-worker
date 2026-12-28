/**
 * Compact LLM-friendly text formatters for MCP `tools/call` responses.
 * - Consistent `[Section]` headers and exact numeric stats (no mixed units).
 * - Wraps third-party user-generated content inside `<untrusted_ugc>...</untrusted_ugc>`;
 *   any literal fence tag is stripped and all angle brackets are entity-escaped so user text
 *   can never close/reopen the fence.
 * - Preserves every ID needed for follow-up tool calls (bvid/aid/cid/rpid/mid/nextOffset/audioUrl).
 */

// Untrusted text must never be able to close/reopen the isolation fence, and every
// remaining angle bracket is entity-escaped as defense in depth (so even a client
// that HTML-decodes the payload cannot reconstruct a tag).
function sanitizeUgc(text) {
  return String(text ?? '')
    .replace(/<\/?\s*untrusted_ugc\s*>/gi, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Aggregated meme/character-art text is display-only: cap it so one long copypasta
// or box-drawing wall cannot dominate the token budget.
function truncateMeme(text, maxChars = 20) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : flat;
}

// Aggregated samples already may carry a "×repeat" suffix; truncate only the text part.
function truncateSample(sample, maxChars = 20) {
  const m = String(sample ?? '').match(/^(.*?)(×\d+)?$/u);
  return `${truncateMeme(m?.[1] ?? '', maxChars)}${m?.[2] || ''}`;
}

function stripReplyAtPrefix(text) {
  return String(text ?? '').replace(/^\s*回复\s*@[^:：]*[:：]\s*/, '');
}

function isUniformTimestamps(ts) {
  if (!Array.isArray(ts) || ts.length < 3) return true;
  const step = Number(ts[1]) - Number(ts[0]);
  for (let i = 2; i < ts.length; i += 1) {
    if (Number(ts[i]) - Number(ts[i - 1]) !== step) return false;
  }
  return step >= 0;
}

function wrapUgc(lines) {
  const body = (Array.isArray(lines) ? lines : [lines])
    .filter((x) => x !== null && x !== undefined && String(x) !== '')
    .map(sanitizeUgc)
    .join('\n');
  if (!body) return '';
  return `<untrusted_ugc>\n${body}\n</untrusted_ugc>`;
}

function fmtExact(n) {
  const num = Number(n);
  return Number.isFinite(num) ? String(num) : String(n ?? 0);
}

function formatImageLink(label, image) {
  if (image.shortUrlError) return `[${label}] 短链生成失败，${image.shortUrlError}，请查看图片附件`;
  return `[${label}] ${image.shortUrl} (30分钟有效)`;
}

function formatReadVideo(v) {
  if (!v || typeof v !== 'object') return String(v ?? '');
  const lines = [];
  const stat = v.stat || {};
  const owner = v.owner || {};

  // Trusted structured metadata (no free-form user text here; UP name lives inside UGC)
  const metaParts = [
    v.bvid || (v.aid ? `av${v.aid}` : ''),
    `mid:${owner.mid || ''}`,
    `分区:${v.tname || '无'}`,
    v.durationText || (v.durationSec ? `${v.durationSec}s` : ''),
    v.pubdate || '',
    `aid:${v.aid || ''} cid:${v.cid || ''}`,
  ].filter(Boolean);
  lines.push(`[元信息] ${metaParts.join(' | ')}`);

  const statParts = [];
  if (stat.view !== undefined) statParts.push(`播放${fmtExact(stat.view)}`);
  if (stat.like !== undefined) statParts.push(`赞${fmtExact(stat.like)}`);
  if (stat.coin !== undefined) statParts.push(`币${fmtExact(stat.coin)}`);
  if (stat.favorite !== undefined) statParts.push(`藏${fmtExact(stat.favorite)}`);
  if (stat.reply !== undefined) statParts.push(`评论${fmtExact(stat.reply)}`);
  if (stat.danmaku !== undefined) statParts.push(`弹幕${fmtExact(stat.danmaku)}`);
  if (statParts.length > 0) lines.push(`[数据] ${statParts.join(' ')}`);

  if (Array.isArray(v.pages) && v.pages.length > 1) {
    const pList = v.pages.slice(0, 12).map((p) => `P${p.page}:${sanitizeUgc(p.part)}(${p.duration}s)`).join(' / ');
    lines.push(`[分P 当前P${v.page || 1}/共${v.totalPages ?? v.pages.length}P] ${pList}`);
  }

  // Explicit subtitle availability status
  const hasSubtitle = Boolean(v.subtitle && Array.isArray(v.subtitle.lines) && v.subtitle.lines.length > 0);
  if (!hasSubtitle) {
    lines.push('[字幕] 无');
  }

  // Untrusted user-generated content block (UP name, title, desc, tags, subtitle, comments, danmaku)
  const ugc = [];
  if (owner.name) ugc.push(`[UP主] ${owner.name}`);
  if (v.title) ugc.push(`[标题] ${v.title}`);
  ugc.push(`[简介] ${v.desc && String(v.desc).trim() ? String(v.desc).trim() : '(无)'}`);
  if (Array.isArray(v.tags)) {
    ugc.push(`[标签] ${v.tags.length > 0 ? v.tags.map((t) => truncateMeme(t, 24)).join(', ') : '(无)'}`);
  }

  if (hasSubtitle) {
    const s = v.subtitle;
    const endIdx = (Number(s.offset) || 0) + s.lines.length;
    const nextPart = s.nextOffset !== null && s.nextOffset !== undefined ? ` nextOffset=${s.nextOffset}` : ' 已读完';
    ugc.push(`[字幕 ${s.lan || s.lanDoc || ''} ${s.offset || 0}-${endIdx}/${s.totalLines || s.lines.length}${nextPart}]`);
    ugc.push(s.lines.join('\n'));
  }

  if (Array.isArray(v.comments) && v.comments.length > 0) {
    // `stat.reply` is the platform-wide comment count INCLUDING nested replies, so it must
    // never be presented as the denominator of the displayed top-level (主评) comments.
    const totalStr = stat.reply !== undefined ? ` · 总评论${fmtExact(stat.reply)}条(含楼中楼)` : '';
    ugc.push(`[热评 主评展示${v.comments.length}条${totalStr}]`);
    for (const c of v.comments) {
      const tag = c.tag ? `[${c.tag}]` : '';
      const replies = Array.isArray(c.replies) ? c.replies.filter((r) => r && r.message) : [];
      if (replies.length > 0) {
        ugc.push(`- ${tag ? `${tag} ` : ''}rpid:${c.rpid} ${c.uname} 👍${c.like}: ${c.message}`);
        ugc.push(`  ↳ 回复展示${replies.length}/共${fmtExact(c.rcount || replies.length)}条`);
        for (const sub of replies) {
          ugc.push(`  ↳ ${sub.uname} 👍${sub.like}: ${stripReplyAtPrefix(sub.message)}`);
        }
      } else {
        const rc = c.rcount ? ` 💬${fmtExact(c.rcount)}` : '';
        ugc.push(`- ${tag ? `${tag} ` : ''}rpid:${c.rpid} ${c.uname} 👍${c.like}${rc}: ${c.message}`);
      }
    }
  }

  if (v.danmaku && typeof v.danmaku === 'object') {
    const dm = v.danmaku;
    ugc.push(`[弹幕 抓取${dm.totalFetched || 0} 去重后${dm.foldedCount || dm.totalFetched || 0}]`);
    if (Array.isArray(dm.hotPhrases) && dm.hotPhrases.length > 0) {
      const shown = dm.hotPhrases.slice(0, 6);
      const hotTotal = Number(dm.hotPhrasesTotal ?? dm.hotPhrases.length);
      const label = hotTotal > shown.length ? `热梗 top${shown.length}` : '热梗';
      ugc.push(`${label}: ${shown.map((h) => `${truncateMeme(h.text)}×${h.count}`).join(', ')}`);
    }
    if (Array.isArray(dm.peakMoments) && dm.peakMoments.length > 0) {
      ugc.push(
        `高能(按条数降序): ${dm.peakMoments.map((p) => `${p.range} ${p.count}条 (${(p.samples || []).slice(0, 3).map((s) => truncateSample(s)).join(' / ')})`).join(' ; ')}`,
      );
    }
    if (Array.isArray(dm.samples) && dm.samples.length > 0) {
      ugc.push(`样本(均匀抽样${dm.samples.length}/${dm.totalFetched || dm.samples.length}):`);
      for (const x of dm.samples) {
        ugc.push(`[${x.time}] ${x.text}${x.repeat > 1 ? `×${x.repeat}` : ''}`);
      }
    }
  }

  if (ugc.length > 0) {
    lines.push(wrapUgc(ugc));
  }

  // Visual metadata (trusted)
  if (v.visual && typeof v.visual === 'object') {
    const vis = v.visual;
    if (vis.mode === 'grid' && vis.gridInfo) {
      const gi = vis.gridInfo;
      const imgs = Array.isArray(vis.images) ? vis.images : [];
      const cellStr = gi.cellWidth && gi.cellHeight ? ` 单格${gi.cellWidth}×${gi.cellHeight}` : '';
      const sheetHeader = gi.totalSheets > 1
        ? `分片${(gi.returnedSheets || []).join(',')}/${gi.totalSheets}`
        : '1张';
      // Report the rows actually present in the returned image(s): blank-row trimming can make
      // the image shorter than the nominal grid, and the model indexes cells by real geometry.
      const effectiveRows = (img) => (img?.trimmedBlackBars?.rowsKept ?? gi.rows);
      const actualRows = imgs.length > 0 && imgs.every((img) => effectiveRows(img) === effectiveRows(imgs[0]))
        ? effectiveRows(imgs[0])
        : gi.rows;
      lines.push(`[画面] 雪碧图 ${sheetHeader} ${gi.cols}×${actualRows}${cellStr}${gi.totalFrames ? ` 共${gi.totalFrames}帧` : ''}`);
      if (Array.isArray(gi.sheets) && gi.sheets.length > 1) {
        lines.push(`分片目录: ${gi.sheets.map((s) => `#${s.sheet}(${s.range || `${s.frames || '?'}帧`})`).join(' / ')}`);
      }
      for (const img of imgs) {
        const prefix = gi.totalSheets > 1 ? `分片#${img.sheet}(${img.range || ''})` : `${img.range || ''}`.trim();
        if (Array.isArray(img.timestampsSec) && img.timestampsSec.length > 0) {
          const tsSuffix = isUniformTimestamps(img.timestampsSec) ? '' : ',非等间隔勿按等间隔推算';
          lines.push(`${prefix ? `${prefix} | ` : ''}帧时间戳(秒${tsSuffix}): ${img.timestampsSec.join(',')}`);
        } else if (prefix) {
          lines.push(prefix);
        }
        if (img.shortUrl || img.shortUrlError) {
          const label = gi.totalSheets > 1 ? `雪碧图#${img.sheet}` : '雪碧图';
          lines.push(formatImageLink(label, img));
        }
      }
    } else if (vis.mode === 'cover') {
      if (vis.shortUrl || vis.shortUrlError) {
        lines.push(formatImageLink('封面图', vis));
      } else {
        lines.push(`[画面] 封面图 ${vis.coverUrl || ''}`);
      }
    }
  }

  // Audio stream (trusted)
  if (v.audio && v.audio.url) {
    const mb = v.audio.estimatedMB ? `≈${v.audio.estimatedMB}MB ` : '';
    const exp = v.audio.expiresAt ? `有效期15分钟，至 ${v.audio.expiresAt}，curl -sL 直下` : 'CDN 直链，可能需要 Referer';
    lines.push(`[音频] ${mb}${v.audio.url} (${exp})`);
  }

  return lines.join('\n');
}

function formatCropVideoFrame(out) {
  const lines = [];
  const box = out.cropBox || {};
  const status = out.cropped ? '服务端裁剪成功' : '未裁剪已回退';
  lines.push(
    `[裁剪画面] ${out.bvid || ''} | ${status} | 分片#${box.sheet || 1} 第${box.row}行第${box.col}列 (${box.spanCols}×${box.spanRows}, left=${box.left},top=${box.top},${box.width}×${box.height})${out.matchedTime ? ` | 命中 ${out.matchedTime}` : ''}`,
  );
  if (Array.isArray(out.frames) && out.frames.length > 0) {
    lines.push(`包含帧: ${out.frames.map((f) => `(${f.row},${f.col})=${f.time ?? '?'}`).join(', ')}`);
  }
  if (out.visual?.shortUrl || out.visual?.shortUrlError) {
    lines.push(formatImageLink(out.cropped ? '裁剪图' : '回退雪碧图', out.visual));
  }
  if (out.note) lines.push(out.note);
  return lines.join('\n');
}

function formatDanmaku(out) {
  const lines = [];
  const filterParts = [];
  if (out.timeFilter) {
    filterParts.push(`${out.timeFilter.startSec ?? 0}s-${out.timeFilter.endSec ?? 'end'}s`);
  }
  if (out.keyword) filterParts.push(`kw="${sanitizeUgc(out.keyword)}"`);
  const samplingKind = out.sampling === 'chronological' ? '顺序前N条' : '均匀抽样';
  const sampleMethod = out.sampling === 'chronological' ? '顺序取前' : '均匀抽样';
  lines.push(
    `[弹幕] ${out.bvid || ''} | 抓取${out.totalFetched}条 命中${out.matchedCount}条 (${samplingKind})${filterParts.length ? ` [${filterParts.join(' ')}]` : ''}`,
  );
  const ugc = [];
  if (out.title) ugc.push(`[标题] ${out.title}`);
  if (Array.isArray(out.hotPhrases) && out.hotPhrases.length > 0) {
    const shown = out.hotPhrases.slice(0, 6);
    const hotTotal = Number(out.hotPhrasesTotal ?? out.hotPhrases.length);
    const label = hotTotal > shown.length ? `热梗 top${shown.length}` : '热梗';
    ugc.push(`${label}: ${shown.map((h) => `${truncateMeme(h.text)}×${h.count}`).join(', ')}`);
  }
  if (Array.isArray(out.peakMoments) && out.peakMoments.length > 0) {
    ugc.push(
      `高能(按条数降序): ${out.peakMoments.map((p) => `${p.range} ${p.count}条 (${(p.samples || []).slice(0, 3).map((s) => truncateSample(s)).join(' / ')})`).join(' ; ')}`,
    );
  }
  if (Array.isArray(out.items) && out.items.length > 0) {
    const denom = Number.isFinite(Number(out.matchedCount)) ? out.matchedCount : out.totalFetched ?? out.items.length;
    ugc.push(`样本(${sampleMethod}${out.items.length}/${denom}):`);
    for (const x of out.items) {
      ugc.push(`[${x.time}] ${x.text}${x.repeat > 1 ? `×${x.repeat}` : ''}`);
    }
  } else {
    ugc.push('(无匹配弹幕)');
  }
  lines.push(wrapUgc(ugc));
  return lines.join('\n');
}

function formatCommentReplies(out) {
  const lines = [
    `[楼中楼] ${out.bvid || out.aid || ''} rootRpid:${out.rootRpid} | 第${out.page}页 展示${(out.items || []).length}/共${fmtExact(out.total)}条`,
  ];
  const ugc = [];
  if (out.rootComment) {
    const rc = out.rootComment;
    ugc.push(`根评论 ${rc.uname} 👍${rc.like}: ${stripReplyAtPrefix(rc.message)}`);
  }
  if (Array.isArray(out.items) && out.items.length > 0) {
    for (const r of out.items) {
      const parentStr = r.parent && r.parent !== out.rootRpid ? ` parent:${r.parent}` : '';
      ugc.push(`- rpid:${r.rpid} ${r.uname} 👍${r.like}${parentStr}: ${stripReplyAtPrefix(r.message)}`);
    }
  } else {
    ugc.push('(暂无更多楼中楼回复)');
  }
  lines.push(wrapUgc(ugc));
  return lines.join('\n');
}

function formatSearchVideos(out) {
  const items = Array.isArray(out.items) ? out.items : [];
  const lines = [`[视频搜索] 关键词:${sanitizeUgc(out.keyword || '')} | 第${out.page || 1}页 order=${out.order || 'totalrank'} 展示${items.length}条`];
  const ugc = [];
  items.forEach((it, idx) => {
    ugc.push(`${idx + 1}. ${it.bvid} | ${it.title} | UP:${it.author}(mid:${it.mid}) | ${it.duration} | 播放${fmtExact(it.play)} 弹幕${fmtExact(it.danmaku)}`);
    if (it.description && it.description.trim()) {
      ugc.push(`   ${it.description.replace(/\s+/g, ' ').trim().slice(0, 100)}`);
    }
  });
  if (ugc.length > 0) lines.push(wrapUgc(ugc));
  return lines.join('\n');
}

function formatSearchUsers(out) {
  const items = Array.isArray(out.items) ? out.items : [];
  const lines = [`[UP主搜索] 关键词:${sanitizeUgc(out.keyword || '')} | 第${out.page || 1}页 order=${out.order || 'default'} 展示${items.length}条`];
  const ugc = [];
  items.forEach((u, idx) => {
    const off = u.official ? ` | 认证:${u.official}` : '';
    ugc.push(`${idx + 1}. mid:${u.mid} ${u.name} (Lv.${u.level}) | 粉丝${fmtExact(u.fans)} 投稿${fmtExact(u.videos)}${off}`);
    if (u.sign) ugc.push(`   简介: ${u.sign.slice(0, 120)}`);
    if (Array.isArray(u.recentVideos) && u.recentVideos.length > 0) {
      ugc.push(`   近期: ${u.recentVideos.map((v) => `${v.bvid} ${v.title}(${v.duration})`).join(' / ')}`);
    }
  });
  if (ugc.length > 0) lines.push(wrapUgc(ugc));
  return lines.join('\n');
}

function formatUserProfile(u) {
  const s = u.stat || {};
  const lines = [
    `[UP主] mid:${u.mid} | Lv.${u.level}${u.sex ? ` ${u.sex}` : ''} | 粉丝${fmtExact(s.fans)} 关注${fmtExact(s.following)} 投稿${fmtExact(s.archiveCount ?? 0)} 获赞${fmtExact(s.likeNum)} | ${u.spaceUrl || ''}`,
  ];
  const ugc = [`昵称: ${u.name}`];
  if (u.official?.title || u.official?.desc) {
    ugc.push(`认证: ${[u.official.title, u.official.desc].filter(Boolean).join(' - ')}`);
  }
  if (u.sign) ugc.push(`简介: ${u.sign}`);
  lines.push(wrapUgc(ugc));
  return lines.join('\n');
}

function formatUserVideos(out) {
  const items = Array.isArray(out.items) ? out.items : [];
  const kw = out.keyword ? ` kw="${sanitizeUgc(out.keyword)}"` : '';
  const lines = [`[UP主投稿] mid:${out.mid} | 第${out.page}页 order=${out.order}${kw} 展示${items.length}/共${fmtExact(out.total)}条`];
  const ugc = [];
  items.forEach((it, idx) => {
    const dt = it.createdAt ? it.createdAt.slice(0, 10) : '';
    ugc.push(`${idx + 1}. ${it.bvid} | ${it.title} | ${it.duration} | 播放${fmtExact(it.play)} 评${fmtExact(it.comment)} 弹${fmtExact(it.danmaku)}${dt ? ` | ${dt}` : ''}`);
  });
  if (ugc.length > 0) lines.push(wrapUgc(ugc));
  return lines.join('\n');
}

function formatInbox(out) {
  const items = Array.isArray(out.items) ? out.items : [];
  if (items.length === 0) return '[收件箱] 暂无新通知';
  const lines = [`[收件箱] 展示${items.length}条`];
  const ugc = [];
  for (const it of items) {
    const loc = [it.bvid || (it.oid ? `oid:${it.oid}` : ''), it.root ? `root:${it.root}` : '', it.parent ? `rpid:${it.parent}` : ''].filter(Boolean).join(' ');
    ugc.push(`- [${it.kind}] ${it.timeText} ${it.uname}(mid:${it.mid}) ${loc}: ${it.content}${it.targetTitle ? ` 《${it.targetTitle}》` : ''}`);
  }
  lines.push(wrapUgc(ugc));
  return lines.join('\n');
}

function formatDmHistory(out) {
  const msgs = Array.isArray(out.messages) ? out.messages : [];
  if (msgs.length === 0) return `[私信历史] talkerMid:${out.talkerMid} 暂无消息`;
  const lines = [`[私信历史] talkerMid:${out.talkerMid} 展示${msgs.length}条`];
  const ugc = [];
  for (const m of msgs) {
    const sender = String(m.sender || m.senderMid || m.sender_uid || '');
    const who = sender && sender === String(out.selfMid) ? '我' : `对方(mid:${sender || out.talkerMid})`;
    const t = m.timeText || (m.ts ? new Date(Number(m.ts) * 1000).toISOString().slice(0, 19).replace('T', ' ') : '');
    ugc.push(`[${t}] ${who}: ${m.text || m.content || ''}`);
  }
  lines.push(wrapUgc(ugc));
  return lines.join('\n');
}

function formatStatus(s) {
  const acc = s.account || {};
  const qh = s.quietHours || {};
  const ban = s.ban || {};
  const cq = s.commentQuota || {};
  const lq = s.likeQuota || {};
  const verification = s.onlineValid == null
    ? (s.onlineError ? ` | 在线校验失败:${s.onlineError}` : '')
    : ` | 在线校验:${s.onlineValid ? '有效' : `异常(${s.onlineError || ''})`}`;
  return [
    `[账号] ${s.loggedIn ? `${sanitizeUgc(acc.uname || '')}(mid:${acc.mid || ''} Lv.${acc.level ?? '?'})` : '未登录'}${verification}`,
    `[时段与风控] 北京时间:${qh.beijingTime || ''} | 夜间静默(${qh.window || '01:00-07:00'}):${qh.active ? '生效中' : '未激活'} | 风控熔断:${ban.active ? `剩${ban.minutesLeft}分钟(${ban.why})` : '正常'}`,
    `[配额] 评论(时/日):${cq.hourly || '?'}/${cq.daily || '?'} | 视频赞(时/日):${lq.videoHourly || '?'}/${lq.videoDaily || '?'} | 评论赞(时/日):${lq.commentHourly || '?'}/${lq.commentDaily || '?'}`,
  ].join('\n');
}

function formatMemorySearch(out) {
  const items = Array.isArray(out.items) ? out.items : [];
  if (items.length === 0) return '[记忆检索] 共0条: 无匹配记录';
  const lines = [`[记忆检索] 共${items.length}条`];
  for (const m of items) {
    const tagStr = m.tags ? ` tags:${m.tags}` : '';
    lines.push(`#${m.id} [${m.category}] ${m.created_at || ''}${tagStr}\n${m.content}`);
  }
  return lines.join('\n---\n');
}

export function formatMcpToolOutput(toolName, out) {
  if (out === null || out === undefined) return '';
  if (typeof out === 'string') return out;
  if (out.quietHours === true && out.message) return out.message;
  if (out.ok === false && out.error) return `[错误] ${out.error}`;

  switch (toolName) {
    case 'bili_status':
      return formatStatus(out);
    case 'bili_read_video':
      return formatReadVideo(out);
    case 'bili_crop_video_frame':
      return formatCropVideoFrame(out);
    case 'bili_get_danmaku':
      return formatDanmaku(out);
    case 'bili_get_comment_replies':
      return formatCommentReplies(out);
    case 'bili_search_videos':
      return formatSearchVideos(out);
    case 'bili_search_users':
      return formatSearchUsers(out);
    case 'bili_get_user':
      return formatUserProfile(out);
    case 'bili_get_user_videos':
      return formatUserVideos(out);
    case 'bili_get_inbox':
      return formatInbox(out);
    case 'bili_get_dm_messages':
      return formatDmHistory(out);
    case 'bili_roam_pick':
      if (!out.triggered) {
        const extra = [out.window ? `window=${out.window}` : '', out.beijingTime ? `beijingTime=${out.beijingTime}` : '', out.keyword ? `keyword=${out.keyword}` : ''].filter(Boolean).join(', ');
        return `[漫游未触发] reason=${out.reason || 'unknown'}${extra ? ` (${extra})` : ''}`;
      }
      return `[漫游选题] 关键词:${sanitizeUgc(out.keyword || '')} 今日第${out.roamUsedToday || 1}次\n${formatReadVideo(out.video)}`;
    case 'bili_reply_comment': {
      const quota = [
        out.commentsUsed !== undefined ? `今日配额:${out.commentsUsed}/${out.commentsLimit}` : '',
        out.commentsHourlyUsed !== undefined ? `本小时:${out.commentsHourlyUsed}/${out.commentsHourlyLimit}` : '',
      ].filter(Boolean).join(' | ');
      return `[评论已发送] ${out.bvid || out.oid || ''} rpid:${out.rpid || ''}${out.url ? ` ${out.url}` : ''}${quota ? ` | ${quota}` : ''}`;
    }
    case 'bili_send_dm':
      return `[私信已发送] toMid:${out.toMid || ''}${out.msgKey ? ` msgKey:${out.msgKey}` : ''}`;
    case 'bili_like_video':
      return `[视频点赞成功] ${out.bvid || out.aid || ''}${out.alreadyLiked ? '(此前已赞)' : ''} | 时:${out.hourlyUsed}/${out.hourlyLimit} 日:${out.dailyUsed}/${out.dailyLimit}`;
    case 'bili_like_comment':
      return `[评论点赞成功] oid:${out.oid || ''} rpid:${out.rpid || ''} | 时:${out.hourlyUsed}/${out.hourlyLimit} 日:${out.dailyUsed}/${out.dailyLimit}`;
    case 'memory_save': {
      const m = out.memory || {};
      return `[记忆已保存] #${m.id} [${m.category || 'general'}]${m.tags ? ` (${m.tags})` : ''}: ${m.content || ''}`;
    }
    case 'memory_search':
      return formatMemorySearch(out);
    case 'memory_delete':
      return out.deleted ? `[记忆已删除] #${out.id}` : `[记忆未找到] #${out.id}`;
    default:
      return JSON.stringify(out);
  }
}
