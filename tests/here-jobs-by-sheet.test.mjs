// A proof check and a review ran only on the engine machine, whatever the other machines could do (live, 2026-12-28: 17,319 check runs
// and 507 review runs in 3 days, all on one Mac that holds 3 slots). A machine's own sheet now decides: one that says it has the board
// data goes first by the one rule; with no such sheet the job stays on the engine machine as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { placesOf, placeDecision, placeWhy } from '../src/place.mjs';
import { farHas, FRESH_MS } from '../src/sheets.mjs';
import { sheetNames } from '../src/needs.mjs';
import { remoteOf } from '../adapters/agent/remote.mjs';

const BUILD = `cell-${readFileSync(new URL('../cell/VERSION', import.meta.url), 'utf8').trim()}`;
const sheet = more => ({ os: 'mac', repos: ['x'], minutes: 120, browser: false, board: false, rewrite: false, vault: true, build: BUILD, ...more });
function rig() {
  let t = 1_000_000; const db = open(':memory:', { now: () => t });
  const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: ['x'] });
  const put = (machine, s, sent = true) => db.sheetPut({ machine, hash: JSON.stringify(s), body: JSON.stringify(s), sent });
  return { db, remote, put, later: ms => { t += ms; } };
}
const check = { id: 'O-1', job: 'proof-check' }, review = { id: 'O-2', job: 'review' }, build = { id: 'B-1', job: 'build' };
const opts = w => ({ remote: w.remote, total: 5 });

test('with no sheet that says so, a proof check and a review stay on the engine machine and a build goes by the rule', () => {
  const w = rig();
  assert.deepEqual(placesOf(w.db, check, w.remote), ['here']);
  assert.deepEqual(placesOf(w.db, review, w.remote), ['here']);
  assert.equal(placeDecision(w.db, review, opts(w)).where, 'local');
  assert.equal(placesOf(w.db, build, w.remote)[0], 'other');
  w.put('other Mac', sheet({ browser: true })); // a browser alone is not the board data
  assert.deepEqual(placesOf(w.db, check, w.remote), ['here']);
});

test('a machine whose sheet says it has the board data takes a proof check and a review first; a cell that does not say so takes none', () => {
  const w = rig();
  w.put('other Mac', sheet({ board: true, engine: true, browser: true, app: true }));
  w.put('cell:a', { ...sheet(), os: 'linux' });
  assert.deepEqual(farHas(w.db, w.remote).other.sort(), ['board-data', 'desktop-app', 'engine', 'mac', 'signed-in-browser']);
  assert.deepEqual(farHas(w.db, w.remote).cells, []);
  assert.deepEqual(placesOf(w.db, check, w.remote), ['other']);
  assert.equal(placeDecision(w.db, check, opts(w)).where, 'remote');
  assert.equal(placeDecision(w.db, review, opts(w)).where, 'remote');
});

test('a check that failed on that machine comes to the engine machine, never to a cell, and the card says why', () => {
  const w = rig();
  w.put('other Mac', sheet({ board: true }));
  w.db.upsertTicket({ id: 'O-1', source: 'test', job: 'proof-check' });
  w.db.kvJson('failedat:O-1#1', [{ at: 'other', why: 'its session is on the engine machine' }]);
  assert.deepEqual(placesOf(w.db, check, w.remote, 'O-1#1'), ['here']);
  assert.match(placeWhy(w.db, check, w.remote, 'O-1#1'), /this machine.*could not run it \(its session is on the engine machine\)/);
});

test('a sheet over an hour old, a sheet the machine did not send and a sheet of an old build give nothing', () => {
  const w = rig();
  w.put('other Mac', sheet({ board: true }), false);
  assert.deepEqual(placesOf(w.db, check, w.remote), ['here'], 'composed by the engine, not sent');
  w.put('other Mac', sheet({ board: true, build: 'cell-0.0.1' }));
  assert.deepEqual(placesOf(w.db, check, w.remote), ['here'], 'an old build');
  w.put('other Mac', sheet({ board: true }));
  assert.deepEqual(placesOf(w.db, check, w.remote), ['other']);
  w.later(FRESH_MS + 1);
  assert.deepEqual(placesOf(w.db, check, w.remote), ['here'], 'over an hour old');
});

test('a sheet gives the name of each true flag, a Mac and a run with no time limit', () => {
  assert.deepEqual(sheetNames(sheet({ minutes: null, app: true })).sort(), ['desktop-app', 'long-run', 'mac']);
  assert.deepEqual(sheetNames({ ...sheet(), os: 'linux' }), []);
  assert.deepEqual(sheetNames(null), []);
});
