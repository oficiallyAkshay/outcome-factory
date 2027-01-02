// A reader a difference switched off comes back after a trial a lock stopped, and each switch-off names its reason in the trial file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trialGuard } from '../src/trial.mjs';
import { retryLocked } from '../src/front-watch.mjs';

const rig = () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-stays-'));
  let t = 1_000_000;
  const guard = trialGuard({ file: join(dir, 'trial.json'), root: dir, now: () => t });
  return { guard, tick: n => { t += n; }, done: () => rmSync(dir, { recursive: true, force: true }) };
};

test('a lock that stopped the trial after a difference is tried again, and the reader comes back; a true difference still turns it off', async () => {
  const { guard, tick, done } = rig();
  try {
    guard.register();
    guard.record('reader', { checks: 10, mismatches: 0 });
    guard.turnOn('reader');
    tick(10);
    assert.equal(guard.differ('reader', 'held 1 full 2'), true);
    tick(10);
    guard.record('reader', { checks: 0, mismatches: 0, lock: true, error: 'database is locked' });
    assert.equal(guard.active('reader'), false);
    tick(3 * 60_000);
    const back = await retryLocked({ guard, trials: { reader: async () => ({ checks: 10, mismatches: 0 }) } });
    assert.equal(back, 'reader');
    assert.equal(guard.active('reader'), true);
    // a true difference switches it off at once and is not retried as a lock
    guard.differ('reader', 'held 3 full 4');
    assert.equal(guard.active('reader'), false);
    tick(3 * 60_000);
    assert.equal(await retryLocked({ guard, trials: { reader: async () => { throw new Error('must not run'); } } }), null);
  } finally { done(); }
});

test('each switch-off writes its reason: a failed trial and the owner override too', () => {
  const { guard, tick, done } = rig();
  try {
    guard.register();
    guard.record('reader', { checks: 10, mismatches: 0 });
    guard.turnOn('reader');
    tick(10);
    guard.record('reader', { checks: 10, mismatches: 2 });
    assert.match(guard.entry('reader').switchOffs.at(-1).why, /trial failed: 2 difference/);
    guard.record('reader', { checks: 10, mismatches: 0 });
    guard.turnOn('reader');
    guard.override('reader', 'off');
    assert.match(guard.entry('reader').switchOffs.at(-1).why, /owner/);
    guard.override('reader', null);
    guard.turnOn('reader');
    guard.turnOff('reader');
    assert.match(guard.entry('reader').switchOffs.at(-1).why, /turned off/);
    assert.equal(guard.entry('reader').switchOffs.length, 3);
  } finally { done(); }
});
