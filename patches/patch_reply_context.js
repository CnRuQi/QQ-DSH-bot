const fs = require('fs');
const p = process.argv[2];
let s = fs.readFileSync(p, 'utf8');

if (s.includes('REPLY_CTX_V2_PATCH')) { console.log('already patched'); process.exit(0); }

// 1) Inject get_msg quote resolver + true LRU cache before acceptMessage
const acceptAnchor = '  async function acceptMessage(frame) {';
if (!s.includes(acceptAnchor)) { console.log('acceptMessage anchor missing'); process.exit(1); }

const helper = `  // REPLY_CTX_PATCH REPLY_CTX_V2_PATCH: 解析被引用/回复的消息原文（get_msg + 100 条 LRU 缓存），避免群聊抢话
  const replyQuoteCache = new Map();
  function extractMsgPlainText(msg, raw) {
    if (Array.isArray(msg)) {
      let out = '';
      for (const seg of msg) {
        if (!seg || typeof seg !== 'object') continue;
        const t = String(seg.type || '').toLowerCase();
        const d = seg.data || {};
        if (t === 'text') out += String(d.text ?? seg.text ?? '');
        else if (t === 'image') out += '[图片]';
        else if (t === 'face') out += '[表情]';
        else if (t === 'mface') out += '[表情:' + String(d.summary ?? '') + ']';
        else if (t === 'record') out += '[语音]';
        else if (t === 'video') out += '[视频]';
        else if (t === 'at') out += d.qq === 'all' ? '@全体成员 ' : (d.qq ? '@' + String(d.qq) + ' ' : '');
      }
      if (out.trim() !== '') return out.trim();
    }
    if (typeof msg === 'string' && msg.trim() !== '') return msg.replace(/\\[CQ:[^\\]]+\\]/g, '').trim();
    if (typeof raw === 'string' && raw.trim() !== '') return raw.replace(/\\[CQ:[^\\]]+\\]/g, '').trim();
    return '';
  }

  async function resolveReplyQuote(frame) {
    if (!frame || frame.reply_to === null || frame.reply_to === undefined) return;
    const mid = Number(frame.reply_to);
    if (!Number.isFinite(mid)) return;
    const key = String(mid);
    let cached = replyQuoteCache.get(key);
    if (cached !== undefined) {
      // 刷新 LRU 热度
      replyQuoteCache.delete(key);
      replyQuoteCache.set(key, cached);
    } else {
      try {
        const res = await callAdapterAction('get_msg', { message_id: mid }, 4000);
        if (!res || res.ok !== true || !res.data || typeof res.data !== 'object') return;
        const d = res.data;
        const sender = d.sender && typeof d.sender === 'object' ? d.sender : {};
        const uid = sender.user_id !== undefined && sender.user_id !== null
          ? String(sender.user_id)
          : (d.user_id !== undefined && d.user_id !== null ? String(d.user_id) : '');
        const who = String(sender.card || sender.nickname || uid || '某人');
        const excerpt = extractMsgPlainText(d.message, d.raw_message).replace(/\\s+/g, ' ').slice(0, 120);
        cached = { uid, who, excerpt: excerpt || '（非文本消息）' };
        replyQuoteCache.set(key, cached);
        if (replyQuoteCache.size > 100) {
          const oldest = replyQuoteCache.keys().next().value;
          if (oldest !== undefined) replyQuoteCache.delete(oldest);
        }
      } catch {
        return;
      }
    }
    const selfId = frame.self_id !== null && frame.self_id !== undefined ? String(frame.self_id) : '';
    const toSelf = selfId !== '' && cached.uid === selfId;
    frame._replyToSelf = toSelf;
    const label = toSelf ? '你自己' : (cached.who + (cached.uid ? '(' + cached.uid + ')' : ''));
    frame._replyQuote = '[引用 ' + label + '：' + cached.excerpt + ']';
  }

`;
s = s.replace(acceptAnchor, helper + acceptAnchor);

// 2) Call resolveReplyQuote inside acceptMessage right before state.stats.accepted += 1
const acceptedAnchor = '    state.stats.accepted += 1;';
if (!s.includes(acceptedAnchor)) { console.log('accepted anchor missing'); process.exit(1); }
s = s.replace(
  acceptedAnchor,
  '    if (frame && frame.reply_to !== null && frame.reply_to !== undefined) { await resolveReplyQuote(frame); }   // REPLY_CTX_PATCH\n' + acceptedAnchor
);

// 3) Inject frame._replyQuote into promptText passed to buildPrompt so [QQ群 ...] stays at the very start
const visionBodyRe = /    let body = buildPrompt\(frame, text, entry\);   \/\/ VISION2_PATCH/;
if (visionBodyRe.test(s)) {
  s = s.replace(
    visionBodyRe,
    `    const promptText = (frame && typeof frame._replyQuote === 'string' && frame._replyQuote !== '')
      ? (text ? frame._replyQuote + '\\n' + text : frame._replyQuote)
      : text;   // REPLY_CTX_PATCH REPLY_CTX_V2_PATCH
    let body = buildPrompt(frame, promptText, entry);   // VISION2_PATCH REPLY_CTX_PATCH`
  );
} else {
  const plainBody = '    const body = buildPrompt(frame, text, entry);';
  if (!s.includes(plainBody)) { console.log('buildPrompt call anchor missing'); process.exit(1); }
  s = s.replace(
    plainBody,
    `    const promptText = (frame && typeof frame._replyQuote === 'string' && frame._replyQuote !== '')
      ? (text ? frame._replyQuote + '\\n' + text : frame._replyQuote)
      : text;   // REPLY_CTX_PATCH REPLY_CTX_V2_PATCH
    let body = buildPrompt(frame, promptText, entry);   // REPLY_CTX_PATCH`
  );
}

fs.writeFileSync(p, s);
console.log('reply context v2 patch applied');
