// The start plan asks each ticket for a place before it gives it a slot (src/router.mjs planState, L.seat; src/place.mjs seats). A
// ticket that runs only on this machine was picked while the local cells were full: it took a slot of the plan, got no place, and
// the free cells on the other machine stayed empty while a ticket that may run anywhere waited behind it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { cellView, seats } from '../src/place.mjs';
import { remoteOf, PLACE, DOWN, DOWN_WHY } from '../adapters/agent/remote.mjs';
import { LIMIT } from '../src/burst.mjs';

const LOCAL = 'waits: it may run only on this machine, and this machine has no slot'; // the reason goes on to name the runs that hold the slots
const clock = () => { let t = 1000; return () => ++t; };
const make = { id: 'make', kind: 'code', run: 'make' };
const build = { id: 'build', steps: [make] };
// 8 remote cells and 3 local cells. The other machine holds the repository `far` only, so a ticket of `near` runs only here.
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

test('with the local cells full, a ticket that may run anywhere starts in the same pass as two higher tickets that run only here wait', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db);
  const here = ['l1', 'l2', 'l3'].map(id => w.run(id, 'near'));
  for (const id of ['r1', 'r2', 'r3', 'r4', 'r5']) w.run(id, 'far');
  w.ready('p1', 'near'); w.ready('p2', 'near'); w.ready('s1', 'far');
  assert.deepEqual(w.used(), [3, 5], '3 of 3 local and 5 of 8 remote cells in use');
  // Before the pass: the reason line of each ticket that runs only here names the local slot, never "starts next".
  assert.ok(w.why('p1').startsWith(LOCAL), w.why('p1'));
  assert.ok(w.why('p2').startsWith(LOCAL), w.why('p2'));
  assert.equal(w.why('s1'), 'starts next in sys');
  assert.equal(await w.ctl.tick(), 1, 'one pass starts one run');
  assert.equal(w.runs('s1').length, 1, 'the ticket that may run anywhere started');
  assert.equal(db.kv(`${PLACE}${w.runs('s1')[0].id}`), 'remote', 'on the other machine');
  assert.deepEqual([db.runsOf('p1').length, db.runsOf('p2').length], [0, 0], 'the two local tickets wait');
  assert.deepEqual(w.used(), [3, 6]);

  // A local place frees: the higher-ranked local ticket takes it first, and the next one says why it still waits.
  assert.ok(db.moveRun(here[0], ['running'], 'done'));
  assert.equal(w.why('p1'), 'starts next in pool');
  await w.ctl.tick();
  assert.equal(w.runs('p1').length, 1, 'the first local ticket took the free local cell');
  assert.equal(db.kv(`${PLACE}${w.runs('p1')[0].id}`), null, 'here');
  assert.equal(db.runsOf('p2').length, 0);
  assert.ok(w.why('p2').startsWith(LOCAL), w.why('p2'));
  assert.deepEqual(w.used(), [3, 6]);
  await w.end();
});

test('a build that started past a ticket with no place is not stopped for it, and order still holds among tickets with a place', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db);
  for (const id of ['l1', 'l2', 'l3']) w.run(id, 'near');
  for (const id of ['r1', 'r2', 'r3', 'r4', 'r5', 'r6']) w.run(id, 'far');
  // Two free remote cells and three tickets that may take one: the two first in line start, in their order.
  w.ready('p1', 'near'); w.ready('p2', 'near'); w.ready('s1', 'far'); w.ready('s2', 'far'); w.ready('s3', 'far');
  await w.ctl.tick();
  assert.deepEqual(['s1', 's2', 's3'].map(id => w.runs(id).length), [1, 1, 0]);
  assert.deepEqual(w.used(), [3, 8], 'every cell is in use: 11 builds, the machine total');
  // The next passes: the two local tickets rank above every running remote build and still have no place, so nothing is withdrawn.
  await w.ctl.tick(); await w.ctl.tick();
  assert.deepEqual(w.used(), [3, 8]);
  assert.equal(db.runsOf('s3').length, 0);
  assert.deepEqual(w.logs.filter(l => /withdrawn/.test(l)), []);
  assert.deepEqual(['s1', 's2'].map(id => db.runsOf(id).length), [1, 1], 'no build was started twice');
  await w.end();
});

test('a ticket that may go to the other machine and finds it full waits for it and says so', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db);
  for (const id of ['l1', 'l2', 'l3']) w.run(id, 'near');
  for (const id of ['r1', 'r2', 'r3', 'r4', 'r5']) w.run(id, 'far');
  db.kv(`${LIMIT}remote`, '5'); // the owner's limit: 5 remote cells, all in use; the machine total still has 3 slots
  w.ready('s1', 'far');
  assert.equal(w.why('s1'), 'waits for a free slot on the Production Mac or on Railway: this Mac takes only work no other place can host');
  assert.equal(await w.ctl.tick(), 0);
  assert.equal(db.runsOf('s1').length, 0);
  await w.end();
});

test('a ticket that may run on the other machine says it is on hold, why and until when; a ticket kept here still says so', () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db);
  for (const id of ['l1', 'l2', 'l3']) w.run(id, 'near');
  w.ready('p1', 'near'); w.ready('a1', 'far');
  for (const id of ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8']) w.run(id, 'far');
  db.kv(DOWN, db.now() + 3_600_000); db.kv(DOWN_WHY, 'the job service is at capacity');
  const text = w.why('a1');
  assert.ok(text.startsWith('waits: the other machine takes no new run now (on hold: the job service is at capacity, until '), text);
  assert.match(text, / UTC\), and this machine has no slot/);
  assert.ok(!text.includes('may run only'), text);
  assert.ok(w.why('p1').startsWith(LOCAL), w.why('p1'));
});
