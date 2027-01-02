// A front process that dies: the engine names the exit cause and the last memory it reported, the front survives a stray fault,
// and the alarm ends once the front process has stayed up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { watchFront, deathCause } from '../src/front-watch.mjs';

const tick = () => new Promise(r => setImmediate(r));
const fakeFront = cause => ({ child: new EventEmitter(), cause });

test('a death names its signal, its memory and its last fault', () => {
  const text = deathCause(null, 'SIGKILL', { cause: () => ({ now: 20_000, memory: { rss: 1_500 * 1048576, heapUsed: 900 * 1048576, at: 10_000 }, fault: 'Error: boom' }) });
  assert.match(text, /signal SIGKILL/); assert.match(text, /1500 MB resident/); assert.match(text, /900 MB heap/); assert.match(text, /reported 10 s before/); assert.match(text, /last fault: Error: boom/);
  assert.match(deathCause(1, null, {}), /exit code 1/);
});

test('the alarm and the log line of a death loop carry the cause, and the alarm ends after a quiet spell', async () => {
  const alarms = [], cleared = [], logs = [];
  let t = 0, cur = fakeFront(() => ({ memory: { rss: 2048 * 1048576, heapUsed: 1024 * 1048576, at: 0 }, now: 1000 }));
  const w = watchFront({ start: async () => (cur = fakeFront()), alarm: a => alarms.push(a), clear: k => cleared.push(k), log: m => logs.push(m), now: () => (t += 10_000), wait: async () => {}, quietMs: 20 });
  w.watch(cur);
  const first = cur;
  first.child.emit('exit', null, 'SIGKILL'); await tick();
  for (let i = 0; i < 2; i++) { cur.child.emit('exit', 137, null); await tick(); }
  assert.equal(alarms.length, 1);
  assert.match(alarms[0].text, /last: exit code 137/);
  assert.equal(logs.length, 3); assert.match(logs[0], /signal SIGKILL/);
  t += 1_000_000; // the next check finds the last death long ago
  await new Promise(r => setTimeout(r, 60));
  assert.deepEqual(cleared, ['engine:front-dies']);
});
