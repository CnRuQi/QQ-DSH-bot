const fs = require('fs');
const p = process.argv[2];
let s = fs.readFileSync(p, 'utf8');

if (s.includes('VOICE_ASYNC_V4_PATCH')) { console.log('already patched'); process.exit(0); }

// 1) async execFile import (never block adapter event loop with execFileSync!)
if (!s.includes("import { execFile } from 'node:child_process'")) {
  if (s.includes("import crypto from 'node:crypto';")) {
    s = s.replace("import crypto from 'node:crypto';",
      "import crypto from 'node:crypto';\nimport { execFile } from 'node:child_process';");
  } else {
    s = s.replace("import nodePath from 'node:path';",
      "import nodePath from 'node:path';\nimport { execFile } from 'node:child_process';");
  }
}

// 2) Inject async makeVoiceAsync + splitVoiceMessages + resolveVoiceSegmentsAsync & upgrade buildSegments
const blockRe = /function buildSegments\(text\) \{[\s\S]*?\n\}/;
if (!blockRe.test(s)) { console.log('buildSegments block not found'); process.exit(1); }

const voiceBlock = `// VOICE_PATCH VOICE_ASYNC_PATCH VOICE_ASYNC_V2_PATCH VOICE_ASYNC_V3_PATCH VOICE_ASYNC_V4_PATCH: 异步语音合成 + 语音/文本自动拆分 + [IMG] 安全白名单
function getVoiceHostDir() {
  if (process.env.QQBOT_VOICE_DIR) return process.env.QQBOT_VOICE_DIR;
  const base = (process.env.QQBOT_BASE_DIR || '/opt/qq-dsh-bot').replace(/[\\\\/]+$/, '');
  return base + '/napcat/config/voice';
}
function getVoiceContainerDir() {
  return (process.env.QQBOT_VOICE_CONTAINER || '/app/napcat/config/voice').replace(/\\/+$/, '');
}
function getVoiceMaxFiles() {
  const n = Number(process.env.QQBOT_VOICE_MAX_FILES || '40');
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 40;
}
function resolveEdgeTtsBin() {
  if (process.env.QQBOT_EDGE_TTS_BIN) return process.env.QQBOT_EDGE_TTS_BIN;
  const base = (process.env.QQBOT_BASE_DIR || '/opt/qq-dsh-bot').replace(/[\\\\/]+$/, '');
  const venvBin = base + '/venv/bin/edge-tts';
  try { if (fs.existsSync(venvBin)) return venvBin; } catch { /* ignore */ }
  return 'edge-tts';
}

function buildVoiceChildEnv() {
  const env = { ...process.env };
  // 降级直连模式（NODE_USE_ENV_PROXY=0）时，避免 Python 子进程继续走失效的本地代理
  if (env.NODE_USE_ENV_PROXY === '0') {
    delete env.HTTP_PROXY;
    delete env.HTTPS_PROXY;
    delete env.http_proxy;
    delete env.https_proxy;
  }
  return env;
}

function execFileAsync(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, opts, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

function pruneOldVoices() {
  try {
    const voiceHostDir = getVoiceHostDir();
    const maxFiles = getVoiceMaxFiles();
    if (!fs.existsSync(voiceHostDir)) fs.mkdirSync(voiceHostDir, { recursive: true });
    const old = fs.readdirSync(voiceHostDir).filter((f) => /\\.(mp3|wav)$/i.test(f)).sort();
    while (old.length >= maxFiles) {
      const victim = old.shift();
      try { fs.unlinkSync(nodePath.join(voiceHostDir, victim)); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

async function makeVoiceEdgeAsync(clean) {
  const name = 'v' + Date.now() + '-' + Math.floor(Math.random() * 1000) + '.mp3';
  const hostPath = nodePath.join(getVoiceHostDir(), name);
  const edgeBin = resolveEdgeTtsBin();
  const voiceName = process.env.QQBOT_EDGE_TTS_VOICE || 'zh-CN-XiaoyiNeural';
  const args = ['--voice', voiceName, '--text', clean, '--write-media', hostPath];
  const opts = { timeout: 20000, env: buildVoiceChildEnv() };
  try {
    if (/\\.m?js$/i.test(edgeBin)) {
      await execFileAsync(process.execPath, [edgeBin, ...args], opts);
    } else {
      await execFileAsync(edgeBin, args, opts);
    }
  } catch (e) {
    try { if (fs.existsSync(hostPath)) fs.unlinkSync(hostPath); } catch { /* ignore */ }
    throw e;
  }
  if (!fs.existsSync(hostPath) || fs.statSync(hostPath).size < 1000) {
    try { if (fs.existsSync(hostPath)) fs.unlinkSync(hostPath); } catch { /* ignore */ }
    return '';
  }
  return getVoiceContainerDir() + '/' + name;
}

// VOICE_ENGINE_BEGIN
async function makeVoiceAsync(text) {
  const clean = String(text || '').replace(/\\s+/g, ' ').trim().slice(0, 200);
  if (!clean) return '';
  try {
    pruneOldVoices();
    return await makeVoiceEdgeAsync(clean);
  } catch (e) {
    console.error('[voice] edge-tts 生成失败: ' + String(e && e.message ? e.message : e));
    return '';
  }
}
// VOICE_ENGINE_END

function splitVoiceMessages(segments) {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  if (!segments.some((seg) => seg && seg.type === '__voice_pending')) return [segments];
  const batches = [];
  let current = [];
  for (const seg of segments) {
    if (!seg) continue;
    if (seg.type === '__voice_pending') {
      if (current.length > 0) { batches.push(current); current = []; }
      batches.push([seg]);
    } else {
      current.push(seg);
    }
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

async function resolveVoiceSegmentsAsync(segments) {
  if (!Array.isArray(segments)) return [];
  const out = [];
  for (const seg of segments) {
    if (seg && seg.type === '__voice_pending') {
      const vf = await makeVoiceAsync(seg.text);
      if (vf) out.push({ type: 'record', data: { file: vf } });
    } else if (seg) {
      out.push(seg);
    }
  }
  return out;
}

function buildSegments(text) {
  const raw = String(text ?? '');
  const segs = [];
  // 线性时间无回溯匹配：兼容空标签 {memes:}/{voice:} 与嵌套方括号 [IMG:/etc/[passwd]]
  const re = /\\{memes?[:：]\\s*([^}]*)\\}|\\{voice[:：]\\s*([^}]*)\\}|\\[IMG[:：]\\s*((?:\\[[^\\[\\]]*\\]|[^\\[\\]])*)\\]|\\[IMG[:：]\\s*([^\\]]*)\\]/gi;
  let last = 0;
  let m;
  while ((m = re.exec(raw)) !== null) {
    if (m.index > last) segs.push({ type: 'text', data: { text: raw.slice(last, m.index) } });
    if (m[1] !== undefined) {
      const emotion = String(m[1]).trim().split(/[|,，\\/]/)[0].trim();
      const file = pickSticker(emotion);
      if (file) segs.push({ type: 'image', data: { file } });
    } else if (m[2] !== undefined) {
      const vt = String(m[2]).trim();
      if (vt) segs.push({ type: '__voice_pending', text: vt });
    } else if (m[3] !== undefined || m[4] !== undefined) {
      const imgRaw = m[3] !== undefined ? m[3] : m[4];
      const safeFile = typeof resolveSafeStickerImage === 'function' ? resolveSafeStickerImage(imgRaw) : '';
      if (safeFile) {
        segs.push({ type: 'image', data: { file: safeFile } });
      } else {
        console.error('[sticker] 已拦截非法 [IMG] 路径: ' + String(imgRaw).trim().slice(0, 120));
      }
    }
    last = m.index + m[0].length;
  }
  if (last < raw.length) segs.push({ type: 'text', data: { text: raw.slice(last) } });
  const cleaned = segs.filter((s2) => !(s2.type === 'text' && String(s2.data.text || '').trim() === ''));
  if (cleaned.length > 0) return cleaned;
  if (/\\{memes?[:：]|\\{voice[:：]|\\[IMG[:：]/i.test(raw)) return [];   // STICKER_EMPTY_PATCH: 有标签但没产出 → 整条丢弃
  return [{ type: 'text', data: { text: raw } }];
}`;

