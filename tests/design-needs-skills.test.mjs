// A design step needs the skills of the job's Claude. A cell that says in its sheet that it lacks them takes none; any other place, and
// every other kind of job, goes by the one rule as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { placesOf } from '../src/place.mjs';
import { farLacks } from '../src/sheets.mjs';
import { remoteOf } from '../adapters/agent/remote.mjs';
import { CELL } from '../src/burst.mjs';

const BUILD = `cell-${readFileSync(new URL('../cell/VERSION', import.meta.url), 'utf8').trim()}`;
const sheet = more => ({ os: 'linux', repos: ['x'], minutes: 120, browser: false, board: false, rewrite: false, vault: true, build: BUILD, ...more });
function rig() {
  const db = open(':memory:', { now: () => 1_000_000 });
  const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: ['x'] });
  db.kvJson(`${CELL}c1`, { id: 'c1', state: 'up', url: 'http://c1.invalid', run: null, ref: 'abc' }); // a running cell: the cells are a place held
  return { db, remote, put: (machine, s) => db.sheetPut({ machine, hash: JSON.stringify(s), body: JSON.stringify(s), sent: true }) };
}
const design = { id: 'D-1', job: 'design' }, build = { id: 'B-1', job: 'build' };

test('a design step never goes to a cell whose sheet lacks the skills; a build still does', () => {
  const w = rig();
  assert.ok(placesOf(w.db, design, w.remote).includes('cells'), 'no cell sheet says anything: the rule as before');
  w.put('cell:a', sheet({ lacks: { skills: 'the skills repository could not be cloned' } }));
  assert.deepEqual(farLacks(w.db, w.remote), { other: [], cells: ['skills'] });
  assert.equal(placesOf(w.db, design, w.remote).includes('cells'), false);
  assert.ok(placesOf(w.db, design, w.remote).length > 0);
  assert.ok(placesOf(w.db, build, w.remote).includes('cells'), 'work that is not design still goes to the cell');
});

test('a cell sheet with no lack, an old sheet and a sheet of an old build hold nothing back', () => {
  const w = rig();
  w.put('cell:a', sheet({ lacks: {} }));
  assert.ok(placesOf(w.db, design, w.remote).includes('cells'));
  w.put('cell:b', sheet({ lacks: { skills: 'x' }, build: 'cell-0.0.1' }));
  assert.deepEqual(farLacks(w.db, w.remote).cells, []);
});
