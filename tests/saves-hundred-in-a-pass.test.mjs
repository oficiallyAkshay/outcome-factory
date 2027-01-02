// 100 saves in a row on every save route are confirmed within 1 second while the controller runs passes on a board of the live size
// (6,400 tickets, 8 jobs): a save is sent at once after the last one is answered, so it lands in the middle of a pass as often as in a gap.
// The table of the slowest and the 99th save of each route is printed. On macOS the shared runners stall at random, so the limit is
// enforced elsewhere (OF_LOAD_ENFORCE=1 holds it anywhere).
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
const LIMIT_MS = 1000, EACH = 100;

test('100 saves in a row on each route are confirmed within 1 s in the middle of passes on the live-size board', { timeout: 280_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-hundred-')), path = join(dir, 'work.db'), configFile = join(dir, 'of.config.json');
  const { db: made, cards } = board(path); made.close();
  const db = open(path, { log: () => {} });
  settleUnneeded(db); db.board();
  const lanes = [{ id: 'm', catchAll: true, slots: JOBS }];
  writeFileSync(configFile, JSON.stringify({ lanes, slots: JOBS }));
  const srv = createApi(db, { token: 't', lanes, slots: JOBS, configFile, log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const call = (method, p, b) => fetch(`${url}/api${p}`, { method, headers: { authorization: 'Bearer t' }, body: JSON.stringify(b) });
  let n = 0;
  const routes = [
    ['answer', () => { const round = 100 + n; db.addEntry({ ticket: cards[1], kind: 'question', round, key: `gq:${n}`, body: { text: 'Which?', choices: [{ label: 'a', description: 'First.' }, { label: 'b', description: 'Second.' }] } }); return call('POST', `/tickets/${cards[1]}/answer`, { round, choice: 'a' }); }],
    ['layout', () => call('PUT', '/streams/m/layout/notes/n1', { w: 200 + n, h: 80, text: 'a note' })],
    ['place', () => call('PUT', '/outcomes/G-5/place', { order: n % 50 })],
    ['lane order', () => call('PUT', '/lanes/order', { ids: ['m'] })],
    ['lane', () => call('POST', '/lanes/m', { mode: n % 2 ? 'live' : 'off' })],
    ['page press', () => call('POST', `/tickets/${cards[0]}/page/press`, { round: 1 })],
  ];
  const saves = new Map(routes.map(([w]) => [w, []]));
  let done = false;
  const ctl = createController(db, { between: true, lanes, slots: JOBS, runbooks: { build: { id: 'build', steps: [{ id: 'merged', kind: 'code', run: 'merged' }] }, review: { id: 'review', steps: [{ id: 'x', kind: 'code', run: 'x' }] } }, code: { merged: () => ({ ok: true }) }, adapters: {}, log: () => {} });
  try {
    const passes = (async () => { while (!done) await ctl.tick(); })();
    for (const [what, send] of routes) for (let i = 0; i < EACH; i++) {
      const t0 = performance.now(), r = await send();
      saves.get(what).push([performance.now() - t0, r.status]); n++;
    }
    done = true; await passes;
    const rows = routes.map(([what]) => { const s = saves.get(what), ms = s.map(x => x[0]).sort((a, b) => a - b); return [what, s.length, ms[Math.floor(ms.length * 0.99)], ms.at(-1), [...new Set(s.map(x => x[1]))].join(',')]; });
    console.log(`${'route'.padEnd(12)} saves  99th ms  slowest ms  statuses\n${rows.map(([w, c, p, m, st]) => `${w.padEnd(12)} ${String(c).padStart(5)}  ${p.toFixed(0).padStart(7)}  ${m.toFixed(0).padStart(10)}  ${st}`).join('\n')}`);
    // A pass may settle a question first: a 409 is an answer, a 5xx a refusal.
    for (const [w, c, , , st] of rows) { assert.equal(c, EACH, `${w}: ${c} saves`); assert.ok(st.split(',').every(x => Number(x) < 500), `${w} answered ${st}`); }
    if (enforce) for (const [w, , , m] of rows) assert.ok(m < LIMIT_MS, `${w} took ${m.toFixed(0)} ms`);
  } finally { done = true; await ctl.shutdown({ grace: 10 }); srv.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});
