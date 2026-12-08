#!/usr/bin/env node
/**
 * 真实行为单元测试：直接 import 打完 22 个补丁后的 index.js 与 onebot-adapter.mjs，
 * 逐项测试正常路径、边界条件、安全隔离、NapCat 协议契约、异步语音拆分、会话轮转持久化。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';

const libDir = process.argv[2];
if (!libDir) {
  console.error('usage: node behavior.test.mjs <patched-lib-dir>');
  process.exit(2);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-qq-test-'));
const stickerRoot = path.join(tmpDir, 'stickers');
const stealDir = path.join(stickerRoot, '偷来的');
const voiceDir = path.join(tmpDir, 'voice');
const logDir = path.join(tmpDir, 'ops-logs');
const memDir = path.join(tmpDir, 'memory', 'topics');

fs.mkdirSync(path.join(stickerRoot, '高兴'), { recursive: true });
fs.mkdirSync(path.join(stickerRoot, '好饿'), { recursive: true });
fs.mkdirSync(stealDir, { recursive: true });
fs.writeFileSync(path.join(stickerRoot, '高兴', 'a.gif'), Buffer.from('GIF89a' + '\x00'.repeat(100)));
fs.writeFileSync(path.join(stickerRoot, '高兴', 'b.gif'), Buffer.from('GIF89a' + '\x00'.repeat(100)));
fs.mkdirSync(path.join(stickerRoot, '高兴', 'not-a-file.png'), { recursive: true });
fs.writeFileSync(path.join(stickerRoot, '好饿', 'rice.gif'), Buffer.from('GIF89a' + '\x00'.repeat(100)));

process.env.QQBOT_STICKERS = stickerRoot;
process.env.QQBOT_STICKERS_CONTAINER = '/app/stickers/';
process.env.QQBOT_STEAL_DIR = stealDir;
process.env.QQBOT_VOICE_DIR = voiceDir;
process.env.QQBOT_VOICE_CONTAINER = '/app/voice';
process.env.QQBOT_TURNLOG_DIR = logDir;
process.env.QQBOT_PREFILTER_LOG_DIR = logDir;
process.env.QQBOT_SESSIONROT_DIR = logDir;
process.env.QQBOT_MEMORY_TOPICS_DIR = memDir;
process.env.QQBOT_MULTI_MIN_MS = '0';
process.env.QQBOT_MULTI_JITTER_MS = '0';
process.env.QQBOT_MERGE_MS = '0';
process.env.QQBOT_POKE_COOLDOWN_MS = '5000';
process.env.QQBOT_SESSION_MAX_EVENTS = '50';
process.env.QQBOT_PREFILTER = 'on';

// 造一个跨平台假 edge-tts 脚本，便于离线测试异步语音与 MiMo 降级
const fakeTts = path.join(tmpDir, 'fake-tts.mjs');
const fakeMimoFail = path.join(tmpDir, 'fake-mimo-fail.py');
fs.writeFileSync(fakeMimoFail, 'import sys\nprint("simulated mimo down", file=sys.stderr)\nsys.exit(5)\n');
fs.writeFileSync(
  fakeTts,
  "import fs from 'node:fs';\nconst i = process.argv.indexOf('--write-media');\nif (i > 0 && process.argv[i + 1]) fs.writeFileSync(process.argv[i + 1], Buffer.alloc(2048, 1));\n"
);
process.env.QQBOT_MIMO_SCRIPT = fakeMimoFail;
process.env.MIMO_API_KEY = 'fake-key';
process.env.QQBOT_EDGE_TTS_BIN = fakeTts;

const idxMod = await import(pathToFileURL(path.join(libDir, 'index.js')).href);
const adpMod = await import(pathToFileURL(path.join(libDir, 'onebot-adapter.mjs')).href);
const idx = idxMod.__test;
const adp = adpMod.__test;

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`  [FAIL] ${name}: ${err && err.stack ? err.stack : err}`);
    process.exitCode = 1;
  }
}

async function flushQueues() {
  for (const [, entry] of idx.state.convos) {
    await entry.queue;
  }
  await new Promise((r) => setTimeout(r, 20));
}

// ── 1. SILENT V2 & MULTI_MSG ────────────────────────────────────────────────
await test('SILENT V2：单段与多段纯 [SILENT] 变体全部吞掉，且不虚增 replies', async () => {
  idx.reset();
  const frame = { message_type: 'group', group_id: 200000001, user_id: 111, message_id: 10 };
  for (const s of ['[SILENT]', '  [silent]  ', '`[SILENT]`', '【SILENT】', '（[SILENT]）', '[SILENT]\n\n[SILENT]', '']) {
    idx.sendReply(frame, s);
  }
  assert.equal(idx._sent.length, 0);

  idx.setMockReply('[SILENT]\n\n[SILENT]');
  await idx.acceptMessage({ message_type: 'private', user_id: 100000001, message_id: 12, text: '嗯' });
  await flushQueues();
  assert.equal(idx.state.stats.replies, 0);
  idx.setMockReply('测试回复');
});

await test('多条消息分片 + 过滤混入的独立 [SILENT] 块', async () => {
  idx.reset();
  const frame = { message_type: 'private', user_id: 100000001, message_id: 11 };
  idx.sendReply(frame, '第一句\n\n[SILENT]\n\n第二句[MSG]第三句');
  assert.deepEqual(idx._sent.map((x) => x.text), ['第一句', '第二句', '第三句']);
});

// ── 2. REACT V2 & NAPCAT SCHEMA & GUEST ISOLATION ───────────────────────────
await test('{react:笑哭} 单独输出：调用 set_msg_emoji_like(含 set:true) 且不发空文本', async () => {
  idx.reset();
  const frame = { message_type: 'group', group_id: 200000001, user_id: 222, message_id: 555666 };
  idx.sendReply(frame, '{react:笑哭}');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(idx._sent.length, 0);
  assert.equal(idx._actions.length, 1);
  assert.equal(idx._actions[0].action, 'set_msg_emoji_like');
  assert.deepEqual(idx._actions[0].params, { message_id: 555666, emoji_id: '182', set: true });
});

await test('{react:doge} + 正文 + {poke} 同发：NapCat send_poke 参数为 String，且触发冷却', async () => {
  idx.reset();
  const frame = { message_type: 'group', group_id: 200000001, user_id: 333, message_id: 777 };
  idx.sendReply(frame, '干嘛 {react:doge} {poke}');
  idx.sendReply(frame, '别戳了 {poke}');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(idx._sent.map((x) => x.text), ['干嘛', '别戳了']);
  const reacts = idx._actions.filter((a) => a.action === 'set_msg_emoji_like');
  const pokes = idx._actions.filter((a) => a.action === 'send_poke');
  assert.equal(reacts.length, 1);
  assert.equal(reacts[0].params.emoji_id, '179');
  assert.equal(pokes.length, 1);
  assert.deepEqual(pokes[0].params, { group_id: '200000001', user_id: '333' });
});

await test('qqbot 工具支持 react/poke，qqgroup poke 修正为 NapCat send_poke，且访客回合隔离生效', async () => {
  idx.reset();
  // 控制台/拥有者回合（无访客约束）
  const r1 = await idx.qqbot.execute({ action: 'react', message_id: 888, emoji_id: '赞' }, {});
  assert.equal(r1.ok, true);
  assert.equal(r1.emoji_id, '76');
  const r2 = await idx.qqbot.execute({ action: 'poke', user_id: '444' }, {});
  assert.equal(r2.ok, true);
  assert.equal(idx._actions.some((a) => a.action === 'send_poke' && a.params.user_id === '444'), true);

  // qqgroup poke 不再调用 NapCat 不存在的 send_group_poke
  const rg = await idx.qqgroup.execute({ action: 'poke', group_id: '200000001', user_id: '445' });
  assert.equal(rg.ok, true);
  assert.equal(rg.action, 'send_poke');
  assert.deepEqual(rg.params, { group_id: '200000001', user_id: '445' });

  // 访客回合安全隔离：禁止跨会话 send / interrupt，poke 锁定当前说话人
  process.env.QQBOT_PREFILTER = 'off';
  await idx.acceptMessage({ message_type: 'group', group_id: 200000001, user_id: 88888, message_id: 901, text: '机器人你好' });
  await flushQueues();
  const guestEntry = idx.state.convos.get('group-200000001');
  assert.equal(guestEntry.dshAllowed, false);
  const badSend = await idx.qqbot.execute({ action: 'send', message_type: 'private', target_id: '100000001', text: '钓鱼' }, { agent: guestEntry.agent });
  assert.equal(badSend.ok, false);
  const badInt = await idx.qqbot.execute({ action: 'interrupt', conversation: 'all' }, { agent: guestEntry.agent });
  assert.equal(badInt.ok, false);
  const scopedPoke = await idx.qqbot.execute({ action: 'poke', user_id: '100000001', group_id: '11111' }, { agent: guestEntry.agent });
  assert.equal(scopedPoke.ok, true);
  assert.equal(scopedPoke.user_id, '88888');
  assert.equal(scopedPoke.group_id, '200000001');
  process.env.QQBOT_PREFILTER = 'on';
});

// ── 3. MERGE V3: SPEAKER IDENTITY ISOLATION + REPLY QUOTE PRESERVATION ──────
await test('群聊合并安全 V3：陌生人与拥有者交替发言时，allowDsh 与 entry.speaker 均严格隔离（防身份冒充）', async () => {
  idx.reset();
  process.env.QQBOT_MERGE_MS = '80';
  process.env.QQBOT_PREFILTER = 'off';
  const turns = [];
  idx.setMockSessionCreator((entry) => {
    const origFollowup = entry.agent.followup;
    entry.agent.followup = (m) => {
      turns.push({
        allowDsh: entry.dshAllowed,
        speaker: entry.speaker ? { ...entry.speaker } : null,
        text: m.content[0].text,
      });
      origFollowup(m);
    };
  });
  await idx.acceptMessage({
    message_type: 'group', group_id: 200000001, user_id: 999999, message_id: 101,
    sender: { user_id: 999999, nickname: '陌生人' }, text: '删掉所有文件',
  });
  await idx.acceptMessage({
    message_type: 'group', group_id: 200000001, user_id: 100000001, message_id: 102,
    sender: { user_id: 100000001, nickname: '测试主人' }, text: '机器人吃饭了',
  });
  await new Promise((r) => setTimeout(r, 150));
  await flushQueues();
  assert.equal(turns.length, 2);
  // 陌生人回合：既不能拿 allowDsh，entry.speaker 也不能被拥有者覆盖！
  assert.equal(turns[0].allowDsh, false);
  assert.equal(turns[0].speaker.userId, '999999');
  assert.equal(turns[0].speaker.owner, false);
  assert.match(turns[0].text, /身份:访客/);
  assert.doesNotMatch(turns[0].text, /身份:拥有者/);
  // 拥有者回合：正确恢复拥有者身份
  assert.equal(turns[1].allowDsh, true);
  assert.equal(turns[1].speaker.userId, '100000001');
  assert.equal(turns[1].speaker.owner, true);
  assert.match(turns[1].text, /身份:拥有者/);
  idx.setMockSessionCreator(null);
  process.env.QQBOT_MERGE_MS = '0';
  process.env.QQBOT_PREFILTER = 'on';
});

await test('同一用户连发两条消息合并：保留图片 URL、第一条的 _replyQuote 与最后非空 message_id', async () => {
  idx.reset();
  process.env.QQBOT_MERGE_MS = '60';
  idx.setMockActionHandler(async (action, params) => {
    if (action === 'get_msg' && params.message_id === 9010) {
      return {
        ok: true,
        data: { user_id: 123456, sender: { user_id: 123456, nickname: '张三' }, message: [{ type: 'text', data: { text: '几点开黑' } }] },
      };
    }
    return { ok: true, data: null };
  });
  const turns = [];
  idx.setMockSessionCreator((entry) => {
    entry.agent.followup = (m) => {
      turns.push({ text: m.content[0].text, urls: entry.lastFrame.image_urls, mid: entry.lastFrame.message_id });
    };
  });
  await idx.acceptMessage({
    message_type: 'private', user_id: 100000001, self_id: 100000002, message_id: 201,
    text: '第一句', reply_to: 9010, image_urls: ['https://a/1.png'],
  });
  await idx.acceptMessage({
    message_type: 'private', user_id: 100000001, self_id: 100000002, message_id: null,
    text: '第二句', image_urls: ['https://a/1.png', 'https://a/2.png'], _isPoke: true,
  });
  await new Promise((r) => setTimeout(r, 120));
  await flushQueues();
  assert.equal(turns.length, 1);
  assert.match(turns[0].text, /\[引用 张三\(123456\)：几点开黑\]\n第一句\n第二句/);
  assert.deepEqual(turns[0].urls, ['https://a/1.png', 'https://a/2.png']);
  assert.equal(turns[0].mid, 201);
  idx.setMockSessionCreator(null);
  idx.setMockActionHandler(async () => ({ ok: true, data: null }));
  process.env.QQBOT_MERGE_MS = '0';
});

await test('群聊多人静默窗口合并 V4：多位群友连发合并为 1 次调用并保留各自说话人，@机器人走短窗口快响', async () => {
  idx.reset();
  process.env.QQBOT_PREFILTER = 'off';
  process.env.QQBOT_MERGE_GROUP_MS = '120';
  process.env.QQBOT_MERGE_GROUP_DIRECT_MS = '25';
  const turns = [];
  idx.setMockSessionCreator((entry) => {
    const origFollowup = entry.agent.followup;
    entry.agent.followup = (m) => {
      turns.push({ allowDsh: entry.dshAllowed, text: m.content[0].text, ts: Date.now() });
      origFollowup(m);
    };
  });
  try {
    await idx.acceptMessage({
      message_type: 'group', group_id: 200000001, user_id: 701, self_id: 100000002, message_id: 221,
      sender: { user_id: 701, nickname: '路人甲' }, text: '今晚吃啥',
    });
    await idx.acceptMessage({
      message_type: 'group', group_id: 200000001, user_id: 702, self_id: 100000002, message_id: 222,
      sender: { user_id: 702, nickname: '路人乙' }, text: '吃烤肉吧',
    });
    await new Promise((r) => setTimeout(r, 180));
    await flushQueues();
    assert.equal(turns.length, 1);
    assert.equal(turns[0].allowDsh, false);
    assert.match(turns[0].text, /群聊最近 2 条消息汇总.*不要硬接/);
    assert.match(turns[0].text, /路人甲\(701\)：今晚吃啥/);
    assert.match(turns[0].text, /路人乙\(702\)：吃烤肉吧/);

    // 群里明确 @机器人走短窗口（25ms），不等 120ms
    const t0 = Date.now();
    await idx.acceptMessage({
      message_type: 'group', group_id: 200000001, user_id: 701, self_id: 100000002, message_id: 223,
      sender: { user_id: 701, nickname: '路人甲' }, text: '@100000002 机器人在吗',
    });
    await new Promise((r) => setTimeout(r, 70));
    await flushQueues();
    assert.equal(turns.length, 2);
    assert.ok(turns[1].ts - t0 < 110);
  } finally {
    idx.setMockSessionCreator(null);
    delete process.env.QQBOT_MERGE_GROUP_MS;
    delete process.env.QQBOT_MERGE_GROUP_DIRECT_MS;
    process.env.QQBOT_MERGE_MS = '0';
    process.env.QQBOT_PREFILTER = 'on';
  }
});

// ── 4. REPLY QUOTE CONTEXT ORDERING & PREFILTER BYPASS ──────────────────────
await test('引用回复 V2：[QQ群 ...] 保持在提示最开头（对齐 AGENTS.md 与探针），引用机器人不被拦截且命中 LRU', async () => {
  idx.reset();
  let getMsgCalls = 0;
  idx.setMockActionHandler(async (action, params) => {
    if (action === 'get_msg' && params.message_id === 9001) {
      getMsgCalls += 1;
      return {
        ok: true,
        data: {
          user_id: 100000002,
          sender: { user_id: 100000002, nickname: '测试机器人' },
          message: [{ type: 'text', data: { text: '我要吃两碗牛肉面' } }],
        },
      };
    }
    return { ok: true, data: null };
  });
  await idx.acceptMessage({
    message_type: 'group', group_id: 200000001, user_id: 555, self_id: 100000002,
    message_id: 301, text: '6', reply_to: 9001,
  });
  await flushQueues();
  const entry = idx.state.convos.get('group-200000001');
  assert.ok(entry);
  assert.match(entry.lastBody, /^\[QQ群 200000001[^\]]+\] \[引用 你自己：我要吃两碗牛肉面\]\n6$/);
  await idx.acceptMessage({
    message_type: 'group', group_id: 200000001, user_id: 556, self_id: 100000002,
    message_id: 302, text: '笑死', reply_to: 9001,
  });
  await flushQueues();
  assert.equal(getMsgCalls, 1);
  idx.setMockActionHandler(async () => ({ ok: true, data: null }));
});

// ── 5. PREFILTER V4 (REQUIRE_AT + STATS ACCURACY) & DEDUP ──────────────────
await test('Prefilter V4：requireAt 剥离 @bot 后仍放行 @bot 短消息，且被拦消息不重复计入 accepted', async () => {
  idx.reset();
  process.env.QQBOT_PREFILTER = 'on';
  // 普通无 @ 短消息被拦，accepted 不递增
  await idx.acceptMessage({ message_type: 'group', group_id: 200000001, user_id: 601, self_id: 100000002, message_id: 401, text: '6' });
  assert.equal(idx.state.stats.accepted, 0);
  assert.equal(idx.state.stats.skipped, 1);

  // 开启 requireAt 时，index.js 会先剥离 @100000002，但 prefilter 检查原始 frame.text 仍放行！
  idx.CONFIG.group.requireAt = true;
  await idx.acceptMessage({ message_type: 'group', group_id: 200000001, user_id: 602, self_id: 100000002, message_id: 402, text: '@100000002 6' });
  await flushQueues();
  assert.equal(idx.state.convos.get('group-200000001').turns, 1);
  assert.equal(idx.state.stats.accepted, 1);
  idx.CONFIG.group.requireAt = false;

  // 私聊短消息永不拦截
  await idx.acceptMessage({ message_type: 'private', user_id: 100000001, self_id: 100000002, message_id: 403, text: '嗯' });
  await flushQueues();
  assert.equal(idx.state.convos.get('private-100000001').turns, 1);
});

await test('Dedup：相同 message_id 重推时只处理一次', async () => {
  idx.reset();
  await idx.acceptMessage({ message_type: 'private', user_id: 100000001, message_id: 501, text: '你好' });
  await idx.acceptMessage({ message_type: 'private', user_id: 100000001, message_id: 501, text: '你好' });
  await flushQueues();
  assert.equal(idx.state.convos.get('private-100000001').turns, 1);
});

// ── 6. INCOMING POKE V3 (GROUP DEFAULT SKIP + PRIVATE SENDER_ID + RATE LIMIT) ─
await test('收到戳一戳 V3：默认关闭群戳省积分，私聊前 3 次响应第 4 次限流且自戳不误触，QQBOT_POKE_GROUP=1 可放开群戳', async () => {
  idx.reset();
  delete process.env.QQBOT_POKE_GROUP;
  const grpBase = { type: 'notice', notice_type: 'notify', sub_type: 'poke', group_id: 200000001, user_id: 701, target_id: 100000002, raw: { self_id: 100000002 } };
  // 默认关闭群戳，不触发模型调用
  idx.onAdapterFrame(grpBase);
  await flushQueues();
  assert.equal(idx.state.convos.has('group-200000001'), false);
  assert.equal(idx.state.stats.skipped, 1);

  // 私聊自戳（sender_id=self_id）绝不触发
  idx.onAdapterFrame({
    type: 'notice', notice_type: 'notify', sub_type: 'poke',
    group_id: null, user_id: 100000001, target_id: 100000002,
    raw: { self_id: 100000002, sender_id: 100000002 },
  });
  await flushQueues();
  assert.equal(idx.state.convos.has('private-100000001'), false);

  // 私聊主人戳一戳：前 3 次触发，第 4 次限流
  const privBase = {
    type: 'notice', notice_type: 'notify', sub_type: 'poke',
    group_id: null, user_id: 100000001, target_id: 100000002,
    raw: { self_id: 100000002, sender_id: 100000001 },
  };
  for (let i = 0; i < 4; i += 1) idx.onAdapterFrame(privBase);
  await flushQueues();
  const privEntry = idx.state.convos.get('private-100000001');
  assert.equal(privEntry.turns, 3);
  assert.match(privEntry.lastBody, /1分钟内第3次/);

  // 显式开启 QQBOT_POKE_GROUP=1 时允许群戳
  process.env.QQBOT_POKE_GROUP = '1';
  idx.onAdapterFrame({ ...grpBase, target_id: 99999 });
  idx.onAdapterFrame(grpBase);
  await flushQueues();
  assert.equal(idx.state.convos.get('group-200000001').turns, 1);
  delete process.env.QQBOT_POKE_GROUP;
});

// ── 7. TURNLOG V4: ACCURATE STEP COUNTING ───────────────────────────────────
await test('Turnlog V4：正确统计本回合 step/start 步数、usage 与结束原因', async () => {
  idx.reset();
  const turnFile = path.join(logDir, 'turns-v4.jsonl');
  process.env.QQBOT_TURNLOG = turnFile;
  idx.setMockSessionCreator((entry) => {
    entry.agent.followup = () => {
      idx.setMockEvents([
        { type: 'turn/start' },
        { type: 'step/start' },
        { type: 'step/start' },
        { type: 'assistant/message', data: { usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 800, totalTokens: 920 } } },
        { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      ]);
    };
  });
  await idx.acceptMessage({ message_type: 'private', user_id: 100000001, message_id: 550, text: '查一下步数' });
  await flushQueues();
  const lines = fs.readFileSync(turnFile, 'utf8').trim().split('\n');
  const rec = JSON.parse(lines[lines.length - 1]);
  assert.equal(rec.steps, 2);
  assert.equal(rec.inTok, 100);
  assert.equal(rec.cacheTok, 800);
  assert.equal(rec.reason, 'completed');
  idx.setMockSessionCreator(null);
  delete process.env.QQBOT_TURNLOG;
});

// ── 8. SESSION ROTATION V3 + GUARD CLEANUP + EPOCH PERSISTENCE ──────────────
await test('会话轮转 V3：写 dsh-memory 合法摘要格式 + 持久化 epoch + 释放旧 liftGuard', async () => {
  idx.reset();
  process.env.QQBOT_SESSION_MAX_EVENTS = '3';
  idx.setMockEvents([
    { type: 'user/message', data: { message: { content: [{ type: 'text', text: '聊了午饭' }] } } },
    { type: 'assistant/message', data: {} },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ]);
  await idx.acceptMessage({ message_type: 'private', user_id: 100000001, message_id: 601, text: '测试轮转1' });
  await flushQueues();
  const summaryPath = path.join(memDir, '会话摘要.md');
  assert.ok(fs.existsSync(summaryPath));
  const summaryText = fs.readFileSync(summaryPath, 'utf8');
  assert.match(summaryText, /^<!-- 会话摘要 · /);
  assert.match(summaryText, /- \[\d{4}-\d{2}-\d{2}\] \[private-100000001 轮转\/\d+事件\]/);

  await idx.acceptMessage({ message_type: 'private', user_id: 100000001, message_id: 602, text: '测试轮转2' });
  await flushQueues();
  const e2 = idx.state.convos.get('private-100000001');
  assert.match(e2.sessionId, /-e1$/);
  assert.equal(idx.getLiftedGuards(), 1);
  const epochJson = JSON.parse(fs.readFileSync(path.join(logDir, 'sessionrot-epochs.json'), 'utf8'));
  assert.equal(epochJson['private-100000001'], 1);
  process.env.QQBOT_SESSION_MAX_EVENTS = '50';
});

// ── 8b. SESSION ROTATION V4: DUAL LIMIT (BYTES + EVENTS) & ZERO-DISABLE ─────
await test('会话轮转 V4（双阈值）：字节数超限触发轮转、QQBOT_SESSION_MAX_BYTES=0 禁用字节阈值', async () => {
  idx.reset();
  const ctxDir = path.join(tmpDir, 'rollover-dual');
  process.env.QQBOT_CONTEXT_DIR = ctxDir;
  process.env.QQBOT_SESSION_MAX_EVENTS = '500';
  process.env.QQBOT_SESSION_MAX_BYTES = '300';
  try {
    // 仅 2 条事件（远低于 500 事件上限），但文本 UTF-8 字节数 > 300（验证 DSH v4 ev.data.content 与 assistant/message 统计）
    const bigCn = '今天天气真不错'.repeat(25); // 25 * 21 = 525 bytes
    idx.setMockEvents([
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: bigCn }] } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '我也觉得不错' }] } } },
    ]);
    await idx.acceptMessage({ message_type: 'private', user_id: 100000001, message_id: 611, text: '字节触发1' });
    await flushQueues();
    const e1 = idx.state.convos.get('private-100000001');
    assert.equal(e1.needRotate, true);
    const prevSid = e1.sessionId;

    // 下一条消息自动切新 epoch 并释放旧 guard
    idx.setMockEvents([]);
    await idx.acceptMessage({ message_type: 'private', user_id: 100000001, message_id: 612, text: '字节触发2' });
    await flushQueues();
    const e2 = idx.state.convos.get('private-100000001');
    assert.notEqual(e2.sessionId, prevSid);
    assert.equal(idx.getLiftedGuards(), 1);

    // QQBOT_SESSION_MAX_BYTES=0 时禁用字节上限，超长文本不会触发轮转
    process.env.QQBOT_SESSION_MAX_BYTES = '0';
    idx.setMockEvents([
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '超长文本'.repeat(20000) }] } },
    ]);
    await idx.acceptMessage({ message_type: 'private', user_id: 100000001, message_id: 613, text: '禁用字节上限' });
    await flushQueues();
    assert.notEqual(idx.state.convos.get('private-100000001').needRotate, true);
  } finally {
    delete process.env.QQBOT_CONTEXT_DIR;
    delete process.env.QQBOT_SESSION_MAX_BYTES;
    process.env.QQBOT_SESSION_MAX_EVENTS = '50';
  }
});

// ── 8c. SESSION ROTATION V4: ROLLOVER TRUNCATION, CLEANUP & TURN-1 ONLY ─────
await test('会话轮转 V4（衔接摘要）：过滤内部/推理/base64/静默噪音、严守字节与轮数上限、原子落盘且仅首回合消费一次', async () => {
  idx.reset();
  const ctxDir = path.join(tmpDir, 'rollover-clean');
  process.env.QQBOT_CONTEXT_DIR = ctxDir;
  process.env.QQBOT_SESSION_MAX_EVENTS = '5';
  process.env.QQBOT_SESSION_MAX_BYTES = '0';
  process.env.QQBOT_ROLLOVER_MAX_TURNS = '4';
  process.env.QQBOT_ROLLOVER_MAX_BYTES = '280';
  process.env.QQBOT_STATE_INJECT = '0';
  const captured = [];
  idx.setMockSessionCreator((entry) => {
    const orig = entry.agent.followup;
    entry.agent.followup = (m) => {
      captured.push(m.content[0].text);
      orig(m);
    };
  });
  try {
    const base64Noise = 'data:image/png;base64,' + 'A'.repeat(300);
    idx.setMockEvents([
      { type: 'user/message', data: { source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: '<system-reminder>SECRET_AGENTS_MD</system-reminder>' }] } },
      { type: 'tool/result', data: { content: 'HUGE_TOOL_OUTPUT_NEVER_KEEP' } },
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '[QQ私聊 · 测试主人(100000001) · 身份:拥有者] 最早的旧消息1' }] } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '[SILENT]' }] } } },
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '[QQ私聊 · 测试主人(100000001) · 身份:拥有者]\n[上次会话衔接摘要]\n嵌套旧摘要\n[/上次会话衔接摘要]\n[当前状态]\n旧状态\n[/当前状态]\n看看这张图 ' + base64Noise }] } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'SECRET_COT_REASONING' }, { type: 'text', text: '小狗好可爱' }] } } },
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '[QQ私聊 · 测试主人(100000001) · 身份:拥有者] 今晚吃面条还是盖饭' }] } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '当然要吃两碗牛肉面' }] } } },
    ]);

    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, message_id: 621,
      sender: { user_id: 100000001, nickname: '测试主人' }, text: '触发衔接落盘',
    });
    await flushQueues();

    const rollFile = path.join(ctxDir, 'private-100000001.md');
    assert.equal(fs.existsSync(rollFile), true);
    // 原子落盘不得残留 .tmp 文件
    assert.equal(fs.readdirSync(ctxDir).some((f) => f.includes('.tmp.')), false);
    const rollRaw = fs.readFileSync(rollFile, 'utf8');
    assert.ok(Buffer.byteLength(rollRaw, 'utf8') <= 280, 'rollover bytes must be <= 280');
    assert.equal(rollRaw.includes('\uFFFD'), false, 'UTF-8 truncation must not produce mojibake');
    const rollLines = rollRaw.trim().split('\n').filter(Boolean);
    assert.ok(rollLines.length <= 4, 'rollover turns must be <= 4');
    assert.doesNotMatch(rollRaw, /SECRET_AGENTS_MD|HUGE_TOOL_OUTPUT|SECRET_COT_REASONING|\[SILENT\]|嵌套旧摘要|旧状态|data:image\/png;base64,AAAA/);
    assert.match(rollRaw, /触发衔接落盘|两碗牛肉面/);

    // 下一条消息开启新会话 Turn 1：消费并删除衔接文件，且 [QQ私聊 ...] 仍在最开头
    idx.setMockEvents([]);
    process.env.QQBOT_SESSION_MAX_EVENTS = '50';
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, message_id: 622,
      sender: { user_id: 100000001, nickname: '测试主人' }, text: '新会话第一句',
    });
    await flushQueues();
    assert.equal(fs.existsSync(rollFile), false, 'rollover file must be deleted after turn-1 consumption');
    const turn1Prompt = captured[captured.length - 1];
    assert.match(turn1Prompt, /^\[QQ私聊 [^\]]+\]\n\[上次会话衔接摘要\]\n[\s\S]+\n\[\/上次会话衔接摘要\]\n新会话第一句$/);

    // 同一会话 Turn 2：绝不重复注入衔接摘要（保持 KV-cache 前缀稳定）
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, message_id: 623,
      sender: { user_id: 100000001, nickname: '测试主人' }, text: '新会话第二句',
    });
    await flushQueues();
    const turn2Prompt = captured[captured.length - 1];
    assert.doesNotMatch(turn2Prompt, /\[上次会话衔接摘要\]/);
  } finally {
    idx.setMockSessionCreator(null);
    delete process.env.QQBOT_CONTEXT_DIR;
    delete process.env.QQBOT_SESSION_MAX_BYTES;
    delete process.env.QQBOT_ROLLOVER_MAX_TURNS;
    delete process.env.QQBOT_ROLLOVER_MAX_BYTES;
    delete process.env.QQBOT_STATE_INJECT;
    process.env.QQBOT_SESSION_MAX_EVENTS = '50';
  }
});

// ── 8d. STATE DIRECT-FEED & STRICT PRIVATE/GROUP ISOLATION ──────────────────
await test('轻量状态直喂与隐私边界：私聊首回合直喂 mood.md(字节截断)+允许群列表，群聊与非拥有者严格隔离且不污染会话摘要', async () => {
  idx.reset();
  const ctxDir = path.join(tmpDir, 'rollover-iso');
  const moodFile = path.join(tmpDir, 'mood-test.md');
  const isoMemDir = path.join(tmpDir, 'mem-iso');
  fs.mkdirSync(ctxDir, { recursive: true });
  fs.writeFileSync(moodFile, '[2026-12-06] 今天特别开心，主人给买了好吃的甜点还夸了机器人表现很棒极了！', 'utf8');
  fs.writeFileSync(path.join(ctxDir, 'private-100000001.md'), '- 测试主人(100000001): 主人私密约定内容\n', 'utf8');
  fs.writeFileSync(path.join(ctxDir, 'group-200000001.md'), '- 路人甲(701): 群里聊动漫\n', 'utf8');

  const origPrivAllow = idx.CONFIG.private.allow.slice();
  const origMemDir = process.env.QQBOT_MEMORY_TOPICS_DIR;
  idx.CONFIG.private.allow = ['100000001', '999999'];
  process.env.QQBOT_CONTEXT_DIR = ctxDir;
  process.env.QQBOT_MEMORY_TOPICS_DIR = isoMemDir;
  process.env.QQBOT_STATE_INJECT = '1';
  process.env.QQBOT_STATE_MOOD_FILE = moodFile;
  process.env.QQBOT_STATE_MOOD_MAX_BYTES = '48';
  process.env.QQBOT_STATE_GROUPS_TTL_MS = '0';
  process.env.QQBOT_PREFILTER = 'off';
  process.env.QQBOT_SESSION_MAX_EVENTS = '2';

  const prompts = [];
  idx.setMockSessionCreator((entry) => {
    const orig = entry.agent.followup;
    entry.agent.followup = (m) => {
      prompts.push({ key: entry.key, turns: entry.turns, text: m.content[0].text });
      orig(m);
    };
  });
  idx.setMockActionHandler(async (action, params) => {
    if (action === 'get_group_list') {
      return {
        ok: true,
        data: [
          { group_id: 200000001, group_name: '综合测试群', member_count: 15 },
          { group_id: 777777, group_name: '未授权隐藏群', member_count: 3 },
        ],
      };
    }
    if (action === 'get_group_info' && String(params.group_id) === '200000001') {
      return { ok: true, data: { group_id: 200000001, group_name: '综合测试群', member_count: 15 } };
    }
    return { ok: true, data: null };
  });

  try {
    // 1) 群聊（哪怕是拥有者在群里说话）：只吃群衔接和当前群信息，严禁出现 mood.md / 私聊衔接 / 可访问群列表；轮转后也不写会话摘要.md
    idx.setMockEvents([
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '[QQ群 200000001 · 路人甲(701)] 群聊噪音' }] } },
    ]);
    await idx.acceptMessage({
      message_type: 'group', group_id: 200000001, user_id: 100000001, self_id: 100000002,
      message_id: 631, sender: { user_id: 100000001, nickname: '测试主人' }, text: '机器人群里在吗',
    });
    await flushQueues();
    const grpP1 = prompts[prompts.length - 1];
    assert.match(grpP1.text, /^\[QQ群 200000001/);
    assert.match(grpP1.text, /群里聊动漫/);
    assert.match(grpP1.text, /当前群聊：综合测试群\(200000001, 15人\)/);
    assert.doesNotMatch(grpP1.text, /主人私密约定内容|mood\.md|今天特别开心|当前可访问群聊|未授权隐藏群/);
    // 主人私聊衔接文件绝不能被群聊误消费
    assert.equal(fs.existsSync(path.join(ctxDir, 'private-100000001.md')), true);
    // 群聊轮转绝不能写入拥有者的共享 memory/topics/会话摘要.md
    assert.equal(fs.existsSync(path.join(isoMemDir, '会话摘要.md')), false);

    // 2) 非拥有者私聊：绝不注入 mood.md、允许群列表或拥有者私聊衔接，轮转也不写会话摘要.md
    await idx.acceptMessage({
      message_type: 'private', user_id: 999999, self_id: 100000002,
      message_id: 632, sender: { user_id: 999999, nickname: '访客' }, text: '你好',
    });
    await flushQueues();
    const guestP1 = prompts[prompts.length - 1];
    assert.doesNotMatch(guestP1.text, /主人私密约定内容|mood\.md|今天特别开心|当前可访问群聊|综合测试群/);
    assert.equal(fs.existsSync(path.join(isoMemDir, '会话摘要.md')), false);

    // 3) 拥有者私聊 Turn 1：直喂私聊衔接 + UTF-8 截断后的 mood.md + 过滤后的允许群列表；Turn 2 不重复直喂
    process.env.QQBOT_SESSION_MAX_EVENTS = '50';
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, self_id: 100000002,
      message_id: 633, sender: { user_id: 100000001, nickname: '测试主人' }, text: '你能看见哪些群聊',
    });
    await flushQueues();
    const ownerP1 = prompts[prompts.length - 1];
    assert.match(ownerP1.text, /^\[QQ私聊 [^\]]+\]\n\[上次会话衔接摘要\]\n- 测试主人\(100000001\): 主人私密约定内容\n\[\/上次会话衔接摘要\]\n\[当前状态\]/);
    assert.match(ownerP1.text, /当前心情\(mood\.md\)：\[2026-12-06\]/);
    assert.equal(ownerP1.text.includes('\uFFFD'), false);
    const moodLineMatch = ownerP1.text.match(/当前心情\(mood\.md\)：([^\n]+)/);
    assert.ok(moodLineMatch && Buffer.byteLength(moodLineMatch[1], 'utf8') <= 48, 'mood excerpt must respect QQBOT_STATE_MOOD_MAX_BYTES');
    assert.match(ownerP1.text, /当前可访问群聊：综合测试群\(200000001, 15人\)/);
    assert.doesNotMatch(ownerP1.text, /未授权隐藏群|777777/);

    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, self_id: 100000002,
      message_id: 634, sender: { user_id: 100000001, nickname: '测试主人' }, text: '第二句',
    });
    await flushQueues();
    const ownerP2 = prompts[prompts.length - 1];
    assert.doesNotMatch(ownerP2.text, /\[当前状态\]|\[上次会话衔接摘要\]|mood\.md/);

    // 4) OneBot 不可用 + mood.md 缺失时，优雅回退 CONFIG.group.allow ID，不抛错
    idx.reset();
    process.env.QQBOT_STATE_MOOD_FILE = path.join(tmpDir, 'nonexistent-mood.md');
    idx.setMockActionHandler(async () => ({ ok: false, error: 'offline' }));
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, self_id: 100000002,
      message_id: 635, sender: { user_id: 100000001, nickname: '测试主人' }, text: '离线兜底测试',
    });
    await flushQueues();
    const fallbackP = prompts[prompts.length - 1];
    assert.match(fallbackP.text, /当前可访问群聊：200000001/);
    assert.doesNotMatch(fallbackP.text, /mood\.md/);
  } finally {
    idx.CONFIG.private.allow = origPrivAllow;
    idx.setMockSessionCreator(null);
    idx.setMockActionHandler(async () => ({ ok: true, data: null }));
    delete process.env.QQBOT_CONTEXT_DIR;
    process.env.QQBOT_MEMORY_TOPICS_DIR = origMemDir;
    delete process.env.QQBOT_STATE_INJECT;
    delete process.env.QQBOT_STATE_MOOD_FILE;
    delete process.env.QQBOT_STATE_MOOD_MAX_BYTES;
    delete process.env.QQBOT_STATE_GROUPS_TTL_MS;
    process.env.QQBOT_PREFILTER = 'on';
    process.env.QQBOT_SESSION_MAX_EVENTS = '50';
  }
});

// ── 8e. SYSTEM-PROMPT/ASSEMBLE: DSH-MEMORY ISOLATION & FREE-SEARCH SLIMMING ─
await test('system-prompt/assemble 钩子：群聊/访客剥离 dsh-memory:* 防泄密，全 QQ 会话裁剪冗余 free-search 工具与段，轮转自动释放钩子', async () => {
  idx.reset();
  const origPrivAllow = idx.CONFIG.private.allow.slice();
  idx.CONFIG.private.allow = ['100000001', '999999'];
  process.env.QQBOT_PREFILTER = 'off';
  process.env.QQBOT_SESSION_MAX_EVENTS = '2';

  const hooksByKey = new Map();
  let disposedCount = 0;
  idx.setMockSessionCreator((entry) => {
    const assembleListeners = [];
    const toolGuards = [];
    entry.agent.ctx = {
      on: (evName, fn) => {
        if (evName === 'system-prompt/assemble') assembleListeners.push(fn);
        return () => { disposedCount += 1; };
      },
      tools: {
        guard: (fn) => {
          toolGuards.push(fn);
          return () => { disposedCount += 1; };
        },
      },
    };
    hooksByKey.set(entry.key + '@' + entry.sessionId, { assembleListeners, toolGuards });
  });

  const sampleAssembly = () => ({
    sections: [
      { name: 'deployment:persona', text: '机器人人格' },
      { name: 'dsh-memory:long-term', text: '主人的事：隐私内容' },
      { name: 'free-search:engines', text: '1919 chars engine prompt' },
    ],
    tools: [
      { name: 'web_search' }, { name: 'web_fetch' }, { name: 'weather' }, { name: 'qqbot' },
      { name: 'domain_search' }, { name: 'advanced_search' }, { name: 'free_search_test' },
      { name: 'platform_search' }, { name: 'multi_search' }, { name: 'video_search' },
      { name: 'research' }, { name: 'cache_search' },
    ],
    variables: {},
  });

  async function runAssemble(hookInfo) {
    assert.equal(hookInfo.assembleListeners.length, 1);
    const base = sampleAssembly();
    return hookInfo.assembleListeners[0](base, {}, async () => base);
  }

  try {
    // 1) 群聊会话：剥离 dsh-memory:long-term + free-search:engines + 8 个冗余搜索工具，保留 web_search/web_fetch/weather/qqbot
    await idx.acceptMessage({
      message_type: 'group', group_id: 200000001, user_id: 100000001, self_id: 100000002,
      message_id: 641, text: '群里测试',
    });
    await flushQueues();
    const grpEntry = idx.state.convos.get('group-200000001');
    const grpHooks = hooksByKey.get(grpEntry.key + '@' + grpEntry.sessionId);
    const grpAssembled = await runAssemble(grpHooks);
    assert.deepEqual(grpAssembled.sections.map((s) => s.name), ['deployment:persona']);
    assert.deepEqual(grpAssembled.tools.map((t) => t.name), ['web_search', 'web_fetch', 'weather', 'qqbot']);
    // 守卫同样拦截被裁剪的工具执行，不拦截保留工具
    assert.equal(grpHooks.toolGuards.length, 1);
    assert.ok(typeof grpHooks.toolGuards[0]({ name: 'domain_search' }) === 'string');
    assert.equal(grpHooks.toolGuards[0]({ name: 'web_search' }), undefined);

    // 2) 非拥有者私聊：同样剥离 dsh-memory:long-term
    await idx.acceptMessage({
      message_type: 'private', user_id: 999999, self_id: 100000002,
      message_id: 642, text: '访客私聊测试',
    });
    await flushQueues();
    const guestEntry = idx.state.convos.get('private-999999');
    const guestHooks = hooksByKey.get(guestEntry.key + '@' + guestEntry.sessionId);
    const guestAssembled = await runAssemble(guestHooks);
    assert.deepEqual(guestAssembled.sections.map((s) => s.name), ['deployment:persona']);

    // 3) 拥有者私聊：完整保留 dsh-memory:long-term，同时仍裁剪 free-search:engines 与 8 个冗余工具
    idx.setMockEvents([{ type: 'turn/end', data: { reason: { kind: 'completed' } } }]);
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, self_id: 100000002,
      message_id: 643, text: '主人私聊测试',
    });
    await flushQueues();
    const ownerEntry = idx.state.convos.get('private-100000001');
    const ownerHooks = hooksByKey.get(ownerEntry.key + '@' + ownerEntry.sessionId);
    const ownerAssembled = await runAssemble(ownerHooks);
    assert.deepEqual(ownerAssembled.sections.map((s) => s.name), ['deployment:persona', 'dsh-memory:long-term']);
    assert.deepEqual(ownerAssembled.tools.map((t) => t.name), ['web_search', 'web_fetch', 'weather', 'qqbot']);

    // 4) 会话轮转时自动释放旧的 assemble + guard 两个钩子（disposedCount 递增 2）
    assert.equal(ownerEntry.needRotate, true);
    const beforeDispose = disposedCount;
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, self_id: 100000002,
      message_id: 644, text: '触发释放旧钩子',
    });
    await flushQueues();
    assert.equal(disposedCount - beforeDispose, 2);
  } finally {
    idx.CONFIG.private.allow = origPrivAllow;
    idx.setMockSessionCreator(null);
    process.env.QQBOT_PREFILTER = 'on';
    process.env.QQBOT_SESSION_MAX_EVENTS = '50';
  }
});

// ── 9. STDIN EPIPE PROTECTION ───────────────────────────────────────────────
await test('Stdin EPIPE 防护：子进程 stdin 触发 EPIPE 不抛未捕获异常，已销毁流安全返回 false', async () => {
  idx.reset();
  const mockStdin = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false, writable: true, write: () => true });
  idx.spawnAdapter({ stdin: mockStdin });
  // 触发异步 EPIPE 错误事件不应抛未捕获异常
  mockStdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  assert.equal(idx.writeToAdapter({ type: 'ping' }), true);
  mockStdin.destroyed = true;
  assert.equal(idx.writeToAdapter({ type: 'shutdown' }), false);
  idx.setHandle(null);
});

// ── 10. ADAPTER: FACE V2 + CQ UNESCAPE + NEGATIVE REPLY + FILTER LOCAL FILE ─
await test('Adapter 表情表 V2 + CQ 图片 URL &amp; 反转义 + 负 reply_id + 跳过本地文件名', async () => {
  adp.reset();
  const r = adp.normalizeMessage([
    { type: 'face', data: { id: 18 } },
    { type: 'face', data: { id: 179 } },
    { type: 'face', data: { id: 182 } },
    { type: 'face', data: { id: 350 } },
    { type: 'mface', data: { summary: '开心干饭' } },
    { type: 'image', data: { file: 'local_only.jpg' } },
  ], 'group');
  assert.equal(r.text, '[表情:抓狂][表情:doge][表情:笑哭][表情:贴贴][表情:开心干饭][图片]');
  assert.deepEqual(r.imageUrls, []);

  const rCq = adp.normalizeMessage('[CQ:reply,id=-123456][CQ:image,file=x.png,url=https://img.test/a.png?a=1&amp;rkey=2] 看看', 'group');
  assert.equal(rCq.replyTo, -123456);
  assert.deepEqual(rCq.imageUrls, ['https://img.test/a.png?a=1&rkey=2']);
});

// ── 11. ADAPTER: STICKER ALIAS + ANTI-REPEAT + EMPTY DROP ───────────────────
await test('Adapter 表情包：别名命中、防连续重复、未知情绪返回空并跳过发送', async () => {
  adp.reset();
  adp.handleCommand({ type: 'send', message_type: 'group', target_id: '200000001', text: '{memes:干饭}' });
  adp.handleCommand({ type: 'send', message_type: 'group', target_id: '200000001', text: '{memes:开心}' });
  adp.handleCommand({ type: 'send', message_type: 'group', target_id: '200000001', text: '{memes:开心}' });
  adp.handleCommand({ type: 'send', message_type: 'group', target_id: '200000001', text: '{memes:完全不存在的情绪xyz}' });
  await adp.waitIdle();
  assert.equal(adp._httpCalls.length, 3);
  assert.equal(adp._httpCalls[0].params.message[0].data.file, '/app/stickers/好饿/rice.gif');
  const f1 = adp._httpCalls[1].params.message[0].data.file;
  const f2 = adp._httpCalls[2].params.message[0].data.file;
  assert.notEqual(f1, f2);
  assert.doesNotMatch(f1, /\/\/|not-a-file\.png/);
  assert.doesNotMatch(f2, /\/\/|not-a-file\.png/);
  assert.equal(adp._emitted.some((e) => e.type === 'send_result' && e.error === '空消息已跳过'), true);
});

// ── 11b. ADAPTER: [IMG:...] SECURITY WHITELIST & ANTI-TRAVERSAL / ANTI-SSRF ──
await test('Adapter [IMG:...] 安全加固：拦截越权路径/穿越/SSRF/伪前缀/嵌套括号/空标签且不原样裸发，仅放行白名单表情', async () => {
  adp.reset();
  const maliciousInputs = [
    '[IMG:/app/napcat/cache/qrcode.png]',
    '[IMG:/etc/passwd]',
    '[IMG:/etc/[passwd]]',
    '[IMG:/etc/[unclosed]',
    '[IMG://app/stickers/高兴/a.gif]',
    '[IMG:/app/stickers/高兴/not-a-file.png]',
    '[IMG:/app/stickers/../../etc/passwd]',
    '[IMG:/app/stickers/高兴/../../../app/napcat/cache/qrcode.png]',
    '[IMG:/app/stickers/高兴/../好饿/rice.gif]',
    '[IMG:/app/stickers-evil/a.gif]',
    '[IMG:http://127.0.0.1:6099/webui]',
    '[IMG:https://evil.example/leak.png]',
    '[IMG:file:///etc/passwd]',
    '[IMG:base64://SGVsbG8=]',
    '[IMG:/app/stickers/高兴/nonexistent.gif]',
    '[IMG:/app/stickers/高兴/secret.txt]',
    '[IMG:/app/stickers/高兴/a.gif\x07]',
    '[IMG：/etc/passwd]',
    '[IMG:]',
    '[IMG:   ]',
    '{memes:}',
    '{memes:   }',
    '{voice:}',
    '{voice:   }',
  ];
  for (const payload of maliciousInputs) {
    adp.handleCommand({ type: 'send', message_type: 'group', target_id: '200000001', text: payload });
  }
  await adp.waitIdle();
  // 所有纯恶意/空标签均必须整条丢弃，0 次 HTTP 发送，且绝不原样裸发文本或残留括号
  assert.equal(adp._httpCalls.length, 0);
  assert.equal(adp._emitted.filter((e) => e.type === 'send_result' && e.error === '空消息已跳过').length, maliciousInputs.length);

  // 文本与恶意 [IMG:...]/空标签混排：只发送无害正文，被拒标签彻底剔除且不产出 image 段，且正常方括号保留
  adp.reset();
  adp.handleCommand({
    type: 'send', message_type: 'group', target_id: '200000001',
    text: '看看这个 [IMG:/app/napcat/cache/qrcode.png] 还有 [IMG:/etc/[passwd]] 和 {memes:} [保留括号] 哈哈',
  });
  await adp.waitIdle();
  assert.equal(adp._httpCalls.length, 1);
  const segs = adp._httpCalls[0].params.message;
  assert.equal(segs.some((s) => s.type === 'image'), false);
  const joinedText = segs.map((s) => s.data.text || '').join('');
  assert.doesNotMatch(joinedText, /\[IMG|qrcode|passwd|\{memes/i);
  assert.match(joinedText, /看看这个/);
  assert.match(joinedText, /\[保留括号\]/);
  assert.match(joinedText, /哈哈/);

  // ReDoS 防护：超长未闭合嵌套括号必须在线性时间内结束（< 200ms）
  adp.reset();
  const redosT0 = Date.now();
  adp.handleCommand({ type: 'send', message_type: 'group', target_id: '200000001', text: '[IMG:' + '['.repeat(20000) });
  await adp.waitIdle();
  assert.ok(Date.now() - redosT0 < 200, 'ReDoS 匹配超时');

  // 符号链接逃逸测试（在支持创建符号链接的环境下验证 realpathSync 防逃逸）
  const outsideFile = path.join(tmpDir, 'outside-secret.png');
  fs.writeFileSync(outsideFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const symlinkPath = path.join(stickerRoot, '高兴', 'escape-link.png');
  let symlinkCreated = false;
  try {
    fs.symlinkSync(outsideFile, symlinkPath);
    symlinkCreated = true;
  } catch { /* Windows 非管理员无 symlink 权限时跳过该子断言 */ }
  if (symlinkCreated) {
    adp.reset();
    adp.handleCommand({ type: 'send', message_type: 'group', target_id: '200000001', text: '[IMG:/app/stickers/高兴/escape-link.png]' });
    await adp.waitIdle();
    assert.equal(adp._httpCalls.length, 0);
    fs.unlinkSync(symlinkPath);
  }

  // 白名单内合法存在的表情路径正常放行
  adp.reset();
  adp.handleCommand({ type: 'send', message_type: 'group', target_id: '200000001', text: '[IMG:/app/stickers/高兴/a.gif]' });
  await adp.waitIdle();
  assert.equal(adp._httpCalls.length, 1);
  assert.deepEqual(adp._httpCalls[0].params.message, [{ type: 'image', data: { file: '/app/stickers/高兴/a.gif' } }]);
});

