// His move of a ticket to Done, Canceled or Backlog in the tracker closes its open question; the engine's own write never does.
// The start check reads the stored stage and the planner's list of asked tickets, never a question query per ticket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { ask, settleUnneeded } from '../src/questions.mjs';
import { holdReason, plan } from '../src/router.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';

const Q = (text, choices) => ({ text, choices: choices.map(label => ({ label, description: 'It changes the next step.' })), need: { kind: 'ticket' }, suggestion: choices[0], evidence: ['the run log'] });
const T = (id, o = {}) => ({ id, source: 'linear', job: 'ship', outcome: id, ...o });
const runbooks = { ship: { id: 'ship', steps: [{ id: 'merge', kind: 'wait', until: 'merged' }] } };
const lanes = [{ id: 'main', catchAll: true, slots: 2 }];

function board() {
  let t = 1000;
  const db = open(':memory:', { now: () => ++t });
  const c = createController(db, { lanes, slots: 2, runbooks, waits: { merged: () => false } });
  return { db, c };
}
// A ticket whose run could not finish and asks "Try again" or "Drop it": its run waits for him (src/failure.mjs).
function failedAsk(db, id) {
  db.upsertTicket(T(id));
  assert.ok(db.startRun({ id: `r-${id}`, ticket: id, job: 'ship', lane: 'main' }));
  const round = ask(db, id, Q('The run could not finish. Try again?', ['Try again', 'Drop it']));
  assert.ok(db.moveRun(`r-${id}`, ['running'], 'waiting'));
  assert.equal(db.ticket(id).stage, 'waiting');
  return round;
}
const read = (db, id, intent, n = 1) => db.addEvent({ key: `linear:${id}:${n}`, source: 'linear', type: 'ticket.upsert', ticket: id, payload: { id, intent } });
const turn = async c => { await c.tick(); await c.settle(); };

for (const [intent, stage, word] of [['cancelled', 'stopped', 'cancelled'], ['closed', 'done', 'closed']]) {
  test(`his move to ${intent} closes the open question with a settled note`, async () => {
    const { db, c } = board();
    const round = failedAsk(db, 'A-1');
    read(db, 'A-1', intent);
    await turn(c);
    assert.equal(db.openQuestion('A-1'), null);
    assert.equal(db.ticket('A-1').stage, stage);
    const note = db.entries('A-1', 'note').find(e => e.key === `settled:A-1:${round}`);
    assert.match(note.body.text, new RegExp(`the ticket was ${word} in the tracker`));
    assert.equal(db.entries('A-1', 'answer').length, 0, 'no answer is written in his name');
  });
}

test('his move of a waiting ticket to Backlog withdraws the question and its waiting run: the ticket reads new', async () => {
  const { db, c } = board();
  db.upsertTicket(T('B-1'));
  assert.ok(db.startRun({ id: 'r-B-1', ticket: 'B-1', job: 'ship', lane: 'main' }));
  const round = ask(db, 'B-1', Q('Which way should this go?', ['Left', 'Right']));
  assert.ok(db.moveRun('r-B-1', ['running'], 'waiting'));
  assert.equal(db.ticket('B-1').stage, 'waiting');
  read(db, 'B-1', 'held');
  await turn(c);
  assert.equal(db.openQuestion('B-1'), null);
  assert.equal(db.run('r-B-1').state, 'cancelled');
  assert.equal(db.run('r-B-1').end_reason, 'withdrawn');
  assert.equal(db.run('r-B-1').withdrawn_by, 'parked');
  assert.equal(db.ticket('B-1').stage, 'new');
  // Back to Todo: it is ready, and a new ask is a new open question.
  read(db, 'B-1', 'open', 2);
  await turn(c);
  assert.equal(db.runsOf('B-1').length, 2, 'a new run starts');
  const again = ask(db, 'B-1', Q('Which way now?', ['Left', 'Right']));
  assert.ok(again > round);
  assert.equal(db.openQuestion('B-1').round, again);
});

test('a parked ticket whose last run failed reads new, not stopped', async () => {
  const { db, c } = board();
  db.upsertTicket(T('B-2'));
  assert.ok(db.startRun({ id: 'r-B-2', ticket: 'B-2', job: 'ship', lane: 'main' }));
  assert.ok(db.moveRun('r-B-2', ['running'], 'failed'));
  ask(db, 'B-2', Q('The run failed. Try again?', ['Try again', 'Drop it']));
  read(db, 'B-2', 'held');
  await turn(c);
  assert.equal(db.openQuestion('B-2'), null);
  assert.equal(db.ticket('B-2').stage, 'new');
});

test('the tracker showing back a Done the engine pushed itself keeps the question open', async () => {
  const { db, c } = board();
  db.upsertTicket(T('C-1'));
  assert.ok(db.startRun({ id: 'r-C-1', ticket: 'C-1', job: 'ship', lane: 'main' }));
  assert.ok(db.moveRun('r-C-1', ['running'], 'done'));
  assert.equal(db.ticket('C-1').stage, 'done', 'the engine wrote Done');
  ask(db, 'C-1', Q('Which findings should be fixed?', ['One', 'Two', 'Three']));
  read(db, 'C-1', 'closed');
  await turn(c);
  assert.notEqual(db.openQuestion('C-1'), null, 'the Done is the engine\'s own write');
});

