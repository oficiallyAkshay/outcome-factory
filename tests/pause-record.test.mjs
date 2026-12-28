// Who, when and why of a pause, and one notice when it begins, for each of the three ways a pause starts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { beginPause, endPause, pauses, pauseOf } from '../src/pause-record.mjs';
import { reconcile } from '../src/owner-alerts.mjs';
import { writeFacts } from '../src/engine-facts.mjs';

const world = () => { const clock = { t: 5_000_000 }; return { clock, db: open(':memory:', { now: () => clock.t }) }; };
const rows = db => db.alarmRows().filter(r => r.key.startsWith('pause:') && r.count > 0);

test('an owner pause stores who, when and why, and raises one notice', () => {
  const { db } = world();
  beginPause(db, 'owner', { who: 'ana', why: 'rotating keys' });
  beginPause(db, 'owner', { who: 'bo', why: 'again' }); // a second write keeps the first record and raises no second notice
  const p = pauseOf(db, 'owner');
  assert.deepEqual([p.who, p.why, p.at], ['ana', 'rotating keys', 5_000_000]);
  assert.equal(rows(db).length, 1);
  assert.equal(rows(db)[0].class, 'owner');
  assert.match(rows(db)[0].text, /ana.*rotating keys/);
  assert.equal(endPause(db, 'owner'), true);
  assert.equal(pauses(db).length, 0);
  assert.equal(rows(db).length, 0);
});

test('the guard and the capacity pause are recorded by the engine with their reason', () => {
  const { db, clock } = world();
  db.setGuardReason('busy: load 9');
  db.setCapacityUntil(clock.t + 3_600_000);
  reconcile(db);
  reconcile(db);
  const [g, c] = ['guard', 'capacity'].map(w => pauseOf(db, w));
  assert.deepEqual([g.who, g.why], ['the engine', 'busy: load 9']);
  assert.equal(c.who, 'the engine'); assert.match(c.why, /every account is spent/);
  assert.equal(rows(db).length, 1); // the capacity alarm is the capacity pause's notice
  db.setGuardReason(null);
  reconcile(db);
  assert.equal(pauseOf(db, 'guard'), null);
});

test('a pause written with no author shows as unknown and still raises the notice', () => {
  const { db } = world();
  writeFacts(db, { paused: true }); // a hand edit of the settings file: no door wrote a record
  reconcile(db);
  const p = pauseOf(db, 'owner');
  assert.deepEqual([p.who, p.why], ['unknown', 'no reason given']);
  assert.equal(rows(db).length, 1);
  assert.match(rows(db)[0].text, /by unknown/);
});
