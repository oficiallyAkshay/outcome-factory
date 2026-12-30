// A run that a place refused for a lack is offered to that place again once its report holds the lack; one owner command places a waiting run anew.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { failPlace, placesLeft, placeAnew, failedAt, liftedCases, LIFTED } from '../adapters/agent/cells.mjs';
import { OTHER } from '../src/sheets.mjs';

const far = { slots: 1, has: { here: ['engine', 'mac'], other: [], cells: [] } };
const rig = () => { const db = open(':memory:'); db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', title: 't' }); db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' }); return db; };
const sheet = (db, body) => db.sheetPut({ machine: OTHER, hash: String(Math.random()), body: JSON.stringify({ os: 'mac', repos: ['a'], minutes: 60, browser: false, board: false, rewrite: false, vault: false, build: 'cell-999.0.0', ...body }), sent: true });

test('a place that refused for a lack is offered again once its report holds the lack', () => {
  const db = rig();
  failPlace(db, 'T-1#1', 'no browser', far, { at: 'other', needs: ['signed-in-browser'] });
  assert.deepEqual(placesLeft(db, 'T-1#1', far), ['here'], 'refused: the run goes to this machine');
  sheet(db, { browser: false });
  assert.deepEqual(placesLeft(db, 'T-1#1', far), ['here'], 'a report that still lacks it changes nothing');
  sheet(db, { browser: true });
  assert.deepEqual(placesLeft(db, 'T-1#1', far), ['other'], 'the report holds the browser now');
});

test('a refusal with no named lack stays', () => {
  const db = rig();
  failPlace(db, 'T-1#1', 'broke', far, { at: 'other' });
  sheet(db, { browser: true });
  assert.deepEqual(placesLeft(db, 'T-1#1', far), ['here']);
});

test('placeAnew clears the refusals of each waiting run of a ticket and no other run', () => {
  const db = rig();
  db.startRun({ id: 'T-1#2', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' });
  failPlace(db, 'T-1#1', 'no', far, { at: 'other' });
  failPlace(db, 'T-1#2', 'no', far, { at: 'other' });
  db.moveRun('T-1#1', ['running'], 'waiting'); db.moveRun('T-1#2', ['running'], 'waiting');
  const waiting = db.runsOf('T-1').filter(r => r.state === 'waiting').map(r => r.id);
  assert.ok(waiting.includes('T-1#1'));
  const ids = placeAnew(db, 'T-1');
  assert.deepEqual(ids.sort(), waiting.sort());
  for (const id of ids) assert.deepEqual(failedAt(db, id), []);
  assert.deepEqual(placesLeft(db, 'T-1#1', far), ['other']);
});

const lifted = db => liftedCases(db);

test('a lifted refusal writes one ok case, and the count in a row is 1', () => {
  const db = rig();
  failPlace(db, 'T-1#1', 'no browser', far, { at: 'other', needs: ['signed-in-browser'] });
  placesLeft(db, 'T-1#1', far);
  assert.deepEqual(lifted(db), { inARow: 0, cases: [] }, 'a report that lacks it lifts nothing');
  sheet(db, { browser: true });
  placesLeft(db, 'T-1#1', far); placesLeft(db, 'T-1#1', far);
  assert.deepEqual(lifted(db), { inARow: 1, cases: [{ run: 'T-1#1', ticket: 'T-1', machine: 'other', needs: ['signed-in-browser'], ok: true }] });
});

test('a run still held from the machine writes ok false and ends the row', () => {
  const db = rig();
  failPlace(db, 'T-1#1', 'no browser', far, { at: 'other', needs: ['signed-in-browser'] });
  db.startRun({ id: 'T-1#2', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' });
  const held = { ...far, slots: 0 };
  failPlace(db, 'T-1#2', 'no browser', held, { at: 'other', needs: ['signed-in-browser'] });
  sheet(db, { browser: true });
  placesLeft(db, 'T-1#1', far);
  db.kvJson(`${LIFTED}T-1#1:other`, { ...db.kvJson(`${LIFTED}T-1#1:other`), liftedAt: 1 });
  placesLeft(db, 'T-1#2', held);
  const got = lifted(db);
  assert.equal(got.cases[0].run, 'T-1#2');
  assert.equal(got.cases[0].ok, false);
  assert.equal(got.inARow, 0);
});

test('a refusal with no named lack writes no case', () => {
  const db = rig();
  failPlace(db, 'T-1#1', 'broke', far, { at: 'other' });
  sheet(db, { browser: true });
  placesLeft(db, 'T-1#1', far);
  assert.deepEqual(lifted(db), { inARow: 0, cases: [] });
});

test('a refusal from a place whose sheet already held the need stands: the run goes to the engine Mac', () => {
  const db = rig();
  sheet(db, { browser: true });
  failPlace(db, 'T-1#1', 'browser-signed-out: github', far, { at: 'other', needs: ['signed-in-browser'] });
  assert.deepEqual(placesLeft(db, 'T-1#1', far), ['here']);
  sheet(db, { browser: true });
  assert.deepEqual(placesLeft(db, 'T-1#1', far), ['here'], 'a newer sheet with the same report does not end it');
});

test('the engine own browser-refused path stands too', async () => {
  const { moveOn } = await import('../adapters/agent/cells.mjs');
  const { BROWSER_REFUSED } = await import('../src/browser-place.mjs');
  const { BROWSER_NEED } = await import('../src/needs.mjs');
  const db = rig();
  sheet(db, { browser: true });
  const why = 'browser-signed-out: github';
  assert.ok(BROWSER_REFUSED.test(why));
  moveOn(db, 'T-1#1', why, far, { at: 'other', needs: [BROWSER_NEED] });
  assert.deepEqual(placesLeft(db, 'T-1#1', far), ['here']);
});

test('two refusals for the same need keep the place out', () => {
  const db = rig();
  failPlace(db, 'T-1#1', 'x', far, { at: 'other', needs: ['signed-in-browser'] });
  failPlace(db, 'T-1#1', 'x', far, { at: 'other', needs: ['signed-in-browser'] });
  sheet(db, { browser: true });
  assert.deepEqual(placesLeft(db, 'T-1#1', far), ['here']);
});