test('an engine write of the intent, and a read that does not change it, close nothing', async () => {
  const { db, c } = board();
  failedAsk(db, 'D-1');
  db.upsertTicket({ id: 'D-1', source: 'linear', intent: 'held' }); // not a tracker read: no event
  assert.notEqual(db.openQuestion('D-1'), null);
  failedAsk(db, 'D-2');
  read(db, 'D-2', 'open');
  await turn(c);
  assert.notEqual(db.openQuestion('D-2'), null);
});

test('a question asked on a ticket whose cancel was already read closes on the next tick', async () => {
  const { db, c } = board();
  db.upsertTicket(T('G-1', { job: null })); // an outcome head with no job and no run
  read(db, 'G-1', 'cancelled');
  await turn(c);
  assert.equal(db.ticket('G-1').stage, 'stopped');
  const round = ask(db, 'G-1', Q('Which repository is it for?', ['one', 'two']));
  await turn(c);
  assert.equal(db.openQuestion('G-1'), null);
  assert.ok(db.entries('G-1', 'note').some(e => e.key === `settled:G-1:${round}`));
});

test('a ticket stopped once and opened again: his cancel after the ask is his move, not the old Canceled', async () => {
  const { db, c } = board();
  db.upsertTicket(T('G-2'));
  assert.ok(db.startRun({ id: 'r-G-2', ticket: 'G-2', job: 'ship', lane: 'main' }));
  assert.ok(db.moveRun('r-G-2', ['running'], 'failed'));
  assert.equal(db.ticket('G-2').stage, 'stopped', 'the engine wrote Canceled');
  db.upsertTicket({ id: 'G-2', source: 'linear', job: null }); // now a head with no job
  db.reopen('G-2');
  assert.equal(db.ticket('G-2').stage, 'new');
  ask(db, 'G-2', Q('Which repository is it for?', ['one', 'two']));
  read(db, 'G-2', 'cancelled');
  await turn(c);
  assert.equal(db.openQuestion('G-2'), null);
});

test('the tracker showing back a Canceled the engine pushed for a failed run keeps its question open', async () => {
  const { db, c } = board();
  db.upsertTicket(T('G-3'));
  assert.ok(db.startRun({ id: 'r-G-3', ticket: 'G-3', job: 'ship', lane: 'main' }));
  assert.ok(db.moveRun('r-G-3', ['running'], 'failed'));
  ask(db, 'G-3', Q('The run failed. Try again?', ['Try again', 'Drop it']));
  read(db, 'G-3', 'cancelled');
  await turn(c);
  await turn(c);
  assert.notEqual(db.openQuestion('G-3'), null);
});

test('questions left open on closed, cancelled and parked tickets close once at start', () => {
  const { db } = board();
  for (const [id, intent] of [['E-1', 'closed'], ['E-2', 'cancelled'], ['E-3', 'held'], ['E-4', 'open']]) {
    failedAsk(db, id);
    db.upsertTicket({ id, source: 'linear', intent });
  }
  db.upsertTicket(T('E-5', { job: null, intent: 'cancelled' })); // asked after its cancel was read
  ask(db, 'E-5', Q('Which repository is it for?', ['one', 'two']));
  assert.equal(settleUnneeded(db), 4);
  assert.deepEqual(db.openQuestionIds(), ['E-4']);
  assert.equal(settleUnneeded(db), 0, 'once');
  assert.deepEqual(['E-1', 'E-2', 'E-3'].map(id => db.ticket(id).stage), ['done', 'stopped', 'new']);
});

test('the start check gives the same holds with no question query per ticket', () => {
  const { db } = board();
  failedAsk(db, 'F-1'); // waits for his answer
  db.upsertTicket(T('F-2')); // ready
  db.upsertTicket(T('P-1', { outcome: 'P-1', job: 'review' }));
  db.upsertTicket(T('K-1', { parent: 'P-1', outcome: 'P-1' }));
  db.upsertTicket(T('K-2', { parent: 'P-1', outcome: 'P-1' }));
  assert.ok(db.startRun({ id: 'r-K-1', ticket: 'K-1', job: 'ship', lane: 'main' }));
  assert.ok(db.moveRun('r-K-1', ['running'], 'done'));
  ask(db, 'K-1', Q('Which findings should be fixed?', ['One', 'Two', 'Three']));
  db.upsertTicket({ id: 'K-1', source: 'linear', intent: 'closed' }); // a done child that still asks
  db.upsertTicket({ id: 'K-2', source: 'linear', intent: 'closed' });
  let queries = 0;
  const counted = new Proxy(db, { get: (o, k) => (k === 'openQuestion' ? (...a) => { queries++; return o.openQuestion(...a); } : o[k]) });
  const ctx = { byId: new Map(db.tickets().map(t => [t.id, t])), asked: new Set(db.openQuestionIds()), billed: new Set(), kids: new Map([['P-1', db.children('P-1')]]) };
  assert.equal(holdReason(counted, db.ticket('F-1'), ctx).code, 'stage');
  assert.equal(holdReason(counted, db.ticket('F-1')).code, 'stage');
  assert.equal(holdReason(counted, { ...db.ticket('F-1'), stage: 'ready' }, ctx).code, 'question');
  assert.equal(holdReason(counted, db.ticket('F-2'), ctx), null);
  assert.equal(holdReason(counted, db.ticket('P-1'), ctx).code, 'kids', 'a done child that still asks is open work');
  assert.equal(queries, 0);
  assert.deepEqual(plan(counted, { key: 'repo', lanes, pools: [] }).map(p => p.ticket.id), ['F-2']);
  assert.equal(queries, 0);
});

