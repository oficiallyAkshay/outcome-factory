// The derived stage: the tracker owns a ticket's intent (open, held, closed, cancelled); the kernel owns its runs and
// questions. One function computes the stage from both; the stored stage is a cache it writes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { ask } from '../src/questions.mjs';

const ticket = (id, more = {}) => ({ id, source: 'tracker', job: 'build', ...more });

test('the tracker saying running or waiting never makes a ticket running or waiting', async () => {
  const db = open(':memory:');
  const c = createController(db, { lanes: [], slots: 0 });
  db.addEvent({ key: 'a', source: 'tracker', type: 'ticket.upsert', ticket: 'T-1', payload: ticket('T-1', { stage: 'running' }) });
  db.addEvent({ key: 'b', source: 'tracker', type: 'ticket.upsert', ticket: 'T-2', payload: ticket('T-2', { stage: 'waiting' }) });
  await c.tick();
  assert.equal(db.ticket('T-1').stage, 'ready', 'no run, so not running');
  assert.equal(db.ticket('T-2').stage, 'ready', 'no waiting run and no question, so not waiting');
});

test('the stage is derived from intent and runs: running, waiting, stopped, done and ready', () => {
  const db = open(':memory:');
  db.upsertTicket(ticket('T-1'));
  assert.equal(db.ticket('T-1').stage, 'ready', 'open, buildable, no open run');
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  assert.equal(db.refreshStage('T-1'), 'running', 'an open run that is running');
  db.moveRun('r1', ['running'], 'waiting');
  assert.equal(db.refreshStage('T-1'), 'waiting', 'an open run that waits');
  db.moveRun('r1', ['waiting'], 'failed');
  assert.equal(db.refreshStage('T-1'), 'stopped', 'the last run failed');
  db.startRun({ id: 'r2', ticket: 'T-1', job: 'build' });
  db.moveRun('r2', ['running'], 'done');
  assert.equal(db.refreshStage('T-1'), 'done', 'its run finished done');
  db.upsertTicket(ticket('T-2'));
  db.setIntent('T-2', 'closed');
  assert.equal(db.ticket('T-2').stage, 'done', 'the tracker closed it');
});

test('a ticket in a tracker state the config does not map is not buildable', async () => {
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: async () => ({}) });
  const issue = (id, state) => ({ identifier: id, title: 'x', sortOrder: 1, state, project: null, parent: null, labels: { nodes: [] }, inverseRelations: { nodes: [] } });
  const db = open(':memory:');
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 2 }], slots: 2, runbooks: { build: { id: 'build', steps: [] } } });
  const held = t.toTicket(issue('T-1', { name: 'Backlog', type: 'backlog' }));
  const open_ = t.toTicket(issue('T-2', { name: 'Todo', type: 'unstarted' }));
  db.addEvent({ key: 'a', source: 'linear', type: 'ticket.upsert', ticket: 'T-1', payload: held });
  db.addEvent({ key: 'b', source: 'linear', type: 'ticket.upsert', ticket: 'T-2', payload: open_ });
  await c.tick(); await c.settle();
  assert.equal(db.runsOf('T-1').length, 0, 'a backlog ticket never starts');
  assert.equal(db.ticket('T-1').stage, 'new');
  assert.equal(db.runsOf('T-2').length, 1, 'a ticket in a mapped open state starts');
});

test('a resume of an interrupted run never moves a done ticket back to running', async () => {
  const db = open(':memory:');
  let release;
  const runbooks = { build: { id: 'build', steps: [{ id: 'work', kind: 'code', run: 'slow' }] } };
  const c = createController(db, { lanes: [], slots: 0, runbooks, code: { slow: () => new Promise(ok => { release = ok; }) } });
  db.upsertTicket(ticket('T-1'));
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  db.moveRun('T-1#1', ['running'], 'interrupted');
  db.setStep('T-1#1', 'pr', 'done', 'https://example.invalid/o/r/pull/1'); // the run opened its pull request
  db.setPr('T-1#1', 1);
  // The tracker closes it (its pull request merged) while no job holds the run.
  db.addEvent({ key: 'close', source: 'tracker', type: 'ticket.upsert', ticket: 'T-1', payload: ticket('T-1', { stage: 'done' }) });
  const running = () => db.entries('T-1', 'stage').filter(e => e.body.stage === 'running').length;
  const before = running(); // the run's own start wrote one
  await c.tick();
  assert.equal(db.run('T-1#1').state, 'running', 'the run resumes');
  assert.equal(db.ticket('T-1').stage, 'done');
  await new Promise(ok => setTimeout(ok, 20));
  assert.equal(db.ticket('T-1').stage, 'done', 'its step starting again does not mark it running');
  release?.('ok'); await c.settle();
  assert.equal(running(), before, 'no running stage after the close');
});