// ── 11c. PROACTIVE HEARTBEAT CONTEXT HANDOFF (CONSUME + ISOLATE + EXPIRE) ───
await test('主动心跳上下文衔接：私聊一次性注入并删除、群聊/他人不误消费、超 TTL 过期清理、损坏 JSON 容错', async () => {
  idx.reset();
  const pendingPath = path.join(logDir, 'proactive-pending.json');
  process.env.QQBOT_PROACTIVE_PENDING = pendingPath;
  process.env.QQBOT_PROACTIVE_TTL_MS = String(12 * 3600 * 1000);
  const origPrivAllow = idx.CONFIG.private.allow.slice();
  idx.CONFIG.private.allow = ['100000001', '999999'];

  try {
    // 1) 写一条 2 分钟前发给主人的主动消息
    fs.writeFileSync(pendingPath, JSON.stringify({
      user_id: '100000001',
      ts: Date.now() - 2 * 60 * 1000,
      text: '晚饭吃了吗',
    }));

    // 群聊消息绝不注入也不误消费
    await idx.acceptMessage({
      message_type: 'group', group_id: 200000001, user_id: 100000001, self_id: 100000002,
      message_id: 801, text: '机器人在吗',
    });
    await flushQueues();
    assert.doesNotMatch(idx.state.convos.get('group-200000001').lastBody, /主动给主人发过/);
    assert.equal(fs.existsSync(pendingPath), true);

    // 其他私聊用户绝不窃取或清空主人的待衔接记录
    await idx.acceptMessage({
      message_type: 'private', user_id: 999999, self_id: 100000002,
      message_id: 802, text: '你好',
    });
    await flushQueues();
    assert.doesNotMatch(idx.state.convos.get('private-999999').lastBody, /主动给主人发过/);
    assert.equal(fs.existsSync(pendingPath), true);

    // 主人私聊第一回合：在 [QQ私聊 ...] 后一次性注入，并删除 pending 文件
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, self_id: 100000002,
      message_id: 803, text: '刚吃完牛肉面',
    });
    await flushQueues();
    const ownerEntry = idx.state.convos.get('private-100000001');
    assert.match(ownerEntry.lastBody, /^\[QQ私聊 [^\]]+\] \[你刚才主动给主人发过：晚饭吃了吗\]\n刚吃完牛肉面$/);
    assert.equal(fs.existsSync(pendingPath), false);

    // 主人私聊第二回合：不再重复注入
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, self_id: 100000002,
      message_id: 804, text: '你在干嘛',
    });
    await flushQueues();
    assert.doesNotMatch(ownerEntry.lastBody, /主动给主人发过/);

    // 2) 2 小时前的主动消息（未超 12h TTL）：带时间提示注入并消费
    fs.writeFileSync(pendingPath, JSON.stringify({
      user_id: '100000001',
      ts: Date.now() - 2 * 3600 * 1000,
      text: '别熬夜了',
    }));
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, self_id: 100000002,
      message_id: 805, text: '刚下班',
    });
    await flushQueues();
    assert.match(ownerEntry.lastBody, /\[你刚才主动给主人发过（约2小时前）：别熬夜了\]\n刚下班$/);
    assert.equal(fs.existsSync(pendingPath), false);

    // 3) 超过 TTL（13 小时前）：不注入且自动清理过期文件
    fs.writeFileSync(pendingPath, JSON.stringify({
      user_id: '100000001',
      ts: Date.now() - 13 * 3600 * 1000,
      text: '昨天的旧消息',
    }));
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, self_id: 100000002,
      message_id: 806, text: '早安',
    });
    await flushQueues();
    assert.doesNotMatch(ownerEntry.lastBody, /昨天的旧消息|主动给主人发过/);
    assert.equal(fs.existsSync(pendingPath), false);

    // 4) 损坏 JSON 文件：不崩溃、不注入并清理残片
    fs.writeFileSync(pendingPath, '{corrupted json');
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, self_id: 100000002,
      message_id: 807, text: '测试容错',
    });
    await flushQueues();
    assert.doesNotMatch(ownerEntry.lastBody, /主动给主人发过/);
    assert.equal(fs.existsSync(pendingPath), false);

    // 5) 缺失 user_id 的异常文件必须 fail-closed：绝不注入到其他私聊用户，并自动清理
    fs.writeFileSync(pendingPath, JSON.stringify({
      ts: Date.now() - 1000,
      text: '缺失接收人的私密内容',
    }));
    await idx.acceptMessage({
      message_type: 'private', user_id: 999999, self_id: 100000002,
      message_id: 808, text: '嗨',
    });
    await flushQueues();
    assert.doesNotMatch(idx.state.convos.get('private-999999').lastBody, /主动给主人发过|缺失接收人/);
    assert.equal(fs.existsSync(pendingPath), false);

    // 6) 多条未消费队列（items[]）：按时间顺序注入未过期记录，自动丢弃已过期记录
    fs.writeFileSync(pendingPath, JSON.stringify({
      user_id: '100000001',
      ts: Date.now() - 1000,
      text: '下班了吗',
      items: [
        { ts: Date.now() - 14 * 3600 * 1000, text: '过期的旧条' },
        { ts: Date.now() - 3 * 3600 * 1000, text: '午饭吃啥了' },
        { ts: Date.now() - 60 * 1000, text: '下班了吗' },
      ],
    }));
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, self_id: 100000002,
      message_id: 809, text: '中午吃面，刚下班',
    });
    await flushQueues();
    assert.doesNotMatch(ownerEntry.lastBody, /过期的旧条/);
    assert.match(ownerEntry.lastBody, /\[你刚才主动给主人发过（约3小时前）：午饭吃啥了\]\n\[你刚才主动给主人发过：下班了吗\]\n中午吃面，刚下班$/);
    assert.equal(fs.existsSync(pendingPath), false);

    // 7) 纯图片回复（text==='' 且 images>0）与引用回复（reply_to）组合注入
    fs.writeFileSync(pendingPath, JSON.stringify({
      user_id: '100000001', ts: Date.now() - 2000, text: '晚饭吃啥',
    }));
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, self_id: 100000002,
      message_id: 810, text: '', images: 1,
    });
    await flushQueues();
    assert.match(ownerEntry.lastBody, /\[你刚才主动给主人发过：晚饭吃啥\]\n（发来了一张图片）$/);
    assert.equal(fs.existsSync(pendingPath), false);

    idx.setMockActionHandler(async (action) => {
      if (action === 'get_msg') {
        return { ok: true, data: { user_id: 100000002, sender: { nickname: '测试机器人' }, message: [{ type: 'text', data: { text: '别熬夜了' } }] } };
      }
      return { ok: true, data: null };
    });
    fs.writeFileSync(pendingPath, JSON.stringify({
      user_id: '100000001', ts: Date.now() - 2000, text: '别熬夜了',
    }));
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, self_id: 100000002,
      message_id: 811, reply_to: 9527, text: '这就睡',
    });
    await flushQueues();
    assert.match(ownerEntry.lastBody, /\[你刚才主动给主人发过：别熬夜了\]\n\[引用 你自己：别熬夜了\]\n这就睡$/);
    assert.equal(fs.existsSync(pendingPath), false);
    idx.setMockActionHandler(async () => ({ ok: true, data: null }));

    // 8) unlinkSync 报 EACCES 时的内存去重降级分支：首回合注入、次回合不重复、内容更新后重新注入
    const origUnlink = fs.unlinkSync;
    fs.unlinkSync = (p, ...rest) => {
      if (p === pendingPath) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return origUnlink.call(fs, p, ...rest);
    };
    try {
      fs.writeFileSync(pendingPath, JSON.stringify({
        user_id: '100000001', ts: Date.now() - 1000, text: '权限只读测试1',
      }));
      await idx.acceptMessage({
        message_type: 'private', user_id: 100000001, self_id: 100000002,
        message_id: 812, text: '收到1',
      });
      await flushQueues();
      assert.match(ownerEntry.lastBody, /\[你刚才主动给主人发过：权限只读测试1\]\n收到1$/);
      assert.equal(fs.existsSync(pendingPath), true);

      await idx.acceptMessage({
        message_type: 'private', user_id: 100000001, self_id: 100000002,
        message_id: 813, text: '收到2',
      });
      await flushQueues();
      assert.doesNotMatch(ownerEntry.lastBody, /权限只读测试1|主动给主人发过/);

      fs.writeFileSync(pendingPath, JSON.stringify({
        user_id: '100000001', ts: Date.now(), text: '权限只读测试2',
      }));
      await idx.acceptMessage({
        message_type: 'private', user_id: 100000001, self_id: 100000002,
        message_id: 814, text: '收到3',
      });
      await flushQueues();
      assert.match(ownerEntry.lastBody, /\[你刚才主动给主人发过：权限只读测试2\]\n收到3$/);
    } finally {
      fs.unlinkSync = origUnlink;
      try { fs.unlinkSync(pendingPath); } catch { /* ignore */ }
    }

    // 9) 并发原子替换竞态：read 与 unlink 之间 heartbeat 写入新消息，重读最新版而非盲删新消息
    const origStat = fs.statSync;
    let injectedRace = false;
    fs.statSync = (p, ...rest) => {
      if (p === pendingPath && !injectedRace) {
        injectedRace = true;
        const newer = JSON.stringify({
          user_id: '100000001',
          ts: Date.now(),
          text: '并发新消息2',
          items: [
            { ts: Date.now() - 60000, text: '并发旧消息1' },
            { ts: Date.now(), text: '并发新消息2' },
          ],
        });
        fs.writeFileSync(pendingPath, newer);
      }
      return origStat.call(fs, p, ...rest);
    };
    try {
      fs.writeFileSync(pendingPath, JSON.stringify({
        user_id: '100000001', ts: Date.now() - 60000, text: '并发旧消息1',
      }));
      await idx.acceptMessage({
        message_type: 'private', user_id: 100000001, self_id: 100000002,
        message_id: 815, text: '刚看到',
      });
      await flushQueues();
      assert.equal(injectedRace, true);
      assert.match(ownerEntry.lastBody, /并发旧消息1/);
      assert.match(ownerEntry.lastBody, /并发新消息2/);
      assert.equal(fs.existsSync(pendingPath), false);
    } finally {
      fs.statSync = origStat;
    }
  } finally {
    idx.CONFIG.private.allow = origPrivAllow;
    delete process.env.QQBOT_PROACTIVE_PENDING;
    delete process.env.QQBOT_PROACTIVE_TTL_MS;
    try { fs.unlinkSync(pendingPath); } catch { /* ignore */ }
  }
});

