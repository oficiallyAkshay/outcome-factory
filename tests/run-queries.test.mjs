// One place for the open-run list, the re-checking set, and the shutdown step write; one intent translation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { intentOf } from '../src/stage.mjs';

const T = (id) => ({ id, source: 'test', job: 'build', outcome: 'a' });

test('openRuns lists runs in every open state and checkingRuns lists runs that only re-check a wait', () => {
  const db = open();
  for (const id of ['a', 'b', 'c']) { db.upsertTicket(T(id)); db.startRun({ id: `${id}#1`, ticket: id, job: 'build' }); }
  db.setStep('a#1', 's', 'waiting', { until: { kind: 'event', events: [] } });
  db.setStep('b#1', 's', 'running');
  db.moveRun('c#1', ['running'], 'done');
  assert.deepEqual(db.openRuns().map(r => r.id).sort(), ['a#1', 'b#1']);
  assert.deepEqual([...db.checkingRuns()], ['a#1']);
});

test('interruptSteps marks the running step interrupted and sends a change event', () => {
  const db = open();
  db.upsertTicket(T('a')); db.startRun({ id: 'a#1', ticket: 'a', job: 'build' });
  db.setStep('a#1', 's', 'running');
  const seen = [];
  db.on('change', k => seen.push(k));
  db.interruptSteps('a#1');
  assert.equal(db.step('a#1', 's').state, 'interrupted');
  assert.ok(seen.includes('step'));
});

test('intentOf passes an intent through and maps a stage name to its intent', () => {
  assert.equal(intentOf('held'), 'held');
  assert.equal(intentOf('done'), 'closed');
  assert.equal(intentOf('stopped'), 'cancelled');
  assert.equal(intentOf('ready'), 'open');
});
