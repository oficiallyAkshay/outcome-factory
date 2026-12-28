// Every cancelled run stores its cause; only a failed blocker raises a blocker question; the stops count reads the rest (docs/reference/stops.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';
import { cancelRun } from '../src/runner.mjs';
import { CAUSES } from '../src/stage.mjs';
import { unstick } from '../src/unstick.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { noCauseCount, markSince } from '../src/stops-count.mjs';

const T = (id, o = {}) => ({ id, source: 'local', title: id, job: 'ship', outcome: id, ...o });
const runbooks = { ship: { id: 'ship', steps: [{ id: 'merge', kind: 'wait', until: 'merged' }] } };
const lanes = [{ id: 'main', catchAll: true, slots: 2 }];
const L = layoutOf([{ id: 'oss', slots: 3, mode: 'live' }], 3, []);

function ticketRun(db, id, to = 'running') {
  db.upsertTicket(T(id));
  assert.ok(db.startRun({ id: `r-${id}`, ticket: id, job: 'ship', lane: 'main' }));
  if (to === 'waiting') assert.ok(db.moveRun(`r-${id}`, ['running'], 'waiting'));
  return `r-${id}`;
}

test('the list has no "other" and holds the hold codes', () => {
  assert.ok(!CAUSES.includes('other'));
  for (const c of ['heat', 'order', 'pause', 'restart', 'person', 'ended', 'renumbered', 'sign', 'blocker', 'outcome', 'waits', 'moved', 'fix', 'parked', 'settled',
    'stage', 'tracker', 'intent', 'gate', 'tworepos', 'unknownrepo', 'nojob', 'norepo', 'unfiled', 'kids', 'billing', 'question', 'fixes', 'watch']) assert.ok(CAUSES.includes(c), c);
});

test('moveRun stores a cause on every cancel, refuses one off the list, and fills none by default', () => {
  const db = open(':memory:');
  const a = ticketRun(db, 'A-1');
  assert.throws(() => db.moveRun(a, ['running'], 'cancelling', { by: 'other' }), /on the list/);
  assert.equal(db.run(a).state, 'running');
  assert.ok(db.moveRun(a, ['running'], 'cancelling', { by: 'ended' })); // no end reason, still stored
  assert.ok(db.moveRun(a, ['cancelling'], 'cancelled')); // keeps it
  assert.equal(db.run(a).withdrawn_by, 'ended');
  const b = ticketRun(db, 'B-1');
  assert.ok(db.moveRun(b, ['running'], 'cancelled'));
  assert.equal(db.run(b).withdrawn_by, null, 'a cancel that names none stores none');
});

for (const cause of ['pause', 'restart', 'order', 'heat']) {
  test(`a cancel with cause ${cause} leaves the ticket ready and stores the cause; the same cancel with none stores none`, () => {
    const db = open(':memory:');
    const id = ticketRun(db, 'C-1', 'waiting');
    assert.deepEqual(cancelRun(db, id, { cause }), { ok: true, state: 'cancelled' });
    assert.equal(db.run(id).withdrawn_by, cause);
    assert.equal(db.run(id).end_reason, 'withdrawn');
    assert.equal(db.ticket('C-1').stage, 'ready', 'withdrawn is no stop');
    assert.deepEqual(cancelRun(db, id, { cause: cause === 'pause' ? 'heat' : 'pause' }), { ok: true, state: 'cancelled' });
    assert.equal(db.run(id).withdrawn_by, cause, 'a second cancel keeps the first cause');
    const none = ticketRun(db, 'C-2', 'waiting');
    cancelRun(db, none);
    assert.equal(db.run(none).withdrawn_by, null);
    assert.equal(db.ticket('C-2').stage, 'new', 'a cancel with no cause parks the ticket: it is no stop');
    assert.equal(db.ticket('C-2').intent, 'held');
  });
}

test('a running withdrawal in flight keeps its cause when a person cancels it', () => {
  const db = open(':memory:');
  const id = ticketRun(db, 'D-1');
  assert.ok(db.moveRun(id, ['running'], 'cancelling', { reason: 'withdrawn', by: 'heat' }));
  cancelRun(db, id, { person: true });
  assert.equal(db.run(id).withdrawn_by, 'heat');
  assert.equal(db.run(id).end_reason, 'withdrawn', 'it ends withdrawn and keeps its own cause; the ticket is parked');
  assert.equal(db.ticket('D-1').intent, 'held');
});

test('a renumbered ticket stores its cause too', () => {
  const db = open(':memory:');
  const id = ticketRun(db, 'E-1');
  db.upsertTicket(T('E-2'));
  assert.ok(db.startRun({ id: 'r-E-2', ticket: 'E-2', job: 'ship', lane: 'main' }));
  db.renumber('E-1', 'E-2');
  assert.equal(db.run(id).withdrawn_by, 'renumbered');
});

