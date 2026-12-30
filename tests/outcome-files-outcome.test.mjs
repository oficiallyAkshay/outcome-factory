// An outcome files another outcome: one function (fileOutcome) makes a compound outcome (a head that holds the goal and its
// Done-when lines, and children that each serve a line). The review's `files` verdict and an approved audit pick both use it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { fileOutcome } from '../src/outcome-file.mjs';
import { builtins } from '../src/steps.mjs';
import { runJob } from '../src/runner.mjs';
import { answer } from '../src/questions.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { doneWhenDetail } from '../src/stage.mjs';
import { settle } from './fixtures/conductor-review.mjs';
import { withKey } from '../src/stage.mjs';
const bare = t => withKey(t); // a filed title carries its line's key; these asserts read the words

function world() {
  const db = open(':memory:');
  db.upsertTicket({ id: 'C-1', source: 'test', title: 'Keep it safe', body: 'Goal.\n\n## Done when\n- Every hole is closed\n- The audit is clean\n', job: 'review', intent: 'open', repo: 'ensemble' });
  db.upsertTicket({ id: 'C-2', source: 'test', title: 'Full audit', parent: 'C-1', job: 'build', intent: 'open', repo: 'ensemble', labels: ['role:audit-pick'] });
  // The model read of the copy check: two titles are one fault when one holds the other.
  const complete = async q => { const t = n => JSON.parse(new RegExp(`^${n}: (.*)$`, 'm').exec(q)[1]).title.toLowerCase(); return JSON.stringify({ same: t('A').includes(t('B')) || t('B').includes(t('A')), why: 'A test read.' }); };
  const adapters = { tracker: local({ db }), agent: { complete } };
  return { db, adapters, rules: {} };
}
const KIDS = [
  { key: 'a', title: 'Rotate the leaked key', body: 'The key sits in the history.', done: ['The key is rotated', 'The old key is refused'], repo: 'ensemble' },
  { key: 'b', title: 'Add a leak scan to CI', body: 'No scan runs.', repo: 'acme' },
];
const SPEC = { key: 'k1', parent: 'C-1', title: 'Fix the leaks', why: 'Close every leak found.', children: KIDS, source: 'C-2', answer: 'yes, file them', line: 1 };

test('fileOutcome files a head under the parent that holds the goal and one Done-when line for the head (a line holds many tickets), never the work', async () => {
  const { db, adapters, rules } = world();
  const r = await fileOutcome(db, adapters, rules, SPEC);
  const h = db.ticket(r.head);
  assert.equal(h.parent, 'C-1');
  assert.equal(h.title, 'Fix the leaks');
  assert.equal(h.job, 'review');
  assert.equal(h.intent, 'open');
  assert.equal(h.line, 1, 'the head serves the parent line it names');
  assert.deepEqual(doneWhenDetail(h.body).map(l => l.text), ['Fix the leaks']);
  assert.doesNotMatch(h.body, /sits in the history/, 'the work is in the children');
});

test('each child of a filed outcome serves a line, has its own Done-when, its repo, To Do and no blocker', async () => {
  const { db, adapters, rules } = world();
  const r = await fileOutcome(db, adapters, rules, SPEC);
  const kids = r.children.map(id => db.ticket(id));
  assert.deepEqual(kids.map(k => [k.parent, k.line, k.repo, k.intent, k.job, k.blockers]), [[r.head, 1, 'ensemble', 'open', 'build', []], [r.head, 1, 'acme', 'open', 'build', []]]);
  assert.deepEqual(doneWhenDetail(kids[0].body).map(l => l.text), ['The key is rotated', 'The old key is refused']);
  assert.match(doneWhenDetail(kids[1].body)[0].text, /a check proves it/, 'the fallback line when the child names none');
});

test('a child that lists needs is blocked by that sibling, and only then', async () => {
  const { db, adapters, rules } = world();
  const r = await fileOutcome(db, adapters, rules, { ...SPEC, children: [KIDS[0], { ...KIDS[1], needs: ['a'] }] });
  assert.deepEqual(db.ticket(r.children[0]).blockers, []);
  assert.deepEqual(db.ticket(r.children[1]).blockers, [r.children[0]]);
});

