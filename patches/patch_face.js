const fs = require('fs');
const p = process.argv[2];
let s = fs.readFileSync(p, 'utf8');

if (s.includes('FACE_DETAIL_PATCH')) { console.log('already patched'); process.exit(0); }

const oldCase = "        case 'face': text += '[表情]'; break;";
if (!s.includes(oldCase)) { console.log('face case anchor missing'); process.exit(1); }

const newCase = `        case 'face': {   // FACE_DETAIL_PATCH
          const fid = String(data.id ?? '');
          const raw = data.raw && typeof data.raw === 'object' ? data.raw : {};
          const fname = String(raw.faceText ?? raw.text ?? raw.name ?? '').replace(/^\\//, '');
          text += '[表情' + (fname ? ':' + fname : fid ? ':id' + fid : '') + ']';
          break;
        }`;

s = s.replace(oldCase, newCase);
fs.writeFileSync(p, s);
console.log('face detail patch applied');
