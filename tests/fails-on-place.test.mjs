// A "blocked, with needs" answer fails the run on its place, except on the last place (this machine) when the sheet says this machine
// has every need named and no other place is left: nothing is left to go to, so it was only a placefail alarm
// (adapters/agent/cells.mjs failsOnPlace).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { failsOnPlace, failPlace } from '../adapters/agent/cells.mjs';

const far = { slots: 1, has: { here: ['engine', 'mac'], other: ['browser'], cells: [] } };
const rig = () => { const db = open(':memory:'); db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', title: 't' }); db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' }); return db; };

test('this machine keeps the run when it has every need named and no other place is left', () => {
  const db = rig();
  failPlace(db, 'T-1#1', 'no', far, { at: 'other' });
  assert.equal(failsOnPlace(db, 'T-1#1', far, 'here', ['engine', 'mac']), false);
});

test('this machine fails the run while another place is left, or for a need it lacks; other places always fail it', () => {
  const db = rig();
  assert.equal(failsOnPlace(db, 'T-1#1', far, 'here', ['engine']), true, 'the other machine is still left');
  failPlace(db, 'T-1#1', 'no', far, { at: 'other' });
  assert.equal(failsOnPlace(db, 'T-1#1', far, 'here', ['engine', 'browser']), true);
  assert.equal(failsOnPlace(db, 'T-1#1', far, 'other', ['engine']), true);
  assert.equal(failsOnPlace(db, 'T-1#1', undefined, 'here', ['engine']), true);
});
