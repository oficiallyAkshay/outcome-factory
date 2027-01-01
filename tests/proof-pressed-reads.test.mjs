// A pressed proof is read before every scheduled read, also while the engine is busy: code reads a due proof at once and stores it as the
// scheduled read, at most 4 pressed reads run at once, and a pressed agent read goes ahead of scheduled ones and says what it waits for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { PROOF_JOB, PROOF_RUNBOOK } from '../src/proof-read.mjs';
import { scheduleProofs, dueProofs } from '../src/proof-schedule.mjs';
import { openPress, markQueued, runPress, pressesOf, MAX_PRESS_READS, pressCounts } from '../src/check-presses.mjs';
import { askCheck } from '../src/proof-schedule.mjs';
import { filed } from './fixtures/filed.mjs';
import { typedProof } from './fixtures/proof.mjs';

const MIN = 60_000, HOUR = 60 * MIN, T0 = Date.UTC(2026, 11, 28, 8);
const trigger = { type: 'clock', every: 5, unit: 'minutes' }, target = { comparison: '>=', number: 3, unit: 'count' };
const CMD = typedProof({ target, trigger, source: { type: 'command', command: 'printf 42', read: 'the count', select: 'number' }, readOn: 'engine Mac' });
const JUDGED = typedProof({ target, trigger, source: { type: 'judged-text', text: 'the desk reads page', question: 'How many reads?' } });
const REVIEW = { id: 'review', steps: [{ id: 'wait', kind: 'wait', until: 'never' }] };
const BUILD = { id: 'build', steps: [{ id: 's', kind: 'code', run: 'hold' }] };

function world(goals, { slots = 4 } = {}) {
  const clock = { now: T0 }, db = open(':memory:', { now: () => clock.now });
  for (const [id, proof] of Object.entries(goals)) { db.upsertTicket({ id, source: 's', job: 'review', intent: 'open', title: `Goal ${id}`, body: '## Done when\n- Line one' }); db.setTypedProof(id, 1, proof); filed(db, id); }
  const adapters = { tracker: local({ db }) }, calls = [];
  adapters.agent = { run: async a => { calls.push(a.ticket ?? a.outputs.due.outcome); return { status: 'done', result: 'read', proof: { sessionId: 's', turns: 1 }, checkIns: a.outputs.due.proofs.map(p => ({ line: p.line, value: 1, made: new Date(clock.now).toISOString(), method: 'GET /r' })) }; } };
  const { code, waits } = builtins(adapters), hold = new Promise(() => {});
  const ctl = createController(db, { lanes: [{ id: 'main', catchAll: true, slots }], slots, minFreeGb: 1, disk: () => 1e12, remoteMeter: () => null,
    runbooks: { [PROOF_JOB]: structuredClone(PROOF_RUNBOOK), review: REVIEW, build: BUILD }, code: { ...code, hold: () => hold }, waits: { ...waits, never: async () => false }, adapters });
  const fill = n => { for (let i = 0; i < n; i++) { db.upsertTicket({ id: `b${i}`, source: 's', job: 'build', intent: 'open', title: `b${i}` }); assert.ok(db.startRun({ id: `b${i}#1`, ticket: `b${i}`, job: 'build', lane: 'main', ttl: 3600_000, runbook: BUILD })); } };
  return { db, clock, ctl, calls, fill, adapters, checks: id => db.runsOf(id).filter(r => r.job === PROOF_JOB) };
}
const until = async (f, ms = 10_000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise(r => setTimeout(r, 10)); } };

