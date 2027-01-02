// A change that a fault switched off (an old lock, a fault long gone) is switched on again at the next reading of the reader, and its alarm ends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trialGuard } from '../src/trial.mjs';
import { keepReading } from '../src/front-watch.mjs';

test('the changes stream comes back at the next reading after a fault, and its alarm is cleared', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-back-')), cleared = [];
  try {
    const guard = trialGuard({ file: join(dir, 'trial.json'), root: dir });
    guard.register();
    for (const c of ['changes', 'reader']) { guard.record(c, { checks: 10, mismatches: 0 }); guard.turnOn(c); }
    assert.equal(guard.fault('changes', new Error('boom')), true);
    assert.equal(guard.active('changes'), false);
    keepReading({ guard, alarm() {}, clear: k => cleared.push(k), judged: () => false }, { ok: true, detail: 'none' });
    assert.equal(guard.active('changes'), true);
    assert.ok(cleared.includes('trial:changes'));
    // An owner's off stays off.
    guard.override('changes', 'off');
    keepReading({ guard, alarm() {}, clear() {}, judged: () => false }, { ok: true, detail: 'none' });
    assert.equal(guard.active('changes'), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
