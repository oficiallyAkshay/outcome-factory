// An outcome review and a proof check run on the engine machine alone, and each holds one slot of it and one of its work stream
// (src/job-kinds.json here). A done report, a filing run and a watcher's look stay side jobs under the setting sideJobs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { explainer, usage, idealPlan, hereFirst, sideRuns } from '../src/router.mjs';
import { cells, cellView, roomFar, roomHere, seats, takeCell } from '../src/place.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';
import { dueProofs } from '../src/proof-schedule.mjs';
import { PROOF_JOB } from '../src/proof-read.mjs';
import { CELL } from '../src/burst.mjs';
import { validate } from '../src/schema.mjs';
import { filed } from './fixtures/filed.mjs';

const agentBook = id => ({ id, steps: [{ id: 'go', kind: 'agent', index: `/${id}.md` }] });
const T = (id, job, o = {}) => ({ id, source: 'local', title: id, job, intent: 'open', repo: 'r', blockers: [], labels: [], ...o });
const until = async (ok, ms = 4000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await new Promise(r => setTimeout(r, 5)); return ok(); };

// A controller whose agent steps wait until the test ends them, by ticket and job.
function world({ slots = 1, lanes, remoteSlots, db = open(':memory:') } = {}) {
  const going = new Map();
  const run = a => new Promise(ok => { const key = `${a.ticket.id} ${db.run(a.run).job}`; going.set(key, r => { going.delete(key); ok({ status: 'done', result: 'ok', ...r }); }); });
  const adapters = { agent: { ...(remoteSlots && { remoteSlots }), run } };
  const all = lanes ?? [{ id: 'main', catchAll: true, slots }];
  const ctl = createController(db, { lanes: all, slots, runbooks: { build: agentBook('build'), review: agentBook('review'), [PROOF_JOB]: agentBook(PROOF_JOB) }, adapters, code: {}, waits: {}, minFreeGb: 0, disk: () => 1e12 });
  const L = layoutOf(all, slots, []);
  const add = (id, job, o) => { db.upsertTicket(T(id, job, o)); filed(db, id); };
  const running = (job = null) => db.runs().filter(r => r.state === 'running' && (!job || r.job === job)).map(r => r.ticket).sort();
  // A proof check of an outcome that is due. The outcome has an open ticket held by hand, so no review of its own starts.
  const due = (id, at) => { db.upsertTicket(T(id, 'review')); db.upsertTicket(T(`${id}-k`, 'build', { parent: id, intent: 'held' })); db.kvJson(`proofsched:pending:${id}`, { at, lines: [1] }); };
  // Ends one agent step and waits until its run is done; the others go on.
  const end = async key => {
    assert.ok(await until(() => going.has(key)), `${key} did not start`);
    const [ticket, job] = key.split(' '), run = db.runsOf(ticket).find(r => r.job === job && r.state === 'running').id;
    going.get(key)();
    assert.ok(await until(() => db.run(run).state !== 'running' && !ctl.live().includes(run)), `${key} did not end`);
  };
  return { db, ctl, L, add, due, end, running, going };
}
const inUse = w => [usage(w.db, w.L).main, cells(w.db)["local"].length];

test('134 due proof checks with 3 machine slots run 3 at a time, oldest first, and all end', async () => {
  const w = world({ slots: 3 }), ids = Array.from({ length: 134 }, (_, i) => `p${String(i).padStart(3, '0')}`);
  ids.forEach((id, i) => w.due(id, 1000 + i));
  await w.ctl.tick();
  assert.deepEqual(w.running(PROOF_JOB), ids.slice(0, 3));
  assert.match(w.db.kv('proofsched:heldon:p003'), /no free slot/);
  let ended = 0, most = 0;
  for (let pass = 0; pass < 100 && ended < ids.length; pass++) {
    const now = [...w.going.keys()];
    most = Math.max(most, w.running().length);
    for (const key of now) await w.end(key);
    ended += now.length;
    await w.ctl.tick();
    assert.ok(await until(() => w.going.size === w.running().length));
  }
  assert.deepEqual([most, w.db.runs().filter(r => r.job === PROOF_JOB && r.state === 'done').length], [3, 134]);
});

