// One writer puts a typed proof on its line in the engine (src/proof-write.mjs): the planner's goal, the ticket door, a review that
// adds a proof and the draft check all read the same rule, no proof text goes into the outcome's description, and each refusal
// names its fault.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createController } from '../src/controller.mjs';
import { plan, cleanPlan } from '../src/planner.mjs';
import { doneSection, fileOutcome } from '../src/outcome-file.mjs';
import { planErrors } from '../src/filing.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { coverFaults, proofsFaults, writeProofs } from '../src/proof-write.mjs';
import { LINE_WORDS } from '../src/filing-check.mjs';
import { PROOF_ASK, proofFaults, proofChanges } from '../src/proof-typed.mjs';
import { byCode } from '../src/proof-read.mjs';
import { checkPlan } from '../src/filing-door.mjs';
import { draftProblems } from '../scripts/check-filing.mjs';
import { shapeFaults } from '../src/watch.mjs';
import { isOwnProof } from '../src/line-proof.mjs';

const MERGED = { measure: 'the dark mode change is merged', target: 'yes', window: null, trigger: { type: 'event', event: 'pr-merged' }, source: { type: 'pull-request', repo: 'web', number: 12, select: 'field:count' }, readOn: 'anywhere' };
const NAMED = { ...MERGED, measure: 'the pull request is merged' };
const EVIDENCE = [{ type: 'pull-request', repo: 'web', number: 12, select: 'field:merged' }];
const FREE = { measure: 'free disk space on the dev Mac', target: { comparison: '>=', number: 10, unit: 'percent' }, window: { count: 1, unit: 'days', reason: 'a nightly job fills the disk' },
  trigger: { type: 'clock', every: 6, unit: 'hours' }, source: { type: 'command', command: 'df -h /', read: 'free percent', select: 'number' }, readOn: 'dev Mac' };
const machines = ['dev Mac'];

async function serve(db, opts) {
  const srv = createApi(db, opts).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}

test('a proof the planner gives lands on its line as a typed record, and the description holds no proof text', async () => {
  const agent = { complete: async () => JSON.stringify({ reply: 'Here.', title: 'Dark mode ships',
    lines: ['Dark mode is merged', 'The toggle is shown'], proofs: [{ line: 1, proof: NAMED }], reasons: [{ line: 2, reason: 'A test of the toggle shows it.' }] }) };
  const r = await plan(agent, { message: 'Ship dark mode' }, { jobs: ['build'] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.lines, ['Dark mode is merged', 'The toggle is shown']);
  assert.deepEqual(r.body.proofs, [{ line: 1, proof: NAMED }]);
  // Filed as a goal: the proof goes through the API's check and the controller's one writer.
  const db = open();
  const { srv, base } = await serve(db, { rules: { filing: { machines } } });
  try {
    const text = `${r.body.title}\n\n${doneSection(r.body.lines)}`;
    const res = await fetch(`${base}/api/goals`, { method: 'POST', body: JSON.stringify({ text, proofs: r.body.proofs, reasons: r.body.reasons }) });
    assert.equal(res.status, 201);
    const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 1 }], slots: 1, paused: true });
    await c.tick(); await c.settle();
    const { id } = await res.json();
    const [one, two] = db.lines(id);
    assert.deepEqual(one.proof, NAMED);
    // A line filed with a reason and no proof gets the engine's own proof from its words (src/line-proof.mjs).
    assert.ok(isOwnProof(two.proof));
    // A bad proof is refused before anything is written.
    const bad = await fetch(`${base}/api/goals`, { method: 'POST', body: JSON.stringify({ text, proofs: [{ line: 1, proof: { ...NAMED, trigger: undefined } }], reasons: r.body.reasons }) });
    assert.equal(bad.status, 400);
  } finally { srv.close(); }
});

test('the typed proof stays on its line when the outcome text is read again', () => {
  const db = open();
  db.upsertTicket({ id: 'O', source: 'local', job: 'review', intent: 'open', body: '## Done when\n- Dark mode is merged\n- The toggle is shown' });
  assert.equal(writeProofs(db, 'O', [{ line: 1, proof: MERGED }]), 1);
  db.upsertTicket({ id: 'O', source: 'local', body: '## Done when\n- Dark mode is merged\n- The toggle is shown\n- A third line' });
  assert.deepEqual(db.lines('O')[0].proof, MERGED);
});

