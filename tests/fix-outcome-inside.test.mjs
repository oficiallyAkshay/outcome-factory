// The owner's picks are filed as a fixing goal INSIDE the outcome that asked for them, on its fix line (owner, 2026-12-12; this
// replaces "beside" of 2026-12-09): "Fix the findings of <source in short>", or "<Repo> Fixes (<date>)" for an audit round, one child
// outcome per repository named "Fix <Repo> findings", and fix tickets that start (To Do). A later pick of the same source extends the same outcomes.
// A pick that names a line the source has is filed as tickets on that line instead (tests/picks-filed-under-holder.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { answer } from '../src/questions.mjs';
import { FILING_RUNBOOK, picksPlan, shortOf, namePicksPlan, fixTitle } from '../src/filing.mjs';
import { withKey } from '../src/stage.mjs';
const bare = t => withKey(t); // a filed title carries its line's key; these asserts read the words

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' }, { id: 'filing', kind: 'code', run: 'outcome.filing' },
  { id: 'review', kind: 'agent', index: '/review.md' }, { id: 'apply', kind: 'code', run: 'outcome.apply' }] };
const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/build.md' }, { id: 'report', kind: 'code', run: 'report' }] };
const LANES = [{ id: 'l', key: 'repo', values: ['ensemble', 'clonometer'], slots: 4 }];
const until = async (f, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await new Promise(r => setTimeout(r, 15)); } return f(); };
const F = (key, repo) => ({ key, title: `Finding ${key}`, problem: `Problem ${key} sits in ${repo}.`, evidence: 'proof', repo });
const FINDINGS = { A1: [F('a-leak', 'ensemble')], A2: [F('b-port', 'ensemble')], A3: [F('c-dead', 'clonometer')] };

function world(topParent = null) {
  const db = open(':memory:');
  // The review's agent gives no plan: the engine's own filing (the fallback) names and places the picks.
  const adapters = { tracker: local({ db }), agent: { run: async ({ ticket, step }) => step.id === 'make'
    ? (FINDINGS[ticket.id] ? { status: 'done', result: 'x', findings: FINDINGS[ticket.id] } : { status: 'done', result: 'built' }) : ticket.id === 'TOP' ? { status: 'done', result: 'x', verdict: 'files', files: [] } : { status: 'done', result: 'x', verdict: 'ask', question: { text: 'q', choices: ['a'], suggestion: 'a', evidence: ['e'] } } } }; // a fixing outcome that reviews itself has nothing to file
  const { code, waits } = builtins(adapters);
  code.report = () => 'ok';
  const c = createController(db, { lanes: LANES, slots: 4, runbooks: { review: REVIEW, build: BUILD, filing: FILING_RUNBOOK }, code, waits, adapters });
  db.on('event', () => c.tick());
  if (topParent) db.upsertTicket({ id: topParent, source: 's', title: 'Programme', job: 'review', intent: 'open', repo: 'ensemble', body: 'Goal.\n\n## Done when\n- the source is done' });
  db.upsertTicket({ id: 'TOP', source: 's', title: 'Parent: run the full weekly audit again on every repository', repo: 'ensemble', job: 'review', intent: 'open', ...(topParent ? { parent: topParent, line: 1 } : {}), body: 'Goal.\n\n## Done when\n- every audit is picked' });
  for (const [i, [id, repo, name]] of [['A1', 'ensemble', 'Ensemble'], ['A2', 'ensemble', 'Ensemble'], ['A3', 'clonometer', 'Clonometer']].entries())
    db.upsertTicket({ id, source: 's', title: `${name}: full audit — pick the fixes`, parent: 'TOP', job: 'build', intent: 'open', repo, labels: ['role:audit-pick'] }); // no line: the pick names no line of the source, so it gets the fixing outcome inside it
  return { db, c };
}
async function pick(db, c, id, text) {
  await until(() => db.openQuestion(id));
  answer(db, id, { round: db.openQuestion(id).round, text });
  assert.ok(await until(() => db.entries(id, 'need').length === 1), `${id} is filed`);
  await c.settle();
}
const fixTop = db => db.tickets().find(t => /^Fix the findings of /.test(bare(t.title) ?? ''));

test('filed picks sit inside the source outcome, on a fix line it gains, and the source is not blocked by them', async () => {
  const { db, c } = world();
  await c.tick();
  await pick(db, c, 'A1', 'a-leak');
  const top = fixTop(db);
  assert.ok(top, 'the fixing outcome exists');
  assert.equal(top.parent, 'TOP', 'a child of the source');
  assert.equal(top.line, 2, 'on the fix line, after the source\'s one line');
  assert.match(db.ticket('TOP').body, /- Picked fixes landed \[picked-fixes-landed\]\n {6}The findings you picked/, 'the fix line is a short title with one sentence below');
  assert.deepEqual(db.ticket('TOP').blockers, [], 'the source is not blocked');
  assert.notEqual(db.ticket('TOP').stage, 'done');
});