test('a head the plan names for reuse (an open candidate) is extended: no second head, the children join it', async () => {
  const { db, adapters, rules } = world();
  const first = await fileOutcome(db, adapters, rules, SPEC);
  const second = await fileOutcome(db, adapters, rules, { ...SPEC, key: 'k2', title: 'A different title', reuse: first.head, children: [{ key: 'c', title: 'Close the open port', body: 'Port 22.', line: 1 }] });
  assert.equal(second.reused, true);
  assert.equal(second.head, first.head);
  assert.equal(db.children('C-1').filter(t => t.id !== 'C-2').length, 1);
  assert.equal(db.children(first.head).length, 3);
});

test('the same title alone no longer reuses an outcome: reuse is the plan\'s judgement, not a title match', async () => {
  const { db, adapters, rules } = world();
  const first = await fileOutcome(db, adapters, rules, SPEC);
  const other = [{ key: 'a', title: 'Rename the status column', body: 'It is unclear.', repo: 'ensemble' }, { key: 'b', title: 'Trim the report header', body: 'It is long.', repo: 'acme' }];
  const second = await fileOutcome(db, adapters, rules, { ...SPEC, key: 'k2', children: other });
  assert.notEqual(second.head, first.head);
});

test('a plan whose every ticket a filed ticket already covers files no outcome and names the tickets that cover it', async () => {
  const { db, adapters, rules } = world();
  const first = await fileOutcome(db, adapters, rules, SPEC);
  const before = db.tickets().length;
  const again = await fileOutcome(db, adapters, rules, { ...SPEC, key: 'k2', title: 'Close the leaks', children: KIDS.map(k => ({ ...k, title: `${k.title} again` })) });
  assert.equal(db.tickets().length, before, 'nothing is written');
  assert.equal(again.head, first.head, 'the plan stands for the outcome that holds the covering tickets');
  assert.equal(again.covered.length, 2);
  assert.ok(again.covered.every(c => db.ticket(c.id)?.parent === first.head));
});

test('a ticket of a plan that a filed ticket covers is not filed, and a ticket of another repository is', async () => {
  const { db, adapters, rules } = world();
  const first = await fileOutcome(db, adapters, rules, SPEC);
  const second = await fileOutcome(db, adapters, rules, { ...SPEC, key: 'k2', title: 'Another look', children: [
    { key: 'a', title: 'Rotate the leaked key now', body: 'Again.', repo: 'ensemble' }, { key: 'b', title: 'Add a leak scan to CI', body: 'Other repo.', repo: 'other' }, { key: 'c', title: 'Show the owner a clear receipt', body: 'New.', repo: 'ensemble' }] });
  const titles = db.children(second.head).map(t => bare(t.title));
  assert.deepEqual(titles.sort(), ['Add a leak scan to CI', 'Show the owner a clear receipt']);
  assert.equal(second.covered.length, 1);
  assert.equal(second.covered[0].id, db.children(first.head).find(t => bare(t.title) === 'Rotate the leaked key').id);
});

test('a closed outcome named for reuse is refused and the node is filed new', async () => {
  const { db, adapters, rules } = world();
  const first = await fileOutcome(db, adapters, rules, SPEC);
  db.setIntent(first.head, 'closed');
  const second = await fileOutcome(db, adapters, rules, { ...SPEC, key: 'k2', reuse: first.head });
  assert.notEqual(second.head, first.head);
  assert.equal(second.reused, false);
  assert.match(second.refused[0].why, /closed/);
});

test('the same key files nothing twice', async () => {
  const { db, adapters, rules } = world();
  const a = await fileOutcome(db, adapters, rules, SPEC);
  const b = await fileOutcome(db, adapters, rules, SPEC);
  assert.deepEqual(b, { ...a, reused: false });
  assert.equal(db.tickets().length, 2 + 1 + 2);
  assert.equal(db.entries('C-1', 'made').length, 1);
  assert.equal(db.entries(a.head, 'made').length, 2);
});

test('the owner\'s answer is kept as a "need" entry: kind, title, why, source, answer, outcome', async () => {
  const { db, adapters, rules } = world();
  const r = await fileOutcome(db, adapters, rules, SPEC);
  const [e] = db.entries('C-2', 'need');
  const { plan, ...rest } = e.body;
  assert.deepEqual(rest, { kind: 'new-outcome', title: 'Fix the leaks', why: 'Close every leak found.', source: 'C-2', answer: 'yes, file them', outcome: r.head });
  assert.equal(plan.title, 'Fix the leaks', 'the plan that was filed is kept with the need');
  assert.equal(plan.children.length, 2);
  await fileOutcome(db, adapters, rules, SPEC);
  assert.equal(db.entries('C-2', 'need').length, 1);
});

