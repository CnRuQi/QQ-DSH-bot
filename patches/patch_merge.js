const fs = require('fs');
const p = process.argv[2];
let s = fs.readFileSync(p, 'utf8');

if (s.includes('MERGE_V4_PATCH')) { console.log('already patched'); process.exit(0); }

// 1) Defer entry.speaker / entry.groupId mutation from acceptMessage to runTurn
//    Prevent identity spoofing / race when two speakers talk inside the merge window or queue!
const speakerBlock = `    entry.groupId = isGroup ? String(chatId) : null;
    entry.speaker = {
      userId: String(frame.user_id),
      groupId: entry.groupId,
      tier: speakerAuthority.tier,
      owner: speakerAuthority.owner === true,
      sources: speakerAuthority.sources,
    };`;
const hasSpeakerBlock = s.includes(speakerBlock);
if (hasSpeakerBlock) {
  s = s.replace(
    speakerBlock,
    `    const turnGroupId = isGroup ? String(chatId) : null;   // MERGE_V3_PATCH: 不在接收入口抢写 entry.speaker，随回合串行应用
    const turnSpeaker = {
      userId: String(frame.user_id),
      groupId: turnGroupId,
      tier: speakerAuthority.tier,
      owner: speakerAuthority.owner === true,
      sources: speakerAuthority.sources,
    };`
  );
}

const dshAllowedAnchor = '    entry.dshAllowed = allowDsh === true;';
if (!s.includes(dshAllowedAnchor)) { console.log('dshAllowed anchor missing'); process.exit(1); }
s = s.replace(
  dshAllowedAnchor,
  `    entry.dshAllowed = allowDsh === true;   // MERGE_V3_PATCH
    if (frame && frame._turnSpeaker !== undefined) {
      entry.speaker = frame._turnSpeaker;
      entry.groupId = frame._turnGroupId !== undefined ? frame._turnGroupId : entry.groupId;
    }`
);

// 2) Replace queue dispatch with speaker-isolated merge buffer
const anchor = `    const generation = entry.generation;
    entry.queue = entry.queue
      .then(() => runTurn(entry, frame, text, generation, allowDsh))
      .catch((error) => {
        state.stats.errors += 1;
        console.error(TAG + ' ' + entryKey + ' 回合失败：' + describeError(error));
      });
  }`;

if (!s.includes(anchor)) { console.log('ANCHOR NOT FOUND'); process.exit(1); }

const speakerCapture = hasSpeakerBlock
  ? 'turnSpeaker, turnGroupId'
  : 'turnSpeaker: entry.speaker ?? null, turnGroupId: entry.groupId ?? null';