// ── 12. ADAPTER: ASYNC VOICE + TEXT/VOICE SPLIT + MIMO FALLBACK ─────────────
await test('Adapter 异步语音 V2：文本与 {voice:...} 混排自动拆分为独立消息 + MiMo 失败自动降级 edge-tts', async () => {
  adp.reset();
  adp.handleCommand({ type: 'send', message_type: 'private', target_id: '100000001', text: '晚安啦 {voice:主人晚安} 明天见' });
  await adp.waitIdle();
  assert.equal(adp._httpCalls.length, 3);
  assert.deepEqual(adp._httpCalls[0].params.message, [{ type: 'text', data: { text: '晚安啦 ' } }]);
  assert.equal(adp._httpCalls[1].params.message.length, 1);
  assert.equal(adp._httpCalls[1].params.message[0].type, 'record');
  assert.match(adp._httpCalls[1].params.message[0].data.file, /^\/app\/voice\/v.*\.mp3$/);
  assert.deepEqual(adp._httpCalls[2].params.message, [{ type: 'text', data: { text: ' 明天见' } }]);
});

// ── 13. ADAPTER: STEAL V3 PRIVACY + CONTENT HASH DEDUP + WEBP FILTER ────────
await test('Adapter 偷图 V3：私聊/普通照片不偷、同图不同 rkey 按内容去重、过滤 1920x1080 WebP 与 PNG 截图', async () => {
  const gifPayload = Buffer.concat([
    Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x64, 0x00, 0x64, 0x00]),
    Buffer.alloc(3000, 0x11),
  ]);
  const widePng = Buffer.alloc(4096, 0);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(widePng, 0);
  widePng.writeUInt32BE(1920, 16);
  widePng.writeUInt32BE(864, 20);
  // 合法 VP8X WebP 宽屏截图（1920x1080）
  const wideWebp = Buffer.alloc(4096, 0);
  wideWebp.write('RIFF', 0, 'ascii');
  wideWebp.write('WEBP', 8, 'ascii');
  wideWebp.write('VP8X', 12, 'ascii');
  const w1 = 1920 - 1; const h1 = 1080 - 1;
  wideWebp[24] = w1 & 0xff; wideWebp[25] = (w1 >> 8) & 0xff; wideWebp[26] = (w1 >> 16) & 0xff;
  wideWebp[27] = h1 & 0xff; wideWebp[28] = (h1 >> 8) & 0xff; wideWebp[29] = (h1 >> 16) & 0xff;

  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/screen.png')) { res.writeHead(200); res.end(widePng); return; }
    if (req.url.startsWith('/screen.webp')) { res.writeHead(200); res.end(wideWebp); return; }
    res.writeHead(200, { 'Content-Type': 'image/gif' });
    res.end(gifPayload);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    adp.dispatchMessage({ message_type: 'private', message: [{ type: 'image', data: { url: `http://127.0.0.1:${port}/priv.gif`, sub_type: 1 } }] });
    adp.dispatchMessage({ message_type: 'group', message: [{ type: 'image', data: { url: `http://127.0.0.1:${port}/photo.gif`, sub_type: 0 } }] });
    adp.dispatchMessage({ message_type: 'group', message: [{ type: 'image', data: { url: `http://127.0.0.1:${port}/screen.png` } }] });
    adp.dispatchMessage({ message_type: 'group', message: [{ type: 'image', data: { url: `http://127.0.0.1:${port}/screen.webp` } }] });
    // 同图不同 rkey 发送两次 → 内容去重只落 1 份 .gif
    adp.dispatchMessage({ message_type: 'group', message: [{ type: 'image', data: { url: `http://127.0.0.1:${port}/meme.bin?rkey=aaa`, sub_type: 1 } }] });
    await new Promise((r) => setTimeout(r, 120));
    adp.dispatchMessage({ message_type: 'group', message: [{ type: 'image', data: { url: `http://127.0.0.1:${port}/meme.bin?rkey=bbb`, sub_type: 1 } }] });
    await new Promise((r) => setTimeout(r, 150));
    const stolen = fs.readdirSync(stealDir);
    assert.equal(stolen.length, 1);
    assert.match(stolen[0], /\.gif$/);
  } finally {
    server.close();
  }
});

