const fs = require('fs');
const p = process.argv[2];
let s = fs.readFileSync(p, 'utf8');

if (s.includes('MULTI_MSG_PATCH')) {
  console.log('already patched');
  process.exit(0);
}

const re = /  function sendReply\(frame, text\) \{[\s\S]*?\n  \}\n/;
if (!re.test(s)) {
  console.log('ANCHOR NOT FOUND');
  process.exit(1);
}

const replacement = `  function sendReply(frame, text) {
    if (!text || isSilentReply(text)) return;
    const target = frame.message_type === 'group' ? frame.group_id : frame.user_id;
    if (target === null || target === undefined) return;
    // MULTI_MSG_PATCH: blank line or [MSG] = separate QQ message, sent with human-ish gap
    const parts = [];
    for (const part of String(text).split(/\\n\\s*\\n|\\[MSG\\]/)) {
      const trimmed = part.trim();
      if (!trimmed || isSilentReply(trimmed)) continue;
      for (const chunk of chunkText(trimmed, CONFIG.reply.maxChars)) {
        if (chunk && !isSilentReply(chunk)) parts.push(chunk);
      }
    }
    const minMs = Number(process.env.QQBOT_MULTI_MIN_MS ?? '800');
    const jitterMs = Number(process.env.QQBOT_MULTI_JITTER_MS ?? '700');
    const baseDelay = Number.isFinite(minMs) && minMs >= 0 ? minMs : 800;
    const jitter = Number.isFinite(jitterMs) && jitterMs >= 0 ? jitterMs : 700;
    let cursor = 0;
    parts.forEach((chunk, index) => {
      const emit = () => writeToAdapter({
        type: 'send',
        message_type: frame.message_type === 'group' ? 'group' : 'private',
        target_id: String(target),
        text: chunk,
      });
      if (index === 0 || (baseDelay === 0 && jitter === 0)) {
        emit();
      } else {
        cursor += baseDelay + Math.floor(Math.random() * (jitter + 1));
        setTimeout(emit, cursor);
      }
    });
  }
`;

s = s.replace(re, replacement);
fs.writeFileSync(p, s);
console.log('multimsg patch applied');
