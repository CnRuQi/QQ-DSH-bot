const fs = require('fs');
const p = process.argv[2];
let s = fs.readFileSync(p, 'utf8');

if (s.includes('SESSIONROT_V4_PATCH')) { console.log('already patched'); process.exit(0); }
if (s.includes('SESSIONROT_V3_PATCH') || s.includes('SESSIONROT_PATCH')) {
  console.log('index.js has older SESSIONROT patch without SESSIONROT_V4_PATCH; run apply_all.sh --reapply');
  process.exit(1);
}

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

const anchor = '  async function runTurn(entry, frame, text, generation, allowDsh) {';
if (!s.includes(anchor)) { console.log('runTurn anchor missing'); process.exit(1); }

const helper = `  // SESSIONROT_PATCH SESSIONROT_V2_PATCH SESSIONROT_V3_PATCH SESSIONROT_V4_PATCH CONTEXT_INJECT_PATCH:
  // 双阈值（事件数+字节数）会话轮换 + 按会话隔离原子衔接摘要 + 私聊/群聊隐私边界
  // + 首回合 KV-cache 友好衔接与轻量状态直喂 + system-prompt/assemble 记忆隔离与冗余搜索工具裁剪
  const SESSIONROT_EPOCH = new Map();
  const consumedRolloverFallback = new Set();
  const stateGroupInfoCache = new Map();
  const DEFAULT_DROP_TOOLS = 'domain_search,advanced_search,free_search_test,platform_search,multi_search,video_search,research,cache_search';
  let stateGroupListCache = { ts: 0, data: null };
  let sessionRotLoaded = false;

  function sessionRotMaxEvents() {
    const n = Number(process.env.QQBOT_SESSION_MAX_EVENTS || '800');
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 800;
  }

  function sessionRotMaxBytes() {
    const raw = process.env.QQBOT_SESSION_MAX_BYTES;
    if (raw === undefined || raw === '') return 163840;
    const n = Number(raw);
    if (n === 0) return 0;
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 163840;
  }

  function rolloverMaxBytes() {
    const raw = process.env.QQBOT_ROLLOVER_MAX_BYTES;
    if (raw === undefined || raw === '') return 12288;
    const n = Number(raw);
    if (n === 0) return 0;
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 12288;
  }

  function rolloverMaxTurns() {
    const raw = process.env.QQBOT_ROLLOVER_MAX_TURNS;
    if (raw === undefined || raw === '') return 16;
    const n = Number(raw);
    if (n === 0) return 0;
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 16;
  }

  function stateInjectEnabled() {
    const raw = String(process.env.QQBOT_STATE_INJECT ?? '1').trim().toLowerCase();
    return raw !== '0' && raw !== 'off' && raw !== 'false';
  }

  function stateMoodMaxBytes() {
    const raw = process.env.QQBOT_STATE_MOOD_MAX_BYTES;
    if (raw === undefined || raw === '') return 1500;
    const n = Number(raw);
    if (n === 0) return 0;
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 1500;
  }

  function stateGroupsTtlMs() {
    const raw = process.env.QQBOT_STATE_GROUPS_TTL_MS;
    if (raw === undefined || raw === '') return 300000;
    const n = Number(raw);
    if (n === 0) return 0;
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 300000;
  }

  function getDropToolsSet() {
    const raw = process.env.QQBOT_DROP_TOOLS !== undefined ? String(process.env.QQBOT_DROP_TOOLS) : DEFAULT_DROP_TOOLS;
    const trimmed = raw.trim();
    if (!trimmed || /^(none|off|false|0)$/i.test(trimmed)) return new Set();
    const out = new Set();
    for (const part of trimmed.split(/[,\\s]+/)) {
      const name = part.trim();
      if (name) out.add(name);
    }
    return out;
  }

  function stripFreeSearchSectionEnabled() {
    const raw = String(process.env.QQBOT_STRIP_FREE_SEARCH_PROMPT ?? '1').trim().toLowerCase();
    return raw !== '0' && raw !== 'off' && raw !== 'false';
  }

  function localIsoDate() {
    const now = new Date();
    const y = String(now.getFullYear());
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return y + '-' + m + '-' + d;
  }

  function truncateUtf8Bytes(str, maxBytes) {
    const txt = String(str || '');
    if (maxBytes <= 0) return '';
    if (Buffer.byteLength(txt, 'utf8') <= maxBytes) return txt;
    let lo = 0;
    let hi = txt.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      let cut = mid;
      if (cut > 0 && cut < txt.length) {
        const code = txt.charCodeAt(cut - 1);
        if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
      }
      if (Buffer.byteLength(txt.slice(0, cut), 'utf8') <= maxBytes) lo = mid;
      else hi = mid - 1;
    }
    let end = lo;
    if (end > 0 && end < txt.length) {
      const code = txt.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    return txt.slice(0, end);
  }

  function writeFileAtomic(filePath, content) {
    const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\\\'));
    const dir = idx > 0 ? filePath.slice(0, idx) : '';
    if (dir) fs.mkdirSync(dir, { recursive: true });
    const tmp = filePath + '.tmp.' + String(process.pid) + '.' + String(Date.now()) + '.' + String(Math.floor(Math.random() * 1000000));
    try {
      fs.writeFileSync(tmp, content, 'utf8');
      fs.renameSync(tmp, filePath);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw e;
    }
  }

  function sessionRotBaseDir() {
    return (process.env.QQBOT_BASE_DIR || '/opt/qq-dsh-bot').replace(/[\\\\/]+$/, '');
  }

  function sessionRotDefaultRoomDir() {
    const sub = String(process.env.QQBOT_ROOM_SUBDIR || 'room').trim().replace(/^[\\\\/]+|[\\\\/]+$/g, '') || 'room';
    return sessionRotBaseDir() + '/workspace/' + sub;
  }

  function sessionRotEpochFile() {
    const dir = process.env.QQBOT_SESSIONROT_DIR || process.env.QQBOT_TURNLOG_DIR || (sessionRotBaseDir() + '/ops-logs');
    return dir.replace(/[\\\\/]+$/, '') + '/sessionrot-epochs.json';
  }

  function rolloverBaseDir() {
    return process.env.QQBOT_CONTEXT_DIR || process.env.QQBOT_SESSIONROT_DIR || (sessionRotBaseDir() + '/ops-logs/rollover');
  }

  function sanitizeRolloverKey(entryKey) {
    return String(entryKey || '').trim().replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  }

  function rolloverFileForKey(entryKey) {
    const safe = sanitizeRolloverKey(entryKey);
    if (!safe) return '';
    return rolloverBaseDir().replace(/[\\\\/]+$/, '') + '/' + safe + '.md';
  }

  function isOwnerPrivateChat(entry, frame) {
    const key = entry && entry.key ? String(entry.key) : '';
    if (!key.startsWith('private-')) return false;
    if (entry && typeof entry.sessionId === 'string' && entry.sessionId.startsWith('qqbot-group-')) return false;
    if (frame && frame.message_type && frame.message_type !== 'private') return false;
    const privUid = key.slice('private-'.length);
    if (!privUid) return false;
    if (frame && frame.user_id !== undefined && frame.user_id !== null && String(frame.user_id) !== privUid) return false;
    if (entry && entry.speaker && entry.speaker.owner === true && String(entry.speaker.userId || '') === privUid) return true;
    const owners = (typeof CONFIG === 'object' && CONFIG && CONFIG.auth && Array.isArray(CONFIG.auth.owners))
      ? CONFIG.auth.owners
      : [];
    return owners.some((id) => String(id) === privUid);
  }

  function installAgentSessionHooks(entry) {
    if (!entry || entry._ctxHooksInstalled === true) return;
    const agentCtx = entry.agent && entry.agent.ctx ? entry.agent.ctx : null;
    if (!agentCtx) return;
    entry._ctxHooksInstalled = true;
    const disposers = [];

    if (typeof agentCtx.on === 'function') {
      try {
        const disposeAssemble = agentCtx.on('system-prompt/assemble', async (_assembly, _assembleCtx, next) => {
          const assembled = await next();
          if (!assembled || typeof assembled !== 'object') return assembled;
          const dropMemory = !isOwnerPrivateChat(entry, null) || String(entry.sessionId || '').startsWith('qqbot-group-');
          const dropTools = getDropToolsSet();
          const stripFreeSearch = stripFreeSearchSectionEnabled();

          let sections = assembled.sections;
          let sectionsChanged = false;
          if (Array.isArray(sections)) {
            const filtered = sections.filter((sec) => {
              if (!sec || typeof sec !== 'object') return true;
              const sname = String(sec.name || '');
              if (dropMemory && (sname === 'dsh-memory:long-term' || sname.startsWith('dsh-memory:'))) return false;
              if (stripFreeSearch && sname === 'free-search:engines') return false;
              return true;
            });
            if (filtered.length !== sections.length) {
              sections = filtered;
              sectionsChanged = true;
            }
          }

          let tools = assembled.tools;
          let toolsChanged = false;
          if (dropTools.size > 0 && Array.isArray(tools)) {
            const filteredTools = tools.filter((t) => !t || !dropTools.has(String(t.name || '')));
            if (filteredTools.length !== tools.length) {
              tools = filteredTools;
              toolsChanged = true;
            }
          }

          if (!sectionsChanged && !toolsChanged) return assembled;
          return {
            ...assembled,
            ...(sectionsChanged ? { sections } : {}),
            ...(toolsChanged ? { tools } : {}),
          };
        });
        if (typeof disposeAssemble === 'function') disposers.push(disposeAssemble);
      } catch (e) {
        console.error('[context-inject] 注册 system-prompt/assemble 钩子失败：' + (e && e.message ? e.message : e));
      }
    }

    if (agentCtx.tools && typeof agentCtx.tools.guard === 'function') {
      try {
        const disposeDropGuard = agentCtx.tools.guard((exec) => {
          const toolName = (exec !== null && exec !== undefined && typeof exec.name === 'string') ? exec.name : '';
          if (!toolName) return undefined;
          const dropTools = getDropToolsSet();
          if (dropTools.has(toolName)) {
            return 'QQ 会话已裁剪扩展工具：' + toolName;
          }
          return undefined;
        });
        if (typeof disposeDropGuard === 'function') disposers.push(disposeDropGuard);
      } catch (e) {
        console.error('[context-inject] 注册工具裁剪守卫失败：' + (e && e.message ? e.message : e));
      }
    }

    entry.liftContextHooks = () => {
      while (disposers.length > 0) {
        const d = disposers.pop();
        try { if (typeof d === 'function') d(); } catch { /* ignore */ }
      }
    };
  }

  function loadSessionRotEpochs() {
    if (sessionRotLoaded) return;
    sessionRotLoaded = true;
    try {
      const raw = fs.readFileSync(sessionRotEpochFile(), 'utf8');
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object') {
        for (const k of Object.keys(obj)) {
          const n = Number(obj[k]);
          if (Number.isFinite(n) && n > 0) SESSIONROT_EPOCH.set(k, n);
        }
      }
    } catch { /* 首次没有持久化文件很正常 */ }
  }

  function saveSessionRotEpochs() {
    try {
      const file = sessionRotEpochFile();
      const obj = {};
      for (const [k, v] of SESSIONROT_EPOCH.entries()) obj[k] = v;
      writeFileAtomic(file, JSON.stringify(obj, null, 2) + '\\n');
    } catch (e) {
      console.error('[sessionrot] 持久化 epoch 失败：' + (e && e.message ? e.message : e));
    }
  }

  function extractEventContentText(ev) {
    if (!ev || typeof ev !== 'object' || !ev.data || typeof ev.data !== 'object') return '';
    const content = (ev.data.message && ev.data.message.content !== undefined)
      ? ev.data.message.content
      : ev.data.content;
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    let out = '';
    for (const b of content) {
      if (b && b.type === 'text' && typeof b.text === 'string') {
        if (out !== '') out += '\\n';
        out += b.text;
      }
    }
    return out;
  }

  function measureSessionTextBytes(events) {
    if (!Array.isArray(events)) return 0;
    let total = 0;
    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      if (!ev || (ev.type !== 'user/message' && ev.type !== 'assistant/message')) continue;
      const txt = extractEventContentText(ev);
      if (txt !== '') total += Buffer.byteLength(txt, 'utf8');
    }
    return total;
  }

  function isInternalUserEvent(ev, rawText) {
    const src = (ev && ev.data && ev.data.source) || (ev && ev.data && ev.data.message && ev.data.message.source) || null;
    if (src && typeof src.kind === 'string' && src.kind !== 'user') return true;
    const trimmed = String(rawText || '').trimStart();
    if (trimmed.startsWith('<system-reminder>')) return true;
    return false;
  }

  function cleanRolloverTurn(rawText, isUser) {
    let t = String(rawText || '');
    // 剔除上一轮注入的衔接块与状态块，避免多次轮转递归嵌套膨胀
    t = t.replace(/\\[上次会话衔接摘要\\][\\s\\S]*?\\[\\/上次会话衔接摘要\\]\\s*/g, '');
    t = t.replace(/\\[当前状态\\][\\s\\S]*?\\[\\/当前状态\\]\\s*/g, '');
    if (typeof CONFIG === 'object' && CONFIG && CONFIG.reply && typeof CONFIG.reply.firstTurnHint === 'string' && CONFIG.reply.firstTurnHint !== '') {
      t = t.split(CONFIG.reply.firstTurnHint).join('');
    }
    t = t.replace(/\\n*（提示：这是一次 QQ 聊天。[\\s\\S]*$/g, '');
    // 剔除内联 base64 与超长编码块，避免垃圾载荷占满衔接预算
    t = t.replace(/data:[a-z0-9.+-]+\\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{16,}/gi, '[图片数据已省略]');
    t = t.replace(/[A-Za-z0-9+/=]{200,}/g, '[长数据已省略]');
    t = t.trim();
    if (!t) return '';

    let speaker = isUser ? '用户' : '你';
    let body = t;
    if (isUser) {
      const m = t.match(/^\\[(?:QQ群 [^·\\]]+|QQ私聊) · ([^·\\]]+?)(?: · 身份:[^\\]]+)?\\]\\s*([\\s\\S]*)$/);
      if (m) {
        speaker = m[1].trim() || '用户';
        body = (m[2] || '').trim();
      }
    } else {
      const silent = typeof isSilentReply === 'function' ? isSilentReply(body) : /^\\s*\\[SILENT\\]\\s*$/i.test(body);
      if (silent) return '';
    }

    body = body.replace(/\\s+/g, ' ').trim();
    if (!body) return '';
    const perTurnChars = isUser ? 360 : 300;
    if (body.length > perTurnChars) body = body.slice(0, perTurnChars - 1) + '…';
    return '- ' + speaker + ': ' + body;
  }

  function buildRolloverContent(events, maxTurns, maxBytes) {
    if (!Array.isArray(events) || maxTurns <= 0 || maxBytes <= 0) return '';
    const turns = [];
    for (let i = events.length - 1; i >= 0 && turns.length < maxTurns; i -= 1) {
      const ev = events[i];
      if (!ev || (ev.type !== 'user/message' && ev.type !== 'assistant/message')) continue;
      const raw = extractEventContentText(ev);
      if (!raw) continue;
      if (ev.type === 'user/message' && isInternalUserEvent(ev, raw)) continue;
      const line = cleanRolloverTurn(raw, ev.type === 'user/message');
      if (line) turns.unshift(line);
    }
    if (turns.length === 0) return '';

    const kept = [];
    let used = 0;
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const line = turns[i];
      const sep = kept.length > 0 ? 1 : 0;
      const b = Buffer.byteLength(line, 'utf8');
      if (used + sep + b <= maxBytes) {
        kept.unshift(line);
        used += sep + b;
      } else {
        if (kept.length === 0) {
          const cut = truncateUtf8Bytes(line, maxBytes);
          if (cut) kept.unshift(cut);
        }
        break;
      }
    }
    const joined = kept.join('\\n');
    if (!joined) return '';
    return Buffer.byteLength(joined + '\\n', 'utf8') <= maxBytes ? (joined + '\\n') : truncateUtf8Bytes(joined, maxBytes);
  }

  function writeRolloverSummary(entry, events) {
    const maxBytes = rolloverMaxBytes();
    const maxTurns = rolloverMaxTurns();
    if (maxBytes <= 0 || maxTurns <= 0) return;
    const file = rolloverFileForKey(entry && entry.key);
    if (!file) return;
    const content = buildRolloverContent(events, maxTurns, maxBytes);
    if (!content) return;
    try {
      writeFileAtomic(file, content);
    } catch (e) {
      console.error('[sessionrot] 写入衔接摘要失败：' + (e && e.message ? e.message : e));
    }
  }

  function consumeRolloverSummary(entryKey) {
    const maxBytes = rolloverMaxBytes();
    if (maxBytes <= 0) return '';
    const file = rolloverFileForKey(entryKey);
    if (!file) return '';
    let raw = '';
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e && e.code !== 'ENOENT') {
        console.error('[sessionrot] 读取衔接摘要失败：' + (e.message || e));
      }
      return '';
    }
    let unlinked = false;
    try {
      fs.unlinkSync(file);
      unlinked = true;
    } catch (e) {
      if (e && e.code === 'ENOENT') return '';
      console.error('[sessionrot] 删除已消费衔接文件失败（降级内存去重）：' + (e && e.message ? e.message : e));
    }
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    if (!unlinked) {
      const dedupKey = String(entryKey) + '|' + String(trimmed.length) + '|' + trimmed.slice(0, 64) + '|' + trimmed.slice(-64);
      if (consumedRolloverFallback.has(dedupKey)) return '';
      consumedRolloverFallback.add(dedupKey);
      if (consumedRolloverFallback.size > 64) {
        const oldest = consumedRolloverFallback.values().next().value;
        if (oldest !== undefined) consumedRolloverFallback.delete(oldest);
      }
    }
    const bounded = Buffer.byteLength(trimmed, 'utf8') > maxBytes
      ? truncateUtf8Bytes(trimmed, maxBytes).trim()
      : trimmed;
    if (!bounded) return '';
    return '[上次会话衔接摘要]\\n' + bounded + '\\n[/上次会话衔接摘要]';
  }

  function readOwnerMoodState() {
    const maxBytes = stateMoodMaxBytes();
    if (maxBytes <= 0) return '';
    const ws = (typeof currentWorkspace === 'function' && currentWorkspace()) || sessionRotDefaultRoomDir();
    const moodPath = process.env.QQBOT_STATE_MOOD_FILE || (String(ws).replace(/[\\\\/]+$/, '') + '/mood.md');
    try {
      const st = fs.statSync(moodPath);
      if (!st || !st.isFile()) return '';
      const raw = fs.readFileSync(moodPath, 'utf8').trim();
      if (!raw) return '';
      const bounded = truncateUtf8Bytes(raw, maxBytes).trim();
      if (!bounded) return '';
      return '当前心情(mood.md)：' + (bounded.includes('\\n') ? '\\n' + bounded : bounded);
    } catch {
      return '';
    }
  }

  async function fetchAllowedGroupsState() {
    const grpCfg = (typeof CONFIG === 'object' && CONFIG && CONFIG.group) ? CONFIG.group : null;
    if (!grpCfg || grpCfg.enabled === false) return '';
    const allowIds = Array.isArray(grpCfg.allow)
      ? grpCfg.allow.map((id) => String(id).trim()).filter((id) => id !== '')
      : [];

    let groupList = null;
    const ttl = stateGroupsTtlMs();
    const now = Date.now();
    if (ttl > 0 && Array.isArray(stateGroupListCache.data) && (now - stateGroupListCache.ts) < ttl) {
      groupList = stateGroupListCache.data;
    } else if (typeof callAdapterAction === 'function' && (typeof state !== 'object' || !state || state.connected !== false)) {
      try {
        const res = await callAdapterAction('get_group_list', {}, 3000);
        if (res && res.ok === true && Array.isArray(res.data)) {
          groupList = res.data;
          if (ttl > 0) stateGroupListCache = { ts: Date.now(), data: groupList };
        }
      } catch { /* OneBot 不可用时回退配置白名单 */ }
    }

    const byId = new Map();
    if (Array.isArray(groupList)) {
      for (const g of groupList) {
        if (g && g.group_id !== undefined && g.group_id !== null) {
          byId.set(String(g.group_id), g);
        }
      }
    }

    const items = [];
    if (allowIds.length > 0) {
      for (const gid of allowIds) {
        const g = byId.get(gid);
        if (g && typeof g.group_name === 'string' && g.group_name.trim() !== '') {
          const name = g.group_name.replace(/\\s+/g, ' ').trim();
          const mc = Number(g.member_count);
          items.push(name + '(' + gid + (Number.isFinite(mc) && mc > 0 ? ', ' + String(mc) + '人' : '') + ')');
        } else {
          items.push(gid);
        }
      }
    } else if (Array.isArray(groupList) && groupList.length > 0) {
      const cap = Math.min(groupList.length, 20);
      for (let i = 0; i < cap; i += 1) {
        const g = groupList[i];
        if (!g || g.group_id === undefined || g.group_id === null) continue;
        const gid = String(g.group_id);
        const name = typeof g.group_name === 'string' ? g.group_name.replace(/\\s+/g, ' ').trim() : '';
        const mc = Number(g.member_count);
        items.push((name ? name + '(' + gid : gid) + (Number.isFinite(mc) && mc > 0 ? ', ' + String(mc) + '人' : '') + (name ? ')' : ''));
      }
      if (groupList.length > cap) items.push('等共' + String(groupList.length) + '个群');
    }

    if (items.length === 0) return '';
    return truncateUtf8Bytes('当前可访问群聊：' + items.join('、'), 1024);
  }

  async function fetchCurrentGroupState(groupId) {
    const gid = String(groupId || '').trim();
    if (!gid) return '';
    let info = null;
    const ttl = stateGroupsTtlMs();
    const now = Date.now();
    const cached = stateGroupInfoCache.get(gid);
    if (ttl > 0 && cached && (now - cached.ts) < ttl) {
      info = cached.data;
    } else if (typeof callAdapterAction === 'function' && (typeof state !== 'object' || !state || state.connected !== false)) {
      try {
        const paramId = typeof toId === 'function' ? toId(gid) : gid;
        const res = await callAdapterAction('get_group_info', { group_id: paramId }, 2500);
        if (res && res.ok === true && res.data && typeof res.data === 'object') {
          info = res.data;
          if (ttl > 0) {
            stateGroupInfoCache.set(gid, { ts: Date.now(), data: info });
            if (stateGroupInfoCache.size > 64) {
              const oldest = stateGroupInfoCache.keys().next().value;
              if (oldest !== undefined) stateGroupInfoCache.delete(oldest);
            }
          }
        }
      } catch { /* 静默降级 */ }
    }
    if (!info || typeof info.group_name !== 'string' || info.group_name.trim() === '') return '';
    const name = info.group_name.replace(/\\s+/g, ' ').trim();
    const mc = Number(info.member_count);
    return truncateUtf8Bytes('当前群聊：' + name + '(' + gid + (Number.isFinite(mc) && mc > 0 ? ', ' + String(mc) + '人' : '') + ')', 256);
  }

  async function buildTurn1ContextInjection(entry, frame) {
    if (!entry || entry.turns !== 1) return '';
    const blocks = [];
    try {
      const rollover = consumeRolloverSummary(entry.key);
      if (rollover) blocks.push(rollover);
    } catch (e) {
      console.error('[sessionrot] 衔接摘要注入异常：' + (e && e.message ? e.message : e));
    }
    if (stateInjectEnabled()) {
      try {
        const lines = [];
        if (isOwnerPrivateChat(entry, frame)) {
          const moodLine = readOwnerMoodState();
          if (moodLine) lines.push(moodLine);
          const groupsLine = await fetchAllowedGroupsState();
          if (groupsLine) lines.push(groupsLine);
        } else if (frame && frame.message_type === 'group' && frame.group_id !== undefined && frame.group_id !== null) {
          const gLine = await fetchCurrentGroupState(frame.group_id);
          if (gLine) lines.push(gLine);
        }
        if (lines.length > 0) {
          blocks.push('[当前状态]\\n' + lines.join('\\n') + '\\n[/当前状态]');
        }
      } catch (e) {
        console.error('[context-inject] 首回合状态直喂异常：' + (e && e.message ? e.message : e));
      }
    }
    return blocks.join('\\n');
  }

  function applyTurn1ContextToMessage(message, prefix) {
    if (!prefix || !message || !Array.isArray(message.content)) return;
    const block = message.content.find((b) => b && b.type === 'text' && typeof b.text === 'string');
    if (!block) return;
    const m = block.text.match(/^(\\[QQ(?:群 [^\\]]+|私聊[^\\]]*)\\])([ \\t]*\\n?|[ \\t]+)?([\\s\\S]*)$/);
    if (m) {
      block.text = m[1] + '\\n' + prefix + '\\n' + m[3];
    } else {
      block.text = prefix + '\\n' + block.text;
    }
  }

  function sessionRotCheck(entry) {
    try {
      if (!entry || !entry.agent || typeof entry.agent.session !== 'object') return;
      const session = entry.agent.session;
      if (typeof session.snapshotEvents !== 'function') return;
      const events = session.snapshotEvents(0, session.seq);
      const n = Array.isArray(events) ? events.length : 0;
      const maxEvents = sessionRotMaxEvents();
      const maxBytes = sessionRotMaxBytes();
      const textBytes = measureSessionTextBytes(events);
      const hitEvents = n >= maxEvents;
      const hitBytes = maxBytes > 0 && textBytes >= maxBytes;
      if (!hitEvents && !hitBytes) return;

      const firstTrigger = entry.needRotate !== true;
      entry.needRotate = true;

      // 每条会话独立原子落盘衔接摘要（即便队列中还有已排队的额外回合，也刷新为最新状态）
      writeRolloverSummary(entry, events);

      // 仅首次触发且仅限拥有者私聊才写入共享 memory/topics/会话摘要.md，严防群聊噪音污染拥有者私有记忆
      if (firstTrigger && isOwnerPrivateChat(entry, null) && entry.rotSummaryWritten !== true) {
        entry.rotSummaryWritten = true;
        const texts = [];
        try {
          for (let i = events.length - 1; i >= 0 && texts.length < 6; i -= 1) {
            const ev = events[i];
            if (ev && ev.type === 'user/message') {
              const raw = extractEventContentText(ev);
              if (!raw || isInternalUserEvent(ev, raw)) continue;
              const cleaned = cleanRolloverTurn(raw, true).replace(/^- [^:]+:\\s*/, '').trim();
              if (cleaned !== '') texts.unshift(cleaned.slice(0, 100));
            }
          }
        } catch { /* 摘不出来就只记时间 */ }
        const ws = (typeof currentWorkspace === 'function' && currentWorkspace()) || sessionRotDefaultRoomDir();
        const dir = process.env.QQBOT_MEMORY_TOPICS_DIR || (ws.replace(/[\\\\/]+$/, '') + '/memory/topics');
        const target = dir.replace(/[\\\\/]+$/, '') + '/会话摘要.md';
        fs.mkdirSync(dir, { recursive: true });
        if (!fs.existsSync(target) || fs.statSync(target).size === 0) {
          fs.writeFileSync(target, '<!-- 会话摘要 · 历史对话 轮转 聊天记录 -->\\n');
        }
        const isoDate = localIsoDate();
        const summary = texts.length > 0 ? texts.join(' ｜ ') : '（无文本摘录）';
        fs.appendFileSync(target, '- [' + isoDate + '] [' + String(entry.key) + ' 轮转/' + n + '事件] ' + summary + '\\n');
      }

      if (firstTrigger) {
        const reason = hitEvents && hitBytes ? 'events+bytes' : (hitBytes ? 'bytes' : 'events');
        console.log('[sessionrot] 会话 ' + String(entry.key) + ' 触发轮转（' + reason + '，' + n + '事件，' + textBytes + '字节），下一条消息换新会话');
      }
    } catch (e) {
      console.error('[sessionrot] ' + (e && e.message ? e.message : e));
    }
  }

` + anchor;
s = s.replace(anchor, helper);

