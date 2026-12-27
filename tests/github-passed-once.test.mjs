import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { PASSED } from '../adapters/github.mjs';

test('the passed check results are written once and exported', () => {
  assert.equal([...PASSED].sort().join(), 'neutral,skipped,success');
  const hits = execFileSync('git', ['grep', '-c', "'neutral', '" + "skipped'", '--', 'adapters', 'src'], { encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(hits.map(h => h.split(':')[0]), ['adapters/github.mjs']);
  assert.equal(hits.length, 1);
});
