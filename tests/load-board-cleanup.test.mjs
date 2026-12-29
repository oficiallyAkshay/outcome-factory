// When the load test fails, none of the processes it started is still alive (a live one holds the test shard until the job limit).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run, alive, endAll } from './fixtures/load-board.mjs';

test('after a failed load run none of its processes is still alive', { timeout: 120_000 }, async () => {
  const p = run().catch(() => 'failed');
  for (let i = 0; i < 600 && alive().length < 3; i++) await new Promise(r => setTimeout(r, 100));
  assert.ok(alive().length >= 3, 'the engine, the front and the client run');
  const pids = alive().map(x => x.pid);
  await endAll(); // what the after hook of the load test does when the test fails or is cut
  assert.deepEqual(alive(), []);
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  await p;
});
