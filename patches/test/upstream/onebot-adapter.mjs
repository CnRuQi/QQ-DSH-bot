#!/usr/bin/env node
// 上游桩（fixture）—— 覆盖 adapter 全部补丁的真实锚点，支持结构验证 + 行为单测
import process from 'node:process';

const HTTP_URL = 'http://127.0.0.1:0';
const SEND_GAP_MS = 0;
const sendQueue = [];
let sendPumpRunning = false;
let lastSendAt = 0;
const _emitted = [];
const _httpCalls = [];
let _mockHttp = async (action, params) => {
  _httpCalls.push({ action, params });
  return { ok: true, retcode: 0, messageId: 1001, data: { message_id: 1001 } };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (frame) => { _emitted.push(frame); };
const callHttpApi = (action, params) => _mockHttp(action, params);
const callWsApi = (action, params) => _mockHttp(action, params);

function cqToText(raw) { return String(raw); }

/** 把 OneBot 的 message（CQ 字符串 或 消息段数组）归一成 { text, images } */
function normalizeMessage(message) {
  let text = '';
  let images = 0;
  let replyTo = null;
  if (Array.isArray(message)) {
    for (const seg of message) {
      if (!seg || typeof seg !== 'object') continue;
      const type = String(seg.type ?? '').toLowerCase();
      const data = seg.data ?? {};
      switch (type) {
        case 'text': text += String(data.text ?? ''); break;
        case 'image': images += 1; text += '[图片]'; break;
        case 'face': text += '[表情]'; break;
        case 'reply': { const rid = Number(data.id); if (Number.isFinite(rid)) replyTo = rid; break; }
      }
    }
    return { text, images, replyTo };
  }
  if (typeof message === 'string') {
    images = (message.match(/\[CQ:image/gi) ?? []).length;
    const replyMatch = /\[CQ:reply,[^\]]*id=(\d+)/.exec(message);
    if (replyMatch !== null) replyTo = Number(replyMatch[1]);
    return { text: cqToText(message), images, replyTo };
  }
  return { text: '', images: 0, replyTo: null };
}

function dispatchMessage(payload) {
  const messageType = payload.message_type === 'group' ? 'group' : 'private';
  const norm = normalizeMessage(payload.message ?? payload.raw_message ?? '');
  emit({
    type: 'message',
    message_type: messageType,
    text: norm.text,
    images: norm.images,
    reply_to: norm.replyTo,
  });
}

function enqueueSend(job) {
  sendQueue.push(job);
  if (!sendPumpRunning) void pumpSends();
}

async function pumpSends() {
  sendPumpRunning = true;
  try {
    while (sendQueue.length > 0) {
      const job = sendQueue.shift();
      const wait = SEND_GAP_MS - (Date.now() - lastSendAt);
      if (wait > 0) await sleep(wait);
      let result;
      try {
        result = HTTP_URL !== '' ? await callHttpApi(job.action, job.params) : await callWsApi(job.action, job.params);
      } catch (error) {
        result = { ok: false, error: String(error && error.message ? error.message : error) };
      }
      lastSendAt = Date.now();
      emit({
        type: 'send_result', ok: result.ok, echo: job.echo ?? null,
        message_id: result.messageId ?? null, error: result.ok ? null : (result.error ?? '未知错误'),
        retcode: result.retcode ?? null,
      });
    }
  } finally {
    sendPumpRunning = false;
  }
}

function handleCommand(command) {
  if (command.type === 'send') {
    const messageType = command.message_type === 'group' ? 'group' : 'private';
    const targetId = command.target_id;
    const message = Array.isArray(command.message) && command.message.length > 0
      ? command.message
      : [{ type: 'text', data: { text: String(command.text ?? '') } }];
    const numericId = /^\d+$/.test(String(targetId)) ? Number(targetId) : String(targetId);
      const action = messageType === 'group' ? 'send_group_msg' : 'send_private_msg';
      const params = messageType === 'group' ? { group_id: numericId, message } : { user_id: numericId, message };
      enqueueSend({ action, params, echo: command.echo ?? null });
  }
}

export const __test = {
  normalizeMessage, dispatchMessage, handleCommand, pumpSends,
  _emitted, _httpCalls, sendQueue,
  reset: () => { _emitted.length = 0; _httpCalls.length = 0; },
  waitIdle: async () => {
    for (let i = 0; i < 100 && (sendPumpRunning || sendQueue.length > 0); i += 1) {
      await sleep(10);
    }
  },
};
export { process };
