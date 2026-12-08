const fs = require('fs');
const p = process.argv[2];
let s = fs.readFileSync(p, 'utf8');

if (s.includes('SILENT_V2_PATCH')) {
  console.log('already patched');
  process.exit(0);
}

const anchor = '  function sendReply(frame, text) {';
if (!s.includes(anchor)) {
  console.log('ANCHOR NOT FOUND');
  process.exit(1);
}

const helper = `  // SILENT_PATCH SILENT_V2_PATCH: 读空气沉默判定（兼容反引号/中文括号/空白包裹及多段纯 [SILENT]）
  function isSilentReply(text) {
    if (text === null || text === undefined) return true;
    const raw = String(text).trim();
    if (raw === '') return true;
    const singleRe = /^[\\s\`"'“”‘’（(]*[\\[【]\\s*SILENT\\s*[\\]】][\\s\`"'“”‘’）)]*$/i;
    if (singleRe.test(raw)) return true;
    const parts = raw.split(/\\n\\s*\\n|\\[MSG\\]/).map((x) => x.trim()).filter(Boolean);
    return parts.length > 0 && parts.every((part) => singleRe.test(part));
  }

` + anchor + "\n    if (!text || isSilentReply(text)) return;";

s = s.replace(anchor, helper);
fs.writeFileSync(p, s);
console.log('silent v2 patch applied');
