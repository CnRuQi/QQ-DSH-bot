const fs = require('fs');
const p = process.argv[2];
let s = fs.readFileSync(p, 'utf8');

if (s.includes('FACE_NAME_TABLE')) { console.log('already patched'); process.exit(0); }

const declAnchor = '/** 把 OneBot 的 message（CQ 字符串 或 消息段数组）归一成 { text, images } */';
if (!s.includes(declAnchor)) { console.log('decl anchor missing'); process.exit(1); }

const table = `// FACE_NAME_TABLE: QQ 内置表情 id → 中文名（基础表）
const QQ_FACE_NAMES = {
  0: '惊讶', 1: '撇嘴', 2: '色', 3: '发呆', 4: '得意', 5: '流泪', 6: '害羞', 7: '闭嘴', 8: '睡', 9: '大哭',
};

` + declAnchor;
s = s.replace(declAnchor, table);

const reFace = /        case 'face': \{   \/\/ FACE_DETAIL_PATCH[\s\S]*?\n        \}/;
if (!reFace.test(s)) { console.log('face block missing'); process.exit(1); }

const newFace = `        case 'face': {   // FACE_DETAIL_PATCH FACE_NAME_TABLE
          const fid = String(data.id ?? '');
          const raw = data.raw && typeof data.raw === 'object' ? data.raw : {};
          const given = String(raw.faceText ?? raw.text ?? raw.name ?? '').replace(/^\\//, '');
          const named = given || QQ_FACE_NAMES[Number(fid)] || '';
          text += '[表情' + (named ? ':' + named : fid ? ':id' + fid : '') + ']';
          break;
        }`;
s = s.replace(reFace, newFace);

fs.writeFileSync(p, s);
console.log('face name table applied');
