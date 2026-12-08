const fs = require('fs');
const p = process.argv[2];
let s = fs.readFileSync(p, 'utf8');

if (s.includes('STDIN_EPIPE_PATCH')) { console.log('already patched'); process.exit(0); }

// 1) Guard writeToAdapter against destroyed/ended stdin stream
const writeRe = /([ \t]*)try \{ sink\.write\(JSON\.stringify\(frame\) \+ '\\n'\); return true; \}/;
if (!writeRe.test(s)) { console.log('writeToAdapter anchor missing'); process.exit(1); }
s = s.replace(
  writeRe,
  `$1if (sink.destroyed === true || sink.writableEnded === true || sink.writable === false) return false;   // STDIN_EPIPE_PATCH
$1try { sink.write(JSON.stringify(frame) + '\\n'); return true; }`
);

// 2) Attach async 'error' listener on proc.stdin inside spawnAdapter so EPIPE never crashes dsh on shutdown
const spawnRe = /([ \t]*)handle = proc;/;
if (!spawnRe.test(s)) { console.log('spawnAdapter anchor missing'); process.exit(1); }
s = s.replace(
  spawnRe,
  `$1handle = proc;
$1if (proc && proc.stdin && typeof proc.stdin.on === 'function') {   // STDIN_EPIPE_PATCH
$1  proc.stdin.on('error', () => {});
$1}`
);

fs.writeFileSync(p, s);
console.log('stdin epipe-safe patch applied');
