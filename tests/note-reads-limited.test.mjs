// A batch of notes starts at most 2 agent reads at once; the rest wait in order and the tick goes on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const T = id => ({ id, source: 'test', job: 'ship', outcome: id });

function batch(n) {
  const db = open(':memory:', { now: clock() });
  const gates = [], started = [], live = { now: 0, max: 0 };
  const interpret = note => new Promise(done => {
    started.push(note.text); live.now++; live.max = Math.max(live.max, live.now);
    gates.push(() => { live.now--; done({ kind: 'note', text: note.text }); });
  });
  const c = createController(db, { adapters: { agent: { interpret } }, runbooks: {} });
  for (let i = 0; i < n; i++) {
    db.upsertTicket(T(`A-${i}`));
    db.addEvent({ key: `n${i}`, source: 'chat', type: 'note', ticket: `A-${i}`, payload: { text: `note ${i}` } });
  }
  return { db, c, gates, started, live };
}
const tick = async c => { await c.tick(); await new Promise(r => setImmediate(r)); };

test('15 notes together start at most 2 reads; all are kept, in order, and other events go on', async () => {
  const { db, c, gates, started, live } = batch(15);
  await tick(c);
  assert.equal(started.length, 2, 'only 2 reads start');
  db.upsertTicket(T('Z-1'));
  db.addEvent({ key: 'other', source: 'github', type: 'pr.merged', ticket: 'Z-1', payload: { number: 1 } });
  await tick(c);
  assert.ok(!db.pendingEvents().some(e => e.key === 'other'), 'another event is handled while notes wait');
  for (let i = 0; i < 40 && db.pendingEvents().length; i++) {
    gates.splice(0).forEach(g => g());
    await tick(c);
  }
  await c.settle();
  assert.equal(live.max, 2);
  assert.deepEqual(started, Array.from({ length: 15 }, (_, i) => `note ${i}`), 'read in the order they came');
  let kept = 0;
  for (let i = 0; i < 15; i++) kept += db.entries(`A-${i}`, 'note').length;
  assert.equal(kept, 15);
});

test('a note that waited a long time for its turn is still read', async () => {
  const db = open(':memory:', { now: clock() });
  const seen = [], gates = [];
  const interpret = note => new Promise(done => { seen.push(note.text); gates.push(() => done({ kind: 'note', text: note.text })); });
  const c = createController(db, { adapters: { agent: { interpret } }, runbooks: {} });
  for (let i = 0; i < 3; i++) { db.upsertTicket(T(`B-${i}`)); db.addEvent({ key: `m${i}`, source: 'chat', type: 'note', ticket: `B-${i}`, payload: { text: `m ${i}` } }); }
  await tick(c);
  await new Promise(r => setTimeout(r, 120)); // it waits far longer than any read limit of this test
  gates.splice(0).forEach(g => g());
  await tick(c); await tick(c);
  gates.splice(0).forEach(g => g());
  await c.settle();
  assert.deepEqual(seen, ['m 0', 'm 1', 'm 2']);
  assert.equal(db.entries('B-2', 'note').length, 1);
});
