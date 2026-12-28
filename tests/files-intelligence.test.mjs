// FILES is an intelligence-driven capability: the outcome review's own agent session decides the shape of new
// work (a single outcome, a compound outcome, plain tickets, nested as deep as fits) and returns a plan tree; the engine gives that
// session its context (preferences, reuse candidates, repos, the owner's picks), validates the plan and executes it. These tests
// drive the review runbook with a stub review agent that returns plans.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { answer } from '../src/questions.mjs';
import { loadConfig } from '../src/config.mjs';
import { check, SCHEMAS } from '../src/schema.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { fileTree } from '../src/outcome-file.mjs';
import { candidatesFor, planErrors, readable, preferencesFor, AUDIT_PREFERENCE, pendingPicks } from '../src/filing.mjs';
import { doneWhenDetail, withKey } from '../src/stage.mjs';
const bare = t => withKey(t); // a filed title carries its line's key; these asserts read the words

const REVIEW = JSON.parse(readFileSync(new URL('../template/runbooks/review.json', import.meta.url), 'utf8'));
const AUDIT = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'report', kind: 'code', run: 'report' }] };
const PREF = AUDIT_PREFERENCE.rule;

// A conductor C-1 (two lines) holding an audit C-2 with three findings in two repositories, and the run of that audit.
function world({ rules = {}, line = 1 } = {}) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'C-1', source: 'test', title: 'Keep the products safe', body: 'Goal.\n\n## Done when\n- Every hole is closed\n- The audit is clean\n', job: 'review', intent: 'open', repo: 'ensemble' });
  db.upsertTicket({ id: 'C-2', source: 'test', title: 'Full audit', labels: ['role:audit-pick'], parent: 'C-1', job: 'build', intent: 'open', repo: 'ensemble', ...(line ? { line } : {}) });
  db.startRun({ id: 'C-2#1', ticket: 'C-2', job: 'build' });
  const tracker = local({ db });
  return { db, tracker, rules };
}
const FINDINGS = [
  { key: 'leak-in-history', title: 'A key leaked into the history', problem: 'The key sits in git history.', evidence: 'git log', done: ['The key is rotated'], repo: 'ensemble' },
  { key: 'no-scan', title: 'CI runs no leak scan', problem: 'No scan runs.', evidence: '.github', repo: 'acme' },
  { key: 'no-policy', title: 'The repository has no security policy', problem: 'None exists.', evidence: 'root', repo: 'acme' },
];
async function audited(w, findings = FINDINGS) {
  const { db, tracker, rules } = w;
  const adapters = { agent: { run: async () => ({ status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'x', findings }) }, tracker };
  const go = () => runJob(db, { run: 'C-2#1', runbook: { ...AUDIT, id: 'audit' }, ticket: db.ticket('C-2'), adapters, code: { report: () => 'ok' }, rules });
  await go();
  answer(db, 'C-2', { round: db.openQuestion('C-2').round, text: findings.map(f => f.key).join('; ') });
  assert.equal((await go()).state, 'done');
}
// The conductor's review, with a stub review agent. seen: what the agent was given (its earlier step outputs and instructions).
function review(w, plans, { run = 'C-1#1' } = {}) {
  const { db, tracker, rules } = w;
  const seen = [];
  const agent = { run: async a => { seen.push({ outputs: a.outputs, instructions: a.instructions }); const p = typeof plans === 'function' ? plans(seen.length, a) : plans; return p; } };
  const adapters = { agent, tracker };
  const { code } = builtins(adapters, rules);
  if (!db.run(run)) db.startRun({ id: run, ticket: 'C-1', job: 'review' });
  return { seen, go: () => runJob(db, { run, runbook: REVIEW, ticket: db.ticket('C-1'), adapters, code, rules }) };
}
// The conductor's children, then the fixing outcome the owner's picks make BESIDE it ("Fix the findings of ...").
const tree = (db, id, depth = 0) => { const kids = db.children(id); return [...kids, ...(depth === 0 ? db.tickets().filter(t => /^Fix the findings of /.test(bare(t.title) ?? '') && !kids.some(k => k.id === t.id)) : [])].flatMap(t => [{ depth, id: t.id, title: bare(t.title), state: t.intent, repo: t.repo, line: t.line, job: t.job }, ...tree(db, t.id, depth + 1)]); };
const perRepo = {
  status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'files', verdict: 'files', files: [{
    title: 'Fix what the audit found: Full audit', goal: 'Every picked finding of the audit is fixed.', answer: 'all three', line: 1,
    lines: ['Every picked finding in ensemble is fixed', 'Every picked finding in acme is fixed'],
    children: [
      { key: 'ensemble', title: 'Fix what the audit found in ensemble', goal: 'Ensemble findings.', repo: 'ensemble', line: 1, lines: ['Fixed: A key leaked into the history'],
        children: [{ title: 'A key leaked into the history', body: 'The key sits in git history.', done: ['The key is rotated'], repo: 'ensemble', line: 1 }] },
      { key: 'acme', title: 'Fix what the audit found in acme', goal: 'Acme findings.', repo: 'acme', line: 2, lines: ['Fixed: CI runs no leak scan', 'Fixed: The repository has a security policy'],
        children: [{ title: 'CI runs no leak scan', body: 'No scan runs.', repo: 'acme', line: 1 }, { title: 'The repository has no security policy', body: 'None exists.', repo: 'acme', line: 2 }] }]
  }],
};

