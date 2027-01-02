// Each start of a run that needs a Mac leaves one record: its Mac, and whether it waited for the engine's Mac while the other Mac
// had a free slot (src/mac-starts.mjs). The count since the last such wait is what `slots check --mac-starts` prints.
// Under the one placement rule (adapters/agent/cells.mjs placesLeft) a new run goes to the other Mac first and to the engine's Mac only
// when the settings hold no other place, so no new run waits for the engine's Mac while the other Mac has a free slot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { remoteOf } from '../adapters/agent/remote.mjs';
import { macStartsSinceWait } from '../src/mac-starts.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const make = { id: 'make', kind: 'code', run: 'make' };
const build = { id: 'build', steps: [make] };
// One slot here and, unless `other` says otherwise, one on the other Mac (other: 0, the settings hold no other place).
const total = 2;

function rig({ other = 1 } = {}) {
  const remote = remoteOf({ cmd: ['runner'], slots: other, repos: ['far'] });
  const db = open(':memory:', { now: clock() }), held = [];
  const ctl = createController(db, { lanes: [{ id: 'sys', slots: 2, rank: 1 }], slots: total, runbooks: { build }, code: { make: () => new Promise(ok => held.push(() => ok({ ok: true }))) }, adapters: { agent: { remoteSlots: remote } }, log: () => {} });
  const ready = (id, repo, labels = ['needs:mac']) => db.upsertTicket({ id, source: 'test', job: 'build', repo, outcome: 'o', labels: ['stream:sys', ...labels] });
  const end = async () => { for (const go of held.splice(0)) go(); await ctl.settle(); };
  return { db, ctl, ready, end };
}

test('a start that needs a Mac leaves one record with its Mac; a start that needs none leaves none', async () => {
  const far = rig();
  far.ready('f1', 'far'); far.ready('x1', 'near', []);
  await far.ctl.tick();
  assert.deepEqual(far.db.macStartRows().map(r => [r.ticket, r.machine, r.waited]), [['f1', 'other Mac', 0]]);
  await far.end();
  const here = rig({ other: 0 }); // no other place: a new run starts on the engine's Mac
  here.ready('n1', 'near'); here.ready('x1', 'near', []);
  await here.ctl.tick();
  const rows = here.db.macStartRows();
  assert.deepEqual(rows.map(r => [r.ticket, r.machine, r.waited]), [['n1', 'engine Mac', 0]]);
  assert.equal(rows.length, new Set(rows.map(r => r.run)).size, 'one record for each run');
  await here.end();
});

test('a ticket never waits for the engine Mac while the other Mac has a free slot, so no start is recorded as waited', async () => {
  const { db, ctl, ready, end } = rig();
  ready('n1', 'near'); ready('n2', 'near');
  await ctl.tick();                                   // n1 takes the other Mac's slot; n2 waits for it, not for the free slot here
  assert.deepEqual(db.macStartRows().map(r => [r.ticket, r.machine]), [['n1', 'other Mac']]);
  await end();
  await ctl.tick();                                   // the other Mac's slot is free again: n2 starts there
  await ctl.tick();
  assert.deepEqual(db.macStartRows().map(r => [r.ticket, r.machine, r.waited]), [['n1', 'other Mac', 0], ['n2', 'other Mac', 0]]);
  assert.equal(macStartsSinceWait(db), 2, 'no start waited');
  await end();
});

test('a need only the engine Mac has by name (read from places.json) counts like mac; a need both Macs have does not', async () => {
  const { db, ctl, ready, end } = rig({ other: 0 });
  ready('d1', 'near', ['needs:desktop-app']); ready('b1', 'near', ['needs:board-data']); ready('x1', 'near', []);
  for (let i = 0; i < 3; i++) { await ctl.tick(); await end(); }
  assert.deepEqual(db.macStartRows().map(r => r.ticket).sort(), ['b1', 'd1']);
});

test('the start of a live check (a proof check run) leaves a record; the need comes from its kind', async () => {
  const { recordMacStart } = await import('../src/mac-starts.mjs');
  const { db } = rig({ other: 0 });
  const far = { ...remoteOf({ cmd: ['runner'], slots: 1, repos: ['far'] }), jobNeeds: { 'proof-check': ['board-data'] } }; // as the engine adds it (src/engine.mjs)
  const t = { id: 'p1', job: 'build', repo: 'near', labels: [] };
  assert.equal(recordMacStart(db, { run: 'p1#proof-1', ticket: t, where: 'local' }, far), false, 'a build with no need leaves none');
  assert.equal(recordMacStart(db, { run: 'p1#proof-1', ticket: t, where: 'local', job: 'proof-check' }, far), true);
  assert.deepEqual(db.macStartRows().map(r => [r.run, r.machine]), [['p1#proof-1', 'engine Mac']]);
});

test('a review and a live check with no place here are passed to the wait mark like a build, and a wait leaves a start recorded as waited', async () => {
  const { seats } = await import('../src/place.mjs');
  const { markMacWait, recordMacStart } = await import('../src/mac-starts.mjs');
  const { db } = rig();
  const far = { ...remoteOf({ cmd: ['runner'], slots: 2, repos: ['far'] }), jobNeeds: { 'proof-check': ['board-data'], review: ['board-data'] } };
  for (const id of ['b1', 'b2', 'b3']) { db.upsertTicket({ id, source: 'test', job: 'build', repo: 'near' }); db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'sys', ttl: 60_000, runbook: build }); }
  const asked = [];
  const seat = seats(db, { remote: far, total: 5, caps: { local: 3 }, onNone: (t, freeOther) => asked.push([t.id, t.job, freeOther]) });
  for (const job of ['review', 'proof-check']) assert.equal(seat({ id: `r-${job}`, job, repo: 'near' }), null, 'a full machine gives no place');
  assert.deepEqual(asked, [['r-review', 'review', 2], ['r-proof-check', 'proof-check', 2]]);
  const t = { id: 'r-review', job: 'review', repo: 'near', labels: [] };
  assert.equal(markMacWait(db, t, far, true), true);
  assert.equal(recordMacStart(db, { run: 'r-review#1', ticket: t, where: 'local' }, far), true);
  assert.deepEqual(db.macStartRows().map(r => [r.ticket, r.machine, r.waited]), [['r-review', 'engine Mac', 1]]);
  assert.equal(macStartsSinceWait(db), 0);
});
