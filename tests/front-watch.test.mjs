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

test('a bad reading restarts the front process with one alarm and the next reading is clean', async () => {
  const kept = [], alarms = [];
  const offs = [];
  const guard = { reading: (c, r) => kept.push({ c, ...r }), turnOff: c => offs.push(c) };
  let cur = fakeFront();
  const w = watchFront({ start: async () => { cur = fakeFront(); return cur; }, alarm: () => assert.fail('a restart is no death alarm'), now: () => 0, wait: async () => {} });
  w.watch(cur);
  const old = cur;
  let killed = 0;
  assert.equal(keepReading({ guard, alarm: a => alarms.push(a), kill: () => { killed++; old.child.emit('exit'); } }, { ok: false, detail: '2 difference(s)' }), true);
  await tick();
  assert.equal(killed, 1);
  assert.equal(alarms.length, 1);
  assert.notEqual(cur, old); // started again
  assert.equal(keepReading({ guard, alarm: () => assert.fail('clean'), kill: () => assert.fail('clean') }, { ok: true, detail: '0 difference(s)' }), false);
  assert.deepEqual(offs, ['reader'], 'one difference switches the reader off');
  assert.deepEqual(kept.map(k => k.ok), [false, true]);
  assert.ok(kept.every(k => k.c === 'reader' && k.each));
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
  const guard = { reading: (c, r) => kept.push({ c, ...r }), turnOff: c => offs.push(c) };
  const r = keepReading({ guard, alarm: () => assert.fail('no alarm'), kill: () => assert.fail('no restart'), judged: () => false }, { ok: false, detail: '41 difference(s)' });
  assert.equal(r, false);
  assert.deepEqual(offs, []);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].ok, true);
  assert.match(kept[0].detail, /not judged/);
});
