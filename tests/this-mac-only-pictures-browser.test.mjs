// The five causes that once sent a remote-hostable step to this Mac (local pictures and files, a rewritten branch, a push to the branch
// the brief names, a browser fault, a lost run folder) pin nothing now: the next run goes to a remote place, and `slots check --here-only`
// counts a start here. A step that needs this machine is still kept here and is not counted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { failPlace, placesLeft, mustHereOf, failedOn } from '../adapters/agent/cells.mjs';
import { REWRITE_WHY } from '../adapters/agent/remote.mjs';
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
const causes = {
  'pictures in this run folder only': 'the pictures never reach the other machine: they sit in this run\'s folder',
  'attached files on this machine only': 'its attached files (a.zip) are on this machine only and never reach the other machine',
  'outbound screen on a page': '1 edited file(s) hold text the outbound screen stops',
  'rewritten branch': REWRITE_WHY,
  'push to the branch the brief names': 'the other machine refused the job: the brief names a push to a branch other than main',
  'browser down': 'browser-down: owner-chrome-pid-changed',
  'browser signed out': 'browser-signed-out: the signed-in browser is signed out',
  'run folder lost': 'the saved commits could not be folded (fatal: cannot change to \'/x/wt/repo/T-1\': No such file or directory (exit 128)), so nothing was pushed',
};
const LOCAL = new Set(['pictures in this run folder only', 'attached files on this machine only', 'outbound screen on a page', 'run folder lost', 'browser down']);
for (const [name, why] of Object.entries(causes)) {
  test(`${name}: the next run stays on a remote place, and the check counts a start here`, t => {
    const db = setup(t);
    failPlace(db, 'p1#1', why, remote, { at: 'other', moved: true });
    assert.equal(mustHereOf(db, 'p1#2'), null);
    const next = placesLeft(db, 'p1#2', remote)[0];
    assert.notEqual(next, 'here', 'a remote place stays open');
    if (LOCAL.has(name)) assert.ok(!failedOn(db, 'p1#2', remote).has('other'), 'one such fault does not mark the place failed');
    recordRoute(db, { run: 'p1#2', ticket: 'p1', kind: 'start', took: homeKey(), could: [farKey(), homeKey()] });
    assert.equal(hereSkips(db, 24), 1);
    assert.equal(hereList(db, 24)[0]?.must, undefined);
  });
}

test('a browser-down fault is tried again soon on the same place', t => {
  const db = setup(t);
  failPlace(db, 'p1#1', causes['browser down'], remote, { at: 'other' });
  assert.ok(!failedOn(db, 'p1#2', remote).has('other'));
});

test('a step that needs this machine runs here and is not counted', t => {
  const db = setup(t);
  failPlace(db, 'p1#1', 'the step is needs-this-machine', remote, { at: 'other', moved: true });
  assert.equal(mustHereOf(db, 'p1#2'), 'needs-this-machine');
  assert.deepEqual(placesLeft(db, 'p1#2', remote), ['here']);
  recordRoute(db, { run: 'p1#2', ticket: 'p1', kind: 'start', took: homeKey(), could: [farKey(), homeKey()] });
  assert.equal(hereSkips(db, 24), 0);
  assert.equal(hereList(db, 24)[0]?.must, 'needs-this-machine');
});
