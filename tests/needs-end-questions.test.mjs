// A question closes by itself when nothing needs its answer: each kind of need, the sent-back step, the withdrawn run, no need refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { question } from '../src/until.mjs';
import { ask, settleUnneeded, needEnded, needOfQuestion, UNNEEDED_FIRST, UNNEEDED_LAST } from '../src/questions.mjs';

const Q = (need, o = {}) => ({ need, text: 'Which way?', choices: [{ label: 'Left', description: 'It goes left.' }, { label: 'Right', description: 'It goes right.' }], suggestion: 'Left', evidence: ['e'], class: 'owner', ...o });
const world = () => { let t = 1000; return open(':memory:', { now: () => ++t }); };
const T = (id, o = {}) => ({ id, source: 'local', title: id, job: 'build', repo: 'web', ...o });
const note = (db, id, round = 1) => db.entries(id, 'note').find(e => e.key === `settled:${id}:${round}`)?.body.text ?? null;

test('ask with no need, or a need of an unknown kind, is refused', () => {
  const db = world();
  db.upsertTicket(T('N-1'));
  assert.throws(() => ask(db, 'N-1', { ...Q({ kind: 'ticket' }), need: undefined }), /needs its need/);
  assert.throws(() => ask(db, 'N-1', Q({ kind: 'mood' })), /needs its need/);
  assert.throws(() => ask(db, 'N-1', Q({ kind: 'step' })), /names its step/);
  assert.throws(() => ask(db, 'N-1', Q({ kind: 'parked', tickets: [] })), /names its tickets/);
  assert.equal(db.openQuestion('N-1'), null);
  assert.equal(ask(db, 'N-1', Q({ kind: 'ticket' })), 1);
  assert.deepEqual(db.openQuestion('N-1').body.need, { kind: 'ticket' });
});

// A run that waits at a step on its question; `state` of the step after is set by the test.
const stepAsk = (db, id, step = 'build/make') => {
  db.upsertTicket(T(id));
  assert.ok(db.startRun({ id: `r-${id}`, ticket: id, job: 'build', lane: 'main' }));
  db.setStep(`r-${id}`, step, 'failed', { error: 'x' });
  const round = ask(db, id, Q({ kind: 'step', step }));
  db.setStep(`r-${id}`, step, 'waiting', { asked: round, until: question(id, round) });
  db.moveRun(`r-${id}`, ['running'], 'waiting');
  return round;
};

test('step: a question whose step was sent back in a live run closes; a run only withdrawn leaves it open', () => {
  const db = world();
  const round = stepAsk(db, 'S-1');
  assert.equal(settleUnneeded(db), 0, 'the step still waits on it');
  // The run is withdrawn (order, pause, heat, a stop sign, age): the step is as it was, so the need holds.
  assert.ok(db.moveRun('r-S-1', ['waiting'], 'cancelled', { reason: 'withdrawn', by: 'order' }));
  assert.equal(settleUnneeded(db), 0);
  assert.equal(needEnded(db, 'S-1'), null);
  assert.ok(db.openQuestion('S-1'));
  // The next run sends the step back to redo: nothing needs the answer.
  assert.ok(db.startRun({ id: 'r-S-1b', ticket: 'S-1', job: 'build', lane: 'main' }));
  db.setStep('r-S-1b', 'build/make', 'redo');
  assert.equal(settleUnneeded(db), 1);
  assert.equal(db.openQuestion('S-1'), null);
  assert.match(note(db, 'S-1', round), /closed with no answer needed: a later run passed, sent back, redid or dropped the step/);
  assert.equal(db.entries('S-1', 'answer').length, 0, 'closed, not answered');
  assert.equal(settleUnneeded(db), 0, 'a repeat writes nothing');
});

