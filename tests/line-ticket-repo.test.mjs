// The ticket the engine files for a not met line with no ticket (the second miss) takes its repository from the tickets that served
// that line last, and is never sent back to the review: the agent cannot change a ticket only the engine wrote. OSS-2399 looped on
// "1 new ticket names no repository" for a line whose done tickets sat in two repositories (2026-12-12).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 3 }] };
const notMet = line => ({ line, result: 'not met', value: 'none', evidence: 'the proof is not in yet' });
const hold = { status: 'blocked', result: 'Which way?', choices: [{ label: 'A', description: 'a' }], suggestion: 'A', evidence: 'e' };

// The engine files a line's ticket only for a line the review judges, which is a line with no proof (old data). Through the engine
// such a line holds its outcome's review (src/legacy-hold.mjs), so these two call the apply step directly, as the controller would
// for a run that was open when the hold came, with the send-back it allows.
function world() {
  const db = open(':memory:');
  const { code } = builtins({ tracker: local({ db }) }, { repos: ['engine', 'app'] });
  // An outcome from before lines got their own proof (src/line-proof.mjs): its lines have none.
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: '## Done when\n- first\n- second', created: 0 });
  // Line 1 was served in two repositories, the app last; line 2's session ticket had no repository.
  db.upsertTicket({ id: 'K1', source: 's', parent: 'G', job: 'build', intent: 'closed', repo: 'engine', line: 1 });
  db.upsertTicket({ id: 'K2', source: 's', parent: 'G', job: 'build', intent: 'closed', repo: 'app', line: 1 });
  db.upsertTicket({ id: 'K9', source: 's', parent: 'G', job: 'build', intent: 'closed', line: 2 });
  // Every line not met, and no ticket filed: the work for both lines is already done.
  const answer = { status: 'done', result: 'all filed', verdict: 'more', lines: [notMet(1), notMet(2)], tickets: [] };
  const apply = () => code['outcome.apply']({ db, run: 'G#1', ticket: db.ticket('G'), step: { onFail: 'review' }, outputs: { review: answer } });
  // The review is asked once for its tickets first (OSS-4236); the controller writes that send-back, and the second try sees it.
  const twice = async () => {
    const err = await apply().then(() => null, e => e);
    assert.match(String(err?.reask), /named no ticket/);
    db.addEntry({ ticket: 'G', kind: 'instruction', key: 'redo:G#1:review', body: { text: err.reask } });
    return apply();
  };
  return { db, twice };
}

test('a line ticket the engine files takes the repository its line used last, and the review is not sent back for it', async () => {
  const { db, twice } = world();
  await twice(); // the second answer, asked for its tickets, files both, and is not sent back for a repository
  const made = db.children('G').filter(k => !['K1', 'K2', 'K9'].includes(k.id)).slice(0, 2);
  assert.deepEqual(made.map(k => [[k.line].flat()[0], k.repo ?? null]), [[1, 'app'], [2, null]]);
});

test('a review that files nothing gives no second ticket to a line whose ticket is still open', async () => {
  const { db, twice } = world();
  db.upsertTicket({ id: 'K3', source: 's', parent: 'G', job: 'build', intent: 'open', repo: 'engine', line: 2 });
  await twice();
  const made = db.children('G').filter(k => !['K1', 'K2', 'K3', 'K9'].includes(k.id));
  assert.deepEqual(made.map(k => [k.line].flat()[0]), [1], 'line 2 waits for K3');
});

test('a ticket the review files with no repository, for a line served in two repositories, takes the one its line used last, and is not sent back', async () => {
  const db = open(':memory:');
  const agent = ({ ticket }) => ticket.id !== 'G' ? hold
    : { status: 'done', result: 'one filed', verdict: 'more', lines: [notMet(1), { line: 2, result: 'met', value: 'ok', evidence: 'e' }], tickets: [{ title: 'Land the fix', body: 'Do it.\n\n## Done when\n- it lands', line: 1 }] };
  const adapters = { tracker: local({ db }), agent: { run: a => agent(a) } };
  const { code, waits } = builtins(adapters, { repos: ['engine', 'app'] });
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 4 }], slots: 4, runbooks: { review: REVIEW, build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }] } }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: '## Done when\n- first\n- second' });
  db.upsertTicket({ id: 'K0', source: 's', parent: 'G', job: 'build', intent: 'closed', repo: 'engine', line: 1 });
  db.upsertTicket({ id: 'K1', source: 's', parent: 'G', job: 'build', intent: 'closed', repo: 'app', line: 1 });
  db.upsertTicket({ id: 'K9', source: 's', parent: 'G', job: 'build', intent: 'closed', repo: 'app', line: 2 });
  await c.tick(); await c.settle();
  assert.doesNotMatch(db.entries('G', 'instruction').map(e => e.body.text).join('\n'), /names no repository/);
  const made = db.children('G').filter(k => !['K0', 'K1', 'K9'].includes(k.id));
  assert.deepEqual(made.map(k => [k.title, k.repo]), [['Land the fix [first]', 'app']]);
});

test('a ticket the review files twice with no repository takes the outcome\'s last repository, and the step does not fail again', async () => {
  const db = open(':memory:');
  const agent = ({ ticket }) => ticket.id !== 'G' ? hold
    : { status: 'done', result: 'one filed', verdict: 'more', lines: [notMet(1)], tickets: [{ title: 'Land the fix', body: 'Do it.\n\n## Done when\n- it lands', line: 1 }] };
  const adapters = { tracker: local({ db }), agent: { run: a => agent(a) } };
  const { code, waits } = builtins(adapters, { repos: ['engine', 'app'] });
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 4 }], slots: 4, runbooks: { review: REVIEW, build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }] } }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: '## Done when\n- first' });
  db.upsertTicket({ id: 'K1', source: 's', parent: 'G', job: 'build', intent: 'closed', line: 1 });
  for (let i = 0; i < 4; i++) { await c.tick(); await c.settle(); }
  const made = db.children('G').filter(k => k.id !== 'K1');
  assert.deepEqual(made.map(k => k.repo), ['engine']);
  assert.ok(!db.entries('G', 'question').length, 'no question to the owner');
});
