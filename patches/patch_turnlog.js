const fs = require('fs');
const p = process.argv[2];
let s = fs.readFileSync(p, 'utf8');

if (s.includes('TURNLOG_V4_PATCH')) { console.log('already patched'); process.exit(0); }

// 1) import fs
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

// 2) logTurn helper before runTurn
const anchor = '  async function runTurn(entry, frame, text, generation, allowDsh) {';
if (!s.includes(anchor)) { console.log('runTurn anchor missing'); process.exit(1); }

const helper = `  // TURNLOG_PATCH TURNLOG_V2_PATCH TURNLOG_V3_PATCH TURNLOG_V4_PATCH: 每回合一条结构化日志（token / 步数 / 延迟 / 沉默 / 结束原因）
  function logTurn(entry, frame, text, startedAt, reply, empty, silent) {
    try {
      const latMs = Date.now() - startedAt;
      let inTok = null; let outTok = null; let cacheTok = null; let totalTok = null; let steps = 0; let reason = '';
      try {
        const session = entry && entry.agent ? entry.agent.session : null;
        if (session && typeof session.snapshotEvents === 'function') {
          const events = session.snapshotEvents(0, session.seq);
          // 从当前回合末尾向回扫到本回合起点（turn/start 或 user/message），完整统计本回合 step/start、usage 与 reason
          for (let i = events.length - 1; i >= 0; i -= 1) {
            const ev = events[i];
            if (ev === null || typeof ev !== 'object') continue;
            if (ev.type === 'turn/start' || ev.type === 'user/message') break;
            if (reason === '' && ev.type === 'turn/end' && ev.data && ev.data.reason) {
              reason = String(ev.data.reason.kind || '');
            }
            if (inTok === null && ev.type === 'assistant/message' && ev.data && ev.data.usage) {
              const u = ev.data.usage;
              inTok = u.inputTokens === undefined ? null : u.inputTokens;
              outTok = u.outputTokens === undefined ? null : u.outputTokens;
              cacheTok = u.cacheReadTokens === undefined ? null : u.cacheReadTokens;
              totalTok = u.totalTokens === undefined ? null : u.totalTokens;
            }
            if (ev.type === 'step/start') steps += 1;
          }
        }
      } catch (e) { /* 读不到就留空，绝不影响回复 */ }
      const rec = {
        ts: Date.now(),
        session: entry && entry.key ? String(entry.key) : '',
        chat: frame && frame.message_type === 'group' ? 'g' : 'p',
        chatId: String(frame && frame.message_type === 'group' ? frame.group_id : frame.user_id),
        user: String(frame ? frame.user_id : ''),
        inChars: String(text || '').length,
        img: Array.isArray(frame && frame.image_urls) ? frame.image_urls.length : 0,
        outChars: String(reply || '').length,
        latMs,
        empty: empty === true,
        silent: silent === true,
        inTok, outTok, cacheTok, totalTok, steps, reason,
      };
      const turnBaseDir = (process.env.QQBOT_BASE_DIR || '/opt/qq-dsh-bot').replace(/[\\\\/]+$/, '');
      const turnLogDir = process.env.QQBOT_TURNLOG_DIR || (turnBaseDir + '/ops-logs');
      const turnLogFile = process.env.QQBOT_TURNLOG || (turnLogDir + '/turns.jsonl');
      const slash = Math.max(turnLogFile.lastIndexOf('/'), turnLogFile.lastIndexOf('\\\\'));
      const parentDir = slash > 0 ? turnLogFile.slice(0, slash) : turnLogDir;
      if (parentDir) fs.mkdirSync(parentDir, { recursive: true });
      fs.appendFileSync(turnLogFile, JSON.stringify(rec) + '\\n');
    } catch (e) {
      console.error('[turnlog] 写日志失败：' + (e && e.message ? e.message : e));
    }
  }

` + anchor;
s = s.replace(anchor, helper);

// 3) timing start
if (!s.includes('    entry.turns += 1;')) { console.log('entry.turns anchor missing'); process.exit(1); }
s = s.replace('    entry.turns += 1;',
  '    entry.turns += 1;   // TURNLOG_PATCH\n    const turnT0 = Date.now();');

// 4) empty reply path
const emptyOld = `    if (reply === '') {
      if (!acked) sendReply(frame, '（本轮没有产生文字回复：' + lastTurnReason(entry.agent) + '）');
      return;
    }`;
if (!s.includes(emptyOld)) { console.log('empty-reply anchor missing'); process.exit(1); }
s = s.replace(emptyOld, `    if (reply === '') {
      if (!acked) sendReply(frame, '（本轮没有产生文字回复：' + lastTurnReason(entry.agent) + '）');
      logTurn(entry, frame, text, turnT0, '', true, false);
      return;
    }`);

// 5) normal reply path (track silent accurately)
const okOld = `    sendReply(frame, reply);
    state.stats.replies += 1;
  }`;
if (!s.includes(okOld)) { console.log('ok-reply anchor missing'); process.exit(1); }
s = s.replace(okOld, `    const turnSilent = typeof isSilentReply === 'function' ? isSilentReply(reply) : /^\\s*\\[SILENT\\]\\s*$/i.test(String(reply || ''));
    sendReply(frame, reply);
    if (!turnSilent) state.stats.replies += 1;
    logTurn(entry, frame, text, turnT0, reply, false, turnSilent);
  }`);

fs.writeFileSync(p, s);
console.log('turnlog v4 patch applied');