test('the review agent gets the audit-pick preference, the picked findings, the repos and the reuse candidates in its context', async () => {
  const w = world({ rules: { repos: ['ensemble', 'acme'], filing: { preferences: [{ source: 'audit-pick', shape: 'per-repo', rule: PREF }, { source: 'review', rule: 'Keep tickets small.' }, 'Use plain words.'] } } });
  await audited(w);
  const r = review(w, { status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'x', verdict: 'files', files: perRepo.files });
  assert.equal((await r.go()).state, 'done');
  const ctx = r.seen[0].outputs.filing;
  assert.deepEqual(ctx.preferences.map(p => p.rule), [PREF, 'Keep tickets small.', 'Use plain words.']);
  assert.deepEqual(ctx.repos, ['ensemble', 'acme']);
  assert.deepEqual(ctx.picks[0].findings.map(f => f.key), ['leak-in-history', 'no-scan', 'no-policy']);
  assert.equal(ctx.picks[0].answer, 'leak-in-history; no-scan; no-policy');
  assert.ok(Array.isArray(ctx.candidates));
});

test('a preference scoped to audit picks is left out of a review that has no picks waiting', async () => {
  const w = world({ rules: { filing: { preferences: [{ source: 'audit-pick', rule: PREF }, 'Always.'] } } });
  assert.deepEqual(preferencesFor(w.rules, w.db, w.db.ticket('C-1'), ['review']).map(p => p.rule), ['Always.']);
  assert.deepEqual(preferencesFor(w.rules, w.db, w.db.ticket('C-1'), ['review', 'audit-pick']).map(p => p.rule), [PREF, 'Always.']);
});

test('filing preferences are read from the config and checked by its schema', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-filing-'));
  const write = f => { const p = join(dir, 'c.json'); writeFileSync(p, JSON.stringify({ adapters: { tracker: { kind: 'local' } }, ...f })); return p; };
  const cfg = loadConfig(write({ filing: { preferences: [{ source: 'audit-pick', shape: 'per-repo', rule: PREF }, 'Short rule.'] } }));
  assert.equal(cfg.filing.preferences.length, 2);
  assert.throws(() => loadConfig(write({ filing: { preferences: [{ rule: 'x', shape: 'sideways' }] } })), /preferences/);
  assert.deepEqual(check(SCHEMAS.config, JSON.parse(readFileSync(new URL('../template/outcome-factory.json', import.meta.url), 'utf8'))), []);
  assert.equal(JSON.parse(readFileSync(new URL('../template/outcome-factory.json', import.meta.url), 'utf8')).filing.preferences[0].rule, PREF, 'the owner\'s audit preference is the template default');
});