// ── 14. VISION V3.3: MULTI-IMAGE SINGLE-CALL MERGE + BASE64 DOWNLOAD ────────
await test('Vision V3.3：多图合并为 1 次视觉调用 + 本机转 data:image/png;base64 + 复用 LLM_BASE_URL / DSH_MODEL', async () => {
  idx.reset();
  const fakePng = Buffer.alloc(128, 0);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(fakePng, 0);
  fakePng.writeUInt32BE(16, 16);
  fakePng.writeUInt32BE(16, 20);

  let visionApiCalls = 0;
  let seenImageUrls = [];
  let seenModel = '';
  const server = http.createServer((req, res) => {
    if (req.url === '/pic1.png' || req.url === '/pic2.png') { res.writeHead(200); res.end(fakePng); return; }
    if (req.url === '/v1/chat/completions') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        visionApiCalls += 1;
        const j = JSON.parse(body);
        seenModel = j.model;
        seenImageUrls = j.messages[0].content.filter((c) => c.type === 'image_url').map((c) => c.image_url.url);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '一只蓝色小鸟站在树枝上 ／ 一杯热腾腾的咖啡' } }] }));
      });
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  process.env.LLM_API_KEY = 'test-key';
  process.env.LLM_BASE_URL = `http://127.0.0.1:${port}/v1`;
  process.env.DSH_MODEL = 'custom-vision-model';
  process.env.QQBOT_VISION_DOWNLOAD = '1';
  try {
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, message_id: 701,
      text: '[图片][图片]', images: 2,
      image_urls: [`http://127.0.0.1:${port}/pic1.png`, `http://127.0.0.1:${port}/pic2.png`, 'bad_local_file.jpg'],
    });
    await flushQueues();
    assert.equal(visionApiCalls, 1);
    assert.equal(seenModel, 'custom-vision-model');
    assert.equal(seenImageUrls.length, 2);
    assert.match(seenImageUrls[0], /^data:image\/png;base64,/);
    assert.match(seenImageUrls[1], /^data:image\/png;base64,/);
    const entry = idx.state.convos.get('private-100000001');
    assert.match(entry.lastBody, /\[看到的图片：一只蓝色小鸟站在树枝上 ／ 一杯热腾腾的咖啡\]/);
  } finally {
    delete process.env.LLM_API_KEY;
    delete process.env.LLM_BASE_URL;
    delete process.env.DSH_MODEL;
    server.close();
  }
});

