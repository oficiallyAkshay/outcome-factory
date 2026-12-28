// Side jobs (src/job-kinds.json): an outcome review and a proof check run on this machine beside the slots. They hold no slot, and
// no limit holds them back: every one that is ready starts at once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { explainer, usage, idealPlan, hereFirst, sideRuns, sideRoom } from '../src/router.mjs';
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
function world({ slots = 1, remoteSlots } = {}) {
  const db = open(':memory:'), going = new Map();
  const adapters = { agent: { ...(remoteSlots && { remoteSlots }), run: a => new Promise(ok => going.set(a.ticket.id, r => { going.delete(a.ticket.id); ok({ status: 'done', result: 'ok', ...r }); })) } };
  const ctl = createController(db, { lanes: [{ id: 'main', catchAll: true, slots }], slots, runbooks: { build: agentBook('build'), review: agentBook('review') }, adapters, code: {}, waits: {}, minFreeGb: 0, disk: () => 1e12 });
  const L = layoutOf([{ id: 'main', catchAll: true, slots }], slots, []);
  const running = job => db.runsIn('running').filter(r => r.job === job).map(r => r.ticket).sort();
  const add = (id, job, o) => { db.upsertTicket(T(id, job, o)); if (job === 'review') filed(db, id); };
  return { db, ctl, going, L, running, add, end: async id => { await until(() => going.has(id)); going.get(id)(); await until(() => !db.openRuns().some(r => r.ticket === id)); } };
}

test('every ready review starts while builds hold every slot, past the setting sideJobs', async () => {
  const w = world(), ids = Array.from({ length: 8 }, (_, i) => `r${i + 1}`);
  w.ctl.configure({ sideJobs: 1 });
  w.add('b1', 'build'); w.add('b2', 'build');
  await w.ctl.tick();
  assert.equal(w.running('build').length, 1);
  for (const id of ids) w.add(id, 'review');
  await w.ctl.tick();
  assert.deepEqual(w.running('review'), ids);
  assert.equal(w.running('build').length, 1, 'no build is stopped and none more starts');
  assert.deepEqual(usage(w.db, w.L), { main: 1 }, 'a review holds no slot of its lane');
  assert.deepEqual([cells(w.db)["local"].length, sideRuns(w.db).length, sideRoom(w.db, 3)], [1, 8, 3], 'the limit of the other side jobs counts none of them');
  const build = ['b1', 'b2'].find(id => !w.running('build').includes(id));
  assert.match(explainer(w.db, w.L)(w.db.ticket(build)), /^1st in main, 1 slot/, 'a review stands in no line for a slot');
  const view = cellView(w.db, { remote: null, total: 1, side: 3 });
  assert.deepEqual([view["local"].length, view.side.limit, view.side.runs.map(r => r.job)], [1, 3, ids.map(() => 'review')], 'shown apart from the slots');
});

test('the setting sideJobs takes a whole number from 1', () => {
  assert.equal(validate('config', { db: 'x', sideJobs: 0 }).length, 1);
  assert.deepEqual(validate('config', { db: 'x', sideJobs: 5 }), []);
});

test('an urgent review stops no build and keeps no local slot free', async () => {
  const w = world({ slots: 2 });
  w.add('b1', 'build');
  await w.ctl.tick();
  w.add('r1', 'review', { priority: 1 });
  assert.equal(hereFirst(w.db, { ...w.L, seat: seats(w.db, { remote: null, total: 2 }) }).count, 0, 'no local slot is reserved for it');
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
  assert.equal(seats(db, { remote, total: 2 })(db.ticket('b1')), null, 'the taken cells take no build, and a new build waits for them, not for this machine');
  assert.equal(seats(db, { remote, total: 1 })(db.ticket('r1')), 'local', 'its next run is here, with no local slot free');
});

test('a review that goes back to work, or that a restart cut, goes on at once and asks no slot', async () => {
  const w = world();
  w.add('b1', 'build'); w.add('r1', 'review');
  await w.ctl.tick();
  assert.deepEqual([w.running('build'), w.running('review')], [['b1'], ['r1']]);
  const begin = id => { w.db.upsertTicket(T(id, 'review')); filed(w.db, id); assert.ok(w.db.startRun({ id: `${id}#1`, ticket: id, job: 'review', lane: 'main', ttl: 600_000, runbook: agentBook('review') })); };
  begin('r2');
  w.db.setStep('r2#1', 'review/go', 'waiting', { kind: 'retry', retry: 1, error: 'x', until: { kind: 'time', at: w.db.now() - 1 } });
  w.db.moveRun('r2#1', ['running'], 'waiting');
  // Another engine process ended with two reviews at work: both are interrupted, and both go on.
  for (const id of ['r3', 'r4']) { begin(id); w.db.moveRun(`${id}#1`, ['running'], 'interrupted'); }
  await w.ctl.tick();
  assert.deepEqual(['r2#1', 'r3#1', 'r4#1'].map(id => w.db.run(id).state), ['running', 'running', 'running']);
  assert.deepEqual(w.running('build'), ['b1']);
});
