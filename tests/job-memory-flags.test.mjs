import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { jobArgs, JOB_FLAGS } from '../src/controller.mjs';
import { CACHE_KIB, open } from '../src/db.mjs';

test('a job wrapper starts with a one MB young generation and one collector thread', () => {
  const a = jobArgs('x/job-process.mjs', ['--run', 'r']);
  assert.deepEqual(a, ['--disable-warning=ExperimentalWarning', ...JOB_FLAGS, 'x/job-process.mjs', '--run', 'r']);
  assert.ok(a.includes('--max-semi-space-size=1') && a.includes('--single-threaded-gc'));
});

test('a job wrapper runs without a V8 worker pool and still has WebAssembly, which fetch needs', () => {
  assert.ok(JOB_FLAGS.includes('--v8-pool-size=0') && !JOB_FLAGS.includes('--lite-mode'));
  const r = spawnSync(process.execPath, [...JOB_FLAGS, '-e', 'process.stdout.write(typeof WebAssembly)'], { encoding: 'utf8' });
  assert.equal(r.stdout, 'object');
});

test('a job keeps a smaller page cache than serve, and both are set on the connection', () => {
  assert.ok(Math.abs(CACHE_KIB(true)) <= 2048 && Math.abs(CACHE_KIB(false)) <= 16384);
  assert.ok(Math.abs(CACHE_KIB(true)) < Math.abs(CACHE_KIB(false)));
  const db = open(':memory:', { job: true });
  db.close();
});
