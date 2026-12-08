const fs = require('fs');
const p = process.argv[2];
let s = fs.readFileSync(p, 'utf8');

if (s.includes('STEAL_V3_PATCH')) { console.log('already patched'); process.exit(0); }

// 1) crypto import
if (!s.includes("import crypto from 'node:crypto'")) {
  s = s.replace("import nodePath from 'node:path';", "import nodePath from 'node:path';\nimport crypto from 'node:crypto';");
}

// 2) saveSticker helper (privacy-safe + magic-byte ext + WebP/PNG/GIF/JPG dims + content-hash dedup + FIFO)
const anchor = '/** 把 OneBot 的 message（CQ 字符串 或 消息段数组）归一成 { text, images } */';
if (!s.includes(anchor)) { console.log('anchor missing'); process.exit(1); }

const helper = `// STEAL_PATCH STEAL_V2_PATCH STEAL_V3_PATCH: 仅从群聊收表情包（防私聊截图外泄、魔数识别后缀、含 WebP 全格式尺寸过滤、内容哈希去重、FIFO 轮转）
function getStealHostDir() {
  if (process.env.QQBOT_STEAL_DIR) return process.env.QQBOT_STEAL_DIR;
  if (process.env.QQBOT_STICKERS) return nodePath.join(process.env.QQBOT_STICKERS, '偷来的');
  const base = (process.env.QQBOT_BASE_DIR || '/opt/qq-dsh-bot').replace(/[\\\\/]+$/, '');
  return base + '/napcat/config/stickers/偷来的';
}
function getStealMaxFiles() {
  const n = Number(process.env.QQBOT_STEAL_MAX || '80');
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 80;
}
const stealInFlight = new Set();

function detectStealExt(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return '.gif';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return '.webp';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  return '';
}

function readImageDims(buf, ext) {
  try {
    if (ext === '.png' && buf.length >= 24) {
      return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    }
    if (ext === '.gif' && buf.length >= 10) {
      return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
    }
    if (ext === '.webp' && buf.length >= 30) {
      const chunk = buf.toString('ascii', 12, 16);
      if (chunk === 'VP8X') {
        const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
        return { w, h };
      }
      if (chunk === 'VP8 ' && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
        return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
      }
      if (chunk === 'VP8L' && buf[20] === 0x2f) {
        const bits = buf.readUInt32LE(21);
        return { w: (bits & 0x3fff) + 1, h: ((bits >> 14) & 0x3fff) + 1 };
      }
    }
    if (ext === '.jpg') {
      let i = 2;
      while (i + 3 < buf.length) {
        if (buf[i] !== 0xff) break;
        while (i < buf.length && buf[i] === 0xff) i += 1;
        if (i >= buf.length) break;
        const marker = buf[i];
        i += 1;
        if (marker === 0xd9 || marker === 0xda) break;
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
        if (i + 2 > buf.length) break;
        const len = buf.readUInt16BE(i);
        if (len < 2 || i + len > buf.length) break;
        if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
          || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
          if (i + 7 <= buf.length) {
            return { h: buf.readUInt16BE(i + 3), w: buf.readUInt16BE(i + 5) };
          }
          break;
        }
        i += len;
      }
    }
  } catch { /* ignore */ }
  return null;
}

function saveSticker(url, data, msgType) {
  try {
    // 隐私红线：私聊发来的图片绝不自动收进表情库，防止私聊截图流进群里
    if (msgType !== 'group' && process.env.QQBOT_STEAL_PRIVATE !== '1') return;
    const meta = data && typeof data === 'object' ? data : {};
    const sub = meta.sub_type !== undefined ? Number(meta.sub_type) : (meta.subType !== undefined ? Number(meta.subType) : NaN);
    const summary = String(meta.summary ?? '');
    const isStickerMeta = sub === 1 || /表情/.test(summary);
    // NapCat 明确标 sub_type=0 的是普通照片/截图，非表情包
    if (sub === 0 && !isStickerMeta && process.env.QQBOT_STEAL_PHOTOS !== '1') return;
    const u = String(url || '');
    if (!/^https?:\\/\\//i.test(u)) return;
    if (stealInFlight.has(u)) return;
    const stealHostDir = getStealHostDir();
    const stealMaxFiles = getStealMaxFiles();
    if (!fs.existsSync(stealHostDir)) fs.mkdirSync(stealHostDir, { recursive: true });
    stealInFlight.add(u);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 10000);
    if (timer.unref) timer.unref();
    fetch(u, { signal: ac.signal }).then((r) => (r.ok ? r.arrayBuffer() : null)).then((ab) => {
      if (!ab) return;
      const n = ab.byteLength;
      if (n < 2048 || n > 1500000) return;
      const buf = Buffer.from(ab);
      const ext = detectStealExt(buf);
      if (!ext) return;
      // 按内容哈希去重（NTQQ URL 的 rkey 会定期轮换，按内容去重可彻底防重复存图）
      const hash = crypto.createHash('md5').update(buf).digest('hex').slice(0, 16);
      const destPath = nodePath.join(stealHostDir, hash + ext);
      if (fs.existsSync(destPath)) return;
      // 非 GIF 且无表情标记时过滤宽屏/长图手机桌面截图（含 PNG/JPG/WebP）
      if (!isStickerMeta && ext !== '.gif') {
        const dims = readImageDims(buf, ext);
        if (dims && dims.w > 0 && dims.h > 0) {
          const ratio = dims.w / dims.h;
          if (Math.max(dims.w, dims.h) > 1200 || ratio > 2.0 || ratio < 0.5) return;
        }
      }
      // 满额按 mtime 淘汰最旧的一张，保持表情库鲜活
      try {
        const existing = fs.readdirSync(stealHostDir)
          .filter((f) => /\\.(png|jpe?g|gif|webp)$/i.test(f))
          .map((f) => {
            const fp = nodePath.join(stealHostDir, f);
            let mt = 0;
            try { mt = fs.statSync(fp).mtimeMs; } catch { mt = 0; }
            return { fp, mt };
          })
          .sort((a, b) => a.mt - b.mt);
        while (existing.length >= stealMaxFiles) {
          const victim = existing.shift();
          try { fs.unlinkSync(victim.fp); } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
      fs.writeFileSync(destPath, buf);
    }).catch(() => {}).finally(() => {
      clearTimeout(timer);
      stealInFlight.delete(u);
    });
  } catch { /* 收图失败不影响消息处理 */ }
}

` + anchor;
s = s.replace(anchor, helper);

// 3) Pass messageType into normalizeMessage
s = s.replace('function normalizeMessage(message) {', "function normalizeMessage(message, msgType = 'group') {");
s = s.replace('export function normalizeMessage(data, message) {', "export function normalizeMessage(data, message, msgType = 'group') {");
s = s.replace(
  "const norm = normalizeMessage(payload.message ?? payload.raw_message ?? '');",
  "const norm = normalizeMessage(payload.message ?? payload.raw_message ?? '', messageType);"
);

// 4) Call saveSticker in image branch (compatible with VISION2_PATCH & VISION2_V2_PATCH)
const imgRe = /(if \(iu(?:Valid)? && !imageUrls\.includes\(iu\)\) imageUrls\.push\(iu\);)/;
if (!imgRe.test(s)) { console.log('image branch missing'); process.exit(1); }
s = s.replace(imgRe, '$1\n          if (iu) saveSticker(iu, data, msgType);   // STEAL_PATCH');

fs.writeFileSync(p, s);
console.log('steal v3 patch applied');