test('a source with a parent still holds its fixing outcome itself', async () => {
  const { db, c } = world('PROG');
  await c.tick();
  await pick(db, c, 'A1', 'a-leak');
  assert.equal(fixTop(db).parent, 'TOP');
});

test('an audit round names its fix outcome "<Repo> Fixes (<date>)"; a round of one repository has no repository layer', () => {
  assert.equal(fixTitle('Widgetry Audit (Dec 12) [rounds-keep-running]'), 'Widgetry Fixes (Dec 12)');
  assert.doesNotMatch(fixTitle('Widgetry: audit and fix, week of 2026-12-07'), / Fixes \(/, 'the older round title is no longer read');
  assert.equal(fixTitle('Parent: run the full weekly audit again on every repository'), 'Fix the findings of the full weekly audit again');
  const p = picksPlan({ auditTitle: 'Deep audit of Widgetry', sourceTitle: 'Widgetry Audit (Dec 12)', findings: [F('a', 'widgetry'), F('b', 'widgetry')] });
  assert.equal(p.title, 'Widgetry Fixes (Dec 12)');
  assert.equal(p.children.length, 2, 'the tickets sit straight under the fix outcome');
  assert.equal(p.repo, 'widgetry');
  assert.equal(namePicksPlan({ title: 'Widgetry Fixes (Dec 12)', children: [] }, { sourceTitle: 'x' }).title, 'Widgetry Fixes (Dec 12)', 'a Fixes title is kept');
  assert.equal(namePicksPlan({ title: 'Fix the findings of Widgetry Audit', children: [] }, { sourceTitle: 'Widgetry Audit (Dec 12) [rounds-keep-running]' }).title, 'Widgetry Fixes (Dec 12)', 'a round\'s fix outcome takes the round name, whatever the agent called it');
});

test('later picks of the same source extend the same top outcome, and a repository already present gets the new ticket under its outcome', async () => {
  const { db, c } = world();
  await c.tick();
  await pick(db, c, 'A1', 'a-leak');
  await pick(db, c, 'A3', 'c-dead');
  await pick(db, c, 'A2', 'b-port');
  const tops = db.tickets().filter(t => /^Fix the findings of /.test(bare(t.title) ?? ''));
  assert.equal(tops.length, 1, 'one top outcome');
  const kids = db.children(tops[0].id);
  assert.deepEqual(kids.map(t => bare(t.title)).sort(), ['Fix Clonometer findings', 'Fix Ensemble findings']);
  const ens = kids.find(t => bare(t.title) === 'Fix Ensemble findings');
  assert.deepEqual(db.children(ens.id).map(t => bare(t.title)).sort(), ['Finding a-leak', 'Finding b-port'], 'the second Ensemble pick is a new ticket under the same repository outcome');
});

test('titles: the top outcome names the source in short, a repository outcome is exactly "Fix <Repo> findings", also for a plan the agent made', () => {
  assert.equal(shortOf('Parent: run the full weekly audit again on every repository'), 'the full weekly audit again');
  const plan = picksPlan({ auditTitle: 'Mission-status: full audit — pick the fixes', sourceTitle: 'Parent: run the full weekly audit again on every repository', names: { 'mission-status': 'Mission-status' },
    findings: [{ key: 'k', title: 'T', body: 'b', repo: 'mission-status' }] });
  assert.equal(plan.title, 'Fix the findings of the full weekly audit again');
  assert.equal(plan.children[0].title, 'Fix Mission-status findings');
  const named = namePicksPlan({ title: 'File the picked fixes', children: [{ title: 'Fix the Trashpanda findings the owner picked', repo: 'trashpanda', children: [{ title: 'x' }] }] }, { sourceTitle: 'Parent: run the full weekly audit again on every repository' });
  assert.equal(named.title, 'Fix the findings of the full weekly audit again');
  assert.equal(named.children[0].title, 'Fix Trashpanda findings');
});

test('tickets filed from the owner\'s picks are To Do, heads and tickets (they start): the pick is his approval', async () => {
  const { db, c } = world();
  await c.tick();
  await pick(db, c, 'A1', 'a-leak');
  const top = fixTop(db), repo = db.children(top.id)[0], leaf = db.children(repo.id)[0];
  assert.equal(leaf.intent, 'open', 'the fix ticket is open: it starts');
  assert.equal(top.intent, 'open', 'the heads are To Do too');
  assert.equal(repo.intent, 'open');
});