test('a compound per-repository audit tree: the review agent\'s plan is filed as head, per-repo outcomes and tickets, and the pick is marked filed', async () => {
  const w = world();
  await audited(w);
  assert.equal(pendingPicks(w.db, 'C-1').length, 1);
  const r = review(w, perRepo);
  assert.equal((await r.go()).state, 'done');
  const t = tree(w.db, 'C-1').filter(x => x.id !== 'C-2');
  assert.deepEqual(t.map(x => [x.depth, bare(x.title), x.state, x.repo, x.line, x.job]), [
    [0, 'Fix what the audit found: Full audit', 'open', null, 1, 'review'],
    [1, 'Fix what the audit found in ensemble', 'open', 'ensemble', 1, 'review'],
    [2, 'A key leaked into the history', 'open', 'ensemble', 1, 'build'],
    [1, 'Fix what the audit found in acme', 'open', 'acme', 2, 'review'],
    [2, 'CI runs no leak scan', 'open', 'acme', 1, 'build'],
    [2, 'The repository has no security policy', 'open', 'acme', 2, 'build']]);
  const head = w.db.children('C-1').find(x => x.id !== 'C-2');
  assert.deepEqual(doneWhenDetail(head.body).map(l => l.text), perRepo.files[0].lines);
  assert.deepEqual(doneWhenDetail(w.db.children(head.id)[1] ? w.db.ticket(w.db.children(head.id)[0].id).body : '').map(l => l.text), ['Fixed: A key leaked into the history']);
  assert.deepEqual(doneWhenDetail(w.db.children(w.db.children(head.id)[0].id)[0].body).map(l => l.text), ['The key is rotated']);
  assert.equal(pendingPicks(w.db, 'C-1').length, 0, 'the picks are marked filed');
  const [need] = w.db.entries('C-2', 'need');
  assert.deepEqual([need.body.kind, need.body.source, need.body.answer, need.body.outcome], ['new-outcome', 'C-2', 'leak-in-history; no-scan; no-policy', head.id]);
  assert.equal(need.body.plan.children.length, 2, 'the plan is recorded with the need');
  assert.equal(w.db.ticket('C-1').intent, 'open', 'the review keeps the outcome open');
});

test('a review with no plan for waiting picks files them by the deterministic fallback: tickets under the conductor on the audit\'s line', async () => {
  const w = world();
  await audited(w);
  const r = review(w, { status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'x', verdict: 'more', tickets: [{ title: 'Something else', line: 1 }] });
  assert.equal((await r.go()).state, 'done');
  const t = tree(w.db, 'C-1').filter(x => x.id !== 'C-2');
  assert.deepEqual(t.map(x => [x.depth, bare(x.title), x.repo, x.line]), FINDINGS.map(f => [0, f.title, f.repo, 1]));
  assert.equal(pendingPicks(w.db, 'C-1').length, 0);
  assert.equal(w.db.children('C-1').filter(x => bare(x.title) === 'Something else').length, 0, 'the picks come first; the verdict more waits for the next review');
});

test('with no line the pick serves, the picks are tickets on the conductor\'s new fix line, whatever the shape preference: no fixing outcome', async () => {
  const w = world({ rules: { filing: { preferences: [{ source: 'audit-pick', shape: 'single', rule: 'One outcome for all picks.' }] } }, line: null });
  await audited(w);
  await review(w, { status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'x', verdict: 'more', tickets: [{ title: 'x' }] }).go();
  const t = tree(w.db, 'C-1').filter(x => x.id !== 'C-2');
  assert.deepEqual(t.map(x => [x.depth, x.job, x.line]), [[0, 'build', 3], [0, 'build', 3], [0, 'build', 3]]);
});

test('a nested compound outcome files heads inside heads, each leaf serving a line of its own head', async () => {
  const w = world();
  const plan = { title: 'Make the release safe', goal: 'The release path is safe.', line: 2, lines: ['The build is reproducible', 'The signing is checked'], children: [
    { key: 'build', title: 'Reproducible build', goal: 'Builds repeat.', line: 1, lines: ['Two builds match', 'The lockfile is enforced'], children: [
      { key: 'inner', title: 'Pin the toolchain', goal: 'The toolchain is pinned.', line: 1, lines: ['The toolchain version is fixed'], children: [{ title: 'Add a toolchain file', body: 'None.', done: ['The file exists'], line: 1 }] },
      { key: 'lock', title: 'Enforce the lockfile', body: 'Not enforced.', line: 2, needs: ['inner'] }] },
    { key: 'sign', title: 'Check the signing', body: 'Unchecked.', line: 2 }] };
  const r = review(w, { status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'x', verdict: 'files', files: [plan] });
  assert.equal((await r.go()).state, 'done');
  const t = tree(w.db, 'C-1').filter(x => x.id !== 'C-2');
  assert.deepEqual(t.map(x => [x.depth, bare(x.title), x.line, x.job]), [
    [0, 'Make the release safe', 2, 'review'], [1, 'Reproducible build', 1, 'review'], [2, 'Pin the toolchain', 1, 'review'], [3, 'Add a toolchain file', 1, 'build'],
    [2, 'Enforce the lockfile', 2, 'build'], [1, 'Check the signing', 2, 'build']]);
  const lock = w.db.tickets().find(x => bare(x.title) === 'Enforce the lockfile'), inner = w.db.tickets().find(x => bare(x.title) === 'Pin the toolchain');
  assert.deepEqual(lock.blockers, [inner.id], 'needs names an earlier sibling, a nested head included');
});

