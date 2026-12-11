/**
 * Compact LLM-friendly text formatters for MCP `tools/call` responses.
 * Cuts ~60-75% of whitespace/key-repetition token bloat compared to pretty JSON
 * while preserving every ID needed for follow-up tool calls (bvid/aid/cid/rpid/mid/nextOffset/audioUrl).
 */

function fmtCount(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return String(n ?? 0);
  if (num >= 100000000) return `${(num / 100000000).toFixed(1)}亿`;
  if (num >= 10000) return `${(num / 10000).toFixed(1)}万`;
  return String(num);
}

function formatReadVideo(v) {
  if (!v || typeof v !== 'object') return String(v ?? '');
  const lines = [];
  const stat = v.stat || {};
  const owner = v.owner || {};
  const headerParts = [
    `【${v.bvid || v.aid || ''}】${v.title || ''}`,
    owner.name ? `UP: ${owner.name}(mid:${owner.mid || ''})` : '',
    v.durationText || (v.durationSec ? `${v.durationSec}s` : ''),
    v.pubdate || '',
    `aid:${v.aid || ''} cid:${v.cid || ''}`,
  ].filter(Boolean);
  lines.push(headerParts.join(' | '));

  const statParts = [];
  if (stat.view !== undefined) statParts.push(`播放${fmtCount(stat.view)}`);
  if (stat.like !== undefined) statParts.push(`赞${fmtCount(stat.like)}`);
  if (stat.coin !== undefined) statParts.push(`币${fmtCount(stat.coin)}`);
  if (stat.favorite !== undefined) statParts.push(`藏${fmtCount(stat.favorite)}`);
  if (stat.reply !== undefined) statParts.push(`评${fmtCount(stat.reply)}`);
  if (stat.danmaku !== undefined) statParts.push(`弹幕${fmtCount(stat.danmaku)}`);
  if (statParts.length > 0) lines.push(statParts.join(' '));

  if (v.desc && String(v.desc).trim()) {
    lines.push(`简介: ${String(v.desc).trim()}`);
  }

  if (Array.isArray(v.pages) && v.pages.length > 1) {
    const pList = v.pages.slice(0, 12).map((p) => `P${p.page}:${p.part}(${p.duration}s)`).join(' / ');
    lines.push(`分P(当前P${v.page || 1}/共${v.pages.length}P): ${pList}`);
  }

  if (v.subtitle && Array.isArray(v.subtitle.lines) && v.subtitle.lines.length > 0) {
    const s = v.subtitle;
    const endIdx = (Number(s.offset) || 0) + s.lines.length;
    const nextPart = s.nextOffset !== null && s.nextOffset !== undefined ? ` nextOffset=${s.nextOffset}` : ' (已读完)';
    lines.push(`[字幕 ${s.lan || s.lanDoc || ''} ${s.offset || 0}-${endIdx}/${s.totalLines || s.lines.length}${nextPart}]`);
    lines.push(s.lines.join('\n'));
  }

  if (Array.isArray(v.comments) && v.comments.length > 0) {
    lines.push(`[热评 ${v.comments.length}条]`);
    for (const c of v.comments) {
      const tag = c.tag ? `[${c.tag}]` : '';
      const rc = c.rcount ? ` 💬${c.rcount}` : '';
      lines.push(`- ${tag}rpid:${c.rpid} ${c.uname}(mid:${c.mid} 👍${c.like}${rc}): ${c.message}`);
      if (Array.isArray(c.replies) && c.replies.length > 0) {
        for (const sub of c.replies) {
          lines.push(`  ↳ rpid:${sub.rpid} ${sub.uname}(👍${sub.like}): ${sub.message}`);
        }
      }
    }
  }

  if (v.danmaku && typeof v.danmaku === 'object') {
    const dm = v.danmaku;
    const dmHead = [`[弹幕 ${dm.totalFetched || 0}→${dm.foldedCount || dm.totalFetched || 0}]`];
    if (Array.isArray(dm.hotPhrases) && dm.hotPhrases.length > 0) {
      dmHead.push(`热梗: ${dm.hotPhrases.slice(0, 6).map((h) => `${h.text}(×${h.count})`).join(', ')}`);
    }
    if (Array.isArray(dm.peakMoments) && dm.peakMoments.length > 0) {
      dmHead.push(
        `高能: ${dm.peakMoments.map((p) => `${p.range}(${p.count}条: ${(p.samples || []).slice(0, 3).join('/')})`).join(' ; ')}`,
      );
    }
    lines.push(dmHead.join(' | '));
    if (Array.isArray(dm.samples) && dm.samples.length > 0) {
      lines.push(
        dm.samples
          .map((x) => `[${x.time}] ${x.text}${x.repeat > 1 ? `(×${x.repeat})` : ''}`)
          .join(' | '),
      );
    }
  }

  if (v.visual && typeof v.visual === 'object') {
    const vis = v.visual;
    if (vis.mode === 'grid' && vis.gridInfo) {
      const gi = vis.gridInfo;
      const retSheets = Array.isArray(gi.returnedSheets) ? gi.returnedSheets.join(',') : '1';
      const cellStr = gi.cellWidth && gi.cellHeight ? ` 单格${gi.cellWidth}×${gi.cellHeight}` : '';
      lines.push(`[雪碧图 分片${retSheets}/${gi.totalSheets} ${gi.cols}×${gi.rows}${cellStr}${gi.totalFrames ? ` 共${gi.totalFrames}帧` : ''}]`);
      if (Array.isArray(gi.sheets) && gi.sheets.length > 1) {
        lines.push(`分片目录: ${gi.sheets.map((s) => `#${s.sheet}(${s.range || `${s.frames || '?'}帧`})`).join(' / ')}`);
      }
      if (Array.isArray(vis.images)) {
        for (const img of vis.images) {
          const trimStr = img.trimmedBlackBars
            ? ` 已去黑边→${img.trimmedBlackBars.rowsKept}行(${img.trimmedBlackBars.width}×${img.trimmedBlackBars.height},${img.trimmedBlackBars.transformedBy})`
            : '';
          const tsStr = Array.isArray(img.timestampsSec) && img.timestampsSec.length > 0
            ? ` ts:${img.timestampsSec.join(',')}`
            : '';
          lines.push(`图#${img.sheet}(${img.range || ''}${trimStr}):${tsStr}`);
        }
      }
      if (vis.note) lines.push(vis.note);
    } else if (vis.mode === 'cover') {
      lines.push(`[封面图] ${vis.coverUrl || ''}`);
    }
  }

  if (v.audio && v.audio.url) {
    const mb = v.audio.estimatedMB ? ` ≈${v.audio.estimatedMB}MB` : '';
    lines.push(`[音频流${mb}] ${v.audio.url}${v.audio.note ? ` (${v.audio.note})` : ''}`);
  }

  return lines.join('\n');
}

function formatCropVideoFrame(out) {
  const lines = [];
  const box = out.cropBox || {};
  const status = out.cropped
    ? `服务端裁剪成功(${out.transformedBy || 'server'})`
    : `未裁剪已回退(${out.trimmedBlackBarsBy ? `已去黑边:${out.trimmedBlackBarsBy}` : '原雪碧图'})`;
  lines.push(
    `【${out.bvid || ''}】${out.title || ''} | ${status} | 分片#${box.sheet || 1} 第${box.row}行第${box.col}列 (${box.spanCols}×${box.spanRows}, left=${box.left},top=${box.top},${box.width}×${box.height})${out.matchedTime ? ` | 命中 ${out.matchedTime}` : ''}`,
  );
  if (Array.isArray(out.frames) && out.frames.length > 0) {
    lines.push(`包含帧: ${out.frames.map((f) => `(${f.row},${f.col})=${f.time ?? '?'}`).join(', ')}`);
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
  if (out.keyword) filterParts.push(`kw="${out.keyword}"`);
  lines.push(
    `【${out.bvid || ''}】${out.title || ''} | 弹幕 ${out.totalFetched}条(命中${out.matchedCount}, ${out.sampling})${filterParts.length ? ` [${filterParts.join(' ')}]` : ''}`,
  );
  if (Array.isArray(out.hotPhrases) && out.hotPhrases.length > 0) {
    lines.push(`热梗: ${out.hotPhrases.map((h) => `${h.text}(×${h.count})`).join(', ')}`);
  }
  if (Array.isArray(out.peakMoments) && out.peakMoments.length > 0) {
    lines.push(`高能: ${out.peakMoments.map((p) => `${p.range}(${p.count}条: ${(p.samples || []).slice(0, 3).join('/')})`).join(' ; ')}`);
  }
  if (Array.isArray(out.items) && out.items.length > 0) {
    lines.push(out.items.map((x) => `[${x.time}] ${x.text}${x.repeat > 1 ? `(×${x.repeat})` : ''}`).join('\n'));
  } else {
    lines.push('(无匹配弹幕)');
  }
  return lines.join('\n');
}

function formatCommentReplies(out) {
  const lines = [];
  lines.push(`【${out.bvid || out.aid || ''}】楼中楼 rootRpid:${out.rootRpid} (第${out.page}页, 共${out.total}条)`);
  if (out.rootComment) {
    const rc = out.rootComment;
    lines.push(`根评论 ${rc.uname}(mid:${rc.mid} 👍${rc.like}): ${rc.message}`);
  }
  if (Array.isArray(out.items) && out.items.length > 0) {
    for (const r of out.items) {
      const parentStr = r.parent && r.parent !== out.rootRpid ? ` parent:${r.parent}` : '';
      lines.push(`- rpid:${r.rpid} ${r.uname}(mid:${r.mid} 👍${r.like}${parentStr}): ${r.message}`);
    }
  } else {
    lines.push('(暂无更多楼中楼回复)');
  }
  return lines.join('\n');
}

function formatSearchVideos(out) {
  const items = Array.isArray(out.items) ? out.items : [];
  const lines = [`视频搜索「${out.keyword || ''}」(第${out.page || 1}页, order=${out.order || 'totalrank'}, 返回${items.length}条):`];
  items.forEach((it, idx) => {
    lines.push(`${idx + 1}. [${it.bvid}] ${it.title} | UP:${it.author}(mid:${it.mid}) | ${it.duration} | 播放${fmtCount(it.play)} 弹幕${fmtCount(it.danmaku)}`);
    if (it.description && it.description.trim()) {
      lines.push(`   ${it.description.replace(/\s+/g, ' ').trim().slice(0, 100)}`);
    }
  });
  return lines.join('\n');
}

function formatSearchUsers(out) {
  const items = Array.isArray(out.items) ? out.items : [];
  const lines = [`UP主搜索「${out.keyword || ''}」(第${out.page || 1}页, order=${out.order || 'default'}, 返回${items.length}条):`];
  items.forEach((u, idx) => {
    const off = u.official ? ` | 认证:${u.official}` : '';
    lines.push(`${idx + 1}. ${u.name}(mid:${u.mid} Lv.${u.level}) | 粉${fmtCount(u.fans)} 投稿${u.videos}${off}`);
    if (u.sign) lines.push(`   简介: ${u.sign.slice(0, 120)}`);
    if (Array.isArray(u.recentVideos) && u.recentVideos.length > 0) {
      lines.push(`   近期: ${u.recentVideos.map((v) => `[${v.bvid}]${v.title}(${v.duration})`).join(' / ')}`);
    }
  });
  return lines.join('\n');
}

function formatUserProfile(u) {
  const s = u.stat || {};
  const lines = [
    `UP主: ${u.name}(mid:${u.mid} Lv.${u.level}${u.sex ? ` ${u.sex}` : ''}) | 粉丝${fmtCount(s.fans)} 关注${fmtCount(s.following)} 投稿${s.archiveCount ?? 0} 获赞${fmtCount(s.likeNum)}`,
  ];
  if (u.official?.title || u.official?.desc) {
    lines.push(`认证: ${[u.official.title, u.official.desc].filter(Boolean).join(' - ')}`);
  }
  if (u.sign) lines.push(`简介: ${u.sign}`);
  if (u.spaceUrl) lines.push(`主页: ${u.spaceUrl}`);
  return lines.join('\n');
}

function formatUserVideos(out) {
  const items = Array.isArray(out.items) ? out.items : [];
  const kw = out.keyword ? ` kw="${out.keyword}"` : '';
  const lines = [`UP主(mid:${out.mid})投稿(第${out.page}页, order=${out.order}${kw}, 共${out.total}个, 返回${items.length}条):`];
  items.forEach((it, idx) => {
    const dt = it.createdAt ? it.createdAt.slice(0, 10) : '';
    lines.push(`${idx + 1}. [${it.bvid}] ${it.title} | ${it.duration} | 播放${fmtCount(it.play)} 评${fmtCount(it.comment)} 弹${fmtCount(it.danmaku)}${dt ? ` | ${dt}` : ''}`);
  });
  return lines.join('\n');
}

function formatInbox(out) {
  const items = Array.isArray(out.items) ? out.items : [];
  if (items.length === 0) return '收件箱: 暂无新通知';
  const lines = [`收件箱通知(${items.length}条):`];
  for (const it of items) {
    const loc = [it.bvid || (it.oid ? `oid:${it.oid}` : ''), it.root ? `root:${it.root}` : '', it.parent ? `rpid:${it.parent}` : ''].filter(Boolean).join(' ');
    lines.push(`- [${it.kind}] ${it.timeText} ${it.uname}(mid:${it.mid}) ${loc}: ${it.content}${it.targetTitle ? ` 《${it.targetTitle}》` : ''}`);
  }
  return lines.join('\n');
}

function formatDmHistory(out) {
  const msgs = Array.isArray(out.messages) ? out.messages : [];
  if (msgs.length === 0) return `私信历史(talkerMid:${out.talkerMid}): 暂无消息`;
  const lines = [`私信历史 talkerMid:${out.talkerMid} (共${msgs.length}条):`];
  for (const m of msgs) {
    const who = String(m.senderMid || m.sender_uid || '') === String(out.selfMid || '') ? '我' : `对方(${m.senderMid || out.talkerMid})`;
    const t = m.timeText || (m.ts ? new Date(Number(m.ts) * 1000).toISOString().slice(0, 19).replace('T', ' ') : '');
    lines.push(`[${t}] ${who}: ${m.text || m.content || ''}`);
  }
  return lines.join('\n');
}

function formatStatus(s) {
  const acc = s.account || {};
  const qh = s.quietHours || {};
  const ban = s.ban || {};
  const cq = s.commentQuota || {};
  const lq = s.likeQuota || {};
  const lines = [
    `账号: ${s.loggedIn ? `${acc.uname || ''}(mid:${acc.mid || ''} Lv.${acc.level ?? '?'})` : '未登录'}${s.onlineValid !== undefined ? ` | 在线校验:${s.onlineValid ? '有效' : `异常(${s.onlineError || ''})`}` : ''}`,
    `北京时间: ${qh.beijingTime || ''} | 夜间静默(${qh.window || '01:00-07:00'}): ${qh.active ? '生效中(禁用互动)' : '未激活'} | 风控熔断: ${ban.active ? `生效中(剩${ban.minutesLeft}分钟:${ban.why})` : '正常'}`,
    `配额 | 评论(时/日): ${cq.hourly || '?'} / ${cq.daily || '?'} | 视频赞(时/日): ${lq.videoHourly || '?'} / ${lq.videoDaily || '?'} | 评论赞(时/日): ${lq.commentHourly || '?'} / ${lq.commentDaily || '?'}`,
  ];
  return lines.join('\n');
}

function formatMemorySearch(out) {
  const items = Array.isArray(out.items) ? out.items : [];
  if (items.length === 0) return '记忆检索(共0条): 无匹配记录';
  const lines = [`记忆检索(共${items.length}条):`];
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
  if (out.ok === false && out.error) return `错误: ${out.error}`;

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
        return `漫游未触发: reason=${out.reason || 'unknown'}${extra ? ` (${extra})` : ''}`;
      }
      return `漫游选题(关键词:${out.keyword || ''}, 今日第${out.roamUsedToday || 1}次):\n${formatReadVideo(out.video)}`;
    case 'bili_reply_comment':
      return `评论已发送 | ${out.bvid || out.oid || ''} rpid:${out.rpid || ''}${out.url ? ` ${out.url}` : ''} | 今日配额:${out.commentsUsed ?? '?'}/${out.commentsLimit ?? '?'}`;
    case 'bili_send_dm':
      return `私信已发送 | toMid:${out.toMid || ''}${out.msgKey ? ` msgKey:${out.msgKey}` : ''}`;
    case 'bili_like_video':
      return `视频点赞成功 | ${out.bvid || out.aid || ''}${out.alreadyLiked ? '(此前已赞)' : ''} | 时:${out.hourlyUsed}/${out.hourlyLimit} 日:${out.dailyUsed}/${out.dailyLimit}`;
    case 'bili_like_comment':
      return `评论点赞成功 | oid:${out.oid || ''} rpid:${out.rpid || ''} | 时:${out.hourlyUsed}/${out.hourlyLimit} 日:${out.dailyUsed}/${out.dailyLimit}`;
    case 'memory_save': {
      const m = out.memory || {};
      return `已保存记忆 #${m.id} [${m.category || 'general'}]${m.tags ? ` (${m.tags})` : ''}: ${m.content || ''}`;
    }
    case 'memory_search':
      return formatMemorySearch(out);
    case 'memory_delete':
      return out.deleted ? `已删除记忆 #${out.id}` : `未找到记忆 #${out.id}`;
    default:
      return JSON.stringify(out);
  }
}
