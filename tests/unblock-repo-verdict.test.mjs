// The unblock ticket of a step that failed on every try is filed in the repository of the ticket that stopped; an agent's own
// verdict that the work cannot be done as written files none and puts its reason on the ticket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { isVerdict } from '../src/step-fails.mjs';

const build = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }] };
const rules = { filing: { alarms: { under: 'FIXES', repo: 'engine' } } };
const failedWith = fields => Object.assign(new Error('agent failed'), { kind: 'fatal', failed: { reason: 'the API has no such endpoint', tried: 'two routes', suggestion: 'use the export file', ...fields } });
function world(repo) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'FIXES', source: 'local', title: 'Engine fixes', job: 'review' });
  db.upsertTicket({ id: 'O-1', source: 'local', title: 'An outcome', job: 'review' });
  db.upsertTicket({ id: 'S-1', source: 'local', title: 'S-1', job: 'build', parent: 'O-1', outcome: 'O-1', repo });
  return db;
}
let serial = 0;
async function runAll(db, agent) {
  const engine = { runbooks: { build }, rules, adapters: { tracker: local({ db }), agent: { run: agent } } };
  const run = `S-1#u${++serial}`;
  assert.ok(db.startRun({ id: run, ticket: 'S-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  let res;
  for (let i = 0; i < 6; i++) { res = await executeRun(db, run, engine); if (res.by === 'fix' || res.state !== 'waiting') break; db.moveRun(run, ['waiting'], 'running', { claimUntil: db.now() + 60_000 }); }
  return res;
}
const fixesOf = db => db.tickets().filter(t => /^Unblock /.test(t.title ?? ''));

test('the unblock ticket is filed in the repository of the ticket that stopped', async () => {
  const db = world('other-repo');
  const res = await runAll(db, async () => { throw failedWith(); });
  assert.equal(res.by, 'fix');
  const [fix] = fixesOf(db);
  assert.equal(fix.repo, 'other-repo');
});

test('a ticket with no repository gets the engine\'s for its unblock ticket', async () => {
  const db = world(undefined);
  await runAll(db, async () => { throw failedWith(); });
  assert.equal(fixesOf(db)[0].repo, 'engine');
});

test('an agent\'s own verdict files no unblock ticket and its reason goes on the ticket', async () => {
  const db = world('other-repo');
  let calls = 0;
  const engine = { runbooks: { build }, rules, adapters: { tracker: local({ db }), agent: { run: async () => { calls++; throw failedWith({ reason: 'the work is not reachable as written: it needs more sessions' }); } } } };
  const run = `S-1#v${++serial}`;
  assert.ok(db.startRun({ id: run, ticket: 'S-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  const res = await executeRun(db, run, engine);
  assert.equal(res.state, 'waiting');
  assert.equal(calls, 1, 'no retry');
  assert.equal(fixesOf(db).length, 0);
  assert.equal(db.entries('S-1', 'question').length, 0);
  const note = db.entries('S-1', 'note').find(e => e.key.startsWith('verdict:'));
  assert.match(note.body.text, /not reachable as written/);
});

test('isVerdict reads the agent\'s own words only', () => {
  assert.equal(isVerdict({ reason: 'cannot be done as written' }), true);
  assert.equal(isVerdict({ reason: 'the API has no such endpoint' }), false);
  assert.equal(isVerdict(undefined), false);
});
