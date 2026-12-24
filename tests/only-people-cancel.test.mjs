// A ticket moves to Canceled only for a person or a listed close (src/status-write.mjs); a failed run keeps its status; a cancel parks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { pushStages } from '../adapters/tracker/core.mjs';
import { writeStatus, PARK_TEXT } from '../src/status-write.mjs';
import { canceledCount, markStatusSince } from '../src/stops-count.mjs';

const runbooks = { ship: { id: 'ship', steps: [{ id: 'merge', kind: 'wait', until: 'merged' }] } };
const lanes = [{ id: 'main', catchAll: true, slots: 2 }];
const OUT = { ready: 'Todo', running: 'In Progress', waiting: 'In Progress', done: 'Done', stopped: 'Canceled' };

const fakeTracker = (name = 'linear', now = null) => {
  const t = { name, calls: [], async moveTo(id, s) { t.calls.push(['move', id, s]); return true; }, async comment(id, text, key) { t.calls.push(['comment', id, text, key]); },
    async read() { return now; } };
  return t;
};
const moves = t => t.calls.filter(c => c[0] === 'move').map(c => c[2]);
const canceled = t => moves(t).filter(m => m === 'Canceled'); // the earlier stages of a ticket write their own statuses
const said = t => t.calls.filter(c => c[0] === 'comment');

function waitingRun(db, id, source = 'linear') {
  db.upsertTicket({ id, source, title: id, job: 'ship', outcome: id });
  assert.ok(db.startRun({ id: `r-${id}`, ticket: id, job: 'ship', lane: 'main' }));
  assert.ok(db.moveRun(`r-${id}`, ['running'], 'waiting'));
  return `r-${id}`;
}

// A cancel by a person, and one with no cause, park the ticket: Backlog, never Canceled, one comment. On main both wrote Canceled.
for (const [label, person] of [['by a person', true], ['with no cause', false]]) {
  test(`a run cancelled ${label} parks its ticket in Backlog with one comment and never writes Canceled`, async () => {
    const tracker = fakeTracker();
    const db = open(':memory:');
    const c = createController(db, { lanes, slots: 2, runbooks, waits: { merged: () => false }, adapters: { tracker } });
    const run = waitingRun(db, 'P-1');
    db.addEvent({ key: `cancel:${run}`, source: 'ui', type: 'cancel', ticket: 'P-1', payload: { run, cause: null, person } });
    await c.tick(); await c.settle();
    assert.equal(db.run(run).state, 'cancelled');
    assert.equal(db.run(run).end_reason, 'withdrawn');
    assert.equal(db.run(run).withdrawn_by, person ? 'person' : null, 'the run keeps its own cause');
    assert.equal(db.ticket('P-1').intent, 'held');
    assert.notEqual(db.ticket('P-1').stage, 'stopped');
    assert.deepEqual(moves(tracker), ['Backlog']);
    assert.deepEqual(said(tracker).map(x => x[2]), [PARK_TEXT]);
    assert.deepEqual(db.entries('P-1', 'status').map(e => [e.body.status, e.body.cause]), [['Backlog', 'parked']]);
    await pushStages({ db, name: 'linear', out: OUT, pushFrom: 'start', moveTo: tracker.moveTo, comment: tracker.comment, statusOf: async () => 'Backlog' });
    assert.ok(!moves(tracker).includes('Canceled'));
    // a repeat of the event posts no second comment
    db.addEvent({ key: `cancel:${run}:again`, source: 'ui', type: 'cancel', ticket: 'P-1', payload: { run, cause: null, person } });
    await c.tick(); await c.settle();
    assert.equal(said(tracker).length, 2, 'the tracker saw the same comment key twice: it makes one comment');
    assert.equal(new Set(said(tracker).map(x => x[3])).size, 1);
  });
}

// A ticket whose run failed keeps its status; its comment names the step and the error, and never says fatal without a fatal finding.
function failedRun(db, id, finding = null) {
  db.upsertTicket({ id, source: 'linear', title: id, job: 'ship', outcome: id });
  assert.ok(db.startRun({ id: `r-${id}`, ticket: id, job: 'ship', lane: 'main' }));
  db.setStep(`r-${id}`, 'build', 'failed', { error: 'the compiler said no' });
  if (finding) db.addEntry({ ticket: id, kind: 'finding', body: finding });
  assert.ok(db.moveRun(`r-${id}`, ['running'], 'failed'));
  assert.equal(db.ticket(id).stage, 'stopped');
}
test('a ticket whose run failed keeps its tracker status and gets one comment with the step and the error', async () => {
  const tracker = fakeTracker();
  const db = open(':memory:');
  failedRun(db, 'F-1');
  assert.equal(db.entries('F-1', 'stage').at(-1).body.cause, 'failed');
  const push = () => pushStages({ db, name: 'linear', out: OUT, pushFrom: 'start', moveTo: tracker.moveTo, comment: tracker.comment, statusOf: async () => 'In Progress' });
  await push(); await push();
  assert.deepEqual(canceled(tracker), [], 'Canceled is not written');
  const [one] = said(tracker);
  assert.equal(said(tracker).length, 1);
  assert.match(one[2], /the step build failed: the compiler said no/);
  assert.match(one[2], /outcome-factory restart F-1/);
  assert.doesNotMatch(one[2], /fatal/, 'no fatal without a fatal finding');
  assert.deepEqual(db.entries('F-1', 'stopcomment').map(e => e.body), [{ kind: 'failed', finding: false, step: 'build' }]);
});
test('a fatal finding is the only way a stop comment says fatal', async () => {
  const tracker = fakeTracker();
  const db = open(':memory:');
  failedRun(db, 'F-2', { kind: 'fatal', class: 'other', state: 'failed', step: 'build', error: 'bad plan' });
  await pushStages({ db, name: 'linear', out: OUT, pushFrom: 'start', moveTo: tracker.moveTo, comment: tracker.comment, statusOf: async () => '' });
  assert.match(said(tracker)[0][2], /\(fatal, other\): the step build failed: bad plan/);
  assert.deepEqual(canceled(tracker), []);
});