test('an outcome with no children is refused', async () => {
  const { db, adapters, rules } = world();
  await assert.rejects(fileOutcome(db, adapters, rules, { ...SPEC, children: [] }), /at least one child/);
});

test('an outcome review that gives verdict "files" files a new outcome under the reviewed outcome, keeps it open and records the answer', async () => {
  const { db, adapters, rules } = world();
  const { code } = builtins(adapters, rules);
  const out = { verdict: 'files', result: 'a separate goal', files: [{ title: 'Ship the leak scan', why: 'The owner wants a scan.', answer: 'Yes, make it its own outcome.', lines: ['CI runs the scan'], line: 2,
    children: [{ title: 'Add the scan', body: 'No scan.', done: ['CI runs the scan on a pull request'], repo: 'ensemble', line: 1 }] }] };
  const r = await code['outcome.apply']({ db, run: 'C-1#1', ticket: db.ticket('C-1'), outputs: { review: out }, step: {} });
  assert.equal(r.verdict, 'files');
  assert.equal(r.keepOpen, true);
  const head = db.ticket(r.filed[0]);
  assert.deepEqual([head.parent, head.title, head.line, head.intent], ['C-1', 'Ship the leak scan', 2, 'open']);
  assert.deepEqual(db.children(head.id).map(k => [k.line, k.repo]), [[1, 'ensemble']]);
  assert.equal(db.entries('C-1', 'need')[0].body.answer, 'Yes, make it its own outcome.');
  const again = await code['outcome.apply']({ db, run: 'C-1#1', ticket: db.ticket('C-1'), outputs: { review: out }, step: {} });
  assert.deepEqual(again.filed, r.filed);
  assert.equal(db.children('C-1').filter(t => t.id !== 'C-2').length, 1, 'a repeat of the same run files nothing more');
});

test('a "files" verdict with no files fails the review step', async () => {
  const { db, adapters, rules } = world();
  const { code } = builtins(adapters, rules);
  await assert.rejects(code['outcome.apply']({ db, run: 'C-1#1', ticket: db.ticket('C-1'), outputs: { review: { verdict: 'files' } }, step: {} }), /no files/);
});

// ---- A fresh audit reaches the owner as a question with no repair, and its approved picks become an outcome ------------------
const RB = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'report', kind: 'code', run: 'report' }] };
const run = (db, out) => runJob(db, { run: 'C-2#1', runbook: RB, ticket: db.ticket('C-2'), adapters: { agent: { run: async () => out }, tracker: local({ db }) }, code: { report: () => 'ok' }, rules: {} });

test('findings listed in the words of a result open no pick question, with no role record', async () => {
  const { db } = world();
  db.upsertTicket({ id: 'C-2', source: 'test', labels: [] });
  assert.deepEqual(db.ticket('C-2').labels, []);
  db.startRun({ id: 'C-2#1', ticket: 'C-2', job: 'build' });
  const res = await run(db, { status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'Audit. Two findings for the owner to pick: (1) a-leak: a key leaked. (2) b-port: a port is open.' });
  assert.equal(res.state, 'done');
  assert.equal(db.openQuestion('C-2'), null);
});

test('a fresh audit that returns a findings list on the audit runbook opens the pick question with no role', async () => {
  const { db } = world();
  db.startRun({ id: 'C-2#1', ticket: 'C-2', job: 'build' });
  const rb = { ...RB, id: 'audit' };
  const res = await runJob(db, { run: 'C-2#1', runbook: rb, ticket: db.ticket('C-2'), adapters: { agent: { run: async () => ({ status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'x', findings: [{ key: 'a-leak', title: 'A key leaked', problem: 'It sits in history.' }] }) }, tracker: local({ db }) }, code: { report: () => 'ok' }, rules: {} });
  assert.equal(res.state, 'waiting');
  assert.ok(db.openQuestion('C-2'));
});

