// Owner ruling 2026-12-09: work not tied to an outcome never runs. Unplaced work is a non-ideal state.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { schedule, explainer, UNPLACED_WHY } from '../src/router.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const L = { key: 'repo', total: 4, pools: [], lanes: [{ id: 'oss', key: 'repo', values: ['r'], slots: 4, mode: 'live' }] };
const head = (id, title) => ({ id, source: 'test', job: 'review', title, repo: 'r' });
const kid = (id, parent) => ({ id, source: 'test', job: 'build', title: 'work', repo: 'r', parent, outcome: parent });
const ids = db => schedule(db, L).map(x => x.ticket.id);
const setup = (...ts) => { const db = open(':memory:', { now: clock() }); ts.forEach(t => db.upsertTicket(t)); return db; };

test('a ready ticket under an "Unplaced work" outcome is not scheduled; under a real outcome it is', () => {
  const db = setup(head('OSS-768', 'Parent: Unplaced work'), kid('OSS-1297', 'OSS-768'));
  assert.deepEqual(ids(db), []);
  assert.equal(explainer(db, L)(db.ticket('OSS-1297')), UNPLACED_WHY);
  db.upsertTicket(head('OSS-900', 'Make trial scripts run'));
  db.upsertTicket(kid('OSS-1297', 'OSS-900'));
  assert.deepEqual(ids(db), ['OSS-1297']);
  assert.match(explainer(db, L)(db.ticket('OSS-1297')), /starts next/);
});

test('a loose ticket with no outcome is not scheduled', () => {
  const db = setup({ id: 'X-1', source: 'test', job: 'build', title: 'alone', repo: 'r' });
  assert.deepEqual(ids(db), []);
  assert.match(explainer(db, L)('X-1' && db.ticket('X-1')), /^Not running: no line/);
});

test('a ticket in the catch-all lane is not scheduled', () => {
  const C = { ...L, lanes: [...L.lanes, { id: 'rest', catchAll: true, slots: 4, mode: 'live' }] };
  const db = setup({ ...head('H-1', 'Real outcome'), repo: 'other' }, { ...kid('H-2', 'H-1'), repo: 'other' });
  assert.deepEqual(schedule(db, C).map(x => x.ticket.id), []);
  assert.match(explainer(db, C)(db.ticket('H-2')), /^Not running: no line/);
});
