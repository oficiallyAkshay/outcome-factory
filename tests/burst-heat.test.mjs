// An open burst while the Mac is hot (src/controller.mjs): the start plan and the withdraw plan count the same slots. Over the
// heat-capped total a pick starts only on a burst cell, and a run on a burst cell counts against no total and is not withdrawn for it.
// A new pick never starts here while the other places are in the settings: the local slots hold runs that failed there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { placeRun, onCells } from '../src/place.mjs';
import { plan, ideal } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';
import { CELL, WANT } from '../src/burst.mjs';
import { world } from './fixtures/railway-stand-in.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
// The total and the reason of the heat cap; db.heat() also names the hot machines and the slots of each (src/controller.mjs checkHeat).
const capOf = db => db.heat() && { total: db.heat().total, reason: db.heat().reason };

const remote = remoteOf({ cmd: ['runner'], slots: 1, repos: ['priv'] }), total = 3; // one remote slot, two local
const lanes = [{ id: 'side', slots: 9 }, { id: 'rest', catchAll: true, slots: 0 }]; // a stream by label shares the machine total
const up = (db, id) => db.kv(`${CELL}${id}`, JSON.stringify({ id, state: 'up', url: `${id}.example.invalid`, startedAt: db.now(), upAt: db.now(), idleSince: db.now(), run: null }));

// A factory of Settings total 3 with an open burst, six tickets that wait, and a heat verdict the test writes.
function factory() {
  const { db, burst } = world();
  const file = join(mkdtempSync(join(tmpdir(), 'burst-heat-')), 'verdict');
  let write = 0;
  const say = v => { writeFileSync(file, `${v}\n`); const at = Date.now() / 1000 + ++write / 1000; utimesSync(file, at, at); };
  const adapters = { tracker: local({ db }), agent: { remoteSlots: remote, burst, cells: { tick: async () => {} }, run: () => new Promise(() => {}) } };
  const { code, waits } = builtins(adapters);
  const ctl = createController(db, { lanes, slots: total, runbooks: { build: { id: 'build', steps: [{ id: 'work', kind: 'agent', index: '/build.md' }] } }, code, waits, adapters, minFreeGb: 0, disk: () => 1e12, heatFile: () => file, heatRiseMs: 0, heatStopMs: 0 });
  db.upsertTicket({ id: 'H', source: 'local', title: 'Outcome H', job: 'review', intent: 'open', blockers: [], labels: ['stream:side'] });
  for (let i = 1; i <= 6; i++) db.upsertTicket({ id: `T${i}`, source: 'local', title: `T${i}`, job: 'build', intent: 'open', parent: 'H', outcome: 'H', blockers: [], repo: 'priv' });
  const places = () => db.runsIn('running').map(r => String(db.kv(`${PLACE}${r.id}`) ?? 'local')).sort();
  return { db, ctl, say, places };
}
const stopped = db => db.runsIn('cancelling', 'cancelled').map(r => r.id);

test('with the burst open and the heat cap below the Settings total, 10 passes start no run that a later pass withdraws', async () => {
  const { db, ctl, say, places } = factory();
  say('hot'); // the cap is 2 of 3 from the first pass on
  const started = new Set();
  for (let pass = 1; pass <= 10; pass++) {
    await ctl.tick();
    for (const r of db.runsIn('running')) started.add(r.id);
    assert.deepEqual(stopped(db), [], `pass ${pass} withdrew a run`);
    assert.deepEqual(places(), ['remote'], `pass ${pass}: one run, on the other machine`);
  }
  assert.deepEqual(capOf(db), { total: 2, reason: 'hot' });
  assert.equal(started.size, 1, 'the run of the first pass is the only start');
  assert.equal(db.kv(WANT), '5', 'the other tickets wait for a burst cell, so a cell starts for each');
});

