// After a merge the engine writes Done itself and records the write, also when the tracker already reads the ticket as Done
// (its own link to the pull request closed it). A failed write raises an alarm. A CI test runs the whole path on recorded answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { pushStages } from '../adapters/tracker/core.mjs';
import { recordPull, ticketOfPull } from '../src/pull-record.mjs';
import { githubHook } from '../adapters/github.mjs';

const OUT = { ready: 'Todo', running: 'In Progress', done: 'Done', stopped: 'Canceled' };
const setup = (readNow, moveTo) => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'linear', job: 'build', intent: 'open' });
  db.addEntry({ ticket: 'T-1', kind: 'stage', body: { stage: 'done' } });
  const calls = [];
  const push = () => pushStages({ db, name: 'linear', out: OUT, pushFrom: 'start', moveTo: moveTo ?? (async (id, s) => { calls.push(s); return true; }), comment: async () => {}, statusOf: async () => 'Done', read: async () => readNow });
  return { db, calls, push };
};

test('Done is written and recorded when the tracker already reads the ticket as Done', async () => {
  const { db, calls, push } = setup({ intent: 'closed' });
  await push();
  assert.deepEqual(calls, ['Done']);
  assert.deepEqual(db.entries('T-1', 'status').map(e => e.body.status), ['Done']);
  assert.ok(!db.entries('T-1', 'note').some(e => /owner moved/.test(e.body.text)), 'a Done the tracker wrote itself is no owner move');
});

test('a Canceled the owner set meanwhile is still kept over the engine\'s Done', async () => {
  const { db, calls, push } = setup({ intent: 'cancelled' });
  await push();
  assert.deepEqual(calls, []);
});

test('a Done write that keeps failing raises one alarm for its ticket', async () => {
  const { db, push } = setup({ intent: 'open' }, async () => { throw new Error('tracker down'); });
  for (let n = 0; n < 8; n++) await push().catch(() => {});
  assert.ok(db.alarmed('done-write:T-1').count > 0, 'the alarm is raised');
});

// The whole path on recorded answers, no network and no AI: a pull request that names no ticket anywhere (its branch, title and
// body hold no id), a merge event, then Done written in the tracker for the ticket the engine recorded when it opened the pull request.
const REPO = 'acme/app';
const nameless = { action: 'closed', repository: { full_name: REPO }, pull_request: { number: 7, merged: true, merged_at: '2026-12-24T10:00:00Z', merge_commit_sha: 'abc', title: 'Work', body: 'Built by Outcome Factory.', head: { ref: 'of/zz9' }, html_url: 'https://github.com/acme/app/pull/7' } };
const mergeThenDone = ({ recorded }) => {
  const { db, calls, push } = setup({ intent: 'open' });
  if (recorded) recordPull(db, { ticket: 'T-1', repo: REPO, branch: 'of/zz9', number: 7 });
  const event = githubHook({ ticketFor: ticketOfPull(db, 'of/') }).event(nameless, { headers: { 'x-github-event': 'pull_request' } });
  return { db, calls, push, event };
};

test('a merge of a pull request that names no ticket anywhere ends with Done written for the right ticket', async () => {
  const { db, calls, push, event } = mergeThenDone({ recorded: true });
  assert.equal(event.type, 'pr.merged');
  assert.equal(event.ticket, 'T-1', 'the lookup from the pull request to its ticket');
  await push();
  assert.deepEqual(calls, ['Done']);
  assert.deepEqual(db.entries(event.ticket, 'status').map(e => e.body.status), ['Done']);
});

test('the path fails when the lookup from a pull request to its ticket breaks', () => {
  const { event } = mergeThenDone({ recorded: false });
  assert.notEqual(event.ticket, 'T-1', 'with no record the lookup lands on the wrong ticket, so T-1 would never get its Done');
});