test('each refusal names its fault: a missing field, an unfilled source, an unknown machine, a window with no reason', () => {
  const { trigger: _t, ...noTrigger } = MERGED;
  const cases = [
    [noTrigger, /trigger: missing/],
    [{ ...MERGED, source: { type: 'pull-request', repo: 'web', select: 'field:count' } }, /source\.number: missing/],
    [{ ...FREE, readOn: 'production Mac' }, /readOn: "production Mac" is not a machine of the engine's settings: dev Mac/],
    [{ ...FREE, window: { count: 1, unit: 'days' } }, /window\.reason: missing: a window always gives its reason/],
    [{ ...FREE, source: { type: 'judged-text', text: 'the report', question: 'How many lines are open in the report?', evidence: [{ type: 'board-query', query: 'reads', select: 'count:' }] }, readOn: 'anywhere' }, /judged-text source takes the target "yes".*command/],
  ];
  const db = open();
  db.upsertTicket({ id: 'O', source: 'local', job: 'review', intent: 'open', body: '## Done when\n- Disk stays free' });
  for (const [proof, want] of cases) {
    assert.match(proofsFaults([{ line: 1, proof }], 1, { machines }).join(), want);
    // The writer writes nothing and throws the same fault.
    assert.throws(() => writeProofs(db, 'O', [{ line: 1, proof }], { machines }), want);
    assert.ok(isOwnProof(db.lines('O')[0].proof), 'a refused proof left the line\'s own proof in place');
    // The ticket door refuses it before any write.
    const c = checkPlan(db, { outcome: { title: 'Disk', goal: 'g', lines: ['Disk stays free'], proofs: [{ line: 1, proof }] }, tickets: [{ title: 'Free it', body: 'b', line: 1, repo: 'r' }] }, { machines });
    assert.ok(c.faults.some(f => f.rule === 'proof' && want.test(f.text)), JSON.stringify(c.faults));
    // The draft check names it with the same words.
    const draft = `Disk.\n\n## Done when\n\n- Disk stays free\n      The disk keeps free space.\n\n\`\`\`proofs\n${JSON.stringify([{ line: 1, proof }])}\n\`\`\`\n`;
    assert.match(draftProblems(draft, { labels: null, repos: [], key: 'repo', streams: [], machines }).join(), want);
    // A review's filing plan is refused with it.
    assert.match(planErrors({ title: 't', lines: ['Disk stays free'], proofs: [{ line: 1, proof }], children: [{ key: 'a', title: 'A', body: 'b', done: ['d'] }] }, { machines }).join(), want);
    // The review's addProof is sent back with it.
    assert.match(shapeFaults({ lines: [{ line: 1, result: 'wait', next: 60, addProof: proof }] }, 1, [], { machines }).join(), want);
  }
  assert.deepEqual(proofsFaults([{ line: 1, proof: noTrigger }], 1), ['proofs[0]: line 1 proof is refused: trigger: missing']);
  assert.deepEqual(proofsFaults([{ line: 1, proof: FREE }], 1, { machines }), []);
  assert.match(proofsFaults([{ line: 3, proof: MERGED }], 1).join(), /line 3 is not a Done-when line/);
});

test('an unchanged old judged-text proof with a number target saves again, a changed or new one is refused', () => {
  const old = { ...FREE, source: { type: 'judged-text', text: 'the report', question: 'How many lines are open in the report?' }, readOn: 'anywhere' }; // stored before the rule: no evidence named
  const db = open();
  db.upsertTicket({ id: 'O', source: 'local', job: 'review', intent: 'open', body: '## Done when\n- Lines stay few' });
  db.setTypedProof('O', 1, old, 'owner'); // written before the rule
  assert.equal(writeProofs(db, 'O', [{ line: 1, proof: { ...old } }]), 1);
  assert.deepEqual(proofsFaults([{ line: 1, proof: old }], db.lines('O')), []);
  const next = { ...old, target: { comparison: '<=', number: 5, unit: 'count' } };
  assert.throws(() => writeProofs(db, 'O', [{ line: 1, proof: next }], { by: 'owner' }), /judged-text source takes the target "yes"/);
  assert.match(proofsFaults([{ line: 1, proof: { ...old, target: 'yes' } }], db.lines('O')).join(), /source\.evidence: missing/, 'a changed old proof must name its evidence');
  assert.deepEqual(proofsFaults([{ line: 1, proof: { ...old, target: 'yes', source: { ...old.source, evidence: [{ type: 'board-query', query: 'reads', select: 'count:' }] } } }], db.lines('O')), []);
});

test('the ticket door takes a typed proof on the line', () => {
  const db = open();
  const doorPlan = proof => ({ outcome: { title: 'Disk', goal: 'g', lines: ['Disk stays free'], proofs: [{ line: 1, proof }] }, tickets: [{ title: 'Free it', body: 'b', line: 1, repo: 'r' }] });
  assert.ok(!checkPlan(db, doorPlan({ ...FREE, measure: 'of the disk is free' }), { machines }).faults.some(f => f.rule === 'proof'));
});

test('the one prompt text asks for a typed proof, with one check-in by default and no long window in its example', () => {
  const asks = ['Does it need a proof?', 'What live thing can code count?', 'Only when nothing can be counted'].map(q => PROOF_ASK.indexOf(q));
  assert.ok(asks[0] > 0 && asks[0] < asks[1] && asks[1] < asks[2], 'need first, then a live count, then a yes or no question');
  assert.match(PROOF_ASK, /A time window comes last/);
  assert.match(PROOF_ASK, /One check-in meets it by default/);
  assert.match(PROOF_ASK, /the number each check reads is the very thing "measure" names/);
  assert.match(PROOF_ASK, /title is the proof in words: the claim plus its target/);
  assert.match(PROOF_ASK, /every ticket of the line moves its count/);
  assert.match(PROOF_ASK, /lead to one finish and stand in the order they happen/);
  assert.match(PROOF_ASK, /smallest count that would show the fault/);
  assert.match(PROOF_ASK, /A real fault [^.]*sets the count back to 0[^]*A weaker result [^.]*resets nothing/);
  assert.match(PROOF_ASK, /A person new to the work understands it/);
  assert.ok(PROOF_ASK.includes(`at most ${LINE_WORDS} words`), 'the prompt names the limit the check reads');
  assert.match(PROOF_ASK, /never waits for a merge, a ticket or a release/);
  const example = JSON.parse(/For example (\{.*\})\. A proof/.exec(PROOF_ASK)[1]);
  assert.equal(example.window, null);
  assert.deepEqual(proofFaults(example, { select: true }), []);
  assert.ok(example.measure && example.trigger.type === 'clock' && example.target !== 'yes');
  assert.doesNotMatch(PROOF_ASK, /3 days|every 6 hours/);
});

test('a target no reading can miss is refused at the doors, and a stored one is still read', () => {
  for (const t of [{ comparison: '>=', number: 0, unit: 'bytes' }, { comparison: '>', number: -1, unit: 'days' }]) {
    assert.match(proofFaults({ ...FREE, target: t }, { select: true }).map(f => f.reason).join(), /always true/);
    assert.deepEqual(proofFaults({ ...FREE, target: t }), []);
  }
  assert.deepEqual(proofFaults({ ...FREE, target: { comparison: '=', number: 0, unit: 'count' } }, { select: true }), []);
});

test('a new outcome with a proof that has no measure is refused, naming its line', () => {
  const measure = 'of the disk is free', { measure: _, ...bare } = FREE, lines = [{ line: 1, text: 'Disk stays free' }];
  assert.match(coverFaults([{ line: 1, proof: bare }], undefined, lines).join(), /line 1 proof is refused: measure: missing/);
  assert.deepEqual(coverFaults([{ line: 1, proof: { ...bare, measure } }], undefined, lines), []);
});

test('the one prompt text asks for a live limit as a command proof read every 10 minutes or faster, which code reads', () => {
  const rule = /A proof that watches a live limit \(free disk, memory, CPU[^]*?costs nothing\./.exec(PROOF_ASK)?.[0];
  assert.ok(rule, 'the planner and the review get the live-limit rule');
  assert.match(rule, /command source whose command prints only that number/);
  const clock = JSON.parse(/(\{"type":"clock"[^}]*\})/.exec(rule)[1]);
  assert.ok(clock.unit === 'minutes' && clock.every <= 10, 'its clock is every 10 minutes or faster');
  const proof = { target: { comparison: '>=', number: 10, unit: 'percent' }, window: { count: 1, unit: 'days', reason: 'free disk must keep holding' }, trigger: clock,
    source: { type: 'command', command: 'free-disk-percent', read: 'the number', select: 'number' }, readOn: 'engine Mac' };
  assert.deepEqual(proofFaults(proof, { machines: ['engine Mac', ...machines] }), [], 'such a proof is valid');
  assert.ok(byCode(proof), 'and the proof check reads it by code, with no model');
});

test('an outcome a review files gets its typed proofs on its lines through the one writer', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'C-1', source: 'test', title: 'Keep it safe', body: 'Goal.\n\n## Done when\n- Every hole is closed\n', job: 'review', intent: 'open' });
  const r = await fileOutcome(db, { tracker: local({ db }) }, { filing: { machines } }, { key: 'k1', parent: 'C-1', title: 'Free the disk', why: 'The disk keeps free space.',
    lines: ['Disk stays free', 'The job is merged'], proofs: [{ line: 1, proof: FREE }, { line: 2, proof: MERGED }], children: [{ key: 'a', title: 'Free it', body: 'b', done: ['d'], line: 1 }], line: 1 });
  assert.deepEqual(db.lines(r.head).map(l => l.proof), [FREE, MERGED]);
});

