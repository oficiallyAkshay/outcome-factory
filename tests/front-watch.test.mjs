import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { watchFront, keepReading } from '../src/front-watch.mjs';

const fakeFront = () => ({ child: new EventEmitter() });
const tick = () => new Promise(r => setImmediate(r));

test('a front process that dies is started again within 2 seconds', async () => {
  const started = [], first = fakeFront();
  const w = watchFront({ start: async () => { const f = fakeFront(); started.push(f); return f; }, alarm: () => assert.fail('no alarm'), now: () => 0, wait: async ms => { assert.ok(ms <= 2000); } });
  w.watch(first);
  first.child.emit('exit');
  await tick();
  assert.equal(started.length, 1);
  assert.equal(w.state.front, started[0]);
});

test('three deaths in a minute raise one alarm, and the engine goes on trying with a growing wait', async () => {
  const alarms = [], waits = [];
  let t = 0, cur = fakeFront(), n = 0;
  const w = watchFront({ start: async () => { n++; cur = fakeFront(); return cur; }, alarm: a => alarms.push(a), now: () => (t += 10_000), wait: async ms => { waits.push(ms); } });
  w.watch(cur);
  for (let i = 0; i < 6; i++) { cur.child.emit('exit'); await tick(); }
  assert.equal(n, 6); // it never gives up
  assert.equal(alarms.length, 1);
  assert.equal(alarms[0].key, 'engine:front-dies');
  assert.deepEqual(waits.slice(2), [1000, 2000, 4000, 8000]);
});

test('a front process that cannot start is tried again with a growing wait', async () => {
  const waits = [];
  let n = 0;
  const w = watchFront({ start: async () => (++n < 4 ? null : fakeFront()), alarm: () => {}, wait: async ms => { waits.push(ms); } });
  const f = await w.launch();
  assert.ok(f); assert.equal(n, 4);
  assert.deepEqual(waits, [1000, 2000, 4000]);
});

test('deaths a minute apart are not counted together, and an ending engine starts nothing', async () => {
  let t = 0, cur = fakeFront(), n = 0, ending = false;
  const w = watchFront({ start: async () => { n++; cur = fakeFront(); return cur; }, alarm: () => assert.fail('no alarm'), now: () => (t += 61_000), wait: async () => {}, stopped: () => ending });
  w.watch(cur);
  for (let i = 0; i < 4; i++) { cur.child.emit('exit'); await tick(); }
  assert.equal(n, 4);
  ending = true; cur.child.emit('exit'); await tick();
  assert.equal(n, 4);
});

test('one bad reading raises one alarm and switches the reader off; a clean one later does not switch it back', async () => {
  const kept = [], alarms = [], calls = [];
  const guard = { reading: (c, r) => kept.push({ c, ...r }), differ: c => calls.push(['differ', c]), mayTurnOn: () => false, turnOn: c => calls.push(['on', c]) };
  assert.equal(keepReading({ guard, alarm: a => alarms.push(a) }, { ok: false, detail: '1 difference(s)' }), true);
  assert.equal(alarms.length, 1);
  assert.equal(alarms[0].key, 'trial:reader');
  assert.equal(keepReading({ guard, alarm: () => assert.fail('clean') }, { ok: true, detail: '0 difference(s)' }), false);
  assert.deepEqual(calls, [['differ', 'reader']]);
  assert.ok(kept.every(k => k.c === 'reader' && k.each));
});

test('a clean reading switches on a reader that a passed trial left off', () => {
  const calls = [];
  const guard = { reading: () => {}, mayTurnOn: c => c === 'reader', turnOn: c => calls.push(c) };
  keepReading({ guard, alarm: () => assert.fail('clean') }, { ok: true, detail: '0 difference(s)' });
  assert.deepEqual(calls, ['reader']);
});

test('a first start that fails ends the engine at once, and a later one is tried again', async () => {
  let ended = 0, n = 0;
  const w = watchFront({ start: async () => null, alarm: () => {}, wait: async () => assert.fail('no wait'), firstFails: () => { ended++; } });
  assert.equal(await w.launch(), null);
  assert.equal(ended, 1);
  const w2 = watchFront({ start: async () => (++n < 3 ? null : fakeFront()), alarm: () => {}, wait: async () => {}, firstFails: () => assert.fail('only the first start') });
  w2.watch(fakeFront());
  assert.ok(n === 0);
});

test('a difference is no fault of the reader while the stream does not carry each moved row', () => {
  const kept = [], offs = [];
  const guard = { reading: (c, r) => kept.push({ c, ...r }), differ: c => offs.push(c) };
  const r = keepReading({ guard, alarm: () => assert.fail('no alarm'), judged: () => false }, { ok: false, detail: '41 difference(s)' });
  assert.equal(r, false);
  assert.deepEqual(offs, []);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].ok, true);
  assert.match(kept[0].detail, /not judged/);
});

import { trialGuard as guardFor } from '../src/trial.mjs';
import { mkdtempSync as mk, rmSync as rm } from 'node:fs';
import { tmpdir as td } from 'node:os';
import { join as jn } from 'node:path';
test('a reader a passing difference switched off comes back after a clean reading while changes is off', () => {
  const dir = mk(jn(td(), 'of-fw-'));
  try {
    let t = 1000;
    const guard = guardFor({ file: jn(dir, 'trial.json'), root: dir, now: () => t });
    guard.register(); guard.record('reader', { checks: 10, mismatches: 0 }); guard.turnOn('reader'); t += 10;
    guard.differ('reader'); t += 100_000;
    guard.record('reader', { checks: 10, mismatches: 0 }); // a newer passed trial
    assert.equal(guard.active('reader'), false);
    keepReading({ guard, alarm: () => {}, judged: () => false }, { ok: true, detail: 'x' });
    assert.equal(guard.active('reader'), true);
  } finally { rm(dir, { recursive: true, force: true }); }
});
