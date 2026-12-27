import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { watchFront } from '../src/front-watch.mjs';

const fakeFront = () => ({ child: new EventEmitter() });

test('a front process that dies is started again within 2 seconds', async () => {
  const started = [], first = fakeFront();
  let t = 0;
  const w = watchFront({ start: async () => { const f = fakeFront(); started.push(f); return f; }, ownPort: async () => assert.fail('no fallback'), alarm: () => assert.fail('no alarm'), now: () => t, wait: async ms => { assert.ok(ms <= 2000); } });
  w.watch(first);
  first.child.emit('exit');
  await new Promise(r => setImmediate(r));
  assert.equal(started.length, 1);
  assert.equal(w.state.front, started[0]);
});

test('three deaths in a minute stop the restarts, the engine takes the port and one alarm says why', async () => {
  const alarms = [], started = [];
  let t = 0, own = 0, cur = fakeFront();
  const w = watchFront({ start: async () => { cur = fakeFront(); started.push(cur); return cur; }, ownPort: async () => { own++; }, alarm: a => alarms.push(a), now: () => (t += 10_000), wait: async () => {} });
  w.watch(cur);
  for (let i = 0; i < 3; i++) { cur.child.emit('exit'); await new Promise(r => setImmediate(r)); }
  assert.equal(started.length, 2);
  assert.equal(own, 1);
  assert.equal(alarms.length, 1);
  assert.equal(alarms[0].key, 'engine:front-dies');
  assert.ok(w.state.gaveUp());
});

test('deaths a minute apart are not counted together, and an ending engine starts nothing', async () => {
  let t = 0, own = 0, cur = fakeFront(), n = 0, ending = false;
  const w = watchFront({ start: async () => { n++; cur = fakeFront(); return cur; }, ownPort: async () => { own++; }, alarm: () => {}, now: () => (t += 61_000), wait: async () => {}, stopped: () => ending });
  w.watch(cur);
  for (let i = 0; i < 4; i++) { cur.child.emit('exit'); await new Promise(r => setImmediate(r)); }
  assert.equal(n, 4); assert.equal(own, 0);
  ending = true; cur.child.emit('exit'); await new Promise(r => setImmediate(r));
  assert.equal(n, 4);
});