test('the owner\'s pick is filed as tickets under the audit conductor, on its fix line, and its answer is kept', async () => {
  const { db } = world();
  db.startRun({ id: 'C-2#1', ticket: 'C-2', job: 'build' });
  const out = { status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'x', findings: [{ key: 'a-leak', title: 'A key leaked', problem: 'It sits in history.', done: ['The key is rotated'] }, { key: 'b-port', title: 'A port is open', problem: 'Port 22.' }] };
  await run(db, out);
  answer(db, 'C-2', { round: db.openQuestion('C-2').round, text: 'a-leak; b-port' });
  assert.equal((await run(db, out)).state, 'done');
  assert.equal(db.children('C-1').filter(t => t.id !== 'C-2').length, 0, 'recorded, not filed: the conductor\'s review decides the shape');
  await settle(db, { tracker: local({ db }) }, {}, 'C-1');
  assert.equal(db.tickets().filter(t => /^Fix the findings of /.test(t.title ?? '')).length, 0, 'no fixing outcome');
  const fix = doneWhenDetail(db.ticket('C-1').body).findIndex(l => /Picked fixes landed/.test(l.text)) + 1;
  assert.ok(fix > 0, 'the conductor gains its fix line');
  const kids = db.children('C-1').filter(t => t.id !== 'C-2');
  assert.deepEqual(kids.map(k => [bare(k.title), k.line, k.job]), [['A key leaked', fix, 'build'], ['A port is open', fix, 'build']]);
  const [need] = db.entries('C-2', 'need');
  assert.deepEqual([need.body.kind, need.body.source, need.body.answer, need.body.outcome], ['tickets', 'C-2', 'a-leak; b-port', 'C-1']);
});

test('a child serves a line of its own head even when the head has more lines than the outcome above it, and with no lines named every child serves the head\'s one line', async () => {
  const { db, adapters, rules } = world(); // the conductor has two lines; the head below has three
  const kids = ['one', 'two', 'three'].map(k => ({ key: k, title: `Fix ${k}`, body: k }));
  const r = await fileOutcome(db, adapters, rules, { ...SPEC, children: kids });
  assert.deepEqual(r.children.map(id => db.ticket(id).line), [1, 1, 1]);
  assert.deepEqual(doneWhenDetail(db.ticket(r.head).body).map(l => l.text), ['Fix the leaks'], 'a new head with no lines gets one line');
});

test('a reused head on the local board gains the new Done-when lines', async () => {
  const { db, adapters, rules } = world();
  const first = await fileOutcome(db, adapters, rules, { ...SPEC, lines: ['Rotate the leaked key', 'Scan in CI'], children: KIDS.map((k, i) => ({ ...k, line: i + 1 })) });
  const second = await fileOutcome(db, adapters, rules, { ...SPEC, key: 'k2', reuse: first.head, lines: ['Close the open port'], children: [{ key: 'c', title: 'Close the open port', body: 'Port 22.', line: 1 }] });
  assert.equal(second.head, first.head);
  assert.deepEqual(doneWhenDetail(db.ticket(first.head).body).map(l => l.text), ['Rotate the leaked key', 'Scan in CI', 'Close the open port']);
  assert.equal(db.ticket(second.children[0]).line, 3);
});

test('a reused head whose plan repeats an existing line is not given it twice: a ticket on the repeated text serves the existing line, a ticket on the new line gets the appended number', async () => {
  const { db, adapters, rules } = world();
  const first = await fileOutcome(db, adapters, rules, { ...SPEC, lines: ['Rotate the leaked key', 'Scan in CI'], children: KIDS.map((k, i) => ({ ...k, line: i + 1 })) });
  const second = await fileOutcome(db, adapters, rules, { ...SPEC, key: 'k2', reuse: first.head, lines: ['Scan in CI', 'Close the open port'],
    children: [{ key: 'x', title: 'Scan the second repository in CI', body: 'No scan.', line: 1 }, { key: 'y', title: 'Close the open port', body: 'Port 22.', line: 2 }] });
  assert.equal(second.head, first.head);
  assert.deepEqual(doneWhenDetail(db.ticket(first.head).body).map(l => l.text), ['Rotate the leaked key', 'Scan in CI', 'Close the open port']);
  assert.deepEqual(second.children.map(id => db.ticket(id).line), [2, 3]);
});

test('a head with exactly one Done-when line ties a ticket that names no line to it', async () => {
  const { db, adapters, rules } = world();
  const r = await fileOutcome(db, adapters, rules, { ...SPEC, lines: ['Every leak is fixed'], children: KIDS });
  assert.deepEqual(r.children.map(id => db.ticket(id).line), [1, 1]);
  const again = await fileOutcome(db, adapters, rules, { ...SPEC, key: 'k2', reuse: r.head, children: [{ key: 'c', title: 'Close the open port', body: 'Port 22.' }] });
  assert.deepEqual(doneWhenDetail(db.ticket(r.head).body).map(l => l.text), ['Every leak is fixed']);
  assert.equal(db.ticket(again.children[0]).line, 1, 'a reused head holding one line serves it too');
});
