import { mkdtempSync } from 'node:fs'; import { join } from 'node:path'; import { tmpdir } from 'node:os';
import { board } from '../tests/fixtures/load-board.mjs';
import { replayInChild, MAX_RSS } from '../src/trial-reader.mjs';
const dir = mkdtempSync(join(tmpdir(), 'm-')), file = join(dir, 'work.db');
const { db } = board(file); db.close();
for (const n of [Number(process.argv[2])]) { const t=Date.now(); const { out, state } = await replayInChild({ dbFile: file, lanes: [{ id: 'main', catchAll: true, slots: 1 }], replay: n, maxRss: 1e11 });
console.log(n, 'peak MB', Math.round(state.peak/1048576), 'checks', out.checks, 'mm', out.mismatches, 'ms', Date.now()-t); }
