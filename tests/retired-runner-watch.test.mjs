// What the removed runner watch kept in an engine's database goes at the next start; everything else stays.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { retireRunnerWatch } from '../src/retired-runner-watch.mjs';

test('the open alarms and the kept keys of the runner watch end, and other ones stay', () => {
  const db = open(':memory:');
  const gone = ['ci-runner:o/a', 'engine:ci-runner', 'engine:refused:runner-watch:o/a', 'alarm-unfiled:engine:ci-runner'];
  for (const key of [...gone, 'engine:github-poll']) db.alarm({ key, text: 'x' });
  db.outboundLog({ call: 'runner-watch', target: 'o/a', event: 'refused', answer: '403' });
  const keys = ['runner-read:o/a', 'hook:jobs:o/a', 'refusal:runner-watch:o/a', 'refusalparts:runner-watch:o/a', 'ghfact:o/a:can-write', 'ghfact:o/a:runner-label'];
  for (const k of [...keys, 'hook:heard:o/a']) db.kv(k, '1');
  retireRunnerWatch(db);
  retireRunnerWatch(db);
  assert.deepEqual(db.alarms().map(a => a.key), ['engine:github-poll']);
  assert.deepEqual(keys.filter(k => db.kv(k) !== null), []);
  assert.equal(db.kv('hook:heard:o/a'), '1');
  assert.equal(db.outboundLogs().at(-1).event, 'good');
});