// Drop it: a person's answer cancels a failed ticket, with the answer as the record of the act.
test('a Drop it answer writes Canceled with the person as its cause', async () => {
  const tracker = fakeTracker();
  const db = open(':memory:');
  failedRun(db, 'D-1', { kind: 'fatal', class: 'other', state: 'failed', step: 'build', error: 'x', dropped: true });
  db.addEntry({ ticket: 'D-1', kind: 'answer', round: 1, body: { choice: 'Drop it' } });
  db.refreshStage('D-1');
  db.raw.prepare(`DELETE FROM entries WHERE kind='stage'`).run(); // the stage entry is written again below with the answer in place
  db.raw.prepare(`UPDATE tickets SET stage='ready' WHERE id='D-1'`).run();
  db.refreshStage('D-1');
  assert.deepEqual(db.entries('D-1', 'stage').at(-1).body, { stage: 'stopped', cause: 'person', by: 'answer:D-1:1' });
  await pushStages({ db, name: 'linear', out: OUT, pushFrom: 'start', moveTo: tracker.moveTo, comment: tracker.comment, statusOf: async () => '' });
  assert.deepEqual(canceled(tracker), ['Canceled']);
  assert.equal(db.entries('D-1', 'status')[0].body.by, 'answer:D-1:1');
});

// A person's move to Canceled still ends the run and stays Canceled; Duplicate is not overwritten; a Canceled with no listed cause is not sent.
test('a person\'s move to Canceled ends the live run with one comment and writes nothing back', async () => {
  const tracker = fakeTracker('linear', { intent: 'cancelled' });
  const db = open(':memory:');
  const c = createController(db, { lanes, slots: 2, runbooks, waits: { merged: () => false }, adapters: { tracker } });
  const run = waitingRun(db, 'M-1');
  db.addEvent({ key: 'x:M-1', source: 'linear', type: 'ticket.upsert', ticket: 'M-1', payload: { id: 'M-1', intent: 'cancelled' } });
  await c.tick(); await c.settle();
  assert.equal(db.run(run).withdrawn_by, 'person');
  assert.equal(db.ticket('M-1').stage, 'stopped');
  assert.deepEqual(said(tracker).map(x => x[2]), ['Stopped: this ticket was moved to Canceled in the tracker. The run ended at step none. Its branch is kept.']);
  await pushStages({ db, name: 'linear', out: OUT, pushFrom: 'start', moveTo: tracker.moveTo, comment: tracker.comment, statusOf: async () => 'Canceled', read: tracker.read });
  assert.deepEqual(canceled(tracker), [], 'it stays Canceled: no write');
  assert.equal(said(tracker).length, 1, 'no second comment');
  // a move with no live run gets no comment
  const quiet = fakeTracker('linear', { intent: 'cancelled' });
  const db2 = open(':memory:');
  const c2 = createController(db2, { lanes, slots: 2, runbooks, waits: { merged: () => false }, adapters: { tracker: quiet } });
  db2.upsertTicket({ id: 'M-2', source: 'linear', title: 'M-2', job: 'ship', outcome: 'M-2' });
  db2.addEvent({ key: 'x:M-2', source: 'linear', type: 'ticket.upsert', ticket: 'M-2', payload: { id: 'M-2', intent: 'cancelled' } });
  await c2.tick(); await c2.settle();
  assert.equal(said(quiet).length, 0);
});
test('a ticket the tracker reads as Canceled or Duplicate gets no write and no comment; a close with no cause is not sent and raises one alarm', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'W-1', source: 'linear', title: 'W-1' });
  const t = fakeTracker();
  const was = await writeStatus({ db, tracker: t, id: 'W-1', status: 'Canceled', cause: 'duplicate', text: 'Held by W-2.', current: { intent: 'cancelled' } });
  assert.equal(was, 'kept');
  assert.deepEqual(t.calls, []);
  for (const cause of ['engine', 'person', 'duplicate', undefined]) {
    assert.equal(await writeStatus({ db, tracker: t, id: 'W-1', status: 'Canceled', cause, text: cause === 'duplicate' ? '  ' : null }), 'refused', `${cause}`);
  }
  assert.deepEqual(t.calls, [], 'nothing was sent');
  assert.ok(db.alarms().some(a => a.key === 'canceled-refused:W-1:engine'));
  assert.equal(db.entries('W-1', 'status').length, 0, 'a refused write stores nothing');
});
test('a listed close posts its comment first, then writes Canceled; a repeat stores one entry', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'L-1', source: 'linear', title: 'L-1' });
  const t = fakeTracker();
  for (let i = 0; i < 2; i++) assert.equal(await writeStatus({ db, tracker: t, id: 'L-1', status: 'Canceled', cause: 'superseded', text: 'L-9 replaces it.', ref: 5 }), true);
  assert.deepEqual(t.calls.map(c => c[0]), ['comment', 'move', 'comment', 'move']);
  assert.equal(t.calls[0][3], 'close:L-1:superseded', 'one comment key, so a repeat is the same comment');
  assert.equal(db.entries('L-1', 'status').length, 1);
  assert.deepEqual(db.entries('L-1', 'status')[0].body, { status: 'Canceled', cause: 'superseded', commented: true, sent: true });
});

