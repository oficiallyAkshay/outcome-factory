// An approved audit pick is filed completely: the finding's sentence as title, a Done-when section, the head outcome as parent
// with the line it serves, the repository label (or a question when the repository is unknown), no blockers, Backlog, once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { answer } from '../src/questions.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { findingsOf, pickQuestion } from '../src/picks.mjs';
import { doneWhenDetail } from '../src/stage.mjs';
import { settle } from './fixtures/conductor-review.mjs';
import { withKey } from '../src/stage.mjs';
const bare = t => withKey(t); // a filed title carries its line's key; these asserts read the words

const RB = { id: 'audit', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'report', kind: 'code', run: 'report' }] };
const HEAD_BODY = 'Outcome head.\n\n## Done when\n- Every secret is rotated\n- The audit finds no open hole\n';
const FINDINGS = [
  { key: 'leakgate-ci-x', title: 'The leak check does not run in CI', problem: 'The leak scan is never started by CI.', evidence: '.github/workflows', done: ['CI runs the leak scan on every pull request', 'A seeded leak fails the check'], line: 2 },
  { key: 'no-security-policy', title: 'The repository has no SECURITY.md', problem: 'No SECURITY.md exists.', evidence: 'repo root' },
];

function setup({ findings = FINDINGS, headBody = HEAD_BODY, rules = {}, repo = 'ensemble' } = {}) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'OF-1', source: 'test', title: 'Outcome head', body: headBody, job: 'review', intent: 'open', repo });
  db.upsertTicket({ id: 'OF-2', source: 'test', title: 'Full audit', parent: 'OF-1', job: 'build', intent: 'open', repo, line: 1 });
  db.startRun({ id: 'OF-2#1', ticket: 'OF-2', job: 'build' });
  const adapters = { agent: { run: async () => ({ status: 'done', result: 'x', findings }) }, tracker: local({ db }) };
  const code = { report: () => 'ok' };
  // The owner's picks wait for the conductor's outcome review; one that gives no plan files them by the engine's fallback.
  const go = async () => { const r = await runJob(db, { run: 'OF-2#1', runbook: RB, ticket: db.ticket('OF-2'), adapters, code, rules }); await settle(db, adapters, rules, 'OF-1'); return r; };
  const pick = async text => { await go(); answer(db, 'OF-2', { round: db.openQuestion('OF-2').round, text }); return go(); };
  // The fix outcome sits beside the conductor (here a top-level ticket): "Fix the findings of ..." > "Fix <Repo> findings" > the fix tickets.
  const heads = () => db.tickets().filter(t => /^Fix the findings of /.test(t.title ?? ''));
  const repos = () => heads().flatMap(h => db.children(h.id));
  return { db, go, pick, heads, repos, filed: () => repos().flatMap(h => db.children(h.id)) };
}

test('a filed pick is titled with the finding sentence, and the key is only the idempotency key', async () => {
  const { db, pick, filed, repos } = setup();
  assert.equal((await pick('leakgate-ci-x')).state, 'done');
  assert.deepEqual(filed().map(t => bare(t.title)), ['The leak check does not run in CI']);
  assert.ok(db.entries(repos()[0].id, 'made').some(e => e.key === 'pick:OF-2:1:repo-ensemble:leakgate-ci-x'));
});

test('a filed pick body holds a Done-when section from the finding, else the fallback line', async () => {
  const { pick, filed } = setup();
  await pick('leakgate-ci-x; no-security-policy');
  const by = Object.fromEntries(filed().map(t => [bare(t.title), t]));
  assert.deepEqual(doneWhenDetail(by['The leak check does not run in CI'].body).map(l => l.text), ['CI runs the leak scan on every pull request', 'A seeded leak fails the check']);
  assert.match(by['The leak check does not run in CI'].body, /^The leak scan is never started by CI\./);
  assert.deepEqual(doneWhenDetail(by['The repository has no SECURITY.md'].body).map(l => l.text), ['The problem described above no longer occurs, and a check proves it']);
});

test('picks are filed as a fixing outcome beside the conductor, one repository outcome under it, each ticket serving a line of that', async () => {
  const { pick, filed, heads, repos } = setup();
  await pick('leakgate-ci-x; no-security-policy');
  assert.equal(heads().length, 1, 'one top outcome, not loose siblings');
  const [h] = heads();
  assert.equal(h.parent ?? null, null, 'beside the conductor (a top-level one): no parent');
  assert.equal(h.job, 'review', 'the head runs the outcome review');
  assert.equal(h.intent, 'open', 'the head is To Do too');
  assert.equal(h.line ?? null, null, 'it serves no line of the conductor');
  assert.deepEqual(repos().map(r => [bare(r.title), r.parent, r.repo]), [['Fix Ensemble findings', h.id, 'ensemble']]);
  const [r] = repos();
  assert.deepEqual(doneWhenDetail(r.body).map(l => l.text), ['Fixed: The leak check does not run in CI', 'Fixed: The repository has no SECURITY.md']);
  assert.deepEqual(filed().map(t => [bare(t.title), t.parent, t.line]), [['The leak check does not run in CI', r.id, 1], ['The repository has no SECURITY.md', r.id, 2]]);
});