test('a proof may say in words what it counts: at most 120 characters, and no edit of its bar', () => {
  const p = { target: { comparison: '=', number: 0, unit: 'count' }, window: null, trigger: { type: 'clock', every: 6, unit: 'hours' },
    source: { type: 'board-query', query: 'sent', select: 'field:count' }, readOn: 'anywhere' };
  assert.deepEqual(proofFaults({ ...p, measure: 'messages sent without your approval' }), []);
  for (const measure of ['', 'x'.repeat(121), 3]) assert.deepEqual(proofFaults({ ...p, measure }).map(f => f.field), ['measure']);
  assert.deepEqual(proofChanges(p, { ...p, measure: 'messages' }), []);
});

test('a save with no measure keeps the line\'s words while the target and source stay, and drops them when one changes', () => {
  const db = open();
  const { measure: _m, ...BARE } = MERGED;
  db.upsertTicket({ id: 'O', source: 'local', job: 'review', intent: 'open', body: '## Done when\n- Dark mode is merged' });
  writeProofs(db, 'O', [{ line: 1, proof: { ...MERGED, measure: 'dark mode is in the app' } }]);
  writeProofs(db, 'O', [{ line: 1, proof: { ...BARE, trigger: { type: 'clock', every: 6, unit: 'hours' } } }]);
  assert.equal(db.lines('O')[0].proof.measure, 'dark mode is in the app');
  writeProofs(db, 'O', [{ line: 1, proof: { ...BARE, source: { ...MERGED.source, number: 13 } } }]);
  assert.equal(db.lines('O')[0].proof.measure, undefined);
});