test('a run left waiting on a ticket the tracker stopped is cancelled, and on one it closed it keeps waiting for its merge', async () => {
  const db = open(':memory:');
  const runbooks = { build: { id: 'build', steps: [{ id: 'merged', kind: 'wait', until: 'merged' }] } };
  let checks = 0;
  const c = createController(db, { lanes: [], slots: 0, runbooks, waits: { merged: () => { checks++; return false; } } });
  for (const [id, stage] of [['T-1', 'stopped'], ['T-2', 'done']]) {
    db.upsertTicket(ticket(id));
    db.startRun({ id: `${id}#1`, ticket: id, job: 'build' });
    db.moveRun(`${id}#1`, ['running'], 'waiting');
    db.addEvent({ key: `move-${id}`, source: 'tracker', type: 'ticket.upsert', ticket: id, payload: ticket(id, { stage }) });
  }
  await c.tick(); await c.settle();
  assert.equal(db.run('T-1#1').state, 'cancelled');
  assert.equal(db.run('T-2#1').state, 'waiting', 'a closed ticket still waits for its merge, then runs its later steps');
  assert.equal(checks, 0, 'neither wait is checked before it is due');
  assert.equal(db.ticket('T-1').stage, 'stopped');
  assert.equal(db.ticket('T-2').stage, 'done');
  // Moved back to a ready state, the stopped ticket starts again: no waiting run holds it.
  db.addEvent({ key: 'again', source: 'tracker', type: 'ticket.upsert', ticket: 'T-1', payload: ticket('T-1', { stage: 'ready' }) });
  await c.tick();
  assert.equal(db.ticket('T-1').stage, 'ready');
});

test('a tracker reopen of a closed ticket the engine finished restarts it', async () => {
  const db = open(':memory:');
  const c = createController(db, { lanes: [], slots: 0 });
  db.upsertTicket(ticket('T-1'));
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  db.moveRun('T-1#1', ['running','waiting'], 'done'); db.refreshStage('T-1');
  db.setIntent('T-1', 'closed');
  assert.equal(db.ticket('T-1').stage, 'done');
  db.addEvent({ key: 'r', source: 'tracker', type: 'ticket.upsert', ticket: 'T-1', payload: { id: 'T-1', intent: 'open' } });
  await c.tick();
  assert.equal(db.ticket('T-1').stage, 'ready', 'a reopen is a restart: the done run before it no longer ends the ticket');
});

test('restart makes a stopped ticket ready and leaves any other ticket as it is', () => {
  const db = open(':memory:');
  db.upsertTicket(ticket('T-1'));
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  db.moveRun('T-1#1', ['running','waiting'], 'failed'); db.refreshStage('T-1');
  db.upsertTicket(ticket('T-2', { intent: 'cancelled' }));
  db.upsertTicket(ticket('T-3', { intent: 'closed' }));
  assert.equal(db.reopen('T-1'), 'ready', 'a failed run no longer stops it');
  assert.equal(db.reopen('T-2'), 'ready', 'a ticket the tracker cancelled is open again');
  assert.equal(db.ticket('T-2').intent, 'open');
  assert.equal(db.reopen('T-3'), null, 'a done ticket is not stopped, so restart refuses it');
  assert.equal(db.ticket('T-3').stage, 'done');
});

