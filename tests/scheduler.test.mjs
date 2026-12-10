// Shutdown and restart leave no timer, config watch or event listener behind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { scheduler } from '../src/scheduler.mjs';

test('closing the scheduler stops timers, the owned watch and the event listener', async () => {
  const s = scheduler(), bus = new EventEmitter(), seen = [];
  let watchClosed = false;
  s.interval(() => seen.push('interval'), 10);
  s.timeout(() => seen.push('timeout'), 10);
  s.listen(bus, 'event', () => seen.push('event'));
  s.own({ close() { watchClosed = true; } });
  assert.equal(bus.listenerCount('event'), 1);
  s.close();
  assert.equal(bus.listenerCount('event'), 0, 'listener removed');
  assert.ok(watchClosed, 'watch closed');
  bus.emit('event');
  await new Promise(r => setTimeout(r, 50));
  assert.deepEqual(seen, [], 'nothing runs after close');
});

test('a callback that is already queued does nothing after close', () => {
  const s = scheduler(), bus = new EventEmitter(), seen = [];
  s.listen(bus, 'event', () => seen.push('tick'));
  const handlers = bus.listeners('event');
  s.close();
  handlers[0]();
  assert.deepEqual(seen, []);
});

test('one failing stop does not keep the others running', () => {
  const s = scheduler(); let ok = false;
  s.own({ close() { ok = true; } });
  s.own({ close() { throw new Error('boom'); } });
  s.close();
  assert.ok(ok);
});

import { pullSeconds } from '../src/scheduler.mjs';
test('the pull cadence is a live config key, and --every must be a positive number', () => {
  assert.equal(pullSeconds(undefined, {}), 30);
  assert.equal(pullSeconds(undefined, { pullEverySeconds: 120 }), 120);
  assert.equal(pullSeconds('5', { pullEverySeconds: 120 }), 5, 'the flag overrides the config');
  assert.equal(pullSeconds(undefined, {}, { pollSeconds: 60 }), 60, 'with no config value, the tracker\'s own poll timing');
  assert.equal(pullSeconds(undefined, { pullEverySeconds: 120 }, { pollSeconds: 60 }), 120, 'the config overrides the tracker');
  for (const bad of ['abc', '0', '-3', '', 'Infinity']) assert.throws(() => pullSeconds(bad, {}), /--every must be a positive number/, bad);
});

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.mjs';
test('pullEverySeconds in a real config file reaches the pull beat', () => {
  const d = mkdtempSync(join(tmpdir(), 'of-pull-'));
  const f = join(d, 'outcome-factory.json');
  writeFileSync(f, JSON.stringify({ pullEverySeconds: 300 }));
  assert.equal(pullSeconds(undefined, loadConfig(f)), 300);
});
