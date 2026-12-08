const fs = require('fs');
const p = process.argv[2];
let s = fs.readFileSync(p, 'utf8');

if (s.includes('DEDUP_PATCH')) { console.log('already patched'); process.exit(0); }

const anchor = '  async function acceptMessage(frame) {';
if (!s.includes(anchor)) { console.log('acceptMessage anchor missing'); process.exit(1); }

const inject = anchor + `
    // DEDUP_PATCH: message_id 幂等（LRU 200 条，覆盖 NapCat 断线重连重推）
    if (frame && frame.message_id !== null && frame.message_id !== undefined && frame.message_id !== '') {
      const dedupKey = String(frame.message_id);
      if (!Array.isArray(state.dedupSeen)) state.dedupSeen = [];
      if (state.dedupSeen.includes(dedupKey)) {
        state.stats.skipped += 1;
        return;
      }
      state.dedupSeen.push(dedupKey);
      if (state.dedupSeen.length > 200) state.dedupSeen.splice(0, state.dedupSeen.length - 200);
    }`;

s = s.replace(anchor, inject);
fs.writeFileSync(p, s);
console.log('dedup patch applied');
