// A board the size of the live one (3,200 tickets, 600 open questions, 40 open runs) with a job writing a step between ticks, as a
// running job does: the median engine tick stays under 60 ms. A job's step write touches no ticket and no question, so the tick
// answers those reads from its view. Lower the budget by environment variable to see the test fail:
// OF_LIVE_TICK_BUDGET_MS=1 node --test tests/tick-live-board-budget.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';

const BUDGET_MS = Number(process.env.OF_LIVE_TICK_BUDGET_MS ?? 60); // measured on an Apple-silicon laptop under load: 39 to 45 ms; 157 ms when any write dropped the whole view
const ROUNDS = 15;
// A shared CI runner can be slowed for a whole window by its neighbours: 2 of 35 gate medians went over 60 ms (62.8, 65.7) while
// the rest sat at 19 to 44 ms. Up to 3 windows are measured and the fastest median counts; a real slow path (157 ms) fails all 3.
const WINDOWS = 3;

// 160 outcomes with 19 tickets under each: 3,200 tickets. 40 runs are open: 20 running, 20 waiting a day. 600 tickets have an open
// question. The engine and the job each hold their own connection to one database file, as on the live Mac.
function board(dir) {
  let t = 1_000_000;
  const path = join(dir, 'work.db');
  const db = open(path, { now: () => t, log: () => {} });
  const tickets = [], running = [];
  db.tx(() => {
    for (let g = 0; g < 160; g++) {
      db.upsertTicket({ id: `G-${g}`, source: 'test', title: `outcome ${g}`, job: 'review', intent: 'open', blockers: g % 3 ? [`G-${g - 1}`] : [] });
      for (let k = 0; k < 19; k++) {
        const id = `K-${g}-${k}`;
        db.upsertTicket({ id, source: 'test', title: `ticket ${g}.${k}`, job: 'build', parent: `G-${g}`, outcome: `G-${g}`, intent: 'open', rank: g * 100 + k });
        tickets.push(id);
      }
    }
    for (let i = 0; i < 40; i++) {
      const ticket = tickets[i * 71], id = `${ticket}#1`;
      db.startRun({ id, ticket, job: 'build', lane: 'm', ttl: 86_400_000, owner: 'me' });
      if (i % 2) { db.setStep(id, 'build/wait', 'waiting', { retryAt: t + 86_400_000, until: { kind: 'time', at: t + 86_400_000 } }); db.moveRun(id, ['running'], 'waiting'); } else running.push(id);
    }
    for (let i = 0; i < 600; i++) db.addEntry({ ticket: tickets[i * 5 + 1], kind: 'question', round: 1, key: `q:${i}`, body: { text: 'Which one?' } });
  });
  const job = open(path, { now: () => t, log: () => {} });
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 0 }], slots: 0, ttl: 86_400_000, log: () => {},
    runbooks: { build: { id: 'build', steps: [{ id: 'wait', kind: 'wait' }] }, review: { id: 'review', steps: [] } }, code: {} });
  return { db, job, ctl, running, advance: ms => { t += ms; } };
}

const median = xs => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

test(`one engine tick on 3,200 tickets, 600 open questions and 40 open runs, with a job writing a step between ticks, takes under ${BUDGET_MS} ms`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-live-tick-'));
  const { db, job, ctl, running, advance } = board(dir);
  try {
    assert.equal(db.raw.prepare('SELECT count(*) n FROM tickets').get().n, 3200);
    assert.equal(db.openQuestionIds().length, 600);
    assert.equal(db.raw.prepare(`SELECT count(*) n FROM runs WHERE state IN ('running','waiting')`).get().n, 40);
    await ctl.tick(); // the first tick writes its stages and sweep marks; the ones after it are the steady state
    const medians = [];
    for (let w = 0; w < WINDOWS && !(medians.length && Math.min(...medians) < BUDGET_MS); w++) {
      const times = [];
      for (let i = 0; i < ROUNDS; i++) {
        advance(1000);
        job.setStep(running[i % running.length], 'build/work', 'running', { act: `step ${w}.${i}` }); // the job's own process writes its step
        const s = performance.now();
        await ctl.tick();
        times.push(performance.now() - s);
      }
      medians.push(median(times));
    }
    const ms = Math.min(...medians);
    console.log(`live-size tick median ${ms.toFixed(2)} ms over ${ROUNDS} ticks (windows ${medians.map(m => m.toFixed(2)).join(', ')}; budget ${BUDGET_MS} ms)`);
    assert.ok(ms < BUDGET_MS, `a tick took ${ms.toFixed(2)} ms, over the budget of ${BUDGET_MS} ms`);
  } finally { await ctl.shutdown({ grace: 10 }); job.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});
