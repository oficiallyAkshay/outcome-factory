// One hot machine never stops another: runs here over the cap that heat leaves here use no slot of the other machine's share of the
// total (src/controller.mjs heated, src/router.mjs planState L.spare). Live, 2026-12-23: 2 runs here, a cap of 1 here and 1 run on the
// other machine filled the lowered total of 3, so a free slot on the other machine was never given.
// Under the one placement rule (adapters/agent/cells.mjs placesLeft) a run is on this machine only after it failed on both other
// places, so the two runs here are set up that way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';
import { FAILED_AT } from '../adapters/agent/cells.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';

const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: ['far'] }), total = 4; // 2 local cells, 2 remote cells
const lanes = [{ id: 'side', slots: 9 }, { id: 'rest', catchAll: true, slots: 0 }];

function factory(stopMs) {
  const db = open(':memory:');
  const file = join(mkdtempSync(join(tmpdir(), 'heat-slot-')), 'verdict');
  let write = 0;
  const say = v => { writeFileSync(file, `${v}\n`); const at = Date.now() / 1000 + ++write / 1000; utimesSync(file, at, at); };
  say('cool');
  const adapters = { tracker: local({ db }), agent: { remoteSlots: remote, run: () => new Promise(() => {}) } };
  const { code, waits } = builtins(adapters);
  const ctl = createController(db, { lanes, slots: total, runbooks: { build: { id: 'build', steps: [{ id: 'work', kind: 'agent', index: '/build.md' }] } }, code, waits, adapters, minFreeGb: 0, disk: () => 1e12, heatFile: () => file, heatRiseMs: 0, heatStopMs: stopMs, remoteMeter: () => null });
  db.upsertTicket({ id: 'H', source: 'local', title: 'Outcome H', job: 'review', intent: 'open', blockers: [], labels: ['stream:side'] });
  const add = (id, repo) => db.upsertTicket({ id, source: 'local', title: id, job: 'build', intent: 'open', parent: 'H', outcome: 'H', blockers: [], repo });
  const book = { id: 'build', steps: [{ id: 'work', kind: 'agent', index: '/build.md' }] };
  const here = id => { // a run that failed on the other machine and on a Railway cell, and runs here
    add(id, 'near');
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'side', ttl: 60_000, runbook: book }));
    db.kvJson(`${FAILED_AT}${id}#1`, [{ at: 'other', why: 'refused' }, { at: 'cells', why: 'refused' }]);
  };
  const places = () => db.runsIn('running').map(r => `${r.ticket} ${db.kv(`${PLACE}${r.id}`) ?? 'local'}`).sort();
  return { db, ctl, say, add, here, places };
}

test('this machine is hot with 2 runs here over a cap of 1: a new start still takes the free slot on the other machine', async () => {
  const { ctl, say, add, here, places } = factory(3_600_000); // heat cuts the cap, and withdraws nothing for an hour
  here('H1'); here('H2'); add('F1', 'far');
  await ctl.tick();
  assert.deepEqual(places(), ['F1 remote', 'H1 local', 'H2 local']);
  say('hot'); await ctl.tick();
  add('F2', 'far');
  await ctl.tick();
  assert.deepEqual(places(), ['F1 remote', 'F2 remote', 'H1 local', 'H2 local'], 'the second remote slot is given');
});

test('this machine is hot with 2 runs here over a cap of 1: a waiting run placed on the other machine goes on', async () => {
  const { db, ctl, say, add, here, places } = factory(3_600_000);
  here('H1'); here('H2'); add('F1', 'far');
  await ctl.tick();
  say('hot'); await ctl.tick();
  const r = db.startRun({ id: 'W#1', ticket: (add('W', 'far'), 'W'), job: 'build', lane: 'side', ttl: 60_000, runbook: { id: 'build', steps: [{ id: 'work', kind: 'agent', index: '/build.md' }] } });
  assert.ok(r);
  db.kv(`${PLACE}W#1`, 'remote');
  db.setStep('W#1', 'build/work', 'waiting', { until: { kind: 'time', at: db.now() + 5 } });
  assert.ok(db.moveRun('W#1', ['running'], 'waiting'));
  for (let i = 0; i < 20; i++) db.now();
  for (let i = 0; i < 100 && db.run('W#1').state === 'waiting'; i++) { await ctl.tick(); await new Promise(r => setTimeout(r, 10)); }
  assert.notEqual(db.run('W#1').state, 'waiting', 'the waiting run went on');
  assert.ok(places().includes('F1 remote'));
});