test('reuse is judgement: an open outcome with a different title is extended, its new lines are appended through the tracker', async () => {
  const w = world();
  w.db.upsertTicket({ id: 'C-3', source: 'test', title: 'Secret hygiene across the repositories', parent: 'C-1', job: 'review', intent: 'open', repo: 'ensemble', body: 'Keep keys out of git.\n\n## Done when\n- No key sits in the git history\n' });
  w.db.upsertTicket({ id: 'C-4', source: 'test', title: 'Make the release faster', parent: 'C-1', job: 'review', intent: 'open', body: 'Speed.\n\n## Done when\n- A release takes under ten minutes\n' });
  const bodies = [];
  const tracker = { ...w.tracker, updateBody: async (id, body) => { bodies.push([id, body]); return w.tracker.updateBody(id, body); } };
  const plan = { title: 'Rotate leaked keys', reuse: 'C-3', goal: 'x', lines: ['No key sits in the git history', 'Every leaked key is rotated'], children: [
    { title: 'Rotate the leaked deploy key', body: 'It leaked.', line: 2, repo: 'ensemble' }, { title: 'Purge the key from history', body: 'Rewrite.', line: 1 }] };
  const r = review({ ...w, tracker }, (n, a) => { assert.deepEqual(a.outputs.filing.candidates.map(c => c.id)[0], 'C-3', 'the semantically close outcome ranks first'); return { status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'x', verdict: 'files', files: [plan] }; });
  assert.equal((await r.go()).state, 'done');
  assert.equal(w.db.children('C-1').filter(x => bare(x.title) === 'Rotate leaked keys').length, 0, 'no new head');
  assert.deepEqual(w.db.children('C-3').map(x => [bare(x.title), x.line]), [['Rotate the leaked deploy key', 2], ['Purge the key from history', 1]]);
  assert.deepEqual(doneWhenDetail(w.db.ticket('C-3').body).map(l => l.text), ['No key sits in the git history', 'Every leaked key is rotated'], 'only the new line is appended');
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0][0], 'C-3');
});

test('a reuse the engine refuses (closed, not a candidate, an ancestor, unknown) files the node new and says why', async () => {
  const w = world();
  w.db.upsertTicket({ id: 'C-3', source: 'test', title: 'Old', parent: 'C-1', job: 'review', intent: 'closed', body: 'x\n\n## Done when\n- a\n' });
  w.db.upsertTicket({ id: 'C-5', source: 'test', title: 'Elsewhere', job: 'review', intent: 'open', body: 'x\n\n## Done when\n- a\n' });
  const kid = [{ title: 'A ticket', body: 'b' }];
  for (const [id, why] of [['C-3', /closed/], ['C-5', /not in the candidate list/], ['C-1', /ancestor/], ['NOPE-1', /unknown|not a known/]]) {
    const before = w.db.tickets().length;
    const r = await fileTree(w.db, { tracker: w.tracker }, {}, { key: `k-${id}`, parent: 'C-1', source: 'C-1', plan: { title: `New outcome for ${id}`, reuse: id, children: kid } });
    assert.equal(r.reused, false);
    assert.match(r.refused[0].why, why);
    assert.equal(bare(w.db.ticket(r.head).title), `New outcome for ${id}`);
    assert.equal(w.db.tickets().length, before + 2, 'a new head and its ticket');
  }
});

test('an invalid plan goes back to the review step once with the reason, then the deterministic fallback files it', async () => {
  const w = world();
  const bad = { title: 'Broken', goal: 'x', children: [{ key: 'a', title: 'One', body: 'b' }, { key: 'a', title: 'Two', body: 'b', needs: ['zzz'] }] };
  let n = 0;
  const r = review(w, () => { n++; return { status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'x', verdict: 'files', files: [bad] }; });
  const first = await r.go();
  assert.equal(first.state, 'waiting', 'the first invalid plan re-asks: the review step runs again');
  assert.equal(first.redo, 'review');
  const again = await r.go();
  assert.equal(n, 2, 'the same review step ran a second time');
  assert.match(r.seen[1].instructions.join('\n'), /refused your filing plan.*used twice|refused your filing plan.*needs zzz/s);
  assert.equal(again.state, 'done');
  const t = tree(w.db, 'C-1').filter(x => x.id !== 'C-2');
  assert.deepEqual(t.map(x => [x.depth, bare(x.title)]), [[0, 'Broken'], [1, 'One'], [1, 'Two']], 'the fallback kept the plan\'s leaves under one outcome');
});

