// A board of 600 tickets and 40 open runs: one engine tick and one GET /api/tickets each stay under a budget in milliseconds.
// Each budget is about three times the time measured on a laptop, so a slow CI runner passes and a return of per-ticket work
// fails: a tick that copied every open question for each ticket took 112 ms here. Lower a budget below the measured time by
// environment variable to see the test fail: OF_TICK_BUDGET_MS=5 node --test tests/tick-and-api-budget.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';

// Budgets, with the median measured on an Apple-silicon laptop (Node 22) next to each.
const TICK_BUDGET_MS = Number(process.env.OF_TICK_BUDGET_MS ?? 60); // measured: 16 to 23 ms
const API_BUDGET_MS = Number(process.env.OF_API_BUDGET_MS ?? 10); // measured: 1.2 to 1.3 ms
const ROUNDS = 15;

// 30 outcomes with 19 tickets under each: 600 tickets. 40 runs are open: 20 running, 20 waiting a day. 120 tickets have an open
// question, about the share of the live board.
function board() {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  const tickets = [];
  for (let g = 0; g < 30; g++) {
    db.upsertTicket({ id: `G-${g}`, source: 'test', title: `outcome ${g}`, job: 'review', intent: 'open', blockers: g % 3 ? [`G-${g - 1}`] : [] });
    for (let k = 0; k < 19; k++) {
      const id = `K-${g}-${k}`;
      db.upsertTicket({ id, source: 'test', title: `ticket ${g}.${k}`, job: 'build', parent: `G-${g}`, outcome: `G-${g}`, intent: 'open', rank: g * 100 + k });
      tickets.push(id);
    }
  }
  for (let i = 0; i < 40; i++) {
    const ticket = tickets[i * 13], id = `${ticket}#1`;
    db.startRun({ id, ticket, job: 'build', lane: 'm', ttl: 86_400_000, owner: 'me' });
    if (i % 2) { db.setStep(id, 'build/wait', 'waiting', { retryAt: t + 86_400_000, until: { kind: 'time', at: t + 86_400_000 } }); db.moveRun(id, ['running'], 'waiting'); }
  }
  for (let i = 0; i < 120; i++) db.addEntry({ ticket: tickets[i * 4 + 1], kind: 'question', round: 1, key: `q:${i}`, body: { text: 'Which one?' } });
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 0 }], slots: 0, ttl: 86_400_000, log: () => {},
    runbooks: { build: { id: 'build', steps: [{ id: 'wait', kind: 'wait' }] }, review: { id: 'review', steps: [] } }, code: {} });
  return { db, ctl, advance: ms => { t += ms; } };
}

const median = xs => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

test('the board under test holds 600 tickets and 40 open runs', async () => {
  const { db, ctl } = board();
  try {
    assert.equal(db.raw.prepare('SELECT count(*) n FROM tickets').get().n, 600);
    assert.equal(db.raw.prepare(`SELECT count(*) n FROM runs WHERE state IN ('running','waiting')`).get().n, 40);
  } finally { await ctl.shutdown({ grace: 10 }); }
});

test(`one engine tick on 600 tickets and 40 open runs takes under ${TICK_BUDGET_MS} ms`, async () => {
  const { ctl, advance } = board();
  try {
    await ctl.tick(); // the first tick writes its stages and sweep marks; the ones after it are the steady state
    const times = [];
    for (let i = 0; i < ROUNDS; i++) {
      advance(1000);
      const s = performance.now();
      await ctl.tick();
      times.push(performance.now() - s);
    }
    const ms = median(times);
    console.log(`tick median ${ms.toFixed(2)} ms over ${ROUNDS} ticks (budget ${TICK_BUDGET_MS} ms)`);
    assert.ok(ms < TICK_BUDGET_MS, `a tick took ${ms.toFixed(2)} ms, over the budget of ${TICK_BUDGET_MS} ms`);
  } finally { await ctl.shutdown({ grace: 10 }); }
});

test(`one GET /api/tickets on 600 tickets and 40 open runs takes under ${API_BUDGET_MS} ms`, async () => {
  const { db, ctl } = board();
  const srv = createApi(db).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const url = `http://127.0.0.1:${srv.address().port}/api/tickets`;
  try {
    const first = await fetch(url); // the first call reads the board; the ones after it are the app's polling
    assert.equal(first.headers.get('x-total-count'), '600');
    await first.json();
    // A busy runner stalls one window of calls, never all of them: take the fastest of three windows' medians.
    const windows = [];
    for (let w = 0; w < 3; w++) {
      const times = [];
      for (let i = 0; i < ROUNDS; i++) {
        const s = performance.now();
        const r = await fetch(url);
        await r.json();
        times.push(performance.now() - s);
      }
      windows.push(median(times));
    }
    const ms = Math.min(...windows);
    console.log(`GET /api/tickets fastest window median ${ms.toFixed(2)} ms over 3 windows of ${ROUNDS} calls (budget ${API_BUDGET_MS} ms)`);
    assert.ok(ms < API_BUDGET_MS, `GET /api/tickets took ${ms.toFixed(2)} ms, over the budget of ${API_BUDGET_MS} ms`);
  } finally {
    srv.closeAllConnections?.(); await new Promise(r => srv.close(r));
    await ctl.shutdown({ grace: 10 });
  }
});
