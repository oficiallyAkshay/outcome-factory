// Side jobs (src/job-kinds.json): an outcome review and a proof check run on this machine beside the slots. They hold no slot, one
// limit of their own (the setting sideJobs) says how many run at once, and a full limit is the reason on the card.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { explainer, usage, idealPlan, hereFirst, sideRuns } from '../src/router.mjs';
import { cells, cellView, roomFar, roomHere, seats, takeCell } from '../src/place.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';
import { recordStop } from '../src/restart-gate.mjs';
import { CELL } from '../src/burst.mjs';
import { validate } from '../src/schema.mjs';
import { filed } from './fixtures/filed.mjs';

const agentBook = id => ({ id, steps: [{ id: 'go', kind: 'agent', index: `/${id}.md` }] });
const T = (id, job, o = {}) => ({ id, source: 'local', title: id, job, intent: 'open', repo: 'r', blockers: [], labels: [], ...o });
const until = async (ok, ms = 4000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await new Promise(r => setTimeout(r, 5)); return ok(); };

// A controller whose agent steps wait until the test ends them by ticket.
function world({ slots = 1, sideJobs, remoteSlots } = {}) {
  const db = open(':memory:'), going = new Map();
  const adapters = { agent: { ...(remoteSlots && { remoteSlots }), run: a => new Promise(ok => going.set(a.ticket.id, r => { going.delete(a.ticket.id); ok({ status: 'done', result: 'ok', ...r }); })) } };
  const ctl = createController(db, { lanes: [{ id: 'main', catchAll: true, slots }], slots, ...(sideJobs && { sideJobs }), runbooks: { build: agentBook('build'), review: agentBook('review') }, adapters, code: {}, waits: {}, minFreeGb: 0, disk: () => 1e12 });
  const L = { ...layoutOf([{ id: 'main', catchAll: true, slots }], slots, []), ...(sideJobs && { side: sideJobs }) };
  const running = job => db.runsIn('running').filter(r => r.job === job).map(r => r.ticket).sort();
  const add = (id, job, o) => { db.upsertTicket(T(id, job, o)); if (job === 'review') filed(db, id); };
  return { db, ctl, going, L, running, add, end: async id => { await until(() => going.has(id)); going.get(id)(); await until(() => !db.openRuns().some(r => r.ticket === id)); } };
}

test('reviews start while builds hold every slot, three at once, and the fourth says what it waits for', async () => {
  const w = world();
  w.add('b1', 'build'); w.add('b2', 'build');
  await w.ctl.tick();
  assert.equal(w.running('build').length, 1);
  for (const id of ['r1', 'r2', 'r3', 'r4']) w.add(id, 'review');
  await w.ctl.tick();
  assert.equal(w.running('review').length, 3, 'the limit when the settings give none');
  assert.equal(w.running('build').length, 1, 'no build is stopped and none more starts');
  assert.deepEqual(usage(w.db, w.L), { main: 1 }, 'a review holds no slot of its lane');
  assert.deepEqual([cells(w.db)["local"].length, sideRuns(w.db).length], [1, 3]);
  const left = ['r1', 'r2', 'r3', 'r4'].find(id => !w.running('review').includes(id)), say = explainer(w.db, w.L);
  assert.match(say(w.db.ticket(left)), /^waits: 3 of 3 side jobs run on this machine now \(the setting sideJobs\)\. It needs no slot/);
  const build = ['b1', 'b2'].find(id => !w.running('build').includes(id));
  assert.match(say(w.db.ticket(build)), /^1st in main, 1 slot/, 'the waiting review stands in no line for a slot');
  await w.end(w.running('review')[0]);
  await w.ctl.tick();
  assert.ok(w.running('review').includes(left), 'it starts when one ends');
  const view = cellView(w.db, { remote: null, total: 1, side: 3 });
  assert.deepEqual([view["local"].length, view.side.limit, view.side.runs.map(r => r.job)], [1, 3, ['review', 'review', 'review']], 'shown apart from the slots');
});

test('the setting sideJobs is live, and 0 is refused', async () => {
  const w = world({ sideJobs: 1 });
  for (const id of ['r1', 'r2', 'r3']) w.add(id, 'review');
  await w.ctl.tick();
  assert.equal(w.running('review').length, 1);
  w.ctl.configure({ sideJobs: 2 });
  await w.ctl.tick();
  assert.equal(w.running('review').length, 2);
  assert.equal(validate('config', { db: 'x', sideJobs: 0 }).length, 1);
  assert.deepEqual(validate('config', { db: 'x', sideJobs: 5 }), []);
});

test('an urgent review past the limit stops no build and keeps no local slot free', async () => {
  const w = world({ slots: 2, sideJobs: 1 });
  w.add('b1', 'build'); w.add('r1', 'review');
  await w.ctl.tick();
  w.add('r2', 'review', { priority: 1 });
  const fresh = idealPlan(w.db, w.L);
  assert.ok(!fresh.picks.some(p => p.ticket.id === 'r2'));
  const seat = seats(w.db, { remote: null, total: 2 });
  assert.equal(hereFirst(w.db, { ...w.L, side: 5, seat }).count, 0, 'no local slot is reserved for it');
  await w.ctl.tick();
  assert.deepEqual([w.running('build'), w.running('review')], [['b1'], ['r1']]);
  assert.equal(w.db.runs().filter(r => r.end_reason === 'withdrawn').length, 0);
});