test('an invalid plan that is repaired on the re-ask is filed as the agent sent it', async () => {
  const w = world();
  const r = review(w, n => ({ status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'x', verdict: 'files', files: [n === 1 ? { title: 'Broken', children: [{ title: '' }] } : { title: 'Fixed plan', goal: 'g', children: [{ title: 'Only ticket', body: 'b' }] }] }));
  await r.go();
  assert.equal((await r.go()).state, 'done');
  assert.deepEqual(tree(w.db, 'C-1').filter(x => x.id !== 'C-2').map(x => bare(x.title)), ['Fixed plan', 'Only ticket']);
});

test('a request with no plan (the agent named a gap, not a shape) is filed as one outcome by the fallback', async () => {
  const w = world();
  const r = review(w, { status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'x', verdict: 'files', files: [{ title: 'Add a leak scan to CI', request: 'No scan runs in CI. Add one that fails the build.', answer: 'yes please' }] });
  assert.equal((await r.go()).state, 'done');
  const t = tree(w.db, 'C-1').filter(x => x.id !== 'C-2');
  assert.deepEqual(t.map(x => [x.depth, bare(x.title)]), [[0, 'Add a leak scan to CI'], [1, 'Add a leak scan to CI']]);
  assert.equal(w.db.entries('C-1', 'need')[0].body.answer, 'yes please');
});

test('every filed title, head and leaf, is a readable sentence-case title, never a key or a slug', async () => {
  const w = world();
  const plan = { title: 'make-the-version-check-strict', goal: 'g', children: [{ key: 'x', title: 'make-the-version-check-require-a-newer-version', body: 'b' }, { title: 'lowercase sentence stays', body: 'b' }] };
  const r = await fileTree(w.db, { tracker: w.tracker }, {}, { key: 'k', parent: 'C-1', source: 'C-1', plan });
  assert.deepEqual([r.head, ...r.children].map(id => bare(w.db.ticket(id).title)), ['Make the version check strict', 'Make the version check require a newer version', 'Lowercase sentence stays']);
  assert.equal(readable('no-security-policy'), 'No security policy');
  assert.equal(readable('Already a Sentence.'), 'Already a Sentence.');
  assert.deepEqual(doneWhenDetail(w.db.ticket(r.head).body).map(l => bare(l.text)), ['Make the version check strict'], 'one line for the head, both tickets serve it');
  assert.deepEqual(r.children.map(id => w.db.ticket(id).line), [1, 1]);
});

test('candidates: open heads of the workstream, the parent subtree first, ranked by word overlap and repo, capped at ten, never the parent or its ancestors', () => {
  const { db } = world();
  db.upsertTicket({ id: 'R', source: 'test', title: 'Root', job: 'review', intent: 'open', body: 'r\n\n## Done when\n- r\n' });
  db.upsertTicket({ id: 'C-1', source: 'test', parent: 'R' });
  for (let i = 0; i < 12; i++) db.upsertTicket({ id: `S-${i}`, source: 'test', title: i === 7 ? 'Rotate leaked deploy keys' : `Unrelated topic ${i}`, parent: 'C-1', job: 'review', intent: 'open', body: `g\n\n## Done when\n- line ${i}\n` });
  db.upsertTicket({ id: 'X-1', source: 'test', title: 'Rotate leaked keys elsewhere', parent: 'R', job: 'review', intent: 'open', body: 'g\n\n## Done when\n- a\n' });
  db.upsertTicket({ id: 'X-2', source: 'test', title: 'Rotate leaked keys closed', parent: 'R', job: 'review', intent: 'closed', body: 'g\n\n## Done when\n- a\n' });
  db.upsertTicket({ id: 'Z-1', source: 'test', title: 'Other workstream', job: 'review', intent: 'open', body: 'g\n\n## Done when\n- a\n' });
  const c = candidatesFor(db, 'C-1', { title: 'Rotate the leaked keys' });
  assert.equal(c.length, 10);
  assert.equal(c[0].id, 'S-7', 'the subtree comes first, best match first');
  assert.ok(!c.some(x => ['C-1', 'R', 'X-2', 'Z-1'].includes(x.id)), 'no ancestor, closed head or other workstream');
  assert.deepEqual(Object.keys(c[0]).sort(), ['goal', 'id', 'lines', 'repo', 'score', 'tier', 'title']);
});

