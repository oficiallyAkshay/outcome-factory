// The ended states of a run, and the closed states of a ticket, are listed in src/stage.mjs only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPEN_RUN, ENDED_RUN, CLOSED_TICKET } from '../src/stage.mjs';

const dir = fileURLToPath(new URL('../src/', import.meta.url));
// proof-typed.mjs stays a leaf the kernel loads, so it cannot import stage.mjs: its one closed-intent test is the single exception.
const copy = /'done'\s*,\s*'failed'\s*,\s*'cancelled'\s*,\s*'superseded'|'closed'\s*,\s*'cancelled'\s*\]|'running'\s*,\s*'waiting'\s*,\s*'interrupted'\s*,\s*'cancelling'|'running'\s*,\s*'interrupted'\s*,\s*'cancelling'\s*,\s*'waiting'|'waiting'\s*,\s*'running'\s*,\s*'interrupted'\s*,\s*'cancelling'/;

test('only src/stage.mjs defines the run and ticket state lists', () => {
  const found = readdirSync(dir).filter(f => f.endsWith('.mjs') && f !== 'stage.mjs' && f !== 'proof-typed.mjs' && copy.test(readFileSync(join(dir, f), 'utf8')));
  assert.deepEqual(found, []);
});

test('the lists hold the values', () => {
  assert.deepEqual([...ENDED_RUN].sort(), ['cancelled', 'done', 'failed', 'superseded']);
  assert.equal(OPEN_RUN.length, 4);
  assert.deepEqual(CLOSED_TICKET, ['closed', 'cancelled']);
});
