import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failedTestsIn } from '../adapters/github.mjs';

// The run record of a pull request whose mac job printed "FAIL line N: <check>: got ..., want ..." for each failed check.
const MAC_LOG = [
  'mac\tRun checks\t2026-12-25T10:00:00.0000000Z == mac',
  'mac\tRun checks\t2026-12-25T10:00:00.0000000Z FAIL line 1236: crash is sent',
  'mac\tRun checks\t2026-12-25T10:00:00.0000000Z FAIL line 1237: crash says its kind: got nil, want Optional("crash")',
  'mac\tRun checks\t2026-12-25T10:00:00.0000000Z FAIL line 1239: crash has its file: got nil, want Optional("mac/faults.swift")',
  'mac\tRun checks\t2026-12-25T10:00:00.0000000Z FAIL line 1236: uncaught is sent',
  'mac\tRun checks\t2026-12-25T10:00:00.0000000Z FAIL line 1243: a second fault at the same place sends nothing: got 1, want 7',
  'mac\tRun checks\t2026-12-25T10:00:00.0000000Z FAIL line 1244: the same kind at another place is a new report',
  'mac\tRun checks\t2026-12-25T10:00:00.0000000Z 7574 passed, 40 failed',
].join('\n');

test('a failed check of the mac job is named by its words, not by the word "line"', () => {
  const names = failedTestsIn(MAC_LOG).map(t => t.name);
  assert.deepEqual(names, [
    'crash is sent',
    'crash says its kind',
    'crash has its file',
    'uncaught is sent',
    'a second fault at the same place sends nothing',
    'the same kind at another place is a new report',
  ]);
});

test('a FAIL line that names a path still names that path', () => {
  assert.deepEqual(failedTestsIn('FAIL tests/a.test.mjs'), [{ name: 'tests/a.test.mjs', file: 'tests/a.test.mjs' }]);
});
