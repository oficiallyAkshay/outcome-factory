// A run a place refused never tried that place again, also after the place changed (live, 2026-12-28: the other Mac got a newer build
// and a signed-in browser, and 30 runs it had refused stayed on the engine machine until their records were cleared by hand).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { failPlace, failedOn, placesLeft, placeSays } from '../adapters/agent/cells.mjs';
import { remoteOf } from '../adapters/agent/remote.mjs';

const sheet = more => ({ os: 'mac', repos: ['x'], minutes: 120, browser: false, board: false, rewrite: false, vault: true, build: 'cell-9.0.0', ...more });
function rig() {
  let t = 1000; const db = open(':memory:', { now: () => ++t });
  const put = s => db.sheetPut({ machine: 'other Mac', hash: JSON.stringify(s), body: JSON.stringify(s), sent: true });
  return { db, put, remote: remoteOf({ cmd: ['runner'], slots: 2, repos: ['x'] }) };
}

test('a refusal counts while the place says what it said then, and the run tries the place again once it has changed', () => {
  const w = rig();
  w.put(sheet());
  failPlace(w.db, 'T-1#1', 'needs a signed-in browser', w.remote, { at: 'other' });
  assert.ok(failedOn(w.db, 'T-1#1').has('other'));
  assert.equal(placesLeft(w.db, 'T-1#1', w.remote).includes('other'), false);
  w.put(sheet({ lacks: { 'signed-in-browser': 'no profile' } })); // the same build and the same things: only its words differ
  assert.ok(failedOn(w.db, 'T-1#1').has('other'), 'nothing it has changed');
  w.put(sheet({ browser: true }));
  assert.equal(failedOn(w.db, 'T-1#1').has('other'), false, 'it has a browser now');
  assert.equal(placesLeft(w.db, 'T-1#1', w.remote)[0], 'other');
  failPlace(w.db, 'T-1#1', 'the page needs a login it lacks', w.remote, { at: 'other' });
  assert.ok(failedOn(w.db, 'T-1#1').has('other'), 'it failed there again, as it is now');
  w.put(sheet({ browser: true, build: 'cell-9.0.1' }));
  assert.equal(failedOn(w.db, 'T-1#1').has('other'), false, 'a newer build');
});

test('a refusal stored with no word of the place, and one of this machine, always count', () => {
  const w = rig();
  w.db.kvJson('failedat:T-2#1', [{ at: 'other', why: 'old row' }]);
  w.put(sheet({ browser: true }));
  assert.ok(failedOn(w.db, 'T-2#1').has('other'));
  failPlace(w.db, 'T-2#1', 'no', w.remote, { at: 'here' });
  assert.equal(placeSays(w.db, 'here'), null);
  assert.ok(failedOn(w.db, 'T-2#1').has('here'));
});