// A question whose asking run is over and can change nothing: the ticket is done, or a newer run of the same job finished.
const report = { id: 'report', steps: [{ id: 'save', kind: 'code', run: 'save' }] };
const broke = { save: () => { throw Object.assign(new Error('RESULT line is not valid JSON'), { kind: 'fatal', class: 'owner' }); } };
async function brokenReport(db, id, n = 1) {
  const run = `r-${id}#report-${n}`;
  assert.ok(db.startRun({ id: run, ticket: id, job: 'report', lane: 'main', runbook: bundleOf({ report }, 'report') }));
  // The question itself is the subject: the reruns of a break with no cause found are off.
  assert.equal((await executeRun(db, run, { runbooks: { report }, code: broke, policy: { unknownTries: 0 } })).state, 'waiting');
  assert.match(db.openQuestion(id).body.text, /keeps failing/i);
  return { run, round: db.openQuestion(id).round };
}
const endRun = (db, run, to) => assert.ok(db.moveRun(run, ['running', 'waiting'], to));

test('a question asked by a report run closes on the next tick once a later report run finishes', async () => {
  const { db, c } = board();
  db.upsertTicket(T('H-1'));
  assert.ok(db.startRun({ id: 'r-H-1', ticket: 'H-1', job: 'ship', lane: 'main' }));
  endRun(db, 'r-H-1', 'failed'); // a stopped outcome: its short report
  const { run, round } = await brokenReport(db, 'H-1');
  endRun(db, run, 'cancelled');
  await turn(c);
  assert.notEqual(db.openQuestion('H-1'), null, 'no newer run finished yet');
  assert.ok(db.startRun({ id: 'r-H-1#report-2', ticket: 'H-1', job: 'report', lane: 'main' }));
  endRun(db, 'r-H-1#report-2', 'done');
  const runs = db.runsOf('H-1').length;
  await turn(c);
  assert.equal(db.openQuestion('H-1'), null);
  const note = db.entries('H-1', 'note').find(e => e.key === `settled:H-1:${round}`);
  assert.match(note.body.text, /a later run passed/);
  assert.equal(db.entries('H-1', 'answer').length, 0, 'closed, not answered');
  assert.equal(db.runsOf('H-1').length, runs, 'nothing runs again');
  assert.equal(db.ticket('H-1').stage, 'stopped');
});

test('a question left by an ended run on a done ticket closes on the next tick; one its run still waits on stays open', async () => {
  const { db, c } = board();
  db.upsertTicket(T('H-2'));
  assert.ok(db.startRun({ id: 'r-H-2', ticket: 'H-2', job: 'ship', lane: 'main' }));
  endRun(db, 'r-H-2', 'done');
  assert.equal(db.ticket('H-2').stage, 'done');
  const { run, round } = await brokenReport(db, 'H-2');
  await turn(c);
  assert.notEqual(db.openQuestion('H-2'), null, 'its run still waits on the answer');
  endRun(db, run, 'cancelled');
  const runs = db.runsOf('H-2').length;
  await turn(c);
  assert.equal(db.openQuestion('H-2'), null);
  const note = db.entries('H-2', 'note').find(e => e.key === `settled:H-2:${round}`);
  assert.match(note.body.text, /the ticket is done/);
  assert.equal(db.entries('H-2', 'answer').length, 0, 'closed, not answered');
  assert.equal(db.runsOf('H-2').length, runs, 'nothing runs again');
  assert.equal(db.ticket('H-2').stage, 'done');
});

test('an open question whose ticket row is gone closes on the next tick', async () => {
  const { db, c } = board();
  db.upsertTicket(T('G-1'));
  const round = ask(db, 'G-1', Q('Which repository is this ticket for?', ['web', 'engine']));
  db.raw.prepare('DELETE FROM tickets WHERE id=?').run('G-1');
  db.bumpChange();
  assert.equal(db.openQuestion('G-1')?.round, round);
  await turn(c);
  assert.equal(db.openQuestion('G-1'), null);
  assert.match(db.entries('G-1', 'note').find(e => e.key === `settled:G-1:${round}`)?.body.text ?? '', /the ticket is no longer on the board/);
  assert.equal(db.entries('G-1', 'answer').length, 0, 'no answer is written in his name');
});