test('a review and a proof check each take a slot of their work stream and of this machine', async () => {
  const w = world({ slots: 3 });
  w.add('r1', 'review');
  w.due('p1', 1);
  await w.ctl.tick();
  assert.deepEqual([w.running('review'), w.running(PROOF_JOB), inUse(w)], [['r1'], ['p1'], [2, 2]]);
  assert.deepEqual(sideRuns(w.db), [], 'neither is a side job');
  const view = cellView(w.db, { remote: null, total: 3, side: 3 });
  assert.deepEqual([view["local"].filter(Boolean).length, view.side.runs], [2, []]);
  w.add('b1', 'build'); w.add('b2', 'build');
  await w.ctl.tick();
  assert.equal(w.running('build').length, 1, 'one slot is left for a build');
});

test('a work stream with 0 slots reads no proof, but a check the owner asked for takes a machine slot', async () => {
  const w = world({ slots: 1, lanes: [{ id: 'off', slots: 0, key: 'repo', values: ['r'] }, { id: 'main', catchAll: true, slots: 1 }] });
  for (const [id, manual] of [['p1', true], ['p2', true]]) { w.due(id, id === 'p1' ? 1 : 2); w.db.kvJson(`proofsched:pending:${id}`, { at: id === 'p1' ? 1 : 2, lines: [1], manual }); }
  await w.ctl.tick();
  assert.deepEqual(w.running(PROOF_JOB), ['p1']);
  assert.equal(dueProofs(w.db).length, 2);
  assert.equal(w.db.kv('proofsched:heldon:p2'), 'no free slot on this machine');
});

test('a waiting proof check and a waiting review start before a new build of their stream, and stop no build', async () => {
  for (const kind of [PROOF_JOB, 'review']) {
    const w = world({ slots: 1 });
    w.add('b1', 'build');
    await w.ctl.tick();
    // The new build is more urgent in neither: it was filed first, so it is first in turn.
    w.add('b2', 'build');
    if (kind === 'review') w.add('x1', 'review'); else w.due('x1', 1);
    await w.ctl.tick();
    assert.deepEqual([w.running('build'), w.running(kind)], [['b1'], []], `${kind} waits for the slot`);
    assert.equal(w.db.runs().filter(r => r.end_reason === 'withdrawn').length, 0);
    await w.end('b1 build');
    await w.ctl.tick();
    assert.deepEqual([w.running(kind), w.running('build')], [['x1'], []]);
  }
});

test('an urgent review stops no build, and waits for a slot', async () => {
  const w = world({ slots: 1 });
  w.add('b1', 'build');
  await w.ctl.tick();
  w.add('r1', 'review', { priority: 1 });
  await w.ctl.tick();
  await w.ctl.tick();
  assert.deepEqual([w.running('build'), w.running('review')], [['b1'], []]);
  assert.equal(w.db.runs().filter(r => r.end_reason === 'withdrawn').length, 0);
  assert.equal(hereFirst(w.db, { ...w.L, seat: seats(w.db, { remote: null, total: 1 }) }).count, 0, 'no slot is free for it');
  assert.match(explainer(w.db, w.L)(w.db.ticket('r1')), /in main, 1 slot/);
});

test('a review or a proof check that an engine restart cut takes a slot again before it works', async () => {
  const w = world({ slots: 1 });
  const begin = (id, job) => { w.db.upsertTicket(T(id, 'review')); filed(w.db, id); assert.ok(w.db.startRun({ id: `${id}#1`, ticket: id, job, lane: 'main', ttl: 600_000, runbook: agentBook(job) })); w.db.moveRun(`${id}#1`, ['running'], 'interrupted'); };
  begin('r1', 'review'); begin('r2', 'review'); begin('p1', PROOF_JOB);
  await w.ctl.tick();
  assert.equal(w.running().length, 1);
  assert.equal(['r1#1', 'r2#1', 'p1#1'].filter(id => w.db.run(id).state === 'interrupted').length, 2);
});