test('step: a later pass or a dropped step ends the need; a ticket that closes ends it', () => {
  const db = world();
  stepAsk(db, 'S-2');
  assert.ok(db.moveRun('r-S-2', ['waiting'], 'cancelled', { reason: 'withdrawn', by: 'heat' }));
  assert.ok(db.startRun({ id: 'r-S-2b', ticket: 'S-2', job: 'build', lane: 'main' }));
  db.setStep('r-S-2b', 'build/make', 'running');
  assert.equal(settleUnneeded(db), 0, 'a step that runs has not passed');
  db.setStep('r-S-2b', 'build/make', 'done', {});
  assert.equal(settleUnneeded(db), 1);
  stepAsk(db, 'S-3');
  db.upsertTicket({ id: 'S-3', source: 'local', intent: 'cancelled' });
  assert.equal(settleUnneeded(db), 1);
  assert.match(note(db, 'S-3'), /cancelled/);
});

test('blocker: the question stays while the blocker is stopped and holds the ticket, and closes when it does not', () => {
  const db = world();
  db.upsertTicket(T('B-0', { intent: 'cancelled' }));
  db.upsertTicket(T('B-1', { blockers: ['B-0'] }));
  db.upsertTicket(T('B-2', { blockers: ['B-3'] }));
  db.upsertTicket(T('B-3', { intent: 'open' }));
  ask(db, 'B-1', Q({ kind: 'blocker', blocker: 'B-0' }));
  ask(db, 'B-2', Q({ kind: 'blocker', blocker: 'B-3' }));
  db.refreshStages?.();
  // B-3 is open and not stopped: B-2's blocker no longer holds it by that rule's measure; B-0 is cancelled, which holds nothing.
  assert.equal(settleUnneeded(db), 2);
  assert.match(note(db, 'B-1'), /B-0 no longer holds it/);
});

test('parked: the question stays while a named ticket is parked, and closes when none is', () => {
  const db = world();
  db.upsertTicket(T('P-0', { job: 'review' }));
  db.upsertTicket(T('P-1', { parent: 'P-0', intent: 'held' }));
  db.upsertTicket(T('P-2', { parent: 'P-0', intent: 'held' }));
  ask(db, 'P-0', Q({ kind: 'parked', tickets: ['P-1', 'P-2'] }));
  assert.equal(settleUnneeded(db), 0);
  db.upsertTicket({ id: 'P-1', source: 'local', intent: 'open' });
  assert.equal(settleUnneeded(db), 0, 'one is still parked');
  db.upsertTicket({ id: 'P-2', source: 'local', intent: 'cancelled' });
  assert.equal(settleUnneeded(db), 1);
  assert.match(note(db, 'P-0'), /none of the parked tickets is parked now/);
});

test('repository: a repo label or a child closes it', () => {
  const db = world();
  db.upsertTicket(T('R-1', { repo: null }));
  db.upsertTicket(T('R-2', { repo: null }));
  ask(db, 'R-1', Q({ kind: 'repository' }));
  ask(db, 'R-2', Q({ kind: 'repository' }));
  assert.equal(settleUnneeded(db), 0);
  db.upsertTicket({ id: 'R-1', source: 'local', repo: 'web' });
  db.upsertTicket(T('R-3', { parent: 'R-2' }));
  assert.equal(settleUnneeded(db), 2);
  assert.match(note(db, 'R-1'), /now has the repo:web label/);
  assert.match(note(db, 'R-2'), /1 child ticket/);
});

test('stream: a stream label closes it', () => {
  const db = world();
  db.upsertTicket(T('X-1', { repo: null, job: 'review' }));
  ask(db, 'X-1', Q({ kind: 'stream' }));
  assert.equal(settleUnneeded(db), 0);
  db.upsertTicket({ id: 'X-1', source: 'local', labels: ['stream:oss'] });
  assert.equal(settleUnneeded(db), 1);
  assert.match(note(db, 'X-1'), /oss work stream/);
});

