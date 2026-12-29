// A revert ticket an older engine filed still finishes: its repository is read from its filing record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { REVERT, revertRepo } from '../src/watch.mjs';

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

test('a revert an older engine filed still takes the repository of the fix pull request it reverts', () => {
  const { db } = board();
  db.upsertTicket({ id: 'R', parent: 'O', source: 's', job: 'build', intent: 'open', title: 'Revert: Fix the engine crash', roles: [REVERT] });
  db.addEntry({ ticket: 'O', kind: 'made', key: 'revert:F:41', body: { id: 'R' } });
  assert.equal(revertRepo(db, db.ticket('R')), 'outcome-factory-engine');
});
