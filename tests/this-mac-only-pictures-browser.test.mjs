// A ticket whose pictures sit only in this machine's run folder, or whose remote attempt failed for a browser that exists only on this
// machine, runs here at once, and `slots check --here-only` does not count it. A free remote slot with no such reason is still counted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { failPlace, placesLeft, mustHereOf } from '../adapters/agent/cells.mjs';
import { recordRoute, hereList, hereSkips } from '../src/route-order.mjs';
import { farKey, homeKey } from '../adapters/hosts.mjs';

const setup = t => {
  const home = mkdtempSync(join(tmpdir(), 'of-th-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const db = open(join(home, 'w.db'));
  t.after(() => db.close());
  db.upsertTicket({ id: 'p1', source: 'test', job: 'build', repo: 'far' });
  assert.ok(db.startRun({ id: 'p1#1', ticket: 'p1', job: 'build', lane: 'x', owner: 'me' }));
  db.moveRun('p1#1', ['running'], 'cancelled');
  assert.ok(db.startRun({ id: 'p1#2', ticket: 'p1', job: 'build', lane: 'x', owner: 'me' }));
  return db;
};
const remote = { slots: 1, has: { here: [], other: [], cells: [] } };
const cases = {
  'pictures in this run folder only': 'the pictures never reach the other machine: they sit in this run\'s folder',
  'attached files on this machine only': 'its attached files (a.zip) are on this machine only and never reach the other machine',
  'run folder lost': 'the saved commits could not be folded (fatal: cannot change to \'/x/wt/repo/T-1\': No such file or directory (exit 128)), so nothing was pushed',
  'browser signed out': 'browser-signed-out: the signed-in browser is signed out',
  'browser down': 'browser-down: owner-chrome-pid-changed',
};
for (const [name, why] of Object.entries(cases)) {
  test(`${name}: the router and the check agree, the next run goes here and is not counted`, t => {
    const db = setup(t);
    failPlace(db, 'p1#1', why, remote, { at: 'other', moved: true });
    assert.ok(mustHereOf(db, 'p1#2'));
    assert.deepEqual(placesLeft(db, 'p1#2', remote), ['here']);
    recordRoute(db, { run: 'p1#2', ticket: 'p1', kind: 'start', took: homeKey(), could: [farKey(), homeKey()] });
    assert.equal(hereSkips(db, 24), 0);
    assert.ok(hereList(db, 24)[0]?.must);
  });
}

test('a free remote slot with no must-run-here reason is still counted', t => {
  const db = setup(t);
  failPlace(db, 'p1#1', 'the job service took no job', remote, { at: 'other', moved: true });
  assert.equal(mustHereOf(db, 'p1#2'), null);
  recordRoute(db, { run: 'p1#2', ticket: 'p1', kind: 'start', took: homeKey(), could: [farKey(), homeKey()] });
  assert.equal(hereSkips(db, 24), 1);
});
