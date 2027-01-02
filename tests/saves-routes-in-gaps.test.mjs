// Every save route is confirmed within 1 second when it arrives in a gap of a pass, on a board of the live size (6,400 tickets, 8 jobs):
// the answer, layout, place, lane and page press saves. Each gap takes the next route in turn and the time of each is printed in a table.
// On macOS the shared runners stall at random, so the limit is enforced elsewhere (OF_LOAD_ENFORCE=1 holds it anywhere).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';
import { settleUnneeded } from '../src/questions.mjs';
import { board, JOBS } from './fixtures/load-board.mjs';

const enforce = process.platform !== 'darwin' || process.env.OF_LOAD_ENFORCE === '1';
const LIMIT_MS = 1000;
const build = { id: 'build', steps: [{ id: 'merged', kind: 'code', run: 'merged' }] };
const review = { id: 'review', steps: [{ id: 'x', kind: 'code', run: 'x' }] };

test('each save route is confirmed within 1 s in the gaps of a pass on the live-size board, and no run starts twice', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-routes-')), path = join(dir, 'work.db'), configFile = join(dir, 'of.config.json');
  const { db: made, cards } = board(path); made.close();
  const db = open(path, { log: () => {} });
  settleUnneeded(db); db.board();
  const lanes = [{ id: 'm', catchAll: true, slots: JOBS }];
  writeFileSync(configFile, JSON.stringify({ lanes, slots: JOBS }));
  // One open question to answer in each gap: a fresh round of the first card each time.
  const srv = createApi(db, { token: 't', lanes, slots: JOBS, configFile, log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  let n = 0;
  const call = (method, p, b) => fetch(`${url}/api${p}`, { method, headers: { authorization: 'Bearer t' }, body: JSON.stringify(b) });
  const routes = [
    ['answer', () => { const round = 100 + n; db.addEntry({ ticket: cards[1], kind: 'question', round, key: `gq:${n}`, body: { text: 'Which?', choices: [{ label: 'a', description: 'First.' }, { label: 'b', description: 'Second.' }] } }); return call('POST', `/tickets/${cards[1]}/answer`, { round, choice: 'a' }); }],
    ['layout', () => call('PUT', '/streams/m/layout/notes/n1', { w: 200 + n, h: 80, text: 'a note' })],
    ['place', () => call('PUT', '/outcomes/G-5/place', { order: n % 50 })],
    ['lane order', () => call('PUT', '/lanes/order', { ids: ['m'] })],
    ['lane', () => call('POST', '/lanes/m', { mode: n % 2 ? 'live' : 'off' })],
    ['chat press', () => call('POST', '/chat-presses', { ticket: cards[0], place: 'needs' })],
    ['page press', () => call('POST', `/tickets/${cards[0]}/page/press`, { round: 1 })],
  ];
  const saves = [];
  const between = async name => {
    const [what, send] = routes[n % routes.length], t0 = performance.now();
    const r = await send();
    saves.push([what, r.status, performance.now() - t0, name]);
    n++;
  };
  const ctl = createController(db, { between, lanes, slots: JOBS, runbooks: { build, review }, code: { merged: () => ({ ok: true }) }, adapters: {}, log: () => {} });
  try {
    for (let i = 0; i < 2; i++) await ctl.tick();
    const rows = routes.map(([what]) => { const s = saves.filter(x => x[0] === what); return [what, s.length, Math.max(...s.map(x => x[2])), [...new Set(s.map(x => x[1]))].join(',')]; });
    console.log(`${'route'.padEnd(12)} saves  slowest ms  statuses\n${rows.map(([w, c, ms, st]) => `${w.padEnd(12)} ${String(c).padStart(5)}  ${ms.toFixed(0).padStart(10)}  ${st}`).join('\n')}`);
    assert.ok(rows.every(r => r[1] >= 2), 'every route was saved in at least two gaps');
    assert.ok(saves.every(s => s[1] < 500 || (s[0] === 'page press' && s[1] === 200)), `a save was refused: ${JSON.stringify(saves.filter(s => s[1] >= 500).slice(0, 3))}`);
    const runs = db.runsIn('running', 'queued', 'done', 'failed', 'cancelled', 'waiting', 'ended'), seen = new Map();
    for (const r of runs) seen.set(`${r.ticket}/${r.job}`, (seen.get(`${r.ticket}/${r.job}`) ?? 0) + 1);
    assert.ok([...seen.values()].every(c => c === 1), 'no run started twice');
    if (enforce) for (const [w, , ms] of rows) assert.ok(ms < LIMIT_MS, `${w} took ${ms.toFixed(0)} ms`);
  } finally { await ctl.shutdown({ grace: 10 }); srv.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});
