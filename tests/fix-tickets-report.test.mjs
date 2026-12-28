// A fault fix that returns is reverted: the revert ticket sits under the fix's outcome, takes the repository of the fix pull request it
// reverts, carries the revert role (it merges without the owner's yes), and asks no repository question.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { REVERT, revertFixes, revertRepo } from '../src/watch.mjs';

const BODY = line => `Goal\n\n## Done when\n- ${line}`;

function board() {
  const db = open(':memory:');
  const adapters = { tracker: local({ db }) };
  db.upsertTicket({ id: 'O', source: 's', job: 'review', intent: 'open', title: 'The fixes hold', body: BODY('Each crash is fixed'), roles: ['owner-review'] });
  db.upsertTicket({ id: 'O-web', parent: 'O', source: 's', job: 'build', intent: 'open', title: 'Fix the site crash', repo: 'a-web-repo' });
  db.upsertTicket({ id: 'F', parent: 'O', source: 's', job: 'build', intent: 'open', title: 'Fix the engine crash', repo: 'outcome-factory-engine' });
  db.startRun({ id: 'F#1', ticket: 'F', job: 'build' });
  db.setPr('F#1', 41);
  db.moveRun('F#1', ['running'], 'done');
  return { db, adapters };
}

test('a revert takes the repository of the fix pull request it reverts, has the revert role, and asks no repository question', async () => {
  const { db, adapters } = board();
  const made = await revertFixes(db, 'F', [{ fingerprint: 'engine_fault:crash:src/a.mjs#run', fix: 'F', fixedIn: 'abc1234def', state: '1.5.0' }], adapters);
  assert.equal(made.length, 1);
  const revert = db.ticket(made[0].id);
  assert.equal(revert.parent, 'O');
  assert.equal(revert.repo, 'outcome-factory-engine');
  assert.ok(revert.roles.includes(REVERT), 'it merges without the owner\'s yes');
  assert.equal(revertRepo(db, revert), 'outcome-factory-engine');
  assert.equal(db.openQuestion(revert.id), null);
});

test('a fix with no pull request is not reverted', async () => {
  const { db, adapters } = board();
  assert.deepEqual(await revertFixes(db, 'O-web', [{ fingerprint: 'x', fix: 'O-web', fixedIn: null, state: null }], adapters), []);
});