// A blocker's question: only a failure raises it.
const chain = () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O', source: 'local', title: 'O', job: 'review', repo: 'web' });
  db.upsertTicket({ id: 'B-1', parent: 'O', source: 'local', title: 'B-1', job: 'build', repo: 'web', blockers: [] });
  db.upsertTicket({ id: 'W-1', parent: 'O', source: 'local', title: 'W-1', job: 'build', repo: 'web', blockers: ['B-1'] });
  return db;
};
const endRun = (db, id, state, by) => {
  db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'oss', ttl: 60_000, owner: 't' });
  db.moveRun(`${id}#1`, ['running'], state, by ? { by } : {}); db.refreshStage(id);
};

test('a waiter behind a blocker whose run was cancelled, or that has no run, gets no question; behind a failed one it gets one', async () => {
  const rules = { repos: ['web'] };
  const cancelledBlocker = chain();
  endRun(cancelledBlocker, 'B-1', 'cancelled', 'pause');
  assert.equal(cancelledBlocker.ticket('B-1').stage, 'stopped');
  await unstick(cancelledBlocker, L, {}, rules);
  assert.equal(cancelledBlocker.openQuestionIds().length, 0, 'a cancelled run asks nothing');

  const noRun = chain();
  noRun.upsertTicket({ id: 'B-1', source: 'local', intent: 'held' });
  await unstick(noRun, L, {}, rules);
  assert.equal(noRun.openQuestionIds().length, 0, 'no run asks nothing');

  const failed = chain();
  endRun(failed, 'B-1', 'failed');
  await unstick(failed, L, {}, rules);
  assert.equal(failed.openQuestionIds().length, 1);
  assert.match(JSON.stringify(failed.openQuestion('W-1').body), /its last run failed/);
});

test('an open blocker question whose blocker is not failed closes with the note the rule writes', async () => {
  const rules = { repos: ['web'] };
  const db = chain();
  endRun(db, 'B-1', 'failed');
  await unstick(db, L, {}, rules);
  const round = db.openQuestion('W-1').round;
  db.startRun({ id: 'B-1#2', ticket: 'B-1', job: 'build', lane: 'oss', ttl: 60_000, owner: 't' });
  db.moveRun('B-1#2', ['running'], 'cancelled', { by: 'pause' }); db.refreshStage('B-1');
  await unstick(db, L, {}, rules);
  assert.equal(db.openQuestion('W-1'), null);
  assert.match(db.entries('W-1', 'note').find(e => e.key === `settled:W-1:${round}`).body.text, /no longer holds it/);
});

