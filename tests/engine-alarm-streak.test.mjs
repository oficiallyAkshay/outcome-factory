import { test } from 'node:test';
import assert from 'node:assert/strict';
import { faultSoon, healed, FAIL_STREAK, FAIL_MS } from '../src/engine-alarm.mjs';

const fakeDb = () => { const a = new Set(); return { a, alarm: ({ key }) => a.add(key), clearAlarm: key => a.delete(key), kv: () => null, now: () => 1 }; };

test('a failure alarms only at the third in a row, and a success starts the count again', () => {
  const db = fakeDb();
  for (let i = 1; i < FAIL_STREAK; i++) faultSoon(db, 'streak-test', new Error('x'));
  assert.equal(db.a.size, 0);
  healed(db, 'streak-test');
  for (let i = 1; i < FAIL_STREAK; i++) faultSoon(db, 'streak-test', new Error('x'));
  assert.equal(db.a.size, 0);
  faultSoon(db, 'streak-test', new Error('x'), Date.now() + FAIL_MS);
  assert.deepEqual([...db.a], ['engine:streak-test']);
});

test('failures within one short blip never alarm, however many; they alarm once they last', () => {
  const db = fakeDb();
  for (let i = 0; i < 10; i++) faultSoon(db, 'blip-test', new Error('x'), 1000 + i * 30_000); // 10 failures in 4.5 minutes
  assert.equal(db.a.size, 0);
  faultSoon(db, 'blip-test', new Error('x'), 1000 + FAIL_MS);
  assert.deepEqual([...db.a], ['engine:blip-test']);
});

test('a fault that lasts raises its alarm once, not at every failed pass', () => {
  const rows = [], db = { alarms: () => rows, clearAlarm: () => {}, alarm: ({ key, text }) => { const r = rows.find(x => x.key === key); r ? (r.text = text, r.count++) : rows.push({ key, text, count: 1 }); } };
  for (let i = 0; i < 14; i++) faultSoon(db, 'repeat-test', new Error('pool failed'), 1000 + i * 30_000);
  assert.equal(rows[0].count, 1, 'one episode, one raise');
  faultSoon(db, 'repeat-test', new Error('another fault'), 1000 + 3 * FAIL_MS);
  assert.equal(rows[0].count, 2, 'a different text raises it again');
  rows.length = 0; // cleared elsewhere while the failures go on: the next failed pass raises it again
  faultSoon(db, 'repeat-test', new Error('another fault'), 1000 + 3 * FAIL_MS + 30_000);
  assert.equal(rows.length, 1);
});

test('a fault raised again with the same text at each start leaves the standing alarm and its count alone', async () => {
  const { faultChanged } = await import('../src/engine-alarm.mjs');
  const rows = [], db = { alarms: () => rows, alarm: ({ key, text }) => { const r = rows.find(x => x.key === key); r ? (r.text = text, r.count++) : rows.push({ key, text, count: 1 }); } };
  for (let i = 0; i < 5; i++) faultChanged(db, 'instructions-edited', 'index/build.md was edited');
  assert.equal(rows[0].count, 1, 'five starts raise it once');
  faultChanged(db, 'instructions-edited', 'index/build.md was edited, more lines');
  assert.equal(rows[0].count, 2, 'a different text raises it again');
  rows.length = 0; // cleared by the owner: the next start raises it again
  faultChanged(db, 'instructions-edited', 'index/build.md was edited, more lines');
  assert.equal(rows.length, 1);
});

test('a retired alarm key is cleared at start without counting as a recovery', async () => {
  const { retired } = await import('../src/engine-alarm.mjs');
  const calls = [];
  retired({ clearAlarm: (...a) => calls.push(a) }, 'instructions');
  assert.deepEqual(calls, [['engine:instructions', { counted: false }]]);
  retired({ clearAlarm: () => { throw new Error('db'); } }, 'instructions'); // a broken database never stops the start
});

test('the runner watch raises its alarm only after a streak of failed passes', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../bin/of.mjs', import.meta.url), 'utf8');
  assert.match(src, /faultSoon\(b\.db, 'ci-runner'/);
  assert.doesNotMatch(src, /[^t]fault\(b\.db, 'ci-runner'/);
});

test('a failed update check alarms only after a streak, like the other reads over the network', async () => {
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../bin/of.mjs', import.meta.url), 'utf8');
  assert.match(src, /faultSoon\(b\.db, 'update', r\.error\)/);
  assert.doesNotMatch(src, /[^t]fault\(b\.db, 'update'/);
});

test('one failed tick raises no engine:tick alarm, a run of them does', async () => {
  const { tickFailed } = await import('../src/intake.mjs');
  const db = fakeDb();
  tickFailed(db, new Error('database is locked'));
  assert.equal(db.a.has('engine:tick'), false);
  for (let i = 1; i < FAIL_STREAK; i++) tickFailed(db, new Error('database is locked'), Date.now() + FAIL_MS);
  assert.equal(db.a.has('engine:tick'), true);
});