test('planErrors: depth, size, sibling keys, needs and an empty plan are refused; a good tree passes', () => {
  assert.deepEqual(planErrors({ title: 'a', children: [{ title: 'b' }] }), []);
  assert.match(planErrors({ title: 'a' }).join(), /no children/);
  assert.match(planErrors({ title: 'a', children: [{ key: 'x', title: 'b' }, { key: 'x', title: 'c' }] }).join(), /used twice/);
  assert.match(planErrors({ title: 'a', children: [{ title: 'b', needs: ['later'] }, { key: 'later', title: 'c' }] }).join(), /not an earlier sibling/);
  const deep = n => (n ? { title: `n${n}`, children: [deep(n - 1)] } : { title: 'leaf' });
  assert.match(planErrors(deep(6)).join(), /deeper than/);
  assert.match(planErrors({ title: 'a', children: [{ title: 'b', stray: 1 }] }).join(), /stray/);
});

test('updateBody: the local board replaces a ticket\'s text and its Done-when lines follow; the Linear tracker writes the description', async () => {
  const { db, tracker } = world();
  await tracker.updateBody('C-1', 'Goal.\n\n## Done when\n- One\n- Two\n- Three\n');
  assert.deepEqual(db.lines('C-1').map(l => l.text), ['One', 'Two', 'Three']);
  const calls = [];
  const fetchImpl = async (u, init) => { calls.push(JSON.parse(init.body)); return new Response(JSON.stringify({ data: { issueUpdate: { success: true } } }), { status: 200, headers: new Headers({ 'x-ratelimit-requests-remaining': '1000', 'x-ratelimit-requests-reset': '0' }) }); };
  await linear({ apiKey: 'k', team: 'OSS', fetchImpl }).updateBody('OSS-3', 'New text');
  assert.match(calls[0].query, /issueUpdate/);
  assert.deepEqual([calls[0].variables.i, calls[0].variables.d], ['OSS-3', 'New text']);
});

test('a head whose leaves span more than one repo has no repo label (not its parent\'s, not the first leaf\'s); one whose leaves share a repo gets it', async () => {
  const w = world(); // the conductor C-1 is labelled ensemble
  const leaf = (title, repo) => ({ title, body: 'b', ...(repo ? { repo } : {}) });
  const many = await fileTree(w.db, { tracker: w.tracker }, {}, { key: 'm', parent: 'C-1', source: 'C-1', plan: { title: 'Spans two repos', children: [leaf('One', 'ensemble'), leaf('Two', 'acme')] } });
  assert.equal(w.db.ticket(many.head).repo, null);
  const nested = await fileTree(w.db, { tracker: w.tracker }, {}, { key: 'n', parent: 'C-1', source: 'C-1', plan: { title: 'Nested span', children: [{ title: 'Inner a', children: [leaf('A', 'acme')] }, { title: 'Inner b', children: [leaf('B', 'ensemble')] }] } });
  assert.equal(w.db.ticket(nested.head).repo, null);
  const one = await fileTree(w.db, { tracker: w.tracker }, {}, { key: 'o', parent: 'C-1', source: 'C-1', plan: { title: 'One repo', children: [leaf('A', 'acme'), leaf('B', 'acme')] } });
  assert.equal(w.db.ticket(one.head).repo, 'acme');
});

// ---- Consolidation: a picked finding is not always one ticket --------------------------------------------
const merged = (db, id) => db.entries(id, 'covers')[0]?.body.keys;