// The API and the controller.
async function served(t, { caller = async () => null } = {}) {
  let n = 1000;
  const db = open(':memory:', { now: () => ++n });
  const c = createController(db, { lanes, slots: 2, runbooks, waits: { merged: () => false } });
  const api = createApi(db, { token: 'k', caller });
  await new Promise(ok => api.listen(0, '127.0.0.1', ok));
  t.after(() => api.close());
  const post = (id, body) => fetch(`http://127.0.0.1:${api.address().port}/api/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST', headers: { authorization: 'Bearer k' }, ...(body !== undefined && { body: JSON.stringify(body) }) });
  return { db, c, post };
}

test('POST cancel with a cause ends the run withdrawn under it with no stop; a value off the list answers 400', async t => {
  const { db, c, post } = await served(t);
  const id = ticketRun(db, 'F-1', 'waiting');
  assert.equal((await post(id, { cause: 'other' })).status, 400);
  assert.equal((await post(id, { cause: 'person' })).status, 400, 'person is never named by a caller');
  assert.equal((await post(id, { cause: 'pause' })).status, 200);
  await c.tick(); await c.settle();
  assert.equal(db.run(id).withdrawn_by, 'pause');
  assert.notEqual(db.ticket('F-1').stage, 'stopped');
  assert.equal((await post(id, { cause: 'pause' })).status, 200, 'a repeat is the same success');
  assert.equal(db.run(id).withdrawn_by, 'pause');
});

test("a build session's cancel with no cause answers 400; with a cause it goes through", async t => {
  const { db, c, post } = await served(t, { caller: async () => ({ run: 'x#1', by: 'header' }) });
  const id = ticketRun(db, 'G-1', 'waiting');
  assert.equal((await post(id)).status, 400);
  assert.equal(db.run(id).state, 'waiting');
  assert.equal((await post(id, { cause: 'restart' })).status, 200);
  await c.tick(); await c.settle();
  assert.equal(db.run(id).withdrawn_by, 'restart');
});

test('a person\'s cancel stores `person` with its action record', async t => {
  const { db, c, post } = await served(t);
  const id = ticketRun(db, 'H-1', 'waiting');
  assert.equal((await post(id)).status, 200);
  await c.tick(); await c.settle();
  assert.equal(db.run(id).withdrawn_by, 'person');
  const e = db.entries('H-1', 'person').find(x => x.key === `person:${id}`);
  assert.equal(e.body.source, 'api');
  assert.equal(db.ticket('H-1').stage, 'new', 'a person\'s cancel parks the ticket: it is no stop');
});

test('a ticket a person cancelled in the tracker stores `person` with a record; a close stores `ended`', async () => {
  let n = 1000;
  const db = open(':memory:', { now: () => ++n });
  const c = createController(db, { lanes, slots: 2, runbooks, waits: { merged: () => false } });
  const a = ticketRun(db, 'I-1', 'waiting'), b = ticketRun(db, 'I-2', 'waiting');
  for (const [id, intent] of [['I-1', 'cancelled'], ['I-2', 'closed']]) db.addEvent({ key: `x:${id}`, source: 'linear', type: 'ticket.upsert', ticket: id, payload: { id, intent } });
  await c.tick(); await c.settle();
  assert.equal(db.run(a).withdrawn_by, 'person');
  assert.ok(db.entries('I-1', 'person').some(x => x.key === `person:${a}`));
  assert.ok(['ended', null].includes(db.run(b).withdrawn_by));
});

// The count, on rows shaped like 2026-12-23: a cancel with no cause, a blocker question on a paused blocker.
test('the stops count reads above 0, and each of its parts adds to it', async () => {
  const rules = { repos: ['web'] };
  const db = chain();
  markSince(db);
  const base = noCauseCount(db, 24);
  assert.equal(base, 1, 'no run has been cancelled with a listed cause yet');
  // a cancel with a listed cause removes the last part
  const ok = ticketRun(db, 'P-1'); db.moveRun(ok, ['running'], 'cancelled', { by: 'pause' });
  assert.equal(noCauseCount(db, 24), 0);
  // 1. a cancel with no cause
  const bare = ticketRun(db, 'P-2'); db.moveRun(bare, ['running'], 'cancelled');
  assert.equal(noCauseCount(db, 24), 1);
  // 2. a person cause with no action record
  const lone = ticketRun(db, 'P-3'); db.moveRun(lone, ['running'], 'cancelled', { by: 'person' });
  assert.equal(noCauseCount(db, 24), 2);
  db.addEntry({ ticket: 'P-3', kind: 'person', key: `person:${lone}`, body: { run: lone, source: 'api' } });
  assert.equal(noCauseCount(db, 24), 1);
  // 3. a blocker question on a blocker that did not fail: asked while it failed, then its run was paused
  endRun(db, 'B-1', 'failed');
  await unstick(db, L, {}, rules);
  assert.equal(noCauseCount(db, 24), 1, 'a failed blocker is a right question');
  db.startRun({ id: 'B-1#2', ticket: 'B-1', job: 'build', lane: 'oss', ttl: 60_000, owner: 't' });
  db.moveRun('B-1#2', ['running'], 'cancelled', { by: 'pause' });
  assert.equal(noCauseCount(db, 24), 2);
  // records before the rule started count nothing
  db.kv('stop-causes-since', String(db.now() + 10_000));
  assert.equal(noCauseCount(db, 24), 1);
});

test('a database it cannot read prints no number and exits 1', async () => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'stops-'));
  writeFileSync(join(dir, 'x.db'), 'this is not a database file, only text that is long enough to be read as a bad header'.repeat(80));
  writeFileSync(join(dir, 'of.json'), JSON.stringify({ db: 'x.db' }));
  try {
    const r = spawnSync(process.execPath, ['bin/of.mjs', 'stops', '--no-cause', '--config', join(dir, 'of.json')], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.equal(r.stdout.trim(), '');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a renumber that cancels the old open run writes a stopped entry and the inputs record', () => {
  const db = open(':memory:');
  const id = ticketRun(db, 'F-1');
  db.upsertTicket(T('F-2'));
  assert.ok(db.startRun({ id: 'r-F-2', ticket: 'F-2', job: 'ship', lane: 'main' }));
  db.renumber('F-1', 'F-2');
  const r = db.run(id);
  assert.equal(r.state, 'cancelled');
  assert.ok(r.inputs, 'the run keeps the record of its inputs');
  assert.equal(db.entries('F-2').filter(e => e.kind === 'stopped' && e.body.run === id).length, 1);
});

test('startRun refuses a missing ticket and a closed one', () => {
  const db = open(':memory:');
  assert.equal(db.startRun({ id: 'x#1', ticket: 'NONE-1', job: 'ship' }), false);
  db.upsertTicket(T('G-1'));
  db.upsertTicket({ id: 'G-1', source: 'local', intent: 'closed' });
  assert.equal(db.startRun({ id: 'x#2', ticket: 'G-1', job: 'ship' }), false);
  assert.equal(db.run('x#2'), undefined);
});