// 2) Turn-1 rollover + lightweight state direct-feed right before acked/followup (KV-cache friendly, once per session)
const ackAnchorRe = /^([ \t]*)let acked = false;/m;
if (!ackAnchorRe.test(s)) {
  console.log('acked anchor missing'); process.exit(1);
}
s = s.replace(ackAnchorRe, (m, indent) =>
  `${indent}if (entry.turns === 1) {   // SESSIONROT_V4_PATCH CONTEXT_INJECT_PATCH\n`
  + `${indent}  const turn1Ctx = await buildTurn1ContextInjection(entry, frame);\n`
  + `${indent}  if (turn1Ctx) applyTurn1ContextToMessage(message, turn1Ctx);\n`
  + `${indent}}\n`
  + m
);

// 3) Trigger after extractReply
if (!s.includes('    const reply = extractReply(entry.agent);')) {
  console.log('extractReply call anchor missing'); process.exit(1);
}
s = s.replace('    const reply = extractReply(entry.agent);',
  '    const reply = extractReply(entry.agent);   // SESSIONROT_PATCH\n    sessionRotCheck(entry);');

// 4) Rotate & restore persisted epoch inside getEntry (clean up old guard + context hooks)
const getOld = `    const existing = state.convos.get(entryKey);
    if (existing !== undefined) return existing.ready;`;
