// A run withdrawn by a move ends with a whole save entry, or with a saved:<run> alarm while its folder is kept (src/controller.mjs recordSaved),
// and a ticket that just moved from one repository to another is not moved straight back (src/runner.mjs applyRepoMove, the bounce check).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { runJob } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { filed } from './fixtures/filed.mjs';

const REVIEW = { id: 'review', steps: [{ id: 'wait', kind: 'wait', until: 'never' }] };
function rig(finish) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 's', job: 'review', intent: 'open', title: 'Goal', body: '## Done when\n- It works\n' });
  filed(db, 'T-1');
  const ctl = createController(db, { lanes: [{ id: 'x', catchAll: true, slots: 1 }], slots: 1, runbooks: { review: REVIEW }, adapters: { agent: { save: async () => null, finish } } });
  return { db, ctl };
}
const stopByMove = db => {
  db.startRun({ id: 'R-1', ticket: 'T-1', job: 'review', lane: 'x' });
  assert.ok(db.moveRun('R-1', ['running'], 'cancelled', { reason: 'withdrawn', by: 'moved' }));
};
const saves = db => db.entries('T-1', 'saved').map(e => e.body);

test('a run withdrawn by a move with no folder left writes a whole entry', async () => {
  const { db, ctl } = rig(async () => null);
  stopByMove(db);
  await ctl.tick(); await ctl.settle();
  assert.deepEqual(saves(db).map(s => [s.run, s.whole, s.cause]), [['R-1', true, 'withdrawn:moved']]);
  assert.equal(db.alarms().some(a => a.key === 'saved:R-1'), false);
});

test('a run withdrawn by a move whose save was not whole raises the saved alarm and stays to be swept again', async () => {
  let n = 0;
  const { db, ctl } = rig(async () => (++n === 1 ? { head: null, files: [{ path: 'a.txt', where: 'failed' }], leftOut: [], kept: '/kept/x', commits: [], whole: false } : { head: null, files: [], leftOut: [], kept: null, commits: [], whole: true }));
  stopByMove(db);
  await ctl.tick(); await ctl.settle();
  assert.deepEqual(saves(db), [], 'no whole entry yet');
  const alarm = db.alarms().find(a => a.key === 'saved:R-1');
  assert.ok(alarm, 'the alarm is raised');
  assert.match(alarm.text, /could not be saved whole/);
});

const MAKE = { id: 'make', kind: 'agent', index: '/b.md' };
function mover(act) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'local', title: 'Serve the route', job: 'build', intent: 'open', repo: 'north' });
  const adapters = { tracker: { ...local({ db }), setRepo: async () => {} }, agent: { run: async () => act() } };
  const go = id => {
    db.startRun({ id, ticket: 'T-1', job: 'build' });
    return runJob(db, { run: id, runbook: { id: 'build', steps: [MAKE] }, ticket: db.ticket('T-1'), code: {}, waits: {}, adapters, rules: { repos: ['north', 'south'] } });
  };
  return { db, go };
}
const to = repo => () => { throw Object.assign(new Error('agent moved'), { kind: 'fatal', moved: { repo, reason: 'the other one owns it' } }); };

test('a move in each direction is applied once', async () => {
  const a = mover(to('south'));
  assert.equal((await a.go('r1')).moved, 'south');
  assert.equal(a.db.ticket('T-1').repo, 'south');
  const b = mover(to('north'));
  b.db.upsertTicket({ id: 'T-1', source: 'local', repo: 'south' }, { by: 'engine' });
  assert.equal((await b.go('r1')).moved, 'north');
  assert.equal(b.db.ticket('T-1').repo, 'north');
});

test('a move straight back is refused, noted once, and asked as one question naming both repositories', async () => {
  const w = mover(to('south'));
  assert.equal((await w.go('r1')).moved, 'south');
  const back = mover(to('north'));
  back.db.upsertTicket({ id: 'T-1', source: 'local', repo: 'south' }, { by: 'engine' });
  back.db.meta('lastmove:T-1', JSON.stringify({ from: 'north', to: 'south', said: 0 }));
  const res = await back.go('r2');
  assert.notEqual(res.state, 'withdrawn');
  assert.equal(back.db.ticket('T-1').repo, 'south', 'the label stays');
  const q = back.db.openQuestion('T-1');
  assert.ok(q, 'one question is open');
  assert.match(JSON.stringify(q.body ?? q), /north/);
  assert.match(JSON.stringify(q.body ?? q), /south/);
  assert.equal(back.db.entries('T-1', 'note').filter(e => /move-refused/.test(e.key)).length, 1);
});

test('after a person answers, the move back is allowed', async () => {
  const w = mover(to('north'));
  w.db.upsertTicket({ id: 'T-1', source: 'local', repo: 'south' }, { by: 'engine' });
  w.db.meta('lastmove:T-1', JSON.stringify({ from: 'north', to: 'south', said: 0 }));
  w.db.addEntry({ ticket: 'T-1', kind: 'answer', round: 1, key: 'a:T-1:1', body: { choice: 'Move it', text: '' } });
  assert.equal((await w.go('r2')).moved, 'north');
});

test('the save the run made at its own end is the entry, not the sweep\'s empty one', async () => {
  const { db, ctl } = rig(async () => null);
  stopByMove(db);
  db.kv('finished:R-1', JSON.stringify({ head: 'abc', files: [{ path: 'a.txt', where: 'commit' }], leftOut: [], kept: null, commits: [], whole: true }));
  await ctl.tick(); await ctl.settle();
  assert.deepEqual(saves(db).map(s => [s.head, s.files.length, s.whole]), [['abc', 1, true]]);
  assert.equal(db.kv('finished:R-1'), null);
});
