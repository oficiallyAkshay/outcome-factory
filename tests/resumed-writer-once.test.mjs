// Every `resumed` entry is written by writeResumed (adapters/agent/resume.mjs): one place, the same defaults.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.mjs';
import { writeResumed } from '../adapters/agent/resume.mjs';

test('the resumed kind is written in one place', () => {
  const out = execFileSync('git', ['grep', '-n', "kind: 'resumed'", '--', 'adapters', 'src'], { encoding: 'utf8' }).trim().split('\n');
  assert.equal(out.length, 1, out.join('\n'));
  assert.match(out[0], /^adapters\/agent\/resume\.mjs:/);
});

test('writeResumed counts the run entries and sets the defaults', () => {
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 't', job: 'build' });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  const a = writeResumed(db, 'T-1', 'r1', { saved: 'saved:r0:1', handover: 'h' });
  const b = writeResumed(db, 'T-1', 'r1', { handover: 'h', how: 'session' });
  assert.equal(a.key, 'resumed:r1:1');
  assert.equal(b.key, 'resumed:r1:2');
  assert.deepEqual(a.body, { run: 'r1', saved: 'saved:r0:1', start: null, how: 'handover', holds: true, handover: 'h' });
  assert.equal(b.body.how, 'session');
  assert.equal(b.body.saved, null);
});
