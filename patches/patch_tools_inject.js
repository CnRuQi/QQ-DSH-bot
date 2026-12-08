const fs = require('fs');
const p = process.argv[2];
let s = fs.readFileSync(p, 'utf8');

if (s.includes('TOOLS_INJECT_PATCH')) { console.log('already patched'); process.exit(0); }

let count = 0;
s = s.replace(/ctx\.effect\(\(\) => ctx\.tools\.register\((\w+)\)\);/g, (_m, name) => {
  count += 1;
  return `ctx.inject(['tools'], (tc) => { tc.effect(() => tc.tools.register(${name})); });   // TOOLS_INJECT_PATCH`;
});

if (count === 0) { console.log('no register call found'); process.exit(1); }

fs.writeFileSync(p, s);
console.log('patched ' + count + ' register call(s)');
