// A build that ends with findings never closes with them dropped (src/build-findings.mjs): each finding that needs the owner is one
// question of its own, once per finding key, and each other one is stored on the ticket for the review; a report that says Gate FAIL gives
// its findings or does not close; and the outcome review asks a child's findings that nobody asked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { answer } from '../src/questions.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { FIX_IT, KEEP, needsOwner, gateFailed, unaskedFindings, answerBuildFindings, missingOf } from '../src/build-findings.mjs';

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'report', kind: 'code', run: 'report' }] };
const RESULT = 'Design review of the desk, 40 screens. Fixed two faults. Three items are open.';
const OWNER = [
  { key: 'sample-draft', needsOwner: true, title: 'Remove the sample draft from Drafts', problem: 'Current: Drafts shows a sample draft first. Result: the count is one too high. Expected: Drafts holds only real posts.', detail: 'Deleting a live post is your call, so nothing was changed.' },
  { key: 'posted-count', needsOwner: true, title: 'Count a post as posted once one platform has it', problem: 'Current: Posted shows 0 while one post is live. Result: you cannot see your live post. Expected: Posted shows it.', detail: 'This changes what Posted means, so it needs your rule.' },
  { key: 'preview-contrast', needsOwner: true, title: 'Raise the contrast of the small text in the drawn post', problem: 'Current: the small grey text is under 4.5 to 1. Result: it is hard to read. Expected: you pick the look.', detail: 'This is the look of the posted image, so it is your call.' },
];
// The four parts of a question (src/build-findings.mjs, questionFaults) that each owner finding carries.
const PARTS = { question: 'Should the desk fix this now?', decides: 'You decide, because it changes what your users see.', ifFix: 'One build ticket is filed and you see it fixed.', ifKeep: 'Nothing changes for you.', suggestion: FIX_IT };
for (const f of OWNER) Object.assign(f, PARTS);
const out = (findings = OWNER, result = RESULT, gate = 'fail') => ({ status: 'done', result, gate, findings });

function setup(make) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O-1', source: 'test', title: 'The desk works end to end', body: 'Goal\n\n## Done when\n- The desk runs end to end', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'B-1', source: 'test', title: 'Design review of the desk', parent: 'O-1', job: 'build', intent: 'open', repo: 'desk', line: 1 });
  const tracker = local({ db });
  let n = 0;
  const adapters = { agent: { run: async () => make(++n) }, tracker };
  const code = { report: () => 'reported' };
  const go = id => { db.startRun({ id, ticket: 'B-1', job: 'build' }); return runJob(db, { run: id, runbook: BUILD, ticket: db.ticket('B-1'), adapters, code }); };
  const gates = () => db.children('O-1').filter(t => t.kind === 'gate');
  return { db, adapters, go, gates, calls: () => n };
}

test('a build step output with 3 owner findings asks 3 questions and closes; a second run asks none again', async () => {
  const { db, go, gates } = setup(() => out());
  const res = await go('B-1#1');
  assert.equal(res.state, 'done', res.error);
  assert.equal(gates().length, 3, 'one question ticket for each finding');
  for (const g of gates()) {
    const q = db.openQuestion(g.id);
    assert.ok(q, `${g.id} holds an open question`);
    assert.equal(q.body.class, 'owner');
    assert.deepEqual(q.body.choices.map(c => c.label), [FIX_IT, KEEP]);
    assert.equal(q.body.suggestion, FIX_IT);
    assert.ok(q.body.evidence.length);
    assert.equal(g.line, 1, 'on the build\'s line');
  }
  assert.ok(db.entries('O-1', 'made').length === 3);
  assert.equal(unaskedFindings(db, 'B-1').length, 0);
  const again = await go('B-1#2');
  assert.equal(again.state, 'done', again.error);
  assert.equal(gates().length, 3, 'no second question ticket');
  assert.equal(gates().flatMap(g => db.entries(g.id, 'question')).length, 3, 'no second question');
});

test('the build does not close while its questions cannot be filed', async () => {
  const { db, adapters, go, gates } = setup(() => out());
  const create = adapters.tracker.create;
  adapters.tracker.create = async () => { throw Object.assign(new Error('tracker down'), { kind: 'fatal' }); };
  const res = await go('B-1#1');
  assert.notEqual(res.state, 'done');
  assert.equal(gates().length, 0);
  adapters.tracker.create = create;
  assert.equal(db.ticket('B-1').stage === 'done', false);
});