s = s.replace(blockRe, voiceBlock);

// 3) Split mixed text+voice messages into separate queued sends (NTQQ forbids mixing PTT with text)
const enqueueRe = /([ \t]*)const params = messageType === 'group' \? \{ group_id: numericId, message \} : \{ user_id: numericId, message \};\n[ \t]*enqueueSend\(\{ action, params, echo: command\.echo \?\? null \}\);/;
if (!enqueueRe.test(s)) { console.log('handleCommand enqueueSend anchor missing'); process.exit(1); }
s = s.replace(
  enqueueRe,
  `$1const batches = splitVoiceMessages(message);   // VOICE_ASYNC_V2_PATCH
$1for (const batch of batches) {
$1  const params = messageType === 'group' ? { group_id: numericId, message: batch } : { user_id: numericId, message: batch };
$1  enqueueSend({ action, params, echo: command.echo ?? null });
$1}`
);

// 4) Resolve __voice_pending segments asynchronously inside pumpSends() — MUST match or fail loudly
const pumpAnchor = "        result = HTTP_URL !== '' ? await callHttpApi(job.action, job.params) : await callWsApi(job.action, job.params);";
if (!s.includes(pumpAnchor)) { console.log('pumpSends anchor missing'); process.exit(1); }
s = s.replace(
  pumpAnchor,
  `        if (job.params && Array.isArray(job.params.message) && job.params.message.some((seg) => seg && seg.type === '__voice_pending')) {
          job.params.message = await resolveVoiceSegmentsAsync(job.params.message);
          if (job.params.message.length === 0) {
            emit({ type: 'send_result', ok: false, echo: job.echo ?? null, error: '语音合成失败，空消息已跳过', message_id: null });
            continue;
          }
        }
` + pumpAnchor
);

fs.writeFileSync(p, s);
console.log('voice async v4 patch applied');
