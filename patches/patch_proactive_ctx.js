const fs = require('fs');
const p = process.argv[2];
let s = fs.readFileSync(p, 'utf8');

if (s.includes('PROACTIVE_CTX_V2_PATCH')) { console.log('already patched'); process.exit(0); }

// 1) ensure fs import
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

// 2) Inject proactive context consumer right before runTurn
const runTurnAnchor = '  async function runTurn(entry, frame, text, generation, allowDsh) {';
if (!s.includes(runTurnAnchor)) { console.log('runTurn anchor missing'); process.exit(1); }

const helper = `  // PROACTIVE_CTX_PATCH PROACTIVE_CTX_V2_PATCH: 消费 qqbot-heartbeat.py 落盘的主动私聊记录（支持多条未读队列、fail-closed 接收人校验、并发替换检测与降级内存去重）
  const consumedProactiveFallback = new Set();

  function proactiveBaseDir() {
    return (process.env.QQBOT_BASE_DIR || '/opt/qq-dsh-bot').replace(/[\\\\/]+$/, '');
  }

  function proactivePendingFile() {
    if (process.env.QQBOT_PROACTIVE_PENDING) return process.env.QQBOT_PROACTIVE_PENDING;
    const dir = process.env.QQBOT_PROACTIVE_DIR || process.env.QQBOT_TURNLOG_DIR || (proactiveBaseDir() + '/ops-logs');
    return dir.replace(/[\\\\/]+$/, '') + '/proactive-pending.json';
  }

  function proactiveTtlMs() {
    const raw = Number(process.env.QQBOT_PROACTIVE_TTL_MS || String(12 * 3600 * 1000));
    return Number.isFinite(raw) && raw > 0 ? raw : 12 * 3600 * 1000;
  }

  function resolveProactiveOwnerTitle(overrideTitle) {
    const raw = overrideTitle !== undefined && overrideTitle !== null ? String(overrideTitle).trim() : '';
    if (raw) return raw;
    const envTitle = String(process.env.QQBOT_OWNER_TITLE || process.env.OWNER_TITLE || '').trim();
    return envTitle || '主人';
  }

  function formatProactiveHint(cleanText, ageMs, ownerTitle) {
    const who = resolveProactiveOwnerTitle(ownerTitle);
    if (ageMs >= 60 * 60 * 1000) {
      const hours = Math.max(1, Math.round(ageMs / (60 * 60 * 1000)));
      return '[你刚才主动给' + who + '发过（约' + String(hours) + '小时前）：' + cleanText + ']';
    }
    if (ageMs >= 10 * 60 * 1000) {
      const mins = Math.max(10, Math.round(ageMs / (60 * 1000)));
      return '[你刚才主动给' + who + '发过（约' + String(mins) + '分钟前）：' + cleanText + ']';
    }
    return '[你刚才主动给' + who + '发过：' + cleanText + ']';
  }

  function samePendingStat(a, b) {
    if (!a || !b) return true;
    return a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.size === b.size;
  }

  function consumeProactiveContext(frame) {
    if (!frame || frame.message_type !== 'private') return '';
    const file = proactivePendingFile();
    const currentUid = frame.user_id !== undefined && frame.user_id !== null ? String(frame.user_id).trim() : '';
    if (!currentUid) return '';

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let raw;
      let stBefore = null;
      try {
        const fd = fs.openSync(file, 'r');
        try {
          stBefore = fs.fstatSync(fd);
          raw = fs.readFileSync(fd, 'utf8');
        } finally {
          fs.closeSync(fd);
        }
      } catch (e) {
        if (e && e.code !== 'ENOENT') {
          console.error('[proactive-ctx] 读取待衔接文件失败：' + (e.message || e));
        }
        return '';
      }

      let rec;
      try {
        rec = JSON.parse(raw);
      } catch {
        try {
          const stNow = fs.statSync(file);
          if (samePendingStat(stBefore, stNow)) fs.unlinkSync(file);
        } catch { /* ignore */ }
        return '';
      }
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
        try {
          const stNow = fs.statSync(file);
          if (samePendingStat(stBefore, stNow)) fs.unlinkSync(file);
        } catch { /* ignore */ }
        return '';
      }

      // fail-closed：必须明确携带接收人 user_id，缺失视为损坏记录并清理，绝不注入他人私聊
      const targetUid = rec.user_id !== undefined && rec.user_id !== null ? String(rec.user_id).trim() : '';
      if (targetUid === '') {
        try {
          const stNow = fs.statSync(file);
          if (samePendingStat(stBefore, stNow)) fs.unlinkSync(file);
        } catch { /* ignore */ }
        return '';
      }
      // 接收人与当前私聊对象不一致时，绝不注入也不消费
      if (targetUid !== currentUid) return '';

      // 并发保护：若在读取与删除之间文件被 heartbeat 原子替换，重新读取最新版，不盲删新消息
      let fileChanged = false;
      try {
        const stNow = fs.statSync(file);
        if (!samePendingStat(stBefore, stNow)) fileChanged = true;
      } catch (e) {
        if (e && e.code === 'ENOENT') return '';
      }
      if (fileChanged && attempt === 0) continue;

      const rawItems = Array.isArray(rec.items) && rec.items.length > 0
        ? rec.items.slice(-5)
        : [{ ts: rec.ts, text: rec.text }];
      const dedupKey = targetUid + '|' + rawItems.map((it) => String(it && it.ts !== undefined ? it.ts : '') + ':' + String(it && it.text !== undefined ? it.text : '')).join('||');

      let unlinked = false;
      if (!fileChanged) {
        try {
          fs.unlinkSync(file);
          unlinked = true;
        } catch (e) {
          if (e && e.code === 'ENOENT') return '';
          console.error('[proactive-ctx] 删除已消费文件失败（降级内存去重）：' + (e && e.message ? e.message : e));
        }
      }
      if (!unlinked) {
        if (consumedProactiveFallback.has(dedupKey)) return '';
        consumedProactiveFallback.add(dedupKey);
        if (consumedProactiveFallback.size > 64) {
          const oldest = consumedProactiveFallback.values().next().value;
          if (oldest !== undefined) consumedProactiveFallback.delete(oldest);
        }
      }

      const now = Date.now();
      const ttl = proactiveTtlMs();
      const recOwnerTitle = rec.owner_title !== undefined && rec.owner_title !== null ? String(rec.owner_title).trim() : '';
      const hints = [];
      for (const it of rawItems) {
        if (!it || typeof it !== 'object') continue;
        const ts = Number(it.ts);
        if (!Number.isFinite(ts) || ts <= 0) continue;
        const ageMs = now - ts;
        // 允许最多 60 秒时钟微漂移；超过 TTL 视为过期不再注入
        if (ageMs < -60000 || ageMs > ttl) continue;
        const cleanText = String(it.text || '').replace(/\\s+/g, ' ').trim().slice(0, 160);
        if (!cleanText) continue;
        const itemOwnerTitle = it.owner_title !== undefined && it.owner_title !== null ? String(it.owner_title).trim() : '';
        hints.push(formatProactiveHint(cleanText, Math.max(0, ageMs), itemOwnerTitle || recOwnerTitle));
      }
      return hints.join('\\n');
    }
    return '';
  }

` + runTurnAnchor;
s = s.replace(runTurnAnchor, helper);

