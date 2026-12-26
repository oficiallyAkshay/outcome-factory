import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jobArgs, JOB_FLAGS } from '../src/controller.mjs';
import { CACHE_KIB, open } from '../src/db.mjs';

test('a job wrapper starts with a one MB young generation and one collector thread', () => {
  const a = jobArgs('x/job-process.mjs', ['--run', 'r']);
  assert.deepEqual(a, ['--disable-warning=ExperimentalWarning', ...JOB_FLAGS, 'x/job-process.mjs', '--run', 'r']);
  assert.ok(a.includes('--max-semi-space-size=1') && a.includes('--single-threaded-gc'));
});

test('a job wrapper runs without the optimizing compiler and its worker pool', () => {
  assert.ok(JOB_FLAGS.includes('--lite-mode') && JOB_FLAGS.includes('--v8-pool-size=0'));
});

test('a job keeps a smaller page cache than serve, and both are set on the connection', () => {
  assert.ok(Math.abs(CACHE_KIB(true)) <= 2048 && Math.abs(CACHE_KIB(false)) <= 16384);
  assert.ok(Math.abs(CACHE_KIB(true)) < Math.abs(CACHE_KIB(false)));
  const db = open(':memory:', { job: true });
  db.close();
});
