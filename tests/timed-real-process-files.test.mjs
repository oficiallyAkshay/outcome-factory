import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseIsolated, TIMED } from '../scripts/test.mjs';

// Replays the run record of the stopped ticket: the macOS legs of the gate failed on the tests that start real processes, a real
// Chrome or a real receiver and wait for them on a clock, while the other files of the shard loaded the machine.
const REAL = [
  'tests/trial-watcher.test.mjs', // 20 real jobs, each with a process group, ended inside 20 seconds
  'tests/page-loads.test.mjs', // a real Chrome loads planted pages
  'tests/cell-receiver.test.mjs', // a real receiver frees its port while its job runs
  'tests/browser-tabs.test.mjs', // a real browser starts, with a keeper and a relay
  'tests/browser-cleanup.test.mjs', // a real browser opens and closes tabs and pop-ups
];

test('the files that start real processes and wait on a clock run alone, after the others', () => {
  const timed = parseIsolated(readFileSync(new URL('../' + TIMED, import.meta.url), 'utf8'));
  for (const f of REAL) assert.ok(timed.has(f), `${f} is not in ${TIMED}`);
});