test('over the heat-capped total a pick starts on a burst cell that is up, never here', async () => {
  const { db, ctl, say, places } = factory();
  say('hot');
  await ctl.tick();
  assert.deepEqual(places(), ['remote']);
  up(db, 'svc-1');
  for (let pass = 1; pass <= 10; pass++) {
    await ctl.tick();
    assert.deepEqual(stopped(db), [], `pass ${pass} withdrew a run`);
    assert.deepEqual(places(), ['burst:svc-1', 'remote'], `pass ${pass}`);
  }
});

test('with the burst open and the heat cap below the Settings total, a run on a Railway cell keeps running', async () => {
  const { db, ctl, say, places } = factory();
  // T5 and T6 failed on the other places, so this machine is theirs: they hold the two local slots.
  for (const id of ['T5', 'T6']) { assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'side', owner: 'me' })); db.kvJson(`failedat:${id}#1`, [{ at: 'other', why: 'x' }, { at: 'cells', why: 'y' }]); }
  up(db, 'svc-1');
  await ctl.tick(); // cool: the remote slot, the cell and the two local slots fill
  assert.deepEqual(places(), ['burst:svc-1', 'local', 'local', 'remote']);
  const onCell = db.runsIn('running').find(r => db.kv(`${PLACE}${r.id}`) === 'burst:svc-1');
  assert.deepEqual([...onCells(db)], [onCell.ticket]);
  // The hot verdict is this machine's: its two local slots go to 1, and the remote slot and the cell keep their runs.
  for (const cap of [1, 1, 1]) {
    say('hot');
    await ctl.tick();
    assert.equal(db.heat().slots.local.total, cap);
    assert.equal(db.run(onCell.id).state, 'running', `at a cap of ${cap} the run on the cell goes on`);
    assert.deepEqual(places(), ['burst:svc-1', 'local', 'remote'], `${cap} local under the cap, the remote slot, and the one on the cell`);
  }
  for (let pass = 0; pass < 5; pass++) await ctl.tick();
  assert.equal(db.run(onCell.id).state, 'running');
  assert.ok(stopped(db).length > 0 && !stopped(db).includes(onCell.id), 'the heat withdrew runs of this machine only');
});

test('the plans count the same slots: a run on a burst cell takes none of the total, and an over pick takes only a burst cell', () => {
  const { db } = world();
  const L = layoutOf(lanes, total, []);
  db.upsertTicket({ id: 'H', source: 'local', title: 'Outcome H', job: 'review', intent: 'open', blockers: [], labels: ['stream:side'] });
  for (let i = 1; i <= 5; i++) db.upsertTicket({ id: `T${i}`, source: 'local', title: `T${i}`, job: 'build', intent: 'open', parent: 'H', outcome: 'H', blockers: [], repo: 'priv' });
  for (const id of ['T1', 'T2']) assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'side', owner: 'me' }));
  db.kv(`${PLACE}T2#1`, 'burst:svc-1');
  const off = onCells(db);
  assert.deepEqual([...off], ['T2']);
  const hot = { ...L, total: 1, off };
  assert.deepEqual(ideal(db, hot).map(p => p.ticket.id), ['T1', 'T2'], 'the withdraw plan keeps both: T2 is on a cell');
  assert.deepEqual(plan(db, hot).map(p => p.ticket.id), [], 'the start plan has no slot under the cap');
  assert.deepEqual(plan(db, { ...hot, extra: 2 }).map(p => [p.ticket.id, p.over]), [['T3', true], ['T4', true]], 'two free cells: two picks, for a cell only');
  assert.deepEqual(plan(db, { ...L, total: 2, off, extra: 1 }).map(p => [p.ticket.id, p.over ?? false]), [['T3', false], ['T4', true]]);
  // An over pick with no cell up waits; with one up it takes it, and never a local or remote slot.
  const t = db.ticket('T3');
  assert.equal(placeRun(db, t, { remote, total, full: true }), null);
  assert.equal(placeRun(db, t, { remote, total }), 'remote');
  up(db, 'svc-2');
  assert.equal(placeRun(db, t, { remote, total, full: true }), 'burst');
});
