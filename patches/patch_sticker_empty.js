const fs = require('fs');
const p = process.argv[2];
let s = fs.readFileSync(p, 'utf8');

if (s.includes('STICKER_EMPTY_PATCH')) { console.log('already patched'); process.exit(0); }

const a1 = `  const cleaned = segs.filter((s2) => !(s2.type === 'text' && String(s2.data.text || '').trim() === ''));
  return cleaned.length > 0 ? cleaned : [{ type: 'text', data: { text: raw } }];
}`;
if (!s.includes(a1)) { console.log('clean anchor missing'); process.exit(1); }
s = s.replace(a1, `  const cleaned = segs.filter((s2) => !(s2.type === 'text' && String(s2.data.text || '').trim() === ''));
  if (cleaned.length > 0) return cleaned;
  if (/\\{memes?[:：]|\\[IMG[:：]/i.test(raw)) return [];   // STICKER_EMPTY_PATCH: 有标签但没图 → 整条丢弃
  return [{ type: 'text', data: { text: raw } }];
}`);

const a2 = `      const action = messageType === 'group' ? 'send_group_msg' : 'send_private_msg';`;
if (!s.includes(a2)) { console.log('send anchor missing'); process.exit(1); }
s = s.replace(a2, `      if (!Array.isArray(message) || message.length === 0) {   // STICKER_EMPTY_PATCH
        emit({ type: 'send_result', ok: false, echo: command.echo ?? null, error: '空消息已跳过', message_id: null });
        return;
      }
      const action = messageType === 'group' ? 'send_group_msg' : 'send_private_msg';`);

fs.writeFileSync(p, s);
console.log('empty-sticker patch applied');