// 3) Inject proactive hint right before buildPrompt in runTurn (keeping [QQ私聊 ...] at the very start)
const replyVisionAnchor = '    let body = buildPrompt(frame, promptText, entry);   // VISION2_PATCH REPLY_CTX_PATCH';
const replyPlainAnchor = '    let body = buildPrompt(frame, promptText, entry);   // REPLY_CTX_PATCH';
const visionOnlyAnchor = '    let body = buildPrompt(frame, text, entry);   // VISION2_PATCH';
const plainAnchor = '    const body = buildPrompt(frame, text, entry);';

if (s.includes(replyVisionAnchor)) {
  s = s.replace(
    replyVisionAnchor,
    `    const proactiveNote = consumeProactiveContext(frame);   // PROACTIVE_CTX_PATCH
    const effectivePromptText = proactiveNote
      ? (promptText ? proactiveNote + '\\n' + promptText : proactiveNote + (frame && frame.images > 0 ? '\\n（发来了一张图片）' : ''))
      : promptText;
    let body = buildPrompt(frame, effectivePromptText, entry);   // VISION2_PATCH REPLY_CTX_PATCH PROACTIVE_CTX_PATCH`
  );
} else if (s.includes(replyPlainAnchor)) {
  s = s.replace(
    replyPlainAnchor,
    `    const proactiveNote = consumeProactiveContext(frame);   // PROACTIVE_CTX_PATCH
    const effectivePromptText = proactiveNote
      ? (promptText ? proactiveNote + '\\n' + promptText : proactiveNote + (frame && frame.images > 0 ? '\\n（发来了一张图片）' : ''))
      : promptText;
    let body = buildPrompt(frame, effectivePromptText, entry);   // REPLY_CTX_PATCH PROACTIVE_CTX_PATCH`
  );
} else if (s.includes(visionOnlyAnchor)) {
  s = s.replace(
    visionOnlyAnchor,
    `    const proactiveNote = consumeProactiveContext(frame);   // PROACTIVE_CTX_PATCH
    const effectivePromptText = proactiveNote
      ? (text ? proactiveNote + '\\n' + text : proactiveNote + (frame && frame.images > 0 ? '\\n（发来了一张图片）' : ''))
      : text;
    let body = buildPrompt(frame, effectivePromptText, entry);   // VISION2_PATCH PROACTIVE_CTX_PATCH`
  );
} else if (s.includes(plainAnchor)) {
  s = s.replace(
    plainAnchor,
    `    const proactiveNote = consumeProactiveContext(frame);   // PROACTIVE_CTX_PATCH
    const effectivePromptText = proactiveNote
      ? (text ? proactiveNote + '\\n' + text : proactiveNote + (frame && frame.images > 0 ? '\\n（发来了一张图片）' : ''))
      : text;
    const body = buildPrompt(frame, effectivePromptText, entry);   // PROACTIVE_CTX_PATCH`
  );
} else {
  console.log('buildPrompt call anchor missing'); process.exit(1);
}

fs.writeFileSync(p, s);
console.log('proactive context v2 patch applied');
