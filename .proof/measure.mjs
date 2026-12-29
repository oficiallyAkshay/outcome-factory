import { board } from '../tests/fixtures/load-board.mjs';
import { replayInChild } from '../src/trial-reader.mjs';
import { mkdtempSync } from 'node:fs';
const dir = mkdtempSync('/tmp/meas-'); const f = dir + '/w.db';
const t0 = Date.now(); const { db } = board(f); db.close(); console.log('built', Date.now() - t0);
const r = await replayInChild({ dbFile: f, lanes: [{ id: 'main', catchAll: true, slots: 1 }], replay: Number(process.argv[2] || 120), maxRss: 8 * 1024 ** 3 });
console.log(JSON.stringify({ peakMB: Math.round(r.state.peak / 1e6), checks: r.out.checks, mism: r.out.mismatches, pass: r.out.passMs, log: r.out.log.slice(0, 3) }));
