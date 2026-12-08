const fs = require('fs');
const p = process.argv[2];
let s = fs.readFileSync(p, 'utf8');

if (s.includes('VOICE_MIMO_V2')) { console.log('already patched'); process.exit(0); }

const re = /\/\/ VOICE_ENGINE_BEGIN[\s\S]*?\/\/ VOICE_ENGINE_END/;
if (!re.test(s)) { console.log('VOICE_ENGINE block not found'); process.exit(1); }

const replacement = `// VOICE_ENGINE_BEGIN
// VOICE_MIMO VOICE_MIMO_V2: 优先异步 MiMo 音色复刻 TTS，失败自动清理残片并降级 edge-tts（绝不阻塞事件循环）
async function makeVoiceAsync(text) {
  const clean = String(text || '').replace(/\\s+/g, ' ').trim().slice(0, 200);
  if (!clean) return '';
  pruneOldVoices();
  const binDir = (process.env.QQBOT_BIN_DIR || '/usr/local/bin').replace(/[\\\\/]+$/, '');
  const mimoScript = process.env.QQBOT_MIMO_SCRIPT || (binDir + '/mimo-tts.py');
  const pyBin = process.env.QQBOT_PYTHON_BIN || 'python3';
  if (process.env.MIMO_API_KEY && fs.existsSync(mimoScript)) {
    const name = 'v' + Date.now() + '-' + Math.floor(Math.random() * 1000) + '.wav';
    const hostPath = nodePath.join(getVoiceHostDir(), name);
    try {
      await execFileAsync(pyBin, [mimoScript, clean, hostPath], { timeout: 45000, env: buildVoiceChildEnv() });
      if (fs.existsSync(hostPath) && fs.statSync(hostPath).size >= 2000) {
        return getVoiceContainerDir() + '/' + name;
      }
      try { if (fs.existsSync(hostPath)) fs.unlinkSync(hostPath); } catch { /* ignore */ }
      console.error('[voice] MiMo 输出文件过小或缺失，降级 edge-tts');
    } catch (e) {
      const detail = String((e && e.stderr) || (e && e.message) || e).trim().slice(0, 200);
      console.error('[voice] MiMo 合成失败，降级 edge-tts: ' + detail);
      try { if (fs.existsSync(hostPath)) fs.unlinkSync(hostPath); } catch { /* ignore */ }
    }
  }
  try {
    return await makeVoiceEdgeAsync(clean);
  } catch (e) {
    console.error('[voice] edge-tts 兜底也失败: ' + String(e && e.message ? e.message : e));
    return '';
  }
}
// VOICE_ENGINE_END`;

s = s.replace(re, replacement);
fs.writeFileSync(p, s);
console.log('mimo async voice v2 + edge-tts fallback patch applied');