test('a finding that is not the owner\'s call is stored for the review, and no ticket is filed', async () => {
  const plain = { key: 'slow-list', needsOwner: false, title: 'Load the list in pages', problem: 'Current: the list loads 2,000 rows at once. Result: it takes 4 s. Expected: it loads 50 at a time.' };
  const { db, go, gates } = setup(() => out([OWNER[0], plain]));
  assert.equal((await go('B-1#1')).state, 'done');
  assert.equal(gates().length, 1);
  assert.deepEqual(db.children('O-1').filter(t => t.kind !== 'gate' && t.id !== 'B-1'), []);
  const { findings } = missingOf(db, 'B-1');
  assert.deepEqual(findings.map(f => [f.key, f.title, f.repo]), [['slow-list', 'Load the list in pages', 'desk']]);
  assert.match(findings[0].text, /2,000 rows/);
  assert.deepEqual(unaskedFindings(db, 'B-1'), [], 'it waits for no question');
});

test('a findings list with no Gate FAIL and no owner call files nothing, so a filed ticket never files more of its own', async () => {
  const plain = { key: 'slow-list', needsOwner: false, title: 'Load the list in pages', problem: 'Current: the list loads 2,000 rows at once. Result: it takes 4 s. Expected: it loads 50 at a time.' };
  const { db, go, gates } = setup(() => out([plain], 'Built the list.', 'pass'));
  assert.equal((await go('B-1#1')).state, 'done');
  assert.equal(gates().length, 0);
  assert.equal(db.children('O-1').filter(t => t.id !== 'B-1').length, 0);
});

test('a report whose gate field says fail and has no findings list goes back once, then fails', async () => {
  const { go, calls } = setup(() => ({ status: 'done', result: 'Review done.', gate: 'fail' }));
  const res = await go('B-1#1');
  assert.equal(res.state, 'failed');
  assert.equal(calls(), 2, 'sent back once');
  assert.match(res.error, /gate failed/);
});

test('a gate that failed with findings that do not say whose call each is goes back once for the field', async () => {
  const bare = OWNER.map(({ needsOwner, ...f }) => f);
  const { go, gates, calls } = setup(n => (n === 1 ? out(bare) : out()));
  assert.equal((await go('B-1#1')).state, 'done');
  assert.equal(calls(), 2, 'sent back once');
  assert.equal(gates().length, 3);
});

test('the prose of a report decides nothing: "Gate: FAIL" and "your call" in words ask and file nothing', async () => {
  const words = { key: 'slow-list', title: 'Load the list in pages', problem: 'Current: slow.', detail: 'Deleting it is your call.' };
  const { go, gates, db } = setup(() => ({ status: 'done', result: 'Gate: FAIL. Not built: the list.', findings: [words] }));
  assert.equal((await go('B-1#1')).state, 'done');
  assert.equal(gates().length, 0);
  assert.equal(db.children('O-1').filter(t => t.id !== 'B-1').length, 0);
});

test('the owner\'s Fix it files one build ticket on the line and closes the question; Keep it as it is files none', async () => {
  const { db, adapters, go, gates } = setup(() => out(OWNER.slice(0, 2)));
  await go('B-1#1');
  const [a, b] = gates();
  answer(db, a.id, { round: 1, choice: FIX_IT });
  answer(db, b.id, { round: 1, choice: KEEP });
  await answerBuildFindings(db, adapters);
  await answerBuildFindings(db, adapters);
  const work = db.children('O-1').filter(t => t.kind !== 'gate' && t.id !== 'B-1');
  assert.equal(work.length, 1);
  assert.match(work[0].title, /Remove the sample draft/);
  assert.equal(work[0].line, 1);
  assert.equal(db.ticket(a.id).intent, 'closed');
  assert.equal(db.ticket(b.id).intent, 'closed');
});

