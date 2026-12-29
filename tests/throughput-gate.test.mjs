import test from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createWatcher } from '../src/api.mjs';

const client = () => { const got = []; return { got, write: t => got.push(t), end() {}, on(e, f) { this.close = f; }, destroyed: false, writableEnded: false }; };
const wait = ms => new Promise(r => setTimeout(r, ms));
const sent = c => c.got.join('').split('\n\n').filter(x => x.includes('event: throughput')).map(x => JSON.parse(x.split('data: ')[1]));

test('throughput goes out only when a figure moved, with only the changed figures', async () => {
  const db = open(':memory:');
  let figures = { at: 1, queued: 1, hours: 5 }, reads = 0;
  const w = createWatcher(db, { gapMs: 50, catchupMs: 1e9, answer: async () => { reads++; return { ...figures, at: Date.now() }; } });
  const c = client();
  w.add(c);
  const file = (id, title) => db.upsertTicket({ id, source: 't', title, intent: 'open', job: 'build', created: Date.now() });
  file('A', 'a'); await wait(150);
  assert.equal(sent(c).length, 1);
  assert.deepEqual(sent(c)[0].figures, { queued: 1, hours: 5 });
  file('B', 'b'); await wait(150); // a change that moved no figure
  assert.equal(sent(c).length, 1);
  figures = { queued: 2, hours: 5 };
  file('C', 'c'); await wait(150);
  assert.equal(sent(c).length, 2);
  assert.deepEqual(sent(c)[1].figures, { queued: 2 });
  for (let i = 0; i < 20; i++) file(`D${i}`, 'd'); // a burst reads at most once in the gap
  const before = reads; await wait(150);
  assert.ok(reads - before <= 2, `${reads - before}`);
  assert.equal(sent(c).length, 2);
  c.close();
});

test('with no window open nothing is read or sent', async () => {
  const db = open(':memory:');
  let reads = 0;
  createWatcher(db, { gapMs: 10, answer: async () => { reads++; return { at: 1 }; } });
  db.upsertTicket({ id: 'A', source: 't', title: 'a', intent: 'open', job: 'build', created: Date.now() });
  await wait(60);
  assert.equal(reads, 0);
});