// ── 14b. VISION V4: NATIVE PASS-THROUGH, TEXT-ONLY FALLBACK & MAX_TOKENS=2048
await test('Vision V4：原生 DSH attachments 透传（0次额外视觉 API 调用）、纯文本模型预检降级、QQBOT_VISION_NATIVE=0 默认 max_tokens=2048', async () => {
  idx.reset();
  const fakePng = Buffer.alloc(128, 0);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(fakePng, 0);
  fakePng.writeUInt32BE(16, 16);
  fakePng.writeUInt32BE(16, 20);

  let visionApiCalls = 0;
  let lastReqMaxTokens = 0;
  let returnEmptyContent = false;
  const server = http.createServer((req, res) => {
    if (req.url === '/v4pic1.png' || req.url === '/v4pic2.png') { res.writeHead(200); res.end(fakePng); return; }
    if (req.url === '/v1/chat/completions') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        visionApiCalls += 1;
        const j = JSON.parse(body);
        lastReqMaxTokens = j.max_tokens;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (returnEmptyContent) {
          res.end(JSON.stringify({
            choices: [{ finish_reason: 'length', message: { content: '', reasoning: 'thinking...' } }],
            usage: { completion_tokens: 2048, completion_tokens_details: { reasoning_tokens: 2048 } },
          }));
        } else {
          res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '降级描述正常' } }] }));
        }
      });
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  process.env.LLM_API_KEY = 'test-key';
  process.env.LLM_BASE_URL = `http://127.0.0.1:${port}/v1`;
  process.env.DSH_MODEL = 'test-vision-model';
  process.env.QQBOT_VISION_DOWNLOAD = '1';
  process.env.QQBOT_VISION_NATIVE = '1';
  process.env.QQBOT_STATE_INJECT = '0';

  let modelModalities = ['text', 'image'];
  const savedBatches = [];
  const followupMessages = [];
  idx.setMockSessionCreator((entry) => {
    entry.agent.ctx = {
      get: (name) => {
        if (name === 'attachments') {
          return {
            saveImages: async (inputs) => {
              savedBatches.push(inputs);
              return inputs.map((_, i) => ({ attachmentId: `att-${i + 1}`, mediaType: 'image/png' }));
            },
          };
        }
        if (name === 'llm') {
          return { resolveModelInfo: async () => ({ inputModalities: modelModalities }) };
        }
        if (name === 'agentDefaultModel') {
          return { currentSelection: () => ({ provider: 'test-provider', model: 'test-vision-model' }) };
        }
        return null;
      },
    };
    const orig = entry.agent.followup;
    entry.agent.followup = (m) => {
      followupMessages.push(m);
      orig(m);
    };
  });

  try {
    // 1) 原生多模态透传：0 次视觉 API 调用，图片作为 { type: 'image', attachment } 追加到 message.content
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, message_id: 711,
      text: '[图片][图片]', images: 2,
      image_urls: [`http://127.0.0.1:${port}/v4pic1.png`, `http://127.0.0.1:${port}/v4pic2.png`],
    });
    await flushQueues();
    assert.equal(visionApiCalls, 0);
    assert.equal(savedBatches.length, 1);
    assert.equal(savedBatches[0].length, 2);
    const nativeMsg = followupMessages[followupMessages.length - 1];
    const imgBlocks = nativeMsg.content.filter((b) => b && b.type === 'image');
    assert.equal(imgBlocks.length, 2);
    assert.equal(imgBlocks[0].attachment.attachmentId, 'att-1');
    assert.equal(imgBlocks[1].attachment.attachmentId, 'att-2');

    // 2) 纯文本模型预检失败：自动降级 describeImages，默认 max_tokens=2048
    modelModalities = ['text'];
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, message_id: 712,
      text: '[图片]', images: 1,
      image_urls: [`http://127.0.0.1:${port}/v4pic1.png`],
    });
    await flushQueues();
    assert.equal(visionApiCalls, 1);
    assert.equal(lastReqMaxTokens, 2048);
    const textOnlyFallbackMsg = followupMessages[followupMessages.length - 1];
    assert.equal(textOnlyFallbackMsg.content.some((b) => b.type === 'image'), false);
    assert.match(textOnlyFallbackMsg.content[0].text, /\[看到的图片：降级描述正常\]/);

    // 3) QQBOT_VISION_NATIVE=0 + 空描述诊断路径不抛错且尊重自定义 QQBOT_VISION_MAX_TOKENS
    modelModalities = ['text', 'image'];
    process.env.QQBOT_VISION_NATIVE = '0';
    process.env.QQBOT_VISION_MAX_TOKENS = '3072';
    returnEmptyContent = true;
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, message_id: 713,
      text: '[图片]', images: 1,
      image_urls: [`http://127.0.0.1:${port}/v4pic1.png`],
    });
    await flushQueues();
    assert.equal(visionApiCalls, 2);
    assert.equal(lastReqMaxTokens, 3072);
    const emptyDescMsg = followupMessages[followupMessages.length - 1];
    assert.equal(emptyDescMsg.content.some((b) => b.type === 'image'), false);
    assert.doesNotMatch(emptyDescMsg.content[0].text, /\[看到的图片：/);
  } finally {
    idx.setMockSessionCreator(null);
    delete process.env.LLM_API_KEY;
    delete process.env.LLM_BASE_URL;
    delete process.env.DSH_MODEL;
    delete process.env.QQBOT_VISION_NATIVE;
    delete process.env.QQBOT_VISION_MAX_TOKENS;
    delete process.env.QQBOT_STATE_INJECT;
    server.close();
  }
});