test('the fallback merges two picked findings of one repository that name the same file into one ticket that covers both', async () => {
  const w = world();
  await audited(w, [
    { key: 'a-wrong-limit', title: 'The retry limit is wrong', problem: 'It retries forever.', evidence: 'src/runner.mjs line 40', repo: 'ensemble' },
    { key: 'b-no-test', title: 'The retry limit has no test', problem: 'Nothing checks it.', evidence: 'src/runner.mjs:41', repo: 'ensemble', done: ['A test fails without the limit'] },
    { key: 'c-other', title: 'The docs are stale', problem: 'Old text.', evidence: 'docs/api.md', repo: 'ensemble' },
    { key: 'd-same-file-other-repo', title: 'Another runner problem', problem: 'x', evidence: 'src/runner.mjs', repo: 'acme' }]);
  await review(w, { status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'x', verdict: 'more', tickets: [{ title: 'x' }] }).go();
  const leaves = w.db.tickets().filter(t => w.db.entries(t.id, 'covers').length).map(t => bare(t.title));
  assert.deepEqual(leaves.sort(), ['Another runner problem', 'The docs are stale', 'The retry limit is wrong']);
  const one = w.db.tickets().find(t => bare(t.title) === 'The retry limit is wrong');
  assert.deepEqual(merged(w.db, one.id), ['a-wrong-limit', 'b-no-test'], 'the ticket records the picked keys it covers');
  assert.match(one.body, /2 picked findings share a file/);
  assert.deepEqual(doneWhenDetail(one.body).map(l => l.text), ['A test fails without the limit']);
});

test('a finding an open ticket already names is not filed: the plan skips it and says so; a plan that forgets a pick is sent back once', async () => {
  const w = world();
  w.db.upsertTicket({ id: 'C-9', source: 'test', title: 'Rotate the leaked key', parent: 'C-1', job: 'build', intent: 'open', repo: 'ensemble', body: 'The key sits in git history.' });
  await audited(w, [FINDINGS[0], FINDINGS[1]]);
  const r = review(w, n => n === 1
    ? { status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'x', verdict: 'files', files: [{ title: 'Fix the scan', goal: 'g', covers: ['no-scan'], children: [{ title: 'CI runs no leak scan', body: 'b', repo: 'acme', covers: ['no-scan'] }] }] }
    : { status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'x', verdict: 'files', files: [{ title: 'Fix the scan', goal: 'g', covers: ['no-scan', 'leak-in-history'], skipped: [{ key: 'leak-in-history', why: 'C-9 already names it', ticket: 'C-9' }], children: [{ title: 'CI runs no leak scan', body: 'b', repo: 'acme', covers: ['no-scan'] }] }] });
  assert.ok((await r.go()).redo, 'the first plan left a pick out and is sent back');
  assert.match(r.seen[0].outputs.filing.open.map(t => t.id).join(), /C-9/, 'the agent was shown the open tickets of the tree');
  assert.equal((await r.go()).state, 'done');
  assert.match(r.seen[1].instructions.join(' '), /leak-in-history/);
  const titles = w.db.tickets().map(t => bare(t.title));
  assert.ok(!titles.includes('A key leaked into the history'), 'no ticket for the finding the open ticket covers');
  assert.ok(titles.includes('CI runs no leak scan'));
  assert.equal(pendingPicks(w.db, 'C-1').length, 0);
  const need = w.db.entries('C-2', 'need')[0].body.plan;
  assert.equal(need.skipped[0].ticket, 'C-9', 'the skip is recorded with the plan');
});

test('the same sent-back plan after the re-ask files what it names, and the fallback files the pick it left out', async () => {
  const w = world();
  await audited(w, [FINDINGS[0], FINDINGS[1]]);
  const plan = { title: 'Fix the scan', goal: 'g', covers: ['no-scan'], children: [{ title: 'CI runs no leak scan', body: 'b', repo: 'acme', covers: ['no-scan'] }] };
  const r = review(w, { status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'x', verdict: 'files', files: [plan] });
  await r.go(); assert.equal((await r.go()).state, 'done');
  const titles = w.db.tickets().map(t => bare(t.title));
  assert.ok(titles.includes('A key leaked into the history'), 'never dropped');
  assert.equal(pendingPicks(w.db, 'C-1').length, 0);
});

test('an owner choice inside a finding becomes a question on the outcome, not a ticket', async () => {
  const w = world();
  await audited(w, [FINDINGS[0], { key: 'pick-a-scanner', title: 'The scanner needs choosing', problem: 'Two scanners fit; the owner must pick one.', evidence: 'docs', repo: 'acme' }]);
  const r = review(w, { status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'x', verdict: 'files', files: [{ title: 'Close the key leak', goal: 'g', covers: ['leak-in-history', 'pick-a-scanner'],
    ask: { text: 'Which scanner should CI run?', choices: ['Gitleaks', 'Trufflehog'], suggestion: 'Gitleaks', evidence: ['Both fit the stack', 'Gitleaks is already allowed'], covers: ['pick-a-scanner'] },
    children: [{ title: 'A key leaked into the history', body: 'b', repo: 'ensemble', covers: ['leak-in-history'] }] }] });
  assert.equal((await r.go()).state, 'done');
  const q = w.db.openQuestion('C-1');
  assert.equal(q.body.text, 'Which scanner should CI run?');
  assert.deepEqual(q.body.choices.map(c => c.label ?? c), ['Gitleaks', 'Trufflehog']);
  assert.ok(!w.db.tickets().some(t => /scanner/i.test(bare(t.title) ?? '') && t.parent && t.id !== 'C-2' && t.job === 'build'), 'no ticket for the choice');
});