test('budget: closes when the budget holds no pull request; billing and ticket: close with their ticket', () => {
  const db = world();
  db.upsertTicket(T('U-1'));
  db.upsertTicket(T('U-2'));
  db.upsertTicket(T('U-3'));
  db.kv('budget:actions', JSON.stringify({ waiting: [{ ticket: 'U-1', pr: 5, since: 1 }] }));
  ask(db, 'U-1', Q({ kind: 'budget' }));
  ask(db, 'U-2', Q({ kind: 'billing', repo: 'web' }));
  ask(db, 'U-3', Q({ kind: 'ticket' }));
  assert.equal(settleUnneeded(db), 0);
  db.kv('budget:actions', JSON.stringify({ waiting: [] }));
  assert.equal(settleUnneeded(db), 1);
  assert.match(note(db, 'U-1'), /Actions budget holds no pull request/);
  db.upsertTicket({ id: 'U-2', source: 'local', intent: 'closed' });
  db.upsertTicket({ id: 'U-3', source: 'local', intent: 'cancelled' });
  assert.equal(settleUnneeded(db), 2);
});

test('a question joined by other tickets stays while any of them needs it', () => {
  const db = world();
  db.upsertTicket(T('J-1'));
  db.upsertTicket(T('J-2'));
  ask(db, 'J-1', Q({ kind: 'ticket' }));
  db.addEntry({ ticket: 'J-2', kind: 'note', key: 'holds:J-2:J-1:1', body: { text: 'joined' } });
  db.upsertTicket({ id: 'J-1', source: 'local', intent: 'cancelled' });
  assert.equal(settleUnneeded(db), 0, 'J-2 still waits on it');
  db.upsertTicket({ id: 'J-2', source: 'local', intent: 'cancelled' });
  assert.equal(settleUnneeded(db), 1);
});

test('the first start gives an old question a need from what holds it, and closes nothing without that evidence', () => {
  const db = world();
  db.upsertTicket(T('F-1'));
  db.upsertTicket(T('F-2', { repo: null }));
  // Questions written before needs existed (no `need` in the body).
  for (const id of ['F-1', 'F-2']) db.addEntry({ ticket: id, kind: 'question', round: 1, key: `q:${id}:1`, body: { text: 'Which way?', choices: [{ label: 'A' }], suggestion: 'A', evidence: ['e'], class: 'other' } });
  db.addEntry({ ticket: 'F-2', kind: 'note', key: 'unstick:F-2:1:repo', body: { text: 'Asked which repository' } });
  assert.equal(db.kv(UNNEEDED_FIRST), null);
  assert.equal(settleUnneeded(db), 0, 'both needs still hold');
  assert.ok(db.kv(UNNEEDED_FIRST) !== null && db.kv(UNNEEDED_LAST) !== null);
  assert.deepEqual(needOfQuestion(db, 'F-1', { round: 1 }), { kind: 'ticket' });
  assert.deepEqual(needOfQuestion(db, 'F-2', { round: 1 }), { kind: 'repository' });
  db.upsertTicket({ id: 'F-2', source: 'local', repo: 'web' });
  assert.equal(settleUnneeded(db), 1);
  assert.ok(db.openQuestion('F-1'));
  const first = db.kv(UNNEEDED_FIRST);
  settleUnneeded(db);
  assert.equal(db.kv(UNNEEDED_FIRST), first, 'the first time is kept');
});

test('a start after the first gives an old question with no need its need once, and it closes when its ticket closes', () => {
  const db = world();
  db.upsertTicket(T('B-1'));
  db.kv(UNNEEDED_FIRST, '1'); // an older start already ran the first pass
  db.addEntry({ ticket: 'B-1', kind: 'question', round: 1, key: 'q:B-1:1', body: { text: 'Which way?', choices: [{ label: 'A' }], suggestion: 'A', evidence: ['e'], class: 'other' } });
  assert.equal(needOfQuestion(db, 'B-1', { round: 1 }), null);
  assert.equal(settleUnneeded(db), 0);
  assert.deepEqual(needOfQuestion(db, 'B-1', { round: 1 }), { kind: 'ticket' });
  const entries = db.entries('B-1', 'qneed').length;
  assert.equal(settleUnneeded(db), 0);
  assert.equal(db.entries('B-1', 'qneed').length, entries, 'a repeat start changes nothing');
  db.upsertTicket({ id: 'B-1', source: 'local', intent: 'closed' });
  assert.equal(settleUnneeded(db), 1);
  assert.equal(db.openQuestion('B-1'), null);
});
