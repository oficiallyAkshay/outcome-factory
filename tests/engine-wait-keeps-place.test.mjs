// A step whose engine call got no answer waits on the machine that holds the engine link and runs again there; it leaves only when that keeps happening.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { waitForEngine, failedAt, placeOf, ENGINE_WAIT, ENGINE_WAITS, ENGINE_WAIT_MS } from '../adapters/agent/cells.mjs';
import { PLACE } from '../adapters/agent/remote.mjs';
import { cells } from '../src/place.mjs';

const rig = () => {
  const db = open(':memory:', { now: () => 1_000_000 });
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', title: 't' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' });
  db.kv(`${PLACE}T-1#1`, 'remote');
  return db;
};
const wait = (db, needs = ['engine'], has = ['engine']) => waitForEngine(db, 'T-1#1', needs, has, 'no answer');

test('a step that needs the engine on a place that has it waits there and runs again', () => {
  const db = rig();
  const e = wait(db);
  assert.ok(e instanceof Error);
  assert.equal(e.kind, 'transient');
  assert.equal(e.remote, true);
  assert.equal(e.retryAt, db.now() + ENGINE_WAIT_MS);
  assert.deepEqual(failedAt(db, 'T-1#1'), [], 'the place is not failed');
  assert.equal(placeOf(db, 'T-1#1'), 'remote', 'the run keeps its place');
});

test('a place that lacks the engine does not wait', () => {
  const db = rig();
  assert.equal(wait(db, ['engine'], []), null);
  assert.equal(waitForEngine(db, 'T-1#1', ['engine'], undefined, 'no answer'), null, 'nothing known of the place');
});

test('another need that the place lacks does not wait, and a step with no engine need does not either', () => {
  const db = rig();
  assert.equal(wait(db, ['engine', 'signed-in-browser'], ['engine']), null);
  assert.equal(wait(db, ['signed-in-browser'], ['engine', 'signed-in-browser']), null);
});

test('after the set waits in a row the step leaves, and the count starts again', () => {
  const db = rig();
  for (let i = 0; i < ENGINE_WAITS; i++) assert.ok(wait(db), `wait ${i + 1}`);
  assert.equal(wait(db), null);
  for (let i = 0; i < ENGINE_WAITS; i++) assert.ok(wait(db), `wait ${i + 1} of the new count`);
  assert.equal(wait(db), null);
});

test('the wait count of an ended run is removed, that of an open run is kept', () => {
  const db = rig();
  wait(db);
  cells(db);
  assert.equal(db.kv(`${ENGINE_WAIT}T-1#1`), '1');
  db.moveRun('T-1#1', ['running'], 'done');
  cells(db);
  assert.equal(db.kv(`${ENGINE_WAIT}T-1#1`), null);
});