test('a pressed code read of a proof already due starts at once while the engine reads nothing, and is read once and counted', async t => {
  const w = world({ G: CMD });
  await w.ctl.tick();
  w.clock.now = T0 + HOUR;
  scheduleProofs(w.db);
  assert.deepEqual(dueProofs(w.db).map(d => d.lines), [[1]], 'the scheduled check holds the line and no tick reads it');
  const srv = createApi(w.db, { paused: () => false, rules: {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  t.after(() => srv.close());
  const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/G/lines/1/check`, { method: 'POST' });
  assert.equal(r.status, 202);
  assert.equal((await r.json()).read, 'code');
  await until(() => pressesOf(w.db).every(p => p.end));
  assert.deepEqual(pressesOf(w.db)[0].end.kind, 'value');
  assert.deepEqual(w.db.checkIns('G', 1).map(c => [c.value, c.manual]), [[42, undefined]], 'stored as the scheduled read');
  assert.deepEqual(dueProofs(w.db).map(d => d.lines), [[]], 'the scheduled check does not hold it again: only what the line waits on is left for a run');
  await w.ctl.tick(); await w.ctl.settle();
  assert.equal(w.db.checkIns('G', 1).length, 1, 'read once');
  assert.equal(w.checks('G').length, 1, 'the one run asks only what the line waits on');
});

test('at most 4 pressed reads run at once; a fifth says it waits for a free place and starts when one ends', async () => {
  const w = world({ G: CMD });
  const l = w.db.lines('G')[0], gates = [], started = [];
  const ids = [];
  for (let i = 0; i < 5; i++) {
    const { press } = openPress(w.db, `G${i}`, l, {});
    ids.push(press.id);
    const gate = new Promise(ok => gates.push(ok));
    runPress(w.db, press.id, async () => { started.push(i); await gate; return { value: 1 }; });
  }
  await until(() => started.length === MAX_PRESS_READS);
  await new Promise(r => setTimeout(r, 50));
  assert.deepEqual(started, [0, 1, 2, 3], 'the fifth has not started');
  assert.equal(pressesOf(w.db).find(p => p.id === ids[4]).waits, 'a free place');
  gates[0]();
  await until(() => started.length === 5);
  const fifth = pressesOf(w.db).find(p => p.id === ids[4]);
  assert.equal(fifth.waits, undefined, 'it no longer waits');
  gates.forEach(g => g());
  await until(() => pressesOf(w.db).every(p => p.end));
  assert.equal(pressCounts(pressesOf(w.db)).ended, 5);
});

test('a pressed agent read starts before older scheduled ones, and its record names the account it waits for', async () => {
  const w = world({ A: JUDGED, B: JUDGED }, { slots: 2 });
  await w.ctl.tick(); await w.ctl.settle();
  w.fill(2);
  w.clock.now = T0 + HOUR;
  scheduleProofs(w.db);
  assert.deepEqual(dueProofs(w.db).map(d => d.outcome).sort(), ['A', 'B']);
  const { press } = openPress(w.db, 'B', w.db.lines('B')[0], {});
  markQueued(w.db, press.id);
  askCheck(w.db, 'B', 1);
  await w.ctl.tick(); await w.ctl.settle();
  assert.equal(w.checks('A').length + w.checks('B').length, 0, 'every slot is in use');
  const waiting = pressesOf(w.db)[0];
  assert.equal(waiting.waits, 'an account');
  assert.match(waiting.why, /slot/);
  assert.ok(w.db.moveRun('b0#1', ['running'], 'done'));
  await w.ctl.tick(); await w.ctl.settle();
  assert.equal(w.checks('B').length, 1, 'the pressed proof is read first');
  assert.equal(w.checks('A').length, 0, 'the older scheduled proof still waits');
  assert.equal(pressesOf(w.db)[0].waits, undefined);
});

test('a pressed agent read with no account after 50 minutes ends unread, and adds nothing to the count', async () => {
  const w = world({ A: JUDGED }, { slots: 1 });
  w.fill(1);
  const { press } = openPress(w.db, 'A', w.db.lines('A')[0], {});
  markQueued(w.db, press.id);
  askCheck(w.db, 'A', 1);
  await w.ctl.tick(); await w.ctl.settle();
  assert.equal(pressesOf(w.db)[0].end, null, 'it waits');
  w.clock.now = T0 + 51 * MIN;
  await w.ctl.tick(); await w.ctl.settle();
  const r = pressesOf(w.db)[0];
  assert.deepEqual([r.end.kind, r.end.uncounted], ['unread', true]);
  assert.match(r.end.reason, /50 minutes/);
  assert.deepEqual(pressCounts(pressesOf(w.db)), { started: 1, ended: 0 });
});
