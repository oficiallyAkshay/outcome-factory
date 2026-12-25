// The reads of a pass that ask for less than a whole table: each gives what the whole read gave.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { slotOrder } from '../src/router.mjs';

// A seeded random generator (mulberry32), so a failure repeats.
const random = seed => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

test('the stored values under a prefix are those whose name starts with it, for any letters', () => {
  const db = open(':memory:'), next = random(7);
  const letters = ['a', 'b', 'z', ':', '%', '_', 'é', 'ß', 'क', '\ud7ff', '\ue000', '\uffff', '😀'];
  const name = () => Array.from({ length: 1 + Math.floor(next() * 5) }, () => letters[Math.floor(next() * letters.length)]).join('');
  const names = [...new Set(Array.from({ length: 5000 }, name))];
  db.tx(() => names.forEach((n, i) => db.kv(n, i)));
  for (const prefix of ['', ...Array.from({ length: 400 }, name)]) {
    const want = names.filter(n => n.startsWith(prefix));
    assert.deepEqual([...db.kvPrefixed(prefix).keys()], want, `values under ${JSON.stringify(prefix)}, as first stored`);
    assert.deepEqual(db.kvKeys(prefix), [...want].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))), `names under ${JSON.stringify(prefix)}`);
  }
  db.close();
});

test('the tickets that have a run, all and ended, and the last end of each', () => {
  let t = 1000;
  const db = open(':memory:', { now: () => t++ });
  const run = (ticket, n, job, to) => { db.startRun({ id: `${ticket}#${n}`, ticket, job, ttl: 1000 }); if (to) db.moveRun(`${ticket}#${n}`, ['running'], to); };
  for (const id of ['A', 'B', 'C', 'D']) db.upsertTicket({ id, source: 'test', title: id });
  run('A', 1, 'build', 'done'); run('A', 2, 'build', 'failed'); run('A', 3, 'proof-check', 'done'); run('B', 1, 'build'); run('C', 1, 'proof-check', 'done');
  assert.deepEqual(db.runTickets().sort(), ['A', 'B', 'C']);
  assert.deepEqual(db.runTickets({ ended: true }).sort(), ['A', 'C']);
  assert.deepEqual([...db.lastEnds()], [['A', db.run('A#2').ended]]);
  db.moveRun('B#1', ['running'], 'done');
  assert.equal(db.lastEnds().get('B'), db.run('B#1').ended);
  db.close();
});

test('the order of waiting runs asks each run once, and keeps the order of a comparison that reads each time', () => {
  const next = random(11);
  let t = 1000;
  const db = open(':memory:', { now: () => t++ });
  const rb = { id: 'build', steps: [{ id: 'w', kind: 'agent' }] };
  for (let i = 0; i < 30; i++) {
    db.upsertTicket({ id: `K${i}`, source: 'test', title: `t${i}`, priority: next() < 0.3 ? 1 : 3 });
    db.startRun({ id: `K${i}#1`, ticket: `K${i}`, job: 'build', ttl: 1000, runbook: rb });
    if (next() < 0.5) db.setStep(`K${i}#1`, 'build/w', 'done', {});
    if (next() < 0.5) db.kv(`slotwait:K${i}#1`, Math.floor(next() * 5));
  }
  const runs = db.runsIn('running');
  for (let n = 0; n < 200; n++) {
    const set = runs.filter(() => next() < 0.4).sort(() => next() - 0.5);
    assert.deepEqual([...set].sort(slotOrder(db)), [...set].sort((a, b) => slotOrder(db)(a, b)));
  }
  db.close();
});
