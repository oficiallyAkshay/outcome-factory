import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CONTRACT } from '../adapters/agent/result.mjs';
import { pickQuestion } from '../src/picks.mjs';

test('every run is told that each choice states its impact', () => {
  assert.match(CONTRACT, /Every choice or finding the owner reads states its impact/);
  const audit = readFileSync(new URL('../template/index/audit.md', import.meta.url), 'utf8');
  assert.match(audit, /begin `Impact:`/);
});

test('every choice of a findings question says what picking it does', () => {
  const q = pickQuestion([{ key: 'slow-ci', title: 'Checks are slow', text: 'Impact: each change waits 9 minutes.' }]);
  assert.deepEqual(q.choices.filter(c => !c.description), []);
});
