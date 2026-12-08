// Run watch and hold: silent runs stop as a typed fault, a pause ends running sessions, and host clean-up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTree } from '../adapters/agent/proc.mjs';
import { kindOf } from '../src/runner.mjs';

test('a-silent-run-stops-as-a-typed-fault', async () => {
  // Alive but silent past the limit: its whole tree is killed and the error is of kind 'silent'.
  const t0 = Date.now();
  await assert.rejects(runTree('sh', ['-c', 'echo start; sleep 30'], { timeout: 60_000, silent: 300, grace: 200 }),
    e => e.silent === true && kindOf(e) === 'silent');
  assert.ok(Date.now() - t0 < 5000);
  // Output keeps it alive: a run that speaks more often than the limit is not silent.
  assert.equal(await runTree('sh', ['-c', 'for i in 1 2 3 4; do echo $i; sleep 0.2; done'], { silent: 600 }), '1\n2\n3\n4\n');
});
