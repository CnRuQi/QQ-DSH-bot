// 上游桩（fixture）—— 忠实还原 dsh-qq-bot@0.6.1 全部 22 个补丁的真实锚点与状态机
import process from 'node:process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const TAG = '[qqbot]';
const TIER_LABEL = { owner: '拥有者', admin: '管理员', guest: '访客' };
const CONFIG = {
  group: { enabled: true, allow: ['200000001'], requireAt: false },
  private: { enabled: true, allow: ['100000001'] },
  reply: { maxChars: 1200, ackAfterMs: 0, ackText: '', firstTurnHint: '', contextHeader: true },
  auth: { owners: ['100000001'], guestDshTools: false, guestToolAllow: ['qqbot'] },
  admin: { enabled: true, allowConsole: true, dryRun: false },
  commandPrefix: '',
  perChatSession: true,
  workspace: '',
};

const state = {
  connected: true, statusReason: '',
  stats: { inbound: 0, accepted: 0, skipped: 0, replies: 0, chunks: 0, errors: 0, notices: 0, admin: 0 },
  convos: new Map(),
};

const _sent = [];
const _actions = [];
let _mockActionHandler = async (action, params) => ({ ok: true, action, params, data: null });
let _mockReply = '测试回复';
let _mockEvents = [];
let _mockSessionCreator = null;
let _registeredTools = [];
let _liftedGuards = 0;

let handle = null;
const currentWorkspace = () => (CONFIG.workspace || process.cwd());
const toId = (v) => (/^\d+$/.test(String(v)) ? Number(v) : String(v));
const allowlistOk = (allow, id) => !Array.isArray(allow) || allow.length === 0 || allow.some((e) => String(e) === String(id));
const describeError = (e) => String(e && e.message ? e.message : e);
const chunkText = (text, limit) => [String(text).slice(0, limit || 1200)];
const callAdapterAction = async (action, params, _timeoutMs) => {
  _actions.push({ action, params });
  return _mockActionHandler(action, params);
};
const entryForAgent = (agent) => {
  for (const pair of state.convos) if (pair[1].agent === agent) return pair[1];
  return null;
};

async function resolveAuthority(userId, _groupId) {
  const isOwner = CONFIG.auth.owners.includes(String(userId));
  return {
    owner: isOwner,
    tier: isOwner ? 'owner' : 'guest',
    sources: isOwner ? ['owners'] : [],
  };
}

function writeToAdapter(frame) {
  if (handle !== null && handle.stdin) {
    const sink = handle.stdin;
    if (sink === null || sink === undefined || typeof sink.write !== 'function') return false;
    try { sink.write(JSON.stringify(frame) + '\n'); return true; }
    catch { return false; }
  }
  _sent.push(frame);
  return true;
}

function spawnAdapter(mockProc) {
  const proc = mockProc || { stdin: Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false, writable: true, write: () => true }) };
  handle = proc;
  return proc;
}

const ctx = {
  tools: { register: (t) => { _registeredTools.push(t); return () => {}; } },
  effect: (fn) => fn(),
  inject: (_deps, cb) => cb({ tools: ctx.tools, effect: ctx.effect }),
};

