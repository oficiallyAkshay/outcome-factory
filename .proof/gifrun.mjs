import fs from 'node:fs'; import {rewrite} from './gif.mjs';
for (const f of process.argv.slice(2)) {
  for (const n of [0, 3000, 2000, 1000, 700, 500, 300, 200]) {
    const out = rewrite(f, n);
    if (!out.includes(Buffer.from([0x21,0xfe]))) { fs.writeFileSync(f, out); console.log(f, 'ok reset', n, out.length); break; }
  }
}