// The count, on rows shaped like 2026-12-22: a fatal stop comment with no finding, a Canceled write after an engine cancel.
test('stops --canceled reads above 0 on those rows, and each part adds to it', () => {
  const db = open(':memory:');
  markStatusSince(db);
  assert.equal(canceledCount(db, 24), 1, 'no ticket stop has been recorded with its cause yet');
  db.upsertTicket({ id: 'S-1', source: 'linear', title: 'S-1', job: 'ship' });
  db.addEntry({ ticket: 'S-1', kind: 'stage', body: { stage: 'stopped', cause: 'failed' }, key: 'stage:S-1:stopped:1' });
  assert.equal(canceledCount(db, 24), 0, 'a stop with its cause is the rule seen');
  db.addEntry({ ticket: 'S-1', kind: 'stopcomment', body: { kind: 'fatal', finding: false, step: null }, key: 'sc:1' });
  assert.equal(canceledCount(db, 24), 1, 'a fatal comment with no fatal finding');
  db.addEntry({ ticket: 'S-1', kind: 'stopcomment', body: { kind: 'fatal', finding: true, step: 'build' }, key: 'sc:2' });
  assert.equal(canceledCount(db, 24), 1, 'one with a fatal finding is right');
  db.addEntry({ ticket: 'S-1', kind: 'status', body: { status: 'Canceled', cause: 'engine', sent: true }, key: 'st:1' });
  assert.equal(canceledCount(db, 24), 2, 'a Canceled write with no allowed cause');
  db.addEntry({ ticket: 'S-1', kind: 'status', body: { status: 'Canceled', cause: 'person', sent: true }, key: 'st:2' });
  assert.equal(canceledCount(db, 24), 3, 'a person with no record of the act');
  db.addEntry({ ticket: 'S-1', kind: 'status', body: { status: 'Canceled', cause: 'person', by: 'answer:S-1:1', sent: true }, key: 'st:3' });
  db.addEntry({ ticket: 'S-1', kind: 'status', body: { status: 'Canceled', cause: 'duplicate', commented: true, sent: true }, key: 'st:4' });
  db.addEntry({ ticket: 'S-1', kind: 'status', body: { status: 'Backlog', cause: 'parked', sent: true }, key: 'st:5' });
  assert.equal(canceledCount(db, 24), 3, 'a person with a record, a close with its comment and a Backlog write are right');
  db.upsertTicket({ id: 'S-2', source: 'linear', title: 'S-2', job: 'ship' });
  db.startRun({ id: 'r-S-2', ticket: 'S-2', job: 'ship', lane: 'main' });
  db.moveRun('r-S-2', ['running'], 'cancelled');
  assert.equal(canceledCount(db, 24), 5, 'a run cancelled with no cause whose ticket was not parked (and the stop it wrote has no cause either)');
  db.addEntry({ ticket: 'S-2', kind: 'park', body: { run: 'r-S-2', text: PARK_TEXT }, key: 'park:r-S-2' });
  assert.equal(canceledCount(db, 24), 4, 'a parked ticket is right');
  db.addEntry({ ticket: 'S-2', kind: 'stage', body: { stage: 'stopped', cause: 'run' }, key: 'stage:S-2:stopped:2' });
  assert.equal(canceledCount(db, 24), 5, 'a stop with another cause');
});

// Every status write goes through writeStatus: no other file calls an adapter's moveTo.
test('no file but src/status-write.mjs calls moveTo', () => {
  const calls = [];
  const walk = dir => { for (const n of readdirSync(dir)) { const p = join(dir, n); if (statSync(p).isDirectory()) walk(p); else if (p.endsWith('.mjs')) {
    readFileSync(p, 'utf8').split('\n').forEach((line, i) => { if (/moveTo\s*\??\.?\(/.test(line) && !/^\s*(\/\/|async moveTo\()/.test(line) && p !== join('src', 'status-write.mjs')) calls.push(`${p}:${i + 1}`); }); } } };
  for (const d of ['src', 'adapters', 'bin']) walk(d);
  assert.deepEqual(calls, []);
});