function buildPrompt(frame, text, entry) {
  const sender = frame.sender;
  const who = (sender !== null && sender !== undefined)
    ? (sender.card ? String(sender.card) : (sender.nickname ? String(sender.nickname) : '未知用户'))
    : '未知用户';
  const body = text === '' ? '（发来了一张图片）' : text;
  if (CONFIG.reply.contextHeader !== true) return body;
  const where = frame.message_type === 'group' ? 'QQ群 ' + String(frame.group_id) : 'QQ私聊';
  let tag = '';
  if (entry !== null && entry !== undefined && entry.speaker !== null && entry.speaker !== undefined) {
    const tier = TIER_LABEL[entry.speaker.tier] === undefined ? entry.speaker.tier : TIER_LABEL[entry.speaker.tier];
    const src = Array.isArray(entry.speaker.sources) && entry.speaker.sources.length > 0 ? '｜' + entry.speaker.sources.join('+') : '';
    tag = ' · 身份:' + tier + src;
  }
  return '[' + where + ' · ' + who + '(' + String(frame.user_id) + ')' + tag + '] ' + body;
}
function extractReply(agent) { return agent && agent._reply !== undefined ? agent._reply : _mockReply; }
function lastTurnReason() { return 'completed'; }

  function onAdapterFrame(frame) {
    if (frame.type === 'message') {
      state.stats.inbound += 1;
      void acceptMessage(frame);
    } else if (frame.type === 'notice') {
      state.stats.notices += 1;
    } else if (frame.type === 'send_result') {
      if (frame.ok === true) state.stats.chunks += 1;
    }
  }

  async function runTurn(entry, frame, text, generation, allowDsh) {
    if (entry.generation !== generation) return;
    entry.dshAllowed = allowDsh === true;
    entry.turns += 1;

    const body = buildPrompt(frame, text, entry);
    entry.lastBody = body;
    entry.lastAllowDsh = entry.dshAllowed;
    entry.lastSpeaker = entry.speaker ? { ...entry.speaker } : null;
    entry.lastFrame = frame;
    const message = { id: 'm1', role: 'user', content: [{ type: 'text', text: body }] };

    let acked = false;
    let cancelAck = null;
    try {
      if (entry.agent && typeof entry.agent.followup === 'function') entry.agent.followup(message);
      if (entry.agent && typeof entry.agent.whenIdle === 'function') await entry.agent.whenIdle();
    } finally {
      if (typeof cancelAck === 'function') cancelAck();
    }

    const reply = extractReply(entry.agent);
    if (reply === '') {
      if (!acked) sendReply(frame, '（本轮没有产生文字回复：' + lastTurnReason(entry.agent) + '）');
      return;
    }
    sendReply(frame, reply);
    state.stats.replies += 1;
  }

  function getEntry(entryKey, sessionId, _preset) {
    const existing = state.convos.get(entryKey);
    if (existing !== undefined) return existing.ready;
    const entry = {
      key: entryKey, sessionId, turns: 0, generation: 0, queue: Promise.resolve(),
      speaker: null,
      groupId: entryKey.startsWith('group-') ? entryKey.slice(6) : null,
      dshAllowed: false,
      liftGuard: () => { _liftedGuards += 1; },
      agent: {
        session: {
          seq: 1,
          snapshotEvents: () => _mockEvents.slice(),
        },
        followup: (m) => { _mockEvents.push({ type: 'user/message', data: { message: m } }); },
        whenIdle: async () => {},
      },
    };
    if (typeof _mockSessionCreator === 'function') _mockSessionCreator(entry);
    entry.ready = Promise.resolve(entry);
    state.convos.set(entryKey, entry);
    return entry.ready;
  }

  async function acceptMessage(frame) {
    const isGroup = frame.message_type === 'group';
    const policy = isGroup ? CONFIG.group : CONFIG.private;
    const chatId = isGroup ? frame.group_id : frame.user_id;
    if (policy.enabled !== true) { state.stats.skipped += 1; return; }
    const selfId = frame.self_id === null || frame.self_id === undefined ? null : String(frame.self_id);
    if (selfId !== null && String(frame.user_id) === selfId) { state.stats.skipped += 1; return; }
    if (!allowlistOk(policy.allow, chatId)) { state.stats.skipped += 1; return; }
    let text = typeof frame.text === 'string' ? frame.text : '';
    if (isGroup && policy.requireAt === true) {
      const mention = selfId === null ? null : '@' + selfId;
      if (mention !== null) {
        if (!text.includes(mention)) { state.stats.skipped += 1; return; }
        text = text.split(mention).join(' ').trim();
      } else if (!text.includes('@')) { state.stats.skipped += 1; return; }
    }
    if (text === '' && !(typeof frame.images === 'number' && frame.images > 0)) { state.stats.skipped += 1; return; }
    state.stats.accepted += 1;
    const entryKey = (isGroup ? 'group-' : 'private-') + String(chatId);
    const sessionId = 'qqbot-' + entryKey;
    const entry = await getEntry(entryKey, sessionId, '');
    const speakerAuthority = await resolveAuthority(frame.user_id, isGroup ? chatId : null);
    entry.groupId = isGroup ? String(chatId) : null;
    entry.speaker = {
      userId: String(frame.user_id),
      groupId: entry.groupId,
      tier: speakerAuthority.tier,
      owner: speakerAuthority.owner === true,
      sources: speakerAuthority.sources,
    };
    const allowDsh = speakerAuthority.owner === true || CONFIG.auth.guestDshTools === true;
    const generation = entry.generation;
    entry.queue = entry.queue
      .then(() => runTurn(entry, frame, text, generation, allowDsh))
      .catch((error) => {
        state.stats.errors += 1;
        console.error(TAG + ' ' + entryKey + ' 回合失败：' + describeError(error));
      });
  }

  function sendReply(frame, text) {
    const target = frame.message_type === 'group' ? frame.group_id : frame.user_id;
    if (target === null || target === undefined) return;
    for (const chunk of chunkText(String(text), CONFIG.reply.maxChars)) {
      writeToAdapter({
        type: 'send',
        message_type: frame.message_type === 'group' ? 'group' : 'private',
        target_id: String(target),
        text: chunk,
      });
    }
  }

