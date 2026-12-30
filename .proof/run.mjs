import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path'; import { tmpdir } from 'node:os';
import { replayReader } from '../src/trial-reader.mjs';
const dir = mkdtempSync(join(tmpdir(), 'pr-')); const f = join(dir,'board.db'); writeFileSync(f,'');
const { out } = await replayReader({ dbFile: f, replay: Number(process.argv[2]||120), lowPriority:false, timePass:false, wait:3000 });
console.log(out.checks, out.mismatches, JSON.stringify(out.log.slice(0,12)));
process.exit(0);
