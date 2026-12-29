// The twin seed job runs seeds 1 to 20 at 200 changes, one job for each seed, never on a pull request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const text = readFileSync(new URL('../.github/workflows/twin-seeds.yml', import.meta.url), 'utf8');

test('the twin seed workflow has one matrix entry for each seed 1 to 20 at 200 changes', () => {
  const m = text.match(/seed: \[([^\]]*)\]/);
  assert.deepEqual(m[1].split(',').map(Number), Array.from({ length: 20 }, (_, i) => i + 1));
  assert.match(text, /OF_TWIN_CHANGES: 200/);
  assert.match(text, /OF_TWIN_SEED: \$\{\{ matrix\.seed \}\}/);
  assert.match(text, /fail-fast: false/);
});

test('the twin seed workflow starts by hand or on a schedule, never on a pull request', () => {
  const on = text.slice(text.indexOf('\non:'), text.indexOf('\npermissions'));
  assert.match(on, /schedule:/);
  assert.match(on, /workflow_dispatch:/);
  assert.doesNotMatch(on, /pull_request|push:/);
});
