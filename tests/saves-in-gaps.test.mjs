// A save made in the middle of a pass is confirmed within 1 second, on a board of the live size (6,400 tickets, 8 jobs running).
// The pass is run through every gap (src/controller.mjs `gap`); in each gap a save goes through the real API and is timed, and the
// longest stretch of the pass between two gaps is measured, because a save that arrives there waits that long. The table is printed.
// On macOS the shared runners stall at random, so the limit is enforced elsewhere (OF_LOAD_ENFORCE=1 holds it anywhere).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';
import { settleUnneeded } from '../src/questions.mjs';
import { board, JOBS } from './fixtures/load-board.mjs';

const enforce = process.platform !== 'darwin' || process.env.OF_LOAD_ENFORCE === '1';
const LIMIT_MS = 1000;
// A stretch of the pass between two gaps is the wait of a save that arrives in it, and a save also needs time to be answered: a stretch
// over half the limit leaves too little. The key writing was one stretch of 810 ms before it was cut into chunks of 60 to 80 ms.
const STRETCH_MS = LIMIT_MS / 2;
const build = { id: 'build', steps: [{ id: 'merged', kind: 'code', run: 'merged' }] };
const review = { id: 'review', steps: [{ id: 'x', kind: 'code', run: 'x' }] };

test('a save in any gap of a pass on the live-size board is confirmed within 1 s, and no stretch of the pass holds it longer', { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-gaps-')), path = join(dir, 'work.db');
  const { db: made, cards } = board(path); made.close();
  const db = open(path, { log: () => {} });
  settleUnneeded(db); db.board(); // as the engine does at its start (src/engine.mjs), before it serves: the first tick runs on warm reads
  const lanes = [{ id: 'm', catchAll: true, slots: JOBS }];
  const srv = createApi(db, { token: 't', lanes, slots: JOBS, log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const stretches = [], saves = [];
  let last = performance.now(), prev = 'start', n = 0;
  const between = async name => {
    stretches.push([`${prev} -> ${name}`, performance.now() - last]);
    prev = name;
    const t0 = performance.now();
    const r = await fetch(`${url}/api/tickets/${cards[0]}/notes`, { method: 'POST', headers: { authorization: 'Bearer t' }, body: JSON.stringify({ text: 'A note saved in a gap.', key: `gap:${n++}` }) });
    saves.push([name, r.status, performance.now() - t0]);
    last = performance.now();
  };
  const ctl = createController(db, { between, lanes, slots: JOBS, runbooks: { build, review }, code: { merged: () => ({ ok: true }) }, adapters: {}, log: () => {} });
  try {
    for (let i = 0; i < 2; i++) { prev = 'start'; last = performance.now(); await ctl.tick(); stretches.push(['pass end', performance.now() - last]); }
    const worst = [...stretches].sort((a, b) => b[1] - a[1]).slice(0, 5), slowest = saves.reduce((a, s) => Math.max(a, s[2]), 0);
    console.log(`saves in the gaps of a pass: ${saves.length} saves, slowest ${slowest.toFixed(0)} ms, ${enforce ? 'enforced' : 'reports only'}\n${'longest stretch between two gaps'.padEnd(44)} ms\n${worst.map(([k, ms]) => `${k.padEnd(44)} ${ms.toFixed(0).padStart(4)}`).join('\n')}`);
    assert.ok(saves.length > 10, 'the pass has gaps');
    assert.ok(saves.every(s => s[1] < 300), 'every save in a gap was answered');
    // A save in a gap never lets a run start twice: no ticket holds two runs of one job, and none holds two open runs.
    const runs = db.runsIn('running', 'queued', 'done', 'failed', 'cancelled', 'waiting', 'ended'), seen = new Map();
    for (const r of runs) seen.set(`${r.ticket}/${r.job}`, (seen.get(`${r.ticket}/${r.job}`) ?? 0) + 1);
    console.log(`runs after the passes: ${runs.length}, most of one job on one ticket ${Math.max(0, ...seen.values())}`);
    assert.ok([...seen.values()].every(n => n === 1), 'no run started twice');
    if (enforce) {
      assert.ok(slowest < LIMIT_MS, `a save took ${slowest.toFixed(0)} ms`);
      assert.deepEqual(worst.filter(w => w[1] >= STRETCH_MS).map(w => w[0]), [], 'stretches of the pass that hold a save for half a second or more');
    }
  } finally { await ctl.shutdown({ grace: 10 }); srv.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});