test('a lane with no slot starts no review, and a review stopped for order starts again while the holder still runs', async () => {
  const db = open(':memory:'), at = slots => layoutOf([{ id: 'main', slots, key: 'repo', values: ['r'] }, { id: 'rest', catchAll: true, slots: 1 }], 2, []);
  db.upsertTicket(T('r1', 'review')); filed(db, 'r1');
  assert.equal(idealPlan(db, at(0)).picks.length, 0);
  assert.deepEqual(idealPlan(db, at(1)).picks.map(p => [p.ticket.id, p.side]), [['r1', true]]);
  const w = world();
  w.add('b1', 'build');
  await w.ctl.tick();
  w.add('r1', 'review');
  await w.ctl.tick();
  const run = w.db.runsOf('r1')[0], stop = (r, by, on, extra) => { recordStop(w.db, r, by, on, extra); w.db.moveRun(r.id, ['running'], 'cancelled', { reason: 'withdrawn', by }); };
  stop(run, 'order', [w.db.runsOf('b1')[0].id], { slots: 1, rank: 0, priority: 0 });
  await w.ctl.tick();
  assert.deepEqual([w.running('build'), w.db.runsOf('r1').map(r => r.state)], [['b1'], ['cancelled', 'running']]);
  // The restart rule still judges a review: it is no job on its own clock.
  stop(w.db.runsOf('r1')[1], 'waits', ['C']);
  await w.ctl.tick();
  assert.equal(w.db.runsOf('r1').length, 2, 'nothing it waited for ended');
});

test('a review that an earlier version sent to another machine keeps its cell there until it ends', () => {
  const db = open(':memory:'), remote = { ...remoteOf({ cmd: ['x'], slots: 1, repos: ['r'] }), jobNeeds: { review: ['board-data'] } };
  for (const id of ['r1', 'r2', 'r3']) { db.upsertTicket(T(id, 'review')); assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'review', lane: 'main', ttl: 600_000, runbook: agentBook('review') })); }
  db.kv(`${PLACE}r1#1`, 'remote');
  db.kv(`${CELL}c1`, JSON.stringify({ id: 'c1', state: 'up', url: 'c1.example.invalid', startedAt: 1, upAt: 1, idleSince: 1, run: null }));
  assert.ok(takeCell(db, 'r2#1'));
  const c = cells(db);
  assert.deepEqual([c.remote.map(r => r.ticket), c.burst.map(r => r.ticket), c["local"]], [['r1'], ['r2'], []]);
  assert.deepEqual(sideRuns(db).map(r => r.ticket), ['r3'], 'only the one here counts under the limit');
  assert.equal(roomFar(db, db.run('r1#1'), { remote }), true, 'it goes on there');
  assert.equal(roomHere(db, db.run('r3#1'), { remote, total: 1 }), true, 'no local slot is asked');
  db.upsertTicket(T('b1', 'build'));
  assert.equal(seats(db, { remote, total: 2 })(db.ticket('b1')), null, 'the taken cells take no build, and a build another place may host never takes this Mac');
  assert.equal(seats(db, { remote, total: 1 })(db.ticket('r1')), 'local', 'its next run is here, with no local slot free');
});

test('a review that goes back to work, or that a restart cut, asks the limit and no slot', async () => {
  const w = world({ sideJobs: 1 });
  w.add('b1', 'build'); w.add('r1', 'review');
  await w.ctl.tick();
  assert.deepEqual([w.running('build'), w.running('review')], [['b1'], ['r1']]);
  w.db.upsertTicket(T('r2', 'review')); filed(w.db, 'r2');
  assert.ok(w.db.startRun({ id: 'r2#1', ticket: 'r2', job: 'review', lane: 'main', ttl: 600_000, runbook: agentBook('review') }));
  w.db.setStep('r2#1', 'review/go', 'waiting', { kind: 'retry', retry: 1, error: 'x', until: { kind: 'time', at: w.db.now() - 1 } });
  w.db.moveRun('r2#1', ['running'], 'waiting');
  await w.ctl.tick();
  assert.equal(w.db.run('r2#1').state, 'waiting', 'the limit is full');
  await w.end('r1');
  await w.ctl.tick();
  assert.equal(w.db.run('r2#1').state, 'running', 'it goes on while the build holds the one slot');
  // Another engine process ended with two reviews at work: both are interrupted, and one goes on.
  for (const id of ['r3', 'r4']) {
    w.db.upsertTicket(T(id, 'review')); filed(w.db, id);
    assert.ok(w.db.startRun({ id: `${id}#1`, ticket: id, job: 'review', lane: 'main', ttl: 600_000, runbook: agentBook('review') }));
    w.db.moveRun(`${id}#1`, ['running'], 'interrupted');
  }
  await w.ctl.tick();
  assert.deepEqual(['r3#1', 'r4#1'].map(id => w.db.run(id).state), ['interrupted', 'interrupted']);
  await w.end('r2');
  await w.ctl.tick();
  assert.deepEqual(['r3#1', 'r4#1'].map(id => w.db.run(id).state).sort(), ['interrupted', 'running']);
  assert.deepEqual(w.running('build'), ['b1']);
});
