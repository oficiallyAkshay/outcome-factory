// A fault that returns after its fix merged files a new fix ticket by the normal path. The done fix stays done and nothing is reverted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { fileFix } from '../src/diagnose.mjs';
import { recordFault } from '../src/fault-record.mjs';
import { noteFixMerged, fixesStayedGone } from '../src/fault-watch.mjs';
import { local } from '../adapters/tracker/local.mjs';

test('a returned fault files a new fix ticket, and the done one stays done', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O', source: 'local', job: 'review', intent: 'open', title: 'Parent: the fault stays gone', body: '## Done when\n- It holds\n  It holds.', repo: 'r' });
  db.upsertTicket({ id: 'B', source: 'local', job: 'build', intent: 'open', parent: 'O', title: 'Broken', repo: 'r' });
  db.startRun({ id: 'B#1', ticket: 'B', job: 'build' });
  const adapters = { tracker: local({ db }) }, rules = { filing: { alarms: { under: 'O', repo: 'r' } } };
  const break_ = async () => {
    recordFault(db, { code: 'unknown', ticket: 'B', run: 'B#1', sid: 'build/make', error: 'boom' });
    return fileFix(db, { ticket: 'B', run: 'B#1', sid: 'build/make', error: 'boom', found: { where: 'engine', kind: 'loop', cause: 'a loop' } }, adapters, rules);
  };
  const first = await break_();
  assert.ok(first);
  assert.doesNotMatch(db.ticket(first).body, /faultTest/);
  assert.equal(await break_(), null, 'an open fix is not filed twice');
  db.setIntent(first, 'closed');
  assert.equal(await break_(), null, 'closed with no merge: held, not filed again');
  db.startRun({ id: `${first}#1`, ticket: first, job: 'build' });
  await noteFixMerged(db, first, { pr: 7, foreign: true, hub: { mergeCommit: async () => 'abc' } });
  db.moveRun(`${first}#1`, ['running'], 'done');
  const second = await break_();
  assert.ok(second && second !== first, 'a new fix ticket');
  assert.equal(db.ticket(first).stage, 'done');
  assert.ok(db.ticket('B').blockers.includes(second));
  assert.equal(db.tickets().filter(t => t.roles?.includes('revert')).length, 0, 'nothing is reverted');
  assert.equal(fixesStayedGone(db), 0);
});