test('the default filing preferences carry the consolidation rules, and the context hands them to the review agent', async () => {
  const w = world();
  await audited(w);
  const r = review(w, { status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'x', verdict: 'more', tickets: [{ title: 'x' }] });
  await r.go();
  const rules = r.seen[0].outputs.filing.preferences.map(p => p.rule).join('\n');
  assert.match(rules, /share a root cause, a file or a fix into one ticket/);
  assert.match(rules, /Never file what an open ticket already covers/);
  assert.match(rules, /open choice of the owner is a question/);
  assert.match(readFileSync(new URL('../template/index/review-filing.md', import.meta.url), 'utf8'), /covers.*skipped.*ask|`covers`/s);
});

// ---- One compound fix outcome (owner ruling, 2026-12-09) -------------------------------------------------------------------
test('the owner\'s picks are filed into the one compound fix outcome the config names: a repository that has its outcome gets the tickets and a Done-when line, a new repository gets a new child with its repository label, and no new top outcome is made', async () => {
  const w = world({ rules: { filing: { compound: 'X-1' } } });
  w.db.upsertTicket({ id: 'X-1', source: 'test', title: 'Every audit finding is fixed', job: 'review', intent: 'open', body: 'Goal.\n\n## Done when\n- Every picked finding in Ensemble is fixed' });
  w.db.upsertTicket({ id: 'X-2', source: 'test', title: 'Fix Ensemble findings', parent: 'X-1', job: 'review', intent: 'open', repo: 'ensemble', body: 'Goal.\n\n## Done when\n- Fixed: An older fix' });
  await audited(w);
  await review(w, { status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'x', verdict: 'more', tickets: [{ title: 'x' }] }).go();
  const tops = w.db.tickets().filter(t => /^Fix the findings of /.test(bare(t.title) ?? ''));
  assert.equal(tops.length, 0, 'no new top outcome');
  assert.equal(w.db.children('C-1').filter(t => t.id !== 'C-2').length, 0, 'nothing under the source');
  const kids = w.db.children('X-1');
  const second = FINDINGS[1].repo;
  const fixTitle = r => `Fix ${r[0].toUpperCase()}${r.slice(1)} findings`;
  assert.deepEqual(kids.map(k => [bare(k.title), k.repo, k.intent]).sort(), [[fixTitle(second), second, 'open'], ['Fix Ensemble findings', 'ensemble', 'open']]);
  assert.deepEqual(w.db.children('X-2').map(t => [bare(t.title), t.intent]), [['A key leaked into the history', 'open']], 'the existing repository outcome got the ticket');
  assert.ok(doneWhenDetail(w.db.ticket('X-2').body).map(l => bare(l.text)).includes('Every picked finding in Ensemble is fixed'), 'and a Done-when line');
  assert.deepEqual(w.db.children('X-2').map(t => t.line), [2], 'the ticket serves that new line');
  const other = kids.find(k => k.id !== 'X-2');
  assert.deepEqual(w.db.children(other.id).map(t => bare(t.title)).sort(), ['CI runs no leak scan', 'The repository has no security policy']);
});

test('a source named in filing.apart keeps a fix outcome of its own, never the compound, and later picks extend it', async () => {
  const w = world({ rules: { filing: { compound: 'X-1', apart: { 'C-1': 'CI audit findings are fixed' } } } });
  w.db.upsertTicket({ id: 'X-1', source: 'test', title: 'Every audit finding is fixed', job: 'review', intent: 'open', body: 'Goal.\n\n## Done when\n- Fixed' });
  await audited(w);
  await review(w, { status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'x', verdict: 'more', tickets: [{ title: 'x' }] }).go();
  assert.deepEqual(w.db.children('X-1'), []);
  const own = w.db.tickets().filter(t => bare(t.title) === 'CI audit findings are fixed');
  assert.equal(own.length, 1);
  assert.ok(w.db.children(own[0].id).length);
});
