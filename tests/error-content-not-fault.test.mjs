import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob, kindOf } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';

const T = { id: 'N-1', source: 'test', job: 'x', outcome: 'a' };
const run = async (steps, adapters = {}) => {
  const db = open(':memory:');
  try { return await runJob(db, { run: 'r', runbook: { id: 'x', steps }, ticket: T, code: builtins(adapters).code, adapters }); }
  finally { db.close(); }
};

test('a failing shell step whose output says connection refused is failed, not retried as transient', async () => {
  const res = await run([{ id: 'a', kind: 'code', run: 'shell', command: 'echo "connect ECONNREFUSED: connection refused; rate limit exceeded"; exit 1' }]);
  assert.equal(res.state, 'failed');
  assert.equal(res.kind, 'fatal');
});

test('a failing repo.check whose output says database is locked is not a local fault: it fails the step', async () => {
  const res = await run([{ id: 'b', kind: 'code', run: 'repo.check', command: 'echo "SQLITE_BUSY: database is locked, no space left on device"; exit 1' }]);
  assert.equal(res.state, 'failed');
  assert.equal(res.kind, 'fatal');
});

test('an error tagged fatal is not read for local-fault text; a bare error with that text still is', () => {
  assert.equal(kindOf(Object.assign(new Error('x: database is locked'), { kind: 'fatal' })), 'fatal');
  assert.equal(kindOf(new Error('x: database is locked')), 'transient');
});