const qqbot = {
  name: 'qqbot',
  description: '查看或操作本地 QQ Bot 桥接（OneBot 11 → NapCat）。'
    + 'action="status" 查看连接状态与所有 QQ 会话；action="send" 主动发一条 QQ 消息；'
    + 'action="interrupt" 中断某个（或全部）会话正在跑的回合。',
  parameters: {
    action: { type: 'string', description: 'status | send | interrupt' },
  },
  async execute(args) {
    const action = (args !== null && args !== undefined && typeof args.action === 'string') ? args.action : '';
    if (action === 'status') return { ok: true };
    if (action === 'send') {
      const targetId = String(args.target_id ?? '');
      const text = String(args.text ?? '');
      if (targetId === '' || text === '') return { ok: false, error: 'send 需要 target_id 和 text' };
      return { ok: writeToAdapter({ type: 'send', message_type: args.message_type === 'group' ? 'group' : 'private', target_id: targetId, text }) };
    }
    if (action === 'interrupt') {
      return { ok: true, interrupted: [...state.convos.keys()] };
    }
    return { ok: false, error: '未知 action ' + JSON.stringify(action) };
  },
};
ctx.effect(() => ctx.tools.register(qqbot));

const qqgroup = {
  name: 'qqgroup',
  async execute(args) {
    const groupId = args.group_id ? String(args.group_id) : null;
    const uid = args.user_id ? String(args.user_id) : null;
    const plans = {
      poke: () => ((groupId === null || uid === null) ? null : { action: 'send_group_poke', params: { group_id: toId(groupId), user_id: toId(uid) } }),
    };
    const plan = plans[args.action] ? plans[args.action]() : null;
    if (!plan) return { ok: false, error: '缺少参数' };
    const result = await callAdapterAction(plan.action, plan.params);
    return { ok: result.ok === true, action: plan.action, params: plan.params };
  },
};
ctx.effect(() => ctx.tools.register(qqgroup));

export const __test = {
  CONFIG, state, _sent, _actions, _registeredTools,
  getLiftedGuards: () => _liftedGuards,
  setHandle: (h) => { handle = h; },
  spawnAdapter, writeToAdapter,
  setMockActionHandler: (fn) => { _mockActionHandler = fn; },
  setMockReply: (r) => { _mockReply = r; },
  setMockEvents: (evs) => { _mockEvents = evs; },
  setMockSessionCreator: (fn) => { _mockSessionCreator = fn; },
  reset: () => {
    handle = null;
    _sent.length = 0; _actions.length = 0; _mockEvents = []; _liftedGuards = 0;
    CONFIG.group.requireAt = false;
    state.convos.clear();
    state.dedupSeen = [];
    state.pokeHistory = new Map();
    state.stats = { inbound: 0, accepted: 0, skipped: 0, replies: 0, chunks: 0, errors: 0, notices: 0, admin: 0 };
  },
  onAdapterFrame, acceptMessage, runTurn, getEntry, sendReply, qqbot, qqgroup,
};
export { crypto };