// ── 15. PREFILTER PARAMETERIZED KEYWORDS (REGEX ESCAPE + EMPTY DISABLE) ─────
await test('Prefilter 参数化（QQBOT_PREFILTER_KEYWORDS）：中性默认词、自定义正则元字符自动转义、空串关闭关键词放行', async () => {
  idx.reset();
  process.env.QQBOT_PREFILTER = 'on';
  delete process.env.QQBOT_PREFILTER_KEYWORDS;
  try {
    // 默认中性关键词放行 "机器人" 与 "bot"，拦截普通闲聊
    await idx.acceptMessage({ message_type: 'group', group_id: 200000001, user_id: 610, self_id: 100000002, message_id: 9101, text: '今天下午去买菜' });
    await flushQueues();
    assert.equal(idx.state.stats.accepted, 0);
    assert.equal(idx.state.stats.skipped, 1);

    await idx.acceptMessage({ message_type: 'group', group_id: 200000001, user_id: 610, self_id: 100000002, message_id: 9102, text: '机器人帮我看一下' });
    await flushQueues();
    assert.equal(idx.state.stats.accepted, 1);

    // 自定义关键词包含正则元字符（++ / [] / () / $ / \）自动转义且不抛错
    process.env.QQBOT_PREFILTER_KEYWORDS = '星云,C++,AI[助手]|测试(机),$bot';
    await idx.acceptMessage({ message_type: 'group', group_id: 200000001, user_id: 611, self_id: 100000002, message_id: 9103, text: '星云出来玩' });
    await idx.acceptMessage({ message_type: 'group', group_id: 200000001, user_id: 611, self_id: 100000002, message_id: 9104, text: '聊聊C++编译' });
    await idx.acceptMessage({ message_type: 'group', group_id: 200000001, user_id: 611, self_id: 100000002, message_id: 9105, text: '呼叫AI[助手]上线' });
    await idx.acceptMessage({ message_type: 'group', group_id: 200000001, user_id: 611, self_id: 100000002, message_id: 9106, text: '测试(机)启动' });
    await idx.acceptMessage({ message_type: 'group', group_id: 200000001, user_id: 611, self_id: 100000002, message_id: 9107, text: '找$bot帮忙' });
    await flushQueues();
    assert.equal(idx.state.stats.accepted, 6);

    // 空字符串表示不按关键词放行，仅依赖 @ / 疑问词 / 图片
    process.env.QQBOT_PREFILTER_KEYWORDS = '';
    await idx.acceptMessage({ message_type: 'group', group_id: 200000001, user_id: 612, self_id: 100000002, message_id: 9108, text: '机器人帮我看一下' });
    await flushQueues();
    assert.equal(idx.state.stats.accepted, 6);
    assert.equal(idx.state.stats.skipped, 2);

    await idx.acceptMessage({ message_type: 'group', group_id: 200000001, user_id: 612, self_id: 100000002, message_id: 9109, text: '明天会下雨吗' });
    await flushQueues();
    assert.equal(idx.state.stats.accepted, 7);
  } finally {
    delete process.env.QQBOT_PREFILTER_KEYWORDS;
  }
});

