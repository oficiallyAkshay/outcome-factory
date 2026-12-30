import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path'; import { tmpdir } from 'node:os';
import { replayReader } from '../src/trial-reader.mjs';
const dir = mkdtempSync(join(tmpdir(),'rp-')); const f = join(dir,'board.db'); writeFileSync(f,'');
const n = Number(process.argv[2]||300);
const r = await replayReader({ dbFile: f, replay: n, lowPriority:false, timePass:false, wait:5000 });
console.log(JSON.stringify(r.out.log), r.out.checks, r.out.mismatches);
process.exit(0);