test('the fixing outcome serves no line of the conductor, whatever line the finding names', async () => {
  const { pick, heads } = setup({ findings: [{ ...FINDINGS[0], line: 9 }], headBody: 'Head.\n\n## Done when\n- One only\n' });
  await pick('leakgate-ci-x');
  assert.equal(heads()[0].line ?? null, null);
});

test('the repository label of a finding is filed when the repository is in the config', async () => {
  const { pick, filed } = setup({ findings: [{ ...FINDINGS[0], repo: 'astra' }], rules: { repos: ['ensemble', 'astra'] } });
  assert.equal((await pick('leakgate-ci-x')).state, 'done');
  assert.equal(filed()[0].repo, 'astra');
});

test('a finding whose repository is not in the config raises "file under which repository?" and files nothing', async () => {
  const { db, go, pick, filed } = setup({ findings: [{ ...FINDINGS[0], repo: 'mystery' }], rules: { repos: ['ensemble', 'astra'] } });
  const res = await pick('leakgate-ci-x');
  assert.equal(res.state, 'waiting');
  assert.equal(filed().length, 0);
  const q = db.openQuestion('OF-2');
  assert.match(q.body.text, /file under which repository\?/i);
  assert.deepEqual(q.body.choices.map(c => c.label ?? c), ['ensemble', 'astra']);
  answer(db, 'OF-2', { round: q.round, choice: 'astra', text: '' });
  assert.equal((await go()).state, 'done');
  assert.equal(filed().length, 1);
  assert.equal(filed()[0].repo, 'astra');
  assert.equal(db.openQuestion('OF-2'), null);
});

test('an answer that names no known repository asks again', async () => {
  const { db, go, pick, filed } = setup({ findings: [{ ...FINDINGS[0], repo: 'mystery' }], rules: { repos: ['ensemble', 'astra'] } });
  await pick('leakgate-ci-x');
  answer(db, 'OF-2', { round: db.openQuestion('OF-2').round, choice: null, text: 'dunno' });
  assert.equal((await go()).state, 'waiting');
  assert.match(db.openQuestion('OF-2').body.text, /which repository/i);
  assert.equal(filed().length, 0);
});

test('several picks of one repository get no blockers', async () => {
  const { pick, filed } = setup({ findings: [FINDINGS[0], FINDINGS[1], { key: 'third-one', title: 'A third finding', problem: 'Third.' }] });
  await pick('leakgate-ci-x; no-security-policy; third-one');
  assert.equal(filed().length, 3);
  assert.ok(filed().every(t => t.blockers.length === 0 && t.repo === 'ensemble'));
});

test('filed picks are To Do tickets (the owner\'s pick is his approval) with the default job, recorded as made, and a repeat files nothing', async () => {
  const { db, go, pick, filed, heads, repos } = setup();
  await pick('leakgate-ci-x; no-security-policy');
  assert.ok(filed().every(t => t.intent === 'open' && t.job === 'build'));
  assert.equal(db.entries('OF-1', 'made').length, 1, 'the top outcome is recorded on the conductor');
  assert.equal(db.entries(repos()[0].id, 'made').length, 2, 'each pick is recorded on its repository outcome');
  await go();
  assert.equal(filed().length, 2);
  assert.equal(heads().length, 1);
  assert.equal(db.entries('OF-1', 'made').length, 1);
});

test('findingsOf and pickQuestion carry the optional done list and line', () => {
  const f = findingsOf({ status: 'done', result: 'x', findings: [{ key: 'a-b', title: 'A', problem: 'P', done: ['One', ' ', 'Two'], line: 2 }, { key: 'c-d', title: 'C', problem: 'P', done: 'Only one' }] });
  assert.deepEqual(f[0].done, ['One', 'Two']);
  assert.equal(f[0].line, 2);
  assert.deepEqual(f[1].done, ['Only one']);
  const q = pickQuestion(f);
  assert.deepEqual(q.picks[0].done, ['One', 'Two']);
  assert.equal(q.picks[0].line, 2);
});

test('the audit runbook text asks the agent for the done list', async () => {
  const { readFileSync } = await import('node:fs');
  assert.match(readFileSync(new URL('../template/index/audit.md', import.meta.url), 'utf8'), /"done":\[/);
});
