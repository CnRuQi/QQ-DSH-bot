const fs = require('fs');
const p = process.argv[2];
let s = fs.readFileSync(p, 'utf8');

if (s.includes('PREFILTER_V4_PATCH')) { console.log('already patched'); process.exit(0); }

if (!s.includes("import fs from 'node:fs';")) {
  if (s.includes("import process from 'node:process';")) {
    s = s.replace("import process from 'node:process';",
      "import process from 'node:process';\nimport fs from 'node:fs';");
  } else if (s.includes("import crypto from 'node:crypto';")) {
    s = s.replace("import crypto from 'node:crypto';",
      "import crypto from 'node:crypto';\nimport fs from 'node:fs';");
  } else {
    console.log('import anchor missing'); process.exit(1);
  }
}

const anchor = '    state.stats.accepted += 1;';
if (!s.includes(anchor)) { console.log('accepted anchor missing'); process.exit(1); }

// Inject BEFORE state.stats.accepted += 1 so filtered messages never double-count accepted + skipped,
// and check both stripped text AND original frame.text so requireAt stripping @selfId never causes false skips.
const inject = `    // PREFILTER_PATCH PREFILTER_V2_PATCH PREFILTER_V3_PATCH PREFILTER_V4_PATCH
    // 群消息前置过滤（私聊、戳一戳、引用回复机器人、@机器人 一律放行）。
    // QQBOT_PREFILTER=shadow（默认，只记不拦）/ on（真拦）/ off
    {
      const pfMode = process.env.QQBOT_PREFILTER || 'shadow';
      if (pfMode !== 'off' && frame && frame.message_type === 'group'
        && frame._isPoke !== true && frame._replyToSelf !== true) {
        const pfText = String(text || '');
        const pfOrigText = String(frame.text || '');
        const pfHasImg = typeof frame.images === 'number' && frame.images > 0;
        const pfMentionTag = frame.self_id !== null && frame.self_id !== undefined ? '@' + String(frame.self_id) : '';
        const pfSelfMention = pfMentionTag !== '' && (pfText.includes(pfMentionTag) || pfOrigText.includes(pfMentionTag));
        let pfSkip = '';
        if (!pfSelfMention) {
          const pfKwRaw = process.env.QQBOT_PREFILTER_KEYWORDS !== undefined
            ? String(process.env.QQBOT_PREFILTER_KEYWORDS)
            : '机器人,bot,deepseek';
          const pfKeywords = pfKwRaw.split(/[,，、|;\\n]+/).map((w) => w.trim()).filter(Boolean);
          const pfKwMatch = pfKeywords.length > 0
            && new RegExp(pfKeywords.map((w) => w.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&')).join('|'), 'i').test(pfText);
          if (pfText.trim().length < 2 && !pfHasImg) pfSkip = 'too_short';
          else if (!/[a-zA-Z0-9\\u4e00-\\u9fa5]/.test(pfText) && !pfHasImg) pfSkip = 'no_text';
          else if (pfText.indexOf('@') < 0
            && !/[?？]|吗|嘛|为什么|怎么|什么|谁|哪/.test(pfText)
            && !pfKwMatch) {
            pfSkip = 'maybe_offtopic';
          }
        }
        if (pfSkip !== '') {
          try {
            const pfBaseDir = (process.env.QQBOT_BASE_DIR || '/opt/qq-dsh-bot').replace(/[\\\\/]+$/, '');
            const pfDir = process.env.QQBOT_PREFILTER_LOG_DIR || (pfBaseDir + '/ops-logs');
            const pfFile = process.env.QQBOT_PREFILTER_LOG || (pfDir + '/prefilter.jsonl');
            const pfSlash = Math.max(pfFile.lastIndexOf('/'), pfFile.lastIndexOf('\\\\'));
            const pfParent = pfSlash > 0 ? pfFile.slice(0, pfSlash) : pfDir;
            if (pfParent) fs.mkdirSync(pfParent, { recursive: true });
            fs.appendFileSync(pfFile, JSON.stringify({
              ts: Date.now(),
              mode: pfMode,
              skip: pfSkip,
              chat: 'g',
              chatId: String(frame.group_id),
              hasReply: frame.reply_to !== null && frame.reply_to !== undefined,
              text: pfText.slice(0, 80),
            }) + '\\n');
          } catch (e) { /* 记不下就算了 */ }
          if (pfMode === 'on') { state.stats.skipped += 1; return; }
        }
      }
    }
` + anchor;

s = s.replace(anchor, () => inject);
fs.writeFileSync(p, s);
console.log('prefilter v4 patch applied');
