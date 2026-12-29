// The start plan asks each ticket for a place before it gives it a slot (src/router.mjs planState, L.seat; src/place.mjs seats). A
// ticket that ran only on this machine was picked while the local cells were full: it took a slot of the plan, got no place, and
// the free cells on the other machine stayed empty while a ticket that may run anywhere waited behind it. By the one rule every new
// pick goes to the other machine first, so the free cells there go in the order of the line, and a full local side holds no pick.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { cellView, seats } from '../src/place.mjs';
import { remoteOf, PLACE, DOWN, DOWN_WHY } from '../adapters/agent/remote.mjs';
import { LIMIT } from '../src/burst.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const make = { id: 'make', kind: 'code', run: 'make' };
const build = { id: 'build', steps: [make] };
// 8 remote cells and 3 local cells. The repository list (`far`) places nothing.
const remote = remoteOf({ cmd: ['runner'], slots: 8, repos: ['far'] }), total = 11;
// Two work streams by label share the machine total. The stream `pool` ranks above the stream `sys`.
const lanes = [{ id: 'pool', slots: 10, rank: 2 }, { id: 'sys', slots: 10, rank: 1 }];
const streamOf = repo => (repo === 'far' ? 'sys' : 'pool');

function rig(db) {
  const logs = [], held = []; // held: the builds this controller started, each ended by the test's last step
  const ctl = createController(db, { lanes, slots: total, runbooks: { build }, code: { make: () => new Promise(ok => held.push(() => ok({ ok: true }))) }, adapters: { agent: { remoteSlots: remote } }, log: l => logs.push(l) });
  const ready = (id, repo) => db.upsertTicket({ id, source: 'test', job: 'build', repo, outcome: `o-${repo}`, labels: [`stream:${streamOf(repo)}`] }); // each repository's tickets are one outcome
  // A build in progress: here for `near`, on the other machine for `far`.
  const run = (id, repo) => {
    ready(id, repo);
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: streamOf(repo), ttl: 600_000, runbook: build }));
    if (repo === 'far') db.kv(`${PLACE}${id}#1`, 'remote');
    return `${id}#1`;
  };
  const used = () => { const v = cellView(db, { remote, total }); return [v.local.filter(Boolean).length, v.remote.filter(Boolean).length]; };
  const why = id => explainer(db, layoutOf(lanes, total, []), { seat: () => seats(db, { remote, total }) })(db.ticket(id));
  const runs = id => db.runsOf(id).filter(r => r.state === 'running');
  const end = async () => { for (const go of held) go(); await ctl.settle(); };
  return { ctl, logs, ready, run, used, why, runs, end };
}

test('with the local cells full, the free cells of the other machine go to the picks in the order of the line', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db);
  const here = ['l1', 'l2', 'l3'].map(id => w.run(id, 'near'));
  for (const id of ['r1', 'r2', 'r3', 'r4', 'r5']) w.run(id, 'far');
  w.ready('p1', 'near'); w.ready('p2', 'near'); w.ready('s1', 'far');
  assert.deepEqual(w.used(), [3, 5], '3 of 3 local and 5 of 8 remote cells in use');
  assert.equal(w.why('p1'), 'starts next in pool');
  assert.equal(w.why('s1'), 'starts next in sys');
  assert.equal(await w.ctl.tick(), 3, 'one pass starts the three runs');
  for (const id of ['p1', 'p2', 's1']) assert.equal(db.kv(`${PLACE}${w.runs(id)[0].id}`), 'remote', `${id} on the other machine`);
  assert.deepEqual(w.used(), [3, 8]);
  // A local place frees: no new pick takes it, as no run failed on the other places.
  assert.ok(db.moveRun(here[0], ['running'], 'done'));
  w.ready('p3', 'near');
  await w.ctl.tick();
  assert.equal(db.runsOf('p3').length, 0, 'the new pick waits for the other machine');
  assert.deepEqual(w.used(), [2, 8]);
  await w.end();
});

test('a build that started is not stopped for a higher ticket with no place, and order holds among tickets with a place', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db);
  for (const id of ['l1', 'l2', 'l3']) w.run(id, 'near');
  for (const id of ['r1', 'r2', 'r3', 'r4', 'r5', 'r6']) w.run(id, 'far');
  // Two free remote cells and five tickets that may take one: the two first in line start, in their order.
  w.ready('p1', 'near'); w.ready('p2', 'near'); w.ready('s1', 'far'); w.ready('s2', 'far'); w.ready('s3', 'far');
  await w.ctl.tick();
  assert.deepEqual(['p1', 'p2', 's1', 's2', 's3'].map(id => w.runs(id).length), [1, 1, 0, 0, 0]);
  assert.deepEqual(w.used(), [3, 8], 'every cell is in use: 11 builds, the machine total');
  await w.ctl.tick(); await w.ctl.tick();
  assert.deepEqual(w.used(), [3, 8]);
  assert.deepEqual(w.logs.filter(l => /withdrawn/.test(l)), []);
  assert.deepEqual(['p1', 'p2'].map(id => db.runsOf(id).length), [1, 1], 'no build was started twice');
  await w.end();
});

test('a ticket that may go to the other machine and finds both sides full says so', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db);
  for (const id of ['l1', 'l2', 'l3']) w.run(id, 'near');
  for (const id of ['r1', 'r2', 'r3', 'r4', 'r5']) w.run(id, 'far');
  db.kv(`${LIMIT}remote`, '5'); // the owner's limit: 5 remote cells, all in use; the machine total still has 3 slots
  w.ready('s1', 'far');
  assert.equal(w.why('s1'), 'waits for a free slot on the other machine');
  assert.equal(await w.ctl.tick(), 0);
  assert.equal(db.runsOf('s1').length, 0);
  await w.end();
});

test('a ticket says the other machine is on hold, why and until when, whatever its repository', () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db);
  for (const id of ['l1', 'l2', 'l3']) w.run(id, 'near');
  w.ready('p1', 'near'); w.ready('a1', 'far');
  for (const id of ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8']) w.run(id, 'far');
  db.kv(DOWN, db.now() + 3_600_000); db.kv(DOWN_WHY, 'the job service is at capacity');
  for (const id of ['a1', 'p1']) {
    const text = w.why(id);
    assert.ok(text.startsWith('waits for a free slot on the other machine: the other machine takes no new run now (on hold: the job service is at capacity, until '), text);
    assert.match(text, /until \d{1,2}:\d{2} [AP]M on \d{1,2} [A-Z][a-z]{2}(?: \d{4})?\)$/);
    assert.ok(!text.includes('may run only'), text);
  }
});
