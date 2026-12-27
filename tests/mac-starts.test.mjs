// Each start of a run that needs a Mac leaves one record: its Mac, and whether it waited for the engine's Mac while the other Mac
// had a free slot (src/mac-starts.mjs). The count since the last such wait is what `slots check --mac-starts` prints.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { remoteOf } from '../adapters/agent/remote.mjs';
import { macStartsSinceWait } from '../src/mac-starts.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const make = { id: 'make', kind: 'code', run: 'make' };
const build = { id: 'build', steps: [make] };
// One slot here, one on the other Mac. The other Mac holds the repository `far` only, so a ticket of `near` can run only here.
const remote = remoteOf({ cmd: ['runner'], slots: 1, repos: ['far'] }), total = 2;

function rig() {
  const db = open(':memory:', { now: clock() }), held = [];
  const ctl = createController(db, { lanes: [{ id: 'sys', slots: 2, rank: 1 }], slots: total, runbooks: { build }, code: { make: () => new Promise(ok => held.push(() => ok({ ok: true }))) }, adapters: { agent: { remoteSlots: remote } }, log: () => {} });
  const ready = (id, repo, labels = ['needs:mac']) => db.upsertTicket({ id, source: 'test', job: 'build', repo, outcome: 'o', labels: ['stream:sys', ...labels] });
  const end = async () => { for (const go of held.splice(0)) go(); await ctl.settle(); };
  return { db, ctl, ready, end };
}

test('a start that needs a Mac leaves one record with its Mac; a start that needs none leaves none', async () => {
  const { db, ctl, ready, end } = rig();
  ready('n1', 'near'); ready('f1', 'far'); ready('x1', 'near', []);
  await ctl.tick();
  const rows = db.macStartRows();
  assert.deepEqual(rows.map(r => [r.ticket, r.machine, r.waited]).sort(), [['f1', 'other Mac', 0], ['n1', 'engine Mac', 0]]);
  assert.equal(rows.length, new Set(rows.map(r => r.run)).size, 'one record for each run');
  await end();
});

test('a ticket that waited for the engine Mac while the other Mac had a free slot is recorded as waited, and the count restarts', async () => {
  const { db, ctl, ready, end } = rig();
  ready('n1', 'near'); ready('n2', 'near');
  await ctl.tick();                                   // n1 takes the one local slot; n2 waits while the other Mac's slot is free
  assert.equal(db.macStartRows().length, 1);
  assert.equal(macStartsSinceWait(db), 1);
  await end();
  await ctl.tick();                                   // n2 starts here after its wait
  await ctl.tick();
  const rows = db.macStartRows();
  assert.deepEqual(rows.map(r => [r.ticket, r.waited]), [['n1', 0], ['n2', 1]]);
  assert.equal(macStartsSinceWait(db), 0, 'the last start waited');
  ready('n3', 'near'); await end(); await ctl.tick();
  assert.equal(macStartsSinceWait(db), 1, 'one start since the wait');
  await end();
});
