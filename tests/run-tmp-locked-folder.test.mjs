import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeRunTmp, removeRunTmp, runTmpPath, sweepRunTmp } from '../adapters/agent/run-tmp.mjs';

// A tool left a mode-000 subfolder with a file in it inside the run's folder.
function lock(runId, root) {
  const dir = makeRunTmp(runId, root);
  const sub = join(dir, 'spot-1', 'locked');
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, 'f'), 'x');
  chmodSync(sub, 0o000);
  return dir;
}
const root = () => mkdtempSync(join('/tmp', 'of-lock-'));

test('removeRunTmp removes a run folder that holds a locked subfolder', () => {
  const r = root();
  const dir = lock('run-locked', r);
  assert.equal(removeRunTmp('run-locked', r), true);
  assert.equal(existsSync(dir), false);
  rmSync(r, { recursive: true, force: true });
});

test('sweepRunTmp removes a locked folder and goes on to the next', () => {
  const r = root();
  lock('run-1', r); lock('run-2', r); makeRunTmp('run-keep', r);
  assert.equal(sweepRunTmp(['run-keep'], r), 2);
  assert.equal(existsSync(runTmpPath('run-keep', r)), true);
  assert.equal(existsSync(runTmpPath('run-1', r)), false);
  assert.equal(existsSync(runTmpPath('run-2', r)), false);
  rmSync(r, { recursive: true, force: true });
});

test('a folder that cannot be removed is logged, not thrown, and the sweep goes on', { skip: process.getuid?.() === 0 }, () => {
  const r = root();
  makeRunTmp('run-a', r); makeRunTmp('run-b', r);
  const logs = [];
  chmodSync(r, 0o500); // the root forbids removing entries
  try {
    assert.doesNotThrow(() => removeRunTmp('run-a', r, m => logs.push(m)));
    assert.doesNotThrow(() => sweepRunTmp([], r, m => logs.push(m)));
  } finally { chmodSync(r, 0o700); }
  assert.equal(logs.length, 3);
  rmSync(r, { recursive: true, force: true });
});