test('a child report with Gate FAIL and unasked findings makes the outcome review ask them, once', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O-1', source: 'test', title: 'The desk works end to end', body: 'Goal\n\n## Done when\n- The desk runs end to end', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'B-1', source: 'test', title: 'Design review of the desk', parent: 'O-1', job: 'build', intent: 'open', repo: 'desk', line: 1 });
  // The child finished before this change: its step output holds the findings, and nothing asked them.
  db.startRun({ id: 'B-1#1', ticket: 'B-1', job: 'build' });
  db.setStep('B-1#1', 'build/make', 'done', out());
  db.moveRun('B-1#1', ['running'], 'done');
  const { code } = builtins({ tracker: local({ db }) });
  const kids = code['outcome.children']({ db, ticket: db.ticket('O-1') });
  assert.equal(kids.find(k => k.id === 'B-1').unasked.length, 3, 'the review reads them as unasked');
  const review = { verdict: 'more', result: 'r', lines: [{ line: 1, result: 'not met' }], tickets: [] };
  await code['outcome.apply']({ db, run: 'O-1#1', ticket: db.ticket('O-1'), step: {}, outputs: { review } }).catch(() => null);
  const gates = () => db.children('O-1').filter(t => t.kind === 'gate');
  assert.equal(gates().length, 3);
  assert.ok(gates().every(g => db.openQuestion(g.id)));
  assert.equal(unaskedFindings(db, 'B-1').length, 0);
  assert.equal(code['outcome.children']({ db, ticket: db.ticket('O-1') }).find(k => k.id === 'B-1').unasked, undefined);
  await code['outcome.apply']({ db, run: 'O-1#2', ticket: db.ticket('O-1'), step: {}, outputs: { review } }).catch(() => null);
  assert.equal(gates().length, 3, 'a second review asks nothing again');
});

test('the owner\'s call and the gate are read from their fields only', () => {
  assert.equal(needsOwner({ text: 'x', detail: 'Deleting it is your call.' }), false);
  assert.equal(needsOwner({ text: 'This needs your rule.' }), false);
  assert.equal(needsOwner({ text: 'The list is slow.', needsOwner: true }), true);
  assert.equal(needsOwner({ text: 'your call', needsOwner: false }), false);
  assert.equal(gateFailed({ result: 'Gate: FAIL (3 open items)' }), false);
  assert.equal(gateFailed({ gate: 'fail' }), true);
  assert.equal(gateFailed({ gate: 'Fail' }), true);
  assert.equal(gateFailed({ gate: 'pass', result: 'Gate FAIL' }), false);
});

test('an owner finding with a file path or code in its title or problem goes back once and is not shown to the owner', async () => {
  const dirty = { ...OWNER[0], problem: 'Current: src/drafts/list.mjs counts a sample draft. Result: the count is one too high. Expected: only real posts.' };
  const { go, gates, calls } = setup(() => out([dirty]));
  const res = await go('B-1#1');
  assert.equal(res.state, 'failed');
  assert.equal(calls(), 2, 'sent back once');
  assert.equal(gates().length, 0, 'nothing reached the owner');
  const fixed = setup(n => (n === 1 ? out([dirty]) : out([OWNER[0]])));
  assert.equal((await fixed.go('B-1#1')).state, 'done');
  assert.equal(fixed.calls(), 2);
  assert.equal(fixed.gates().length, 1);
});

test('a question that lacks its impact, its choices\' effects or its recommendation goes back once, naming the part', async () => {
  for (const part of ['ifFix', 'ifKeep', 'suggestion', 'decides', 'question']) {
    const { [part]: _, ...lacking } = OWNER[0];
    const { go, gates, calls } = setup(() => out([lacking]));
    assert.equal((await go('B-1#1')).state, 'failed', part);
    assert.equal(calls(), 2, `${part}: sent back once`);
    assert.equal(gates().length, 0, `${part}: not asked`);
  }
  const noImpact = { ...OWNER[0], problem: 'The drafts list is odd.' };
  const { go, gates, calls } = setup(() => out([noImpact]));
  assert.equal((await go('B-1#1')).state, 'failed');
  assert.equal(calls(), 2);
  assert.equal(gates().length, 0);
});

test('a stored question from a finding shows its four parts in order: title, impact, decision, choices with the recommended first', async () => {
  const f = { ...OWNER[0], suggestion: KEEP, question: 'Should Drafts hide the sample draft?', problem: 'Impact: Drafts counts 1 sample draft, so the count is 1 too high.' };
  const { db, go, gates } = setup(() => out([f]));
  await go('B-1#1');
  const q = db.openQuestion(gates()[0].id).body;
  assert.ok(q.text.split(/\s+/).length <= 12);
  assert.equal(q.text, 'Should Drafts hide the sample draft?');
  const at = s => q.body.indexOf(s);
  assert.ok(at('Impact: Drafts counts 1 sample draft') === 0 && at('You decide:') > at('Impact:'));
  assert.deepEqual(q.choices.map(c => c.label), [KEEP, FIX_IT]);
  assert.equal(q.suggestion, KEEP);
  assert.equal(q.choices[0].description, f.ifKeep);
  assert.equal(q.choices[1].description, f.ifFix);
});