test('a review that goes back to work after a wait takes a slot, and waits while there is none', async () => {
  const w = world({ slots: 1 });
  w.add('b1', 'build');
  await w.ctl.tick();
  w.db.upsertTicket(T('r2', 'review')); filed(w.db, 'r2');
  assert.ok(w.db.startRun({ id: 'r2#1', ticket: 'r2', job: 'review', lane: 'main', ttl: 600_000, runbook: agentBook('review') }));
  w.db.setStep('r2#1', 'review/go', 'waiting', { kind: 'retry', retry: 1, error: 'x', until: { kind: 'time', at: w.db.now() - 1 } });
  w.db.moveRun('r2#1', ['running'], 'waiting');
  w.add('b2', 'build');
  await w.ctl.tick();
  assert.deepEqual([w.db.run('r2#1').state, w.running('build')], ['waiting', ['b1']]);
  await w.end('b1 build');
  await w.ctl.tick();
  assert.deepEqual([w.db.run('r2#1').state, w.running('build')], ['running', []], 'the review goes on before the new build');
});

test('with remote slots, a review and a proof check run only here, never past the local slots', async () => {
  const remote = remoteOf({ cmd: ['x'], slots: 2, repos: ['r'] }), w = world({ slots: 3, remoteSlots: remote });
  w.add('r1', 'review'); w.add('r2', 'review');
  w.due('p1', 1); w.due('p2', 2);
  await w.ctl.tick();
  await w.ctl.tick();
  assert.deepEqual([w.running(), cells(w.db)["local"].length, cells(w.db).remote.length], [['p1'], 1, 0]);
  assert.equal(w.db.kv(`${PLACE}${w.db.runsOf('p1')[0].id}`), null);
  await w.end(`p1 ${PROOF_JOB}`);
  await w.ctl.tick();
  assert.deepEqual([w.running(), cells(w.db).remote.length], [['r1'], 0], 'a waiting review goes before the next proof check');
});

test('the setting sideJobs takes a whole number from 1', () => {
  assert.equal(validate('config', { db: 'x', sideJobs: 0 }).length, 1);
  assert.deepEqual(validate('config', { db: 'x', sideJobs: 5 }), []);
});

test('the withdraw plan picks no new review, so a waiting one stops no running work', () => {
  const db = open(':memory:');
  db.upsertTicket(T('r1', 'review')); filed(db, 'r1');
  const L = layoutOf([{ id: 'main', catchAll: true, slots: 1 }], 1, []);
  assert.equal(idealPlan(db, L).picks.length, 0);
});

test('a review that an earlier version sent to another machine keeps its cell there until it ends', () => {
  const db = open(':memory:'), remote = { ...remoteOf({ cmd: ['x'], slots: 2, repos: ['r'] }), jobNeeds: { review: ['board-data'] } };
  for (const id of ['r1', 'r2', 'r3']) { db.upsertTicket(T(id, 'review')); assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'review', lane: 'main', ttl: 600_000, runbook: agentBook('review') })); }
  db.kv(`${PLACE}r1#1`, 'remote');
  db.kv(`${CELL}c1`, JSON.stringify({ id: 'c1', state: 'up', url: 'c1.example.invalid', startedAt: 1, upAt: 1, idleSince: 1, run: null }));
  assert.ok(takeCell(db, 'r2#1'));
  const c = cells(db);
  assert.deepEqual([c.remote.map(r => r.ticket), c.burst.map(r => r.ticket), c["local"].map(r => r.ticket)], [['r1'], ['r2'], ['r3']]);
  assert.equal(roomFar(db, db.run('r1#1'), { remote }), true, 'it goes on there');
  assert.equal(roomHere(db, db.run('r3#1'), { remote, total: 3 }), true, 'it does not wait for the slot it holds');
  db.upsertTicket(T('r4', 'review'));
  assert.equal(seats(db, { remote, total: 3 })(db.ticket('r4')), null, 'a new review waits for the local slot');
  assert.equal(seats(db, { remote, total: 4 })(db.ticket('r4')), 'local');
});
