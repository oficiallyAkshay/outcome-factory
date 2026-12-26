// A board the size of the live one (3,200 tickets, 600 open questions, 40 open runs) with a job writing a step between ticks, as a
// running job does: the engine tick stays under a budget of counted work. A job's step write touches no ticket and no question, so the
// tick answers those reads from its view. The bar is the work, never the machine's speed: statements and rows that reach SQLite are
// counted, so a loaded runner cannot fail it. Lower the budget by environment variable to see the test fail:
// OF_LIVE_TICK_MAX_ROWS=1 node --test tests/tick-live-board-budget.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';

// Counted 2026-12-24, the same in every run: 3,581 statements and 3,589 rows in the busiest tick of 15, since the pass reads the kept
// rows with no copy (api.shared). A write that drops the view (a ticket upsert between ticks) reads 11,018 rows, so the row bar sits
// between the two.
const MAX_ROWS = Number(process.env.OF_LIVE_TICK_MAX_ROWS ?? 4500);
const MAX_STATEMENTS = Number(process.env.OF_LIVE_TICK_MAX_STATEMENTS ?? 4500);
const ROUNDS = 15;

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

// The work a tick does, counted where it reaches SQLite: each statement run and each row it returns (reads the view answers from
// memory never get there). The count does not depend on how fast or how loaded the machine is.
const proto = Object.getPrototypeOf(new DatabaseSync(':memory:').prepare('SELECT 1'));
const work = { statements: 0, rows: 0 };
for (const how of ['all', 'get', 'run']) {
  const orig = proto[how];
  proto[how] = function (...a) {
    const r = orig.apply(this, a);
    work.statements++; work.rows += how === 'all' ? r.length : how === 'get' && r ? 1 : 0;
    return r;
  };
}

test('one engine tick on 3,200 tickets, 600 open questions and 40 open runs, with a job writing a step between ticks, stays under a count of statements and rows read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-live-tick-'));
  const { db, job, ctl, running, advance } = board(dir);
  try {
    assert.equal(db.raw.prepare('SELECT count(*) n FROM tickets').get().n, 3200);
    assert.equal(db.openQuestionIds().length, 600);
    assert.equal(db.raw.prepare(`SELECT count(*) n FROM runs WHERE state IN ('running','waiting')`).get().n, 40);
    await ctl.tick(); // the first tick writes its stages and sweep marks; the ones after it are the steady state
    const ticks = [];
    for (let i = 0; i < ROUNDS; i++) {
      advance(1000);
      job.setStep(running[i % running.length], 'build/work', 'running', { act: `step ${i}` }); // the job's own process writes its step
      work.statements = 0; work.rows = 0;
      await ctl.tick();
      ticks.push({ ...work });
    }
    const most = k => Math.max(...ticks.map(t => t[k]));
    console.log(`live-size tick: at most ${most('statements')} statements and ${most('rows')} rows reached SQLite in one of ${ROUNDS} ticks (bars ${MAX_STATEMENTS}, ${MAX_ROWS})`);
    assert.ok(most('rows') <= MAX_ROWS, `a tick read ${most('rows')} rows, over ${MAX_ROWS}`);
    assert.ok(most('statements') <= MAX_STATEMENTS, `a tick ran ${most('statements')} statements, over ${MAX_STATEMENTS}`);
  } finally { await ctl.shutdown({ grace: 10 }); job.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});