const replacement = `    const generation = entry.generation;
    // MERGE_PATCH MERGE_V2_PATCH MERGE_V3_PATCH MERGE_V4_PATCH: 合并窗口，连发/群聊静默期只触发一次回合
    // 设计原则：
    //   1) 权限级别切换（访客 <-> 拥有者）或消息类型切换时立即 flush，且 allowDsh 必须 batch.every(...)，entry.speaker 在 runTurn 串行设置，杜绝身份冒充与提权；
    //   2) 群聊中多位普通群友在静默窗口（如 30s）内的连续聊天合并为 1 次调用，按「昵称(QQ号)：正文」完整保留各人说话与引用，让模型一次判断要不要接话（[SILENT]），大幅省按次积分；
    //   3) 群聊明确 @机器人 / 回复机器人走短窗口（QQBOT_MERGE_GROUP_DIRECT_MS，默认 5s），无需死等 30s；支持 QQBOT_MERGE_GROUP_MAX_MS 刷屏最长等待兜底。
    if (!Array.isArray(entry.mergeBuffer)) {
      entry.mergeBuffer = [];
      entry.mergeTimer = null;
      entry.mergeFirstAt = 0;
    }
    const flushMerge = () => {
      if (entry.mergeTimer !== null) {
        clearTimeout(entry.mergeTimer);
        entry.mergeTimer = null;
      }
      entry.mergeFirstAt = 0;
      const batch = Array.isArray(entry.mergeBuffer) ? entry.mergeBuffer : [];
      entry.mergeBuffer = [];
      if (batch.length === 0) return;
      const last = batch[batch.length - 1];
      const urls = [];
      let replyTo = null;
      let replyQuote = '';
      let lastMsgId = last.frame.message_id ?? null;
      const speakerIds = new Set();
      for (const b of batch) {
        if (b.frame && b.frame.user_id !== null && b.frame.user_id !== undefined) {
          speakerIds.add(String(b.frame.user_id));
        }
        const list = Array.isArray(b.frame.image_urls) ? b.frame.image_urls : [];
        for (const u of list) if (!urls.includes(u)) urls.push(u);
        if (b.frame.message_id !== null && b.frame.message_id !== undefined && b.frame.message_id !== '') {
          lastMsgId = b.frame.message_id;
        }
        if (b.frame.reply_to !== null && b.frame.reply_to !== undefined) replyTo = b.frame.reply_to;
        if (typeof b.frame._replyQuote === 'string' && b.frame._replyQuote !== '') replyQuote = b.frame._replyQuote;
      }
      const isMultiGroupSpeakers = last.frame.message_type === 'group' && speakerIds.size > 1;
      let finalText = '';
      if (isMultiGroupSpeakers) {
        const lines = [];
        for (const b of batch) {
          const snd = b.frame && b.frame.sender && typeof b.frame.sender === 'object' ? b.frame.sender : {};
          const uid = b.frame && b.frame.user_id !== null && b.frame.user_id !== undefined ? String(b.frame.user_id) : '';
          const who = String(snd.card || snd.nickname || uid || '群友');
          const q = typeof b.frame._replyQuote === 'string' && b.frame._replyQuote !== '' ? ' ' + b.frame._replyQuote : '';
          const t = typeof b.text === 'string' && b.text.trim() !== ''
            ? b.text.trim()
            : (Array.isArray(b.frame.image_urls) && b.frame.image_urls.length > 0 ? '[图片]' : '');
          if (t || q) lines.push(who + (uid ? '(' + uid + ')' : '') + q + '：' + t);
        }
        finalText = '[群聊最近 ' + String(lines.length) + ' 条消息汇总，若与你无关或插不上话请只输出 [SILENT]，不要硬接]\\n' + lines.join('\\n');
        replyQuote = '';
      } else {
        const mergedText = batch.map((b) => b.text).filter((t) => typeof t === 'string' && t.trim() !== '').join('\\n');
        finalText = mergedText.trim() === '' && urls.length > 0 ? '[图片]' : mergedText;
      }
      const mergedFrame = {
        ...last.frame,
        message_id: lastMsgId,
        image_urls: urls,
        reply_to: replyTo,
        _replyQuote: replyQuote || undefined,
        _isPoke: batch.some((b) => b.frame && b.frame._isPoke === true),
        _replyToSelf: batch.some((b) => b.frame && b.frame._replyToSelf === true),
        _turnSpeaker: last.turnSpeaker,
        _turnGroupId: last.turnGroupId,
      };
      const mergedAllow = batch.every((b) => b.allowDsh === true);
      entry.queue = entry.queue
        .then(() => runTurn(entry, mergedFrame, finalText, last.generation, mergedAllow))
        .catch((error) => {
          state.stats.errors += 1;
          console.error(TAG + ' ' + entryKey + ' 回合失败：' + describeError(error));
        });
    };
    if (entry.mergeBuffer.length > 0) {
      const prev = entry.mergeBuffer[0];
      const prevUid = String(prev.frame.user_id ?? '');
      const curUid = String(frame.user_id ?? '');
      const prevType = String(prev.frame.message_type ?? '');
      const curType = String(frame.message_type ?? '');
      const prevAllow = prev.allowDsh === true;
      const curAllow = allowDsh === true;
      // 权限切换、消息类型切换、私聊切人、或拥有者切人时立即 flush；群聊普通群友之间允许合并进同一静默窗口
      const sameGuestGroup = prevType === 'group' && curType === 'group' && !prevAllow && !curAllow;
      if (prevType !== curType || prevAllow !== curAllow || (!sameGuestGroup && prevUid !== curUid)) {
        flushMerge();
      }
    }
    if (entry.mergeBuffer.length === 0) entry.mergeFirstAt = Date.now();
    entry.mergeBuffer.push({ frame, text, allowDsh, generation, ${speakerCapture} });
    if (entry.mergeTimer !== null) clearTimeout(entry.mergeTimer);
    let delay;
    if (frame.message_type === 'group') {
      const groupRaw = Number(process.env.QQBOT_MERGE_GROUP_MS ?? process.env.QQBOT_MERGE_MS ?? '2500');
      const groupMs = Number.isFinite(groupRaw) && groupRaw >= 0 ? groupRaw : 2500;
      const isDirect = entry.mergeBuffer.some((b) => {
        if (!b.frame) return false;
        if (b.frame._replyToSelf === true || b.frame._isPoke === true) return true;
        const sid = b.frame.self_id !== null && b.frame.self_id !== undefined ? String(b.frame.self_id) : '';
        if (!sid) return false;
        const tag = '@' + sid;
        return String(b.text || '').includes(tag) || String(b.frame.text || '').includes(tag);
      });
      if (isDirect && groupMs > 0) {
        const directRaw = process.env.QQBOT_MERGE_GROUP_DIRECT_MS !== undefined
          ? Number(process.env.QQBOT_MERGE_GROUP_DIRECT_MS)
          : Math.min(groupMs, 5000);
        delay = Number.isFinite(directRaw) && directRaw >= 0 ? directRaw : Math.min(groupMs, 5000);
      } else {
        delay = groupMs;
      }
      if (delay > 0) {
        const maxWaitRaw = Number(process.env.QQBOT_MERGE_GROUP_MAX_MS ?? '120000');
        if (Number.isFinite(maxWaitRaw) && maxWaitRaw > 0 && entry.mergeFirstAt > 0) {
          const remaining = Math.max(0, maxWaitRaw - (Date.now() - entry.mergeFirstAt));
          if (remaining < delay) delay = remaining;
        }
      }
    } else {
      const privRaw = Number(process.env.QQBOT_MERGE_PRIVATE_MS ?? process.env.QQBOT_MERGE_MS ?? '2500');
      delay = Number.isFinite(privRaw) && privRaw >= 0 ? privRaw : 2500;
    }
    if (delay === 0 || entry.mergeBuffer.length >= 25) {
      flushMerge();
    } else {
      entry.mergeTimer = setTimeout(flushMerge, delay);
    }
  }`;

s = s.replace(anchor, replacement);
fs.writeFileSync(p, s);
console.log('merge v4 patch applied (window ' + (process.env.QQBOT_MERGE_MS ?? '2500') + 'ms)');
