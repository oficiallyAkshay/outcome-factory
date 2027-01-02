// One difference turns the reader off in the trial file, and only a trial that passes after it turns it on again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trialGuard } from '../src/trial.mjs';

const rig = () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-differ-'));
  let t = 1000;
  const guard = trialGuard({ file: join(dir, 'trial.json'), root: dir, now: () => t });
  return { guard, tick: n => { t += n; }, done: () => rmSync(dir, { recursive: true, force: true }) };
};

test('a passed trial may turn the reader on; a difference turns it off and keeps it off until a newer pass', () => {
  const { guard, tick, done } = rig();
  guard.register();
  assert.equal(guard.mayTurnOn('reader'), false, 'no record yet');
  guard.record('reader', { checks: 5000, mismatches: 0 });
  assert.equal(guard.mayTurnOn('reader'), true);
  guard.turnOn('reader');
  assert.equal(guard.active('reader'), true);
  tick(10);
  assert.equal(guard.differ('reader'), true);
  assert.equal(guard.active('reader'), false);
  assert.equal(guard.mayTurnOn('reader'), false, 'a clean reading after a difference does not switch it back');
  tick(10);
  guard.record('reader', { checks: 5000, mismatches: 0 });
  assert.equal(guard.mayTurnOn('reader'), true, 'a newer passed trial does');
  done();
});

test('the owner override off is never turned on by a reading', () => {
  const { guard, done } = rig();
  guard.register();
  guard.record('reader', { checks: 5, mismatches: 0 });
  guard.override('reader', 'off');
  assert.equal(guard.mayTurnOn('reader'), false);
  done();
});
