const fs = require('fs');
const p = process.argv[2];
let s = fs.readFileSync(p, 'utf8');

if (s.includes('STICKER_IMG_SAFE_V2_PATCH')) { console.log('already patched'); process.exit(0); }

// 1) imports after shebang (if not already present)
if (!s.includes("import fs from 'node:fs';")) {
  if (s.startsWith('#!/usr/bin/env node\n')) {
    s = s.replace("#!/usr/bin/env node\n", "#!/usr/bin/env node\nimport fs from 'node:fs';\nimport nodePath from 'node:path';\n");
  } else {
    s = "import fs from 'node:fs';\nimport nodePath from 'node:path';\n" + s;
  }
}

// 2) sticker helpers before normalizeMessage
const anchor = '/** 把 OneBot 的 message（CQ 字符串 或 消息段数组）归一成 { text, images } */';
if (!s.includes(anchor)) { console.log('normalize anchor missing'); process.exit(1); }

const helpers = `// STICKER_PATCH STICKER_IMG_SAFE_PATCH STICKER_IMG_SAFE_V2_PATCH: 本地表情库，{memes:情绪} → image 段（支持别名兜底 + 防连续重复 + [IMG] 严格白名单）
function getStickerHostRoot() {
  if (process.env.QQBOT_STICKERS) return process.env.QQBOT_STICKERS;
  const base = (process.env.QQBOT_BASE_DIR || '/opt/qq-dsh-bot').replace(/[\\\\/]+$/, '');
  return base + '/napcat/config/stickers';
}
function getStickerContainerRoot() {
  return nodePath.posix.normalize(String(process.env.QQBOT_STICKERS_CONTAINER || '/app/napcat/config/stickers')).replace(/\\/+$/, '') || '/app/napcat/config/stickers';
}
let stickerCache = { at: 0, root: '', map: {} };
const lastPickedSticker = new Map();

const STICKER_ALIAS = {
  '开心': ['高兴'], '快乐': ['高兴'], '得意': ['高兴'], '笑': ['高兴'], '好耶': ['高兴'], '点赞': ['高兴'],
  '愤怒': ['生气'], '气': ['生气'], '怒': ['生气'], '炸毛': ['生气'], '超气': ['生气'],
  '疑惑': ['疑问'], '问号': ['疑问'], '不懂': ['疑问'], '啥': ['疑问'], '啊': ['疑问'],
  '吃惊': ['震惊'], '吓': ['震惊'], '害怕': ['震惊'], '裂开': ['震惊'],
  '脸红': ['害羞'], '不好意思': ['害羞'], '甜': ['害羞'],
  '沉默': ['无语'], '汗': ['无语'], '冷场': ['无语'],
  '躺平': ['无奈'], '摆烂': ['无奈'], '寄': ['无奈'], '寄了': ['无奈'], '难过': ['无奈', '求饶'], '伤心': ['无奈', '求饶'],
  '嫌弃': ['嘲讽'], '阴阳': ['嘲讽'], '得意笑': ['嘲讽', '高兴'], '乐': ['嘲讽', '高兴'],
  '喜欢': ['比心', '花痴'], '爱': ['比心', '花痴'], '贴贴': ['比心', '猫爪'], '抱抱': ['比心', '害羞'],
  '饿': ['好饿'], '干饭': ['好饿'], '吃饭': ['好饿'], '奶茶': ['好饿'],
  '困': ['睡觉'], '晚安': ['睡觉'], '熬夜': ['睡觉'], '深度睡眠': ['睡觉'],
  '潜水': ['偷看'], '暗中观察': ['偷看'], '围观': ['偷看'], '在看': ['偷看'],
  '早安': ['打招呼'], '你好': ['打招呼'], '拜拜': ['打招呼'], '来啦': ['打招呼'],
  '要饭': ['打赏', '好饿'], '打钱': ['打赏'], 'token': ['打赏'], '投币': ['打赏'], 'v我50': ['打赏'],
  '跪了': ['求饶'], '哭': ['求饶'], '对不起': ['求饶'], '委屈': ['求饶'],
  '不要': ['拒绝'], '不行': ['拒绝'], '不可以': ['拒绝'],
  '卖萌': ['猫爪', '比心'], '撒娇': ['猫爪', '求饶'], '摇尾巴': ['猫爪'],
  '迷糊': ['晕'], '烧了': ['晕'], '头晕': ['晕'], '转圈': ['晕'],
  '工作': ['加班'], '卷': ['加班'], '改bug': ['加班'], '摸鱼': ['无奈', '抽象'],
  '思考': ['加载'], '等待': ['加载'], '排队': ['加载'], '卡住': ['加载'],
  '抽象': ['抽象', '嘲讽', '无语', '偷来的'],
};

function scanStickers() {
  const now = Date.now();
  const hostRoot = getStickerHostRoot();
  if (stickerCache.root === hostRoot && now - stickerCache.at < 60000) return stickerCache.map;
  const map = {};
  try {
    for (const entry of fs.readdirSync(hostRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = nodePath.join(hostRoot, entry.name);
      let files = [];
      try {
        files = fs.readdirSync(dir, { withFileTypes: true })
          .filter((de) => de.isFile() && /\\.(png|jpe?g|gif|webp)$/i.test(de.name))
          .map((de) => de.name);
      } catch { files = []; }
      if (files.length > 0) map[entry.name] = files;
    }
  } catch { /* 没有目录就空着 */ }
  stickerCache = { at: now, root: hostRoot, map };
  return map;
}

function pickSticker(emotion) {
  const map = scanStickers();
  const keys = Object.keys(map);
  if (keys.length === 0) return '';
  const query = String(emotion || '').trim();
  if (!query) return '';
  let dirName = '';
  let pool = [];
  if (Array.isArray(map[query]) && map[query].length > 0) {
    dirName = query; pool = map[query];
  } else {
    const aliases = STICKER_ALIAS[query] || STICKER_ALIAS[query.toLowerCase()] || [];
    for (const alias of aliases) {
      if (Array.isArray(map[alias]) && map[alias].length > 0) {
        dirName = alias; pool = map[alias]; break;
      }
    }
  }
  if (!dirName) {
    for (const k of keys) {
      if (k.includes(query) || query.includes(k)) { dirName = k; pool = map[k]; break; }
    }
  }
  // 查不到对应情绪宁可不发，绝不乱抽风马牛不相及的表情
  if (!dirName || pool.length === 0) return '';
  const prev = lastPickedSticker.get(dirName);
  const candidates = pool.length > 1 ? pool.filter((f) => f !== prev) : pool;
  const file = candidates[Math.floor(Math.random() * candidates.length)];
  lastPickedSticker.set(dirName, file);
  return getStickerContainerRoot() + '/' + dirName + '/' + file;
}

function resolveSafeStickerImage(rawPath) {
  const raw = String(rawPath || '').trim();
  if (!raw) return '';
  // 禁止协议头（防 SSRF / file:// / base64://）、反斜杠、控制字符、查询串、双斜杠前缀与编码穿越
  if (/[\\x00-\\x1f\\x7f:?#\\\\]/.test(raw) || /%2e|%2f|%5c|%00/i.test(raw)) {
    return '';
  }
  if (!raw.startsWith('/') || raw.startsWith('//')) return '';
  if (raw.split('/').some((seg) => seg === '..' || seg === '.')) return '';
  const containerRoot = getStickerContainerRoot();
  if (!containerRoot || containerRoot === '/' || !containerRoot.startsWith('/')) return '';
  const normalized = nodePath.posix.normalize(raw);
  if (!normalized.startsWith(containerRoot + '/')) return '';
  const rel = normalized.slice(containerRoot.length + 1);
  const parts = rel.split('/');
  if (parts.length === 0 || parts.some((seg) => !seg || seg === '.' || seg === '..')) return '';
  if (!/\\.(png|jpe?g|gif|webp)$/i.test(parts[parts.length - 1])) return '';
  try {
    const hostRootReal = fs.realpathSync(getStickerHostRoot());
    const candidateHost = nodePath.resolve(hostRootReal, ...parts);
    const candidateReal = fs.realpathSync(candidateHost);
    const relReal = nodePath.relative(hostRootReal, candidateReal);
    if (!relReal || relReal === '..' || relReal.startsWith('..' + nodePath.sep) || nodePath.isAbsolute(relReal)) {
      return '';
    }
    if (!fs.statSync(candidateReal).isFile()) return '';
  } catch {
    return '';
  }
  return containerRoot + '/' + parts.join('/');
}

function buildSegments(text) {
  const raw = String(text ?? '');
  const segs = [];
  // 线性时间无回溯匹配：兼容空标签 {memes:} 与嵌套方括号 [IMG:/etc/[passwd]]
  const re = /\\{memes?[:：]\\s*([^}]*)\\}|\\[IMG[:：]\\s*((?:\\[[^\\[\\]]*\\]|[^\\[\\]])*)\\]|\\[IMG[:：]\\s*([^\\]]*)\\]/gi;
  let last = 0;
  let m;
  while ((m = re.exec(raw)) !== null) {
    if (m.index > last) segs.push({ type: 'text', data: { text: raw.slice(last, m.index) } });
    if (m[1] !== undefined) {
      const emotion = String(m[1]).trim().split(/[|,，\\/]/)[0].trim();
      const file = pickSticker(emotion);
      if (file) segs.push({ type: 'image', data: { file } });
    } else if (m[2] !== undefined || m[3] !== undefined) {
      const imgRaw = m[2] !== undefined ? m[2] : m[3];
      const safeFile = resolveSafeStickerImage(imgRaw);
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
  return cleaned.length > 0 ? cleaned : [{ type: 'text', data: { text: raw } }];
}

` + anchor;
s = s.replace(anchor, helpers);

// 3) mface branch in normalizeMessage
const faceAnchor = "        case 'face': text += '[表情]'; break;";
if (!s.includes(faceAnchor)) { console.log('face anchor missing'); process.exit(1); }
s = s.replace(faceAnchor, "        case 'face': text += '[表情]'; break;\n        case 'mface': text += '[表情:' + String(data.summary ?? '') + ']'; break;   // STICKER_PATCH");

// 4) use buildSegments on send
const sendAnchor = ": [{ type: 'text', data: { text: String(command.text ?? '') } }];";
if (!s.includes(sendAnchor)) { console.log('send anchor missing'); process.exit(1); }
s = s.replace(sendAnchor, ": buildSegments(command.text);   // STICKER_PATCH");

fs.writeFileSync(p, s);
console.log('sticker patch applied');