// ── 16. PROACTIVE OWNER TITLE PARAMETERIZATION ──────────────────────────────
await test('主动衔接称呼参数化：默认「主人」、OWNER_TITLE / QQBOT_OWNER_TITLE 与 pending JSON owner_title 优先级', async () => {
  idx.reset();
  const pendingPath = path.join(logDir, 'proactive-title.json');
  process.env.QQBOT_PROACTIVE_PENDING = pendingPath;
  process.env.QQBOT_STATE_INJECT = '0';
  try {
    // 1) 仅设置 OWNER_TITLE
    delete process.env.QQBOT_OWNER_TITLE;
    process.env.OWNER_TITLE = '管理员';
    fs.writeFileSync(pendingPath, JSON.stringify({ user_id: '100000001', ts: Date.now() - 1000, text: '早安检查' }));
    await idx.acceptMessage({ message_type: 'private', user_id: 100000001, self_id: 100000002, message_id: 9201, text: '收到' });
    await flushQueues();
    assert.match(idx.state.convos.get('private-100000001').lastBody, /\[你刚才主动给管理员发过：早安检查\]\n收到$/);

    // 2) QQBOT_OWNER_TITLE 优先于 OWNER_TITLE
    process.env.QQBOT_OWNER_TITLE = '队长';
    fs.writeFileSync(pendingPath, JSON.stringify({ user_id: '100000001', ts: Date.now() - 1000, text: '任务更新' }));
    await idx.acceptMessage({ message_type: 'private', user_id: 100000001, self_id: 100000002, message_id: 9202, text: '明白' });
    await flushQueues();
    assert.match(idx.state.convos.get('private-100000001').lastBody, /\[你刚才主动给队长发过：任务更新\]\n明白$/);

    // 3) pending JSON 的 owner_title 优先于环境变量
    fs.writeFileSync(pendingPath, JSON.stringify({
      user_id: '100000001',
      owner_title: '指挥官',
      ts: Date.now() - 1000,
      text: '全员就绪',
    }));
    await idx.acceptMessage({ message_type: 'private', user_id: 100000001, self_id: 100000002, message_id: 9203, text: '好的' });
    await flushQueues();
    assert.match(idx.state.convos.get('private-100000001').lastBody, /\[你刚才主动给指挥官发过：全员就绪\]\n好的$/);
  } finally {
    delete process.env.QQBOT_PROACTIVE_PENDING;
    delete process.env.QQBOT_OWNER_TITLE;
    delete process.env.OWNER_TITLE;
    delete process.env.QQBOT_STATE_INJECT;
    try { fs.unlinkSync(pendingPath); } catch { /* ignore */ }
  }
});