test('the reason a run ended is a field of the run, written with its move, and the stage reads it', () => {
  const db = open(':memory:');
  db.upsertTicket(ticket('E-1'));
  // Withdrawn: cancelled with reason withdrawn and no withdrawn entry at all (a crash between the two writes) is ready, not stopped.
  db.startRun({ id: 'w1', ticket: 'E-1', job: 'build' });
  db.moveRun('w1', ['running'], 'cancelling', { reason: 'withdrawn' });
  db.moveRun('w1', ['cancelling'], 'cancelled');
  assert.equal(db.run('w1').end_reason, 'withdrawn');
  assert.equal(db.refreshStage('E-1'), 'ready', 'a withdrawn run is no stop, with no separate entry');
  // Keep open: done with reason keep_open is not done, whatever became of the step output.
  db.upsertTicket(ticket('E-2'));
  db.startRun({ id: 'k1', ticket: 'E-2', job: 'build' });
  db.moveRun('k1', ['running'], 'done', { reason: 'keep_open' });
  assert.equal(db.refreshStage('E-2'), 'ready', 'done with keep_open is not done');
  // A plain cancel with no reason is a stop.
  db.upsertTicket(ticket('E-3'));
  db.startRun({ id: 'c1', ticket: 'E-3', job: 'build' });
  db.moveRun('c1', ['running'], 'cancelling');
  db.moveRun('c1', ['cancelling'], 'cancelled');
  assert.equal(db.refreshStage('E-3'), 'stopped');
});

test('a tracker state mapped to a word that is no intent or stage is held, never open', async () => {
  const { intentOf } = await import('../src/stage.mjs');
  for (const v of ['Done', 'closd', '', undefined]) assert.equal(intentOf(v), 'held', String(v));
  for (const [v, want] of [['open', 'open'], ['closed', 'closed'], ['done', 'closed'], ['stopped', 'cancelled'], ['ready', 'open']]) assert.equal(intentOf(v), want);
});

test('a run that waits only for its agent step to start again (a redo) holds no slot: its ticket waits, and runs once the run goes on', () => {
  const db = open(':memory:');
  db.upsertTicket(ticket('T-1'));
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'review' });
  db.setStep('r1', 'review/review', 'done'); db.setStep('r1', 'review/apply', 'done');
  // The apply step failed after an answer: both steps reset, the run waits for a slot.
  db.setStep('r1', 'review/review', 'redo'); db.setStep('r1', 'review/apply', 'redo');
  db.moveRun('r1', ['running'], 'waiting');
  assert.equal(db.refreshStage('T-1'), 'waiting', 'no question and nothing to wait on, but no slot held');
  assert.ok(db.moveRun('r1', ['waiting'], 'running'));
  assert.equal(db.refreshStage('T-1'), 'running', 'it runs from the move that gives it a slot');
  db.moveRun('r1', ['running'], 'waiting');
  // A run that waits on a check still waits; and an open question still makes the ticket wait.
  db.setStep('r1', 'review/apply', 'waiting', { wake: ['x'], until: { kind: 'event', events: ['x'] } });
  assert.equal(db.refreshStage('T-1'), 'waiting');
});

test('no question opens without its words, so the owner never sees a blank box', () => {
  const db = open(':memory:');
  db.upsertTicket(ticket('T-1'));
  for (const text of [undefined, '', '   ', '\n'])
    assert.throws(() => ask(db, 'T-1', { need: { kind: 'ticket' }, class: 'other', suggestion: 'a', evidence: 'e', text, choices: ['Yes'] }), /invalid question/);
  assert.equal(db.entries('T-1', 'question').length, 0);
  assert.equal(db.refreshStage('T-1'), 'ready');
  // A question with words and no choices is a free-text question: it carries its words.
  assert.equal(ask(db, 'T-1', { need: { kind: 'ticket' }, class: 'other', suggestion: 'a', evidence: 'e', text: 'What should the title say?' }), 1);
});

test('a stage stored under an older rule is derived again when the engine starts', () => {
  const db = open(':memory:');
  db.upsertTicket(ticket('T-1'));
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'review' });
  db.setStep('r1', 'review/apply', 'redo');
  db.moveRun('r1', ['running'], 'waiting');
  db.raw.prepare(`UPDATE tickets SET stage='running' WHERE id='T-1'`).run(); // what an older engine stored
  assert.equal(db.ticket('T-1').stage, 'running');
  assert.equal(db.refreshStages(), 1);
  assert.equal(db.ticket('T-1').stage, 'waiting');
  assert.equal(db.refreshStages(), 0, 'nothing moves the second time');
});