if (!s.includes(getOld)) { console.log('getEntry anchor missing'); process.exit(1); }
s = s.replace(getOld, `    loadSessionRotEpochs();
    const existing = state.convos.get(entryKey);
    if (existing !== undefined && existing.needRotate === true) {
      // SESSIONROT_PATCH: 超长会话 → 释放旧 guard/上下文钩子、新 epoch、持久化、新会话
      try { if (typeof existing.liftGuard === 'function') existing.liftGuard(); } catch { /* ignore */ }
      try { if (typeof existing.liftContextHooks === 'function') existing.liftContextHooks(); } catch { /* ignore */ }
      const rotEpoch = (SESSIONROT_EPOCH.get(entryKey) || 0) + 1;
      SESSIONROT_EPOCH.set(entryKey, rotEpoch);
      saveSessionRotEpochs();
      state.convos.delete(entryKey);
      sessionId = sessionId + '-e' + String(rotEpoch);
    } else if (existing !== undefined) {
      return existing.ready;
    } else {
      const savedEpoch = SESSIONROT_EPOCH.get(entryKey) || 0;
      if (savedEpoch > 0) sessionId = sessionId + '-e' + String(savedEpoch);
    }`);

// 5) Install per-agent system-prompt/assemble privacy isolation & tool-slimming hooks when entry.ready resolves
const readyOld = `    state.convos.set(entryKey, entry);
    return entry.ready;`;
if (!s.includes(readyOld)) { console.log('getEntry ready anchor missing'); process.exit(1); }
s = s.replace(readyOld, `    entry.ready = entry.ready.then((resolvedEntry) => {   // CONTEXT_INJECT_PATCH
      installAgentSessionHooks(resolvedEntry);
      return resolvedEntry;
    });
    state.convos.set(entryKey, entry);
    return entry.ready;`);

fs.writeFileSync(p, s);
console.log('sessionrot v4 + context inject patch applied');