test('a judged question that only repeats the line title is refused, one that asks more is taken', () => {
  const judged = question => ({ ...MERGED, source: { type: 'judged-text', text: 'the count page', question, evidence: EVIDENCE } });
  const lines = [{ line: 1, text: 'Three lines are met from the count endpoint' }];
  for (const q of ['Is this line true now: Three lines are met from the count endpoint?', 'Three lines are met from the count endpoint'])
    assert.match(proofsFaults([{ line: 1, proof: judged(q) }], lines)[0], /only repeats the line title/);
  assert.deepEqual(proofsFaults([{ line: 1, proof: judged('Does each met line cite its own count, not the shared endpoint total?') }], lines), []);
});

test('the planner drops a new judged-text proof with a number target and says why', () => {
  const proof = { ...FREE, source: { type: 'judged-text', text: 'the report', question: 'How many lines are open in the report?', evidence: [{ type: 'board-query', query: 'reads', select: 'count:' }] }, readOn: 'anywhere' };
  const out = cleanPlan({ reply: 'ok', lines: ['Lines stay few'], proofs: [{ line: 1, proof }], plan: [] });
  assert.equal(out.proofs, undefined);
  assert.match(out.refused.join(), /judged-text source takes the target "yes"/);
});

test('a review plan stores a reason on a line, names a line with neither, and refuses a bad reason', async () => {
  const { fileTree } = await import('../src/outcome-file.mjs');
  const mk = (reasons) => ({ title: 'Disk work', lines: ['Page renders\nThe page shows.', 'Disk stays free\nThe disk holds.'], proofs: [], ...(reasons ? { reasons } : {}), children: [{ key: 'a', title: 'A', body: 'b', done: ['d'], repo: 'r' }] });
  const db = open(':memory:');
  db.upsertTicket({ id: 'C-1', source: 's', title: 'Conductor', body: 'Goal.\n\n## Done when\n- It holds\n', job: 'review', intent: 'open' });
  const ad = { tracker: local({ db }) };
  const ok = mk([{ line: 1, reason: 'A test of the page shows it.' }]);
  assert.deepEqual(planErrors(ok), []);
  const r = await fileTree(db, ad, {}, { key: 'k1', parent: 'C-1', source: 'C-1', plan: ok });
  const { reasonsOf } = await import('../src/proof-write.mjs');
  assert.deepEqual([...reasonsOf(db, r.head).values()], ['A test of the page shows it.']);
  // A line filed with neither gets the engine's own proof from its words (src/line-proof.mjs), so no line is bare.
  assert.ok(isOwnProof(db.lines(r.head)[1].proof));
  assert.equal(db.entries(r.head, 'note').some(e => e.key === `bare:${r.head}`), false);
  const both = await fileTree(db, ad, {}, { key: 'k2', parent: 'C-1', source: 'C-1', plan: { ...mk([{ line: 1, reason: 'x' }, { line: 2, reason: 'y' }]), title: 'Other work' } });
  assert.equal(db.entries(both.head, 'note').some(e => e.key.startsWith('bare:')), false);
  assert.match(planErrors(mk([{ line: 9, reason: 'x' }])).join(), /not a Done-when line/);
  assert.match(planErrors(mk([{ line: 1, reason: ' ' }])).join(), /empty reason/);
  assert.match(planErrors(mk([{ line: 1, reason: 'x'.repeat(201) }])).join(), /longer than 200/);
});