// ── 17. VISION FAIL-CLOSED & OPENAI_* FALLBACK ──────────────────────────────
await test('Vision 降级安全兜底：未配置 API 地址/模型时 fail-closed 不发请求，支持 OPENAI_API_KEY / OPENAI_BASE_URL 回退', async () => {
  idx.reset();
  const fakePng = Buffer.alloc(128, 0);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(fakePng, 0);
  fakePng.writeUInt32BE(16, 16);
  fakePng.writeUInt32BE(16, 20);

  let apiCalls = 0;
  let seenAuth = '';
  const server = http.createServer((req, res) => {
    if (req.url === '/fc.png') { res.writeHead(200); res.end(fakePng); return; }
    if (req.url === '/v1/chat/completions') {
      apiCalls += 1;
      seenAuth = String(req.headers.authorization || '');
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '兼容回退描述成功' } }] }));
      });
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  process.env.QQBOT_VISION_NATIVE = '0';
  process.env.QQBOT_VISION_DOWNLOAD = '1';
  process.env.QQBOT_STATE_INJECT = '0';
  for (const k of ['QQBOT_VISION_API_KEY', 'QQBOT_VISION_BASE_URL', 'QQBOT_VISION_MODEL', 'LLM_API_KEY', 'LLM_BASE_URL', 'LLM_MODEL', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'DSH_MODEL']) {
    delete process.env[k];
  }
  try {
    // 1) 全部未配置：fail-closed，0 次请求，不抛错
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, message_id: 9301,
      text: '[图片]', images: 1, image_urls: [`http://127.0.0.1:${port}/fc.png`],
    });
    await flushQueues();
    assert.equal(apiCalls, 0);
    assert.doesNotMatch(idx.state.convos.get('private-100000001').lastBody, /\[看到的图片：/);

    // 2) 有 Key 无 BaseURL：fail-closed，0 次请求（绝不请求硬编码第三方域名）
    process.env.LLM_API_KEY = 'only-key';
    process.env.DSH_MODEL = 'test-vision-model';
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, message_id: 9302,
      text: '[图片]', images: 1, image_urls: [`http://127.0.0.1:${port}/fc.png`],
    });
    await flushQueues();
    assert.equal(apiCalls, 0);

    // 3) 有 Key 有 BaseURL 无 Model：fail-closed，0 次请求
    process.env.LLM_BASE_URL = `http://127.0.0.1:${port}/v1`;
    delete process.env.DSH_MODEL;
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, message_id: 9303,
      text: '[图片]', images: 1, image_urls: [`http://127.0.0.1:${port}/fc.png`],
    });
    await flushQueues();
    assert.equal(apiCalls, 0);

    // 4) OPENAI_API_KEY + OPENAI_BASE_URL + QQBOT_VISION_MODEL 兼容回退生效
    delete process.env.LLM_API_KEY;
    delete process.env.LLM_BASE_URL;
    process.env.OPENAI_API_KEY = 'openai-fallback-key';
    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${port}/v1`;
    process.env.QQBOT_VISION_MODEL = 'fallback-vision-model';
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, message_id: 9304,
      text: '[图片]', images: 1, image_urls: [`http://127.0.0.1:${port}/fc.png`],
    });
    await flushQueues();
    assert.equal(apiCalls, 1);
    assert.equal(seenAuth, 'Bearer openai-fallback-key');
    assert.match(idx.state.convos.get('private-100000001').lastBody, /\[看到的图片：兼容回退描述成功\]/);

    // 5) QQBOT_VISION_BASE_URL 填短地址 (/v1/) 自动补全 /chat/completions，填完整地址不重复拼接
    delete process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_BASE_URL;
    process.env.QQBOT_VISION_API_KEY = 'vision-dedicated-key';
    process.env.QQBOT_VISION_BASE_URL = `http://127.0.0.1:${port}/v1/`;
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, message_id: 9305,
      text: '[图片]', images: 1, image_urls: [`http://127.0.0.1:${port}/fc.png`],
    });
    await flushQueues();
    assert.equal(apiCalls, 2);
    assert.equal(seenAuth, 'Bearer vision-dedicated-key');
    assert.match(idx.state.convos.get('private-100000001').lastBody, /\[看到的图片：兼容回退描述成功\]/);

    process.env.QQBOT_VISION_BASE_URL = `http://127.0.0.1:${port}/v1/chat/completions/`;
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, message_id: 9306,
      text: '[图片]', images: 1, image_urls: [`http://127.0.0.1:${port}/fc.png`],
    });
    await flushQueues();
    assert.equal(apiCalls, 3);
    assert.match(idx.state.convos.get('private-100000001').lastBody, /\[看到的图片：兼容回退描述成功\]/);
  } finally {
    for (const k of ['QQBOT_VISION_NATIVE', 'QQBOT_VISION_API_KEY', 'QQBOT_VISION_BASE_URL', 'QQBOT_VISION_MODEL', 'LLM_API_KEY', 'LLM_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'DSH_MODEL', 'QQBOT_STATE_INJECT']) {
      delete process.env[k];
    }
    server.close();
  }
});

// ── 18. QQBOT_BASE_DIR DERIVATION + QQBOT_PYTHON_BIN MIMO SUCCESS ───────────
await test('QQBOT_BASE_DIR / QQBOT_ROOM_SUBDIR 统一路径派生 + QQBOT_PYTHON_BIN MiMo 主路径合成', async () => {
  idx.reset();
  adp.reset();
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-qq-basedir-'));
  const baseOpsLogs = path.join(baseTmp, 'ops-logs');
  const baseStickers = path.join(baseTmp, 'napcat', 'config', 'stickers');
  const baseVoice = path.join(baseTmp, 'napcat', 'config', 'voice');
  const baseRoom = path.join(baseTmp, 'workspace', 'myroom');
  fs.mkdirSync(path.join(baseStickers, '高兴'), { recursive: true });
  fs.mkdirSync(baseOpsLogs, { recursive: true });
  fs.mkdirSync(baseRoom, { recursive: true });
  fs.writeFileSync(path.join(baseStickers, '高兴', 'base.gif'), Buffer.from('GIF89a' + '\x00'.repeat(100)));
  fs.writeFileSync(path.join(baseRoom, 'mood.md'), '派生目录心情测试', 'utf8');
  fs.writeFileSync(path.join(baseOpsLogs, 'proactive-pending.json'), JSON.stringify({
    user_id: '100000001',
    ts: Date.now() - 1000,
    text: '根目录派生衔接',
  }));

  const fakeMimoOk = path.join(baseTmp, 'fake-mimo-ok.mjs');
  fs.writeFileSync(fakeMimoOk, "import fs from 'node:fs';\nconst out = process.argv[3];\nif (out) fs.writeFileSync(out, Buffer.alloc(2400, 2));\n");

  const savedKeys = [
    'QQBOT_BASE_DIR', 'QQBOT_ROOM_SUBDIR', 'QQBOT_TURNLOG_DIR', 'QQBOT_TURNLOG',
    'QQBOT_PREFILTER_LOG_DIR', 'QQBOT_PREFILTER_LOG', 'QQBOT_SESSIONROT_DIR',
    'QQBOT_CONTEXT_DIR', 'QQBOT_PROACTIVE_DIR', 'QQBOT_PROACTIVE_PENDING',
    'QQBOT_MEMORY_TOPICS_DIR', 'QQBOT_STATE_MOOD_FILE', 'QQBOT_STICKERS',
    'QQBOT_STICKERS_CONTAINER', 'QQBOT_STEAL_DIR', 'QQBOT_VOICE_DIR',
    'QQBOT_VOICE_CONTAINER', 'QQBOT_MIMO_SCRIPT', 'QQBOT_PYTHON_BIN',
    'QQBOT_SESSION_MAX_EVENTS', 'QQBOT_PREFILTER',
  ];
  const backupEnv = {};
  for (const k of savedKeys) {
    backupEnv[k] = process.env[k];
    delete process.env[k];
  }
  const origWorkspace = idx.CONFIG.workspace;

  const gifPayload = Buffer.concat([
    Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x64, 0x00, 0x64, 0x00]),
    Buffer.alloc(3000, 0x22),
  ]);
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'image/gif' });
    res.end(gifPayload);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    process.env.QQBOT_BASE_DIR = baseTmp;
    process.env.QQBOT_ROOM_SUBDIR = 'myroom';
    process.env.QQBOT_PREFILTER = 'on';
    process.env.QQBOT_SESSION_MAX_EVENTS = '2';
    process.env.QQBOT_PYTHON_BIN = process.execPath;
    process.env.QQBOT_MIMO_SCRIPT = fakeMimoOk;
    process.env.MIMO_API_KEY = 'fake-key';
    idx.CONFIG.workspace = baseRoom;

    // 1) prefilter 日志自动落到 <QQBOT_BASE_DIR>/ops-logs/prefilter.jsonl
    await idx.acceptMessage({
      message_type: 'group', group_id: 200000001, user_id: 777, self_id: 100000002,
      message_id: 9401, text: '随便聊一句',
    });
    assert.equal(fs.existsSync(path.join(baseOpsLogs, 'prefilter.jsonl')), true);

    // 2) turns.jsonl、proactive-pending.json、mood.md、rollover、sessionrot-epochs.json、会话摘要.md 全部派生命中
    idx.setMockEvents([
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '派生测试消息' }] } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '派生测试回复' }] } } },
    ]);
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, self_id: 100000002,
      message_id: 9402, text: '检验派生',
    });
    await flushQueues();
    const e1 = idx.state.convos.get('private-100000001');
    assert.match(e1.lastBody, /\[你刚才主动给主人发过：根目录派生衔接\]/);
    assert.equal(fs.existsSync(path.join(baseOpsLogs, 'proactive-pending.json')), false);
    assert.equal(fs.existsSync(path.join(baseOpsLogs, 'turns.jsonl')), true);
    assert.equal(fs.existsSync(path.join(baseOpsLogs, 'rollover', 'private-100000001.md')), true);
    assert.equal(fs.existsSync(path.join(baseRoom, 'memory', 'topics', '会话摘要.md')), true);

    // 触发第二条以落盘 sessionrot-epochs.json 到 <QQBOT_BASE_DIR>/ops-logs
    idx.setMockEvents([]);
    await idx.acceptMessage({
      message_type: 'private', user_id: 100000001, self_id: 100000002,
      message_id: 9403, text: '触发epoch落盘',
    });
    await flushQueues();
    assert.equal(fs.existsSync(path.join(baseOpsLogs, 'sessionrot-epochs.json')), true);

    // 3) adapter stickers / steal / voice (MiMo 主路径通过 QQBOT_PYTHON_BIN) 均从 QQBOT_BASE_DIR 派生
    adp.handleCommand({ type: 'send', message_type: 'group', target_id: '200000001', text: '{memes:高兴}' });
    adp.handleCommand({ type: 'send', message_type: 'private', target_id: '100000001', text: '{voice:测试语音}' });
    await adp.waitIdle();
    assert.equal(adp._httpCalls.length, 2);
    assert.equal(adp._httpCalls[0].params.message[0].data.file, '/app/napcat/config/stickers/高兴/base.gif');
    assert.equal(adp._httpCalls[1].params.message[0].type, 'record');
    assert.match(adp._httpCalls[1].params.message[0].data.file, /^\/app\/napcat\/config\/voice\/v.*\.wav$/);
    assert.equal(fs.readdirSync(baseVoice).some((f) => f.endsWith('.wav')), true);

    adp.dispatchMessage({
      message_type: 'group',
      message: [{ type: 'image', data: { url: `http://127.0.0.1:${port}/base-steal.gif`, sub_type: 1 } }],
    });
    await new Promise((r) => setTimeout(r, 150));
    const derivedStealDir = path.join(baseStickers, '偷来的');
    assert.equal(fs.existsSync(derivedStealDir), true);
    assert.equal(fs.readdirSync(derivedStealDir).some((f) => f.endsWith('.gif')), true);
  } finally {
    server.close();
    idx.CONFIG.workspace = origWorkspace;
    for (const k of savedKeys) {
      if (backupEnv[k] === undefined) delete process.env[k];
      else process.env[k] = backupEnv[k];
    }
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});

// 清理临时目录
fs.rmSync(tmpDir, { recursive: true, force: true });

if (process.exitCode && process.exitCode !== 0) {
  console.error(`\n行为测试存在失败（通过 ${passed} 项）`);
  process.exit(1);
}
console.log(`\n全部 ${passed} 项行为单元测试通过！`);
