// `slots check --here-only` reads the stored cause of each run that fell to this Mac. A run whose work only this Mac holds (a rewritten
// branch that needs a force push, edits a limit stop left in this worktree) is exempt and names its cause; a run that fell for any other
// reason, with its work on the branch, is still counted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { hereList, hereSkips, hereDetail } from '../src/route-order.mjs';
import { REWRITE_WHY } from '../adapters/agent/remote.mjs';
import { heldHere } from '../adapters/agent/cells.mjs';

const remote = { slots: 1, has: { here: [], other: [], cells: [] } };
const STOP = 'its job there was stopped at the 120-minute limit of the step, and its checkout there was removed; this worktree holds the commits it made';
const fall = (db, id, why) => {
  db.upsertTicket({ id, source: 'test', job: 'build', repo: 'far' });
  assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', owner: 'me' }));
  db.fallNote({ run: `${id}#1`, ticket: id, step: 'make', why, must: false });
};

test('a rewritten branch and edits held in this worktree are exempt, each with its cause', () => {
  const db = open(':memory:');
  fall(db, 'r1', REWRITE_WHY);
  fall(db, 's1', `${STOP} and, in the commit it made after them, the edits it had not committed`);
  fall(db, 's2', `${STOP} and, with no commit, the edits it had not committed`);
  const by = Object.fromEntries(hereList(db, 24, remote).map(x => [x.ticket, x]));
  assert.equal(by.r1.must, 'rewrite-needs-force-push');
  assert.equal(by.s1.must, 'work-held-here');
  assert.equal(by.s2.must, 'work-held-here');
  assert.equal(hereSkips(db, 24, remote), 0);
  assert.match(hereDetail(by.s1), /step make; exempt: work-held-here/);
});

test('a stop that left no edits here, and any other fall, is still counted with its cause', () => {
  const db = open(':memory:');
  fall(db, 's3', STOP);
  fall(db, 'o1', 'the other machine refused the job: it was full for an hour');
  assert.equal(hereSkips(db, 24, remote), 2);
  const by = Object.fromEntries(hereList(db, 24, remote).map(x => [x.ticket, x]));
  assert.equal(by.s3.cause, STOP);
  assert.match(hereDetail(by.o1), /cause: the other machine refused/);
  assert.equal(heldHere(STOP), null);
});
