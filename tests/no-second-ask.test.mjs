// Every kind of question the engine raises is asked once: after the owner said yes to a change, the code that raised the question
// raises no second one for it. Each earlier fix of a repeated ask reached one kind (a pick between pictured looks, 2026-12-12; a review's
// pick, 2026-12-10), so the next kind repeated it. The list of kinds is read from the code that stores a question (ask in
// src/questions.mjs, tests/fixtures/question-kinds.mjs): a new kind with no case below fails the first test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { runJob } from '../src/runner.mjs';
import { createController } from '../src/controller.mjs';
import { ask, answer, cleared, APPROVE } from '../src/questions.mjs';
import { approvalKey } from '../src/screen.mjs';
import { missedLooks, WATCH_MORE, WATCH_KEEP } from '../src/watch.mjs';
import { producerPassStep } from '../src/proof-audit.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { kinds } from './fixtures/question-kinds.mjs';
import { filed } from './fixtures/filed.mjs';


const pic = 'data:image/png;base64,AA';
const questions = (db, ids) => ids.flatMap(id => db.entries(id, 'question')).length;
const drive = async (c, n = 4) => { for (let i = 0; i < n; i++) { await c.tick(); await c.settle(); } };
const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md', retries: 1 },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };
const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/build.md' }] };
const LANES = [{ id: 'l', catchAll: true, slots: 2 }];
const MIN = 60_000, DAY = 86_400_000, T0 = Date.UTC(2026, 11, 10, 12);
const filer = () => { let n = 0; const made = []; return { made, name: 'fake', create: async ({ title, parent }) => { const t = { id: `N-${++n}`, title, parent, job: 'build', outcome: parent }; made.push(t); return t; } }; };

// The merge question of a change for his look. Each yes he can give makes the merge step arm with no question.
async function mergeArms(yes) {
  const db = open(':memory:');
  const roles = ['owner-review'];
  db.upsertTicket({ id: 'R', source: 's', title: 'Review', intent: 'open', roles });
  for (const id of ['P', 'M']) db.upsertTicket({ id, source: 's', title: id, parent: 'R', intent: 'open', roles });
  yes(db);
  let armed = 0;
  const { code } = builtins({ tracker: local({ db }), github: { armMerge: async () => { armed++; return 'armed'; } } });
  db.startRun({ id: 'r', ticket: 'M', job: 'build' });
  db.setPr('r', 7);
  const before = questions(db, ['P', 'M']);
  let asked = null;
  try { await code['github.pr.arm']({ db, run: 'r', ticket: db.ticket('M'), outputs: {} }); } catch (e) { asked = e.question?.text ?? String(e.message); }
  return { asked, armed, raised: questions(db, ['P', 'M']) - before };
}

const CASES = {
  // The merge question: his "Merge it", his pick between pictured looks (pull request 263), and his pick of pictured fixes.
  approval: async () => {
    const merged = await mergeArms(db => {
      ask(db, 'M', { text: 'This change is for your look. Merge it?', choices: ['Merge it', 'Do not merge'], suggestion: 'Do not merge', evidence: ['e'], approval: 'merge:M:7' });
      answer(db, 'M', { round: 1, choice: 'Merge it' });
    });
    const look = await mergeArms(db => {
      ask(db, 'P', { text: 'Which look should frames use?', choices: ['A', 'B', 'C'].map(label => ({ label, image: pic, description: `Frames drawn as look ${label}.` })), suggestion: 'A', evidence: ['e'] });
      answer(db, 'P', { round: 1, choice: 'B' });
    });
    const fixes = await mergeArms(db => {
      ask(db, 'P', { text: 'Which of these fixes do I merge?', multi: true, quoted: true, choices: ['One', 'Two', 'Three'].map(label => ({ label, image: pic })), suggestion: 'One', evidence: ['e'] });
      answer(db, 'P', { round: 1, text: 'One, Two' });
    });
    return { merged, look, fixes };
  },
  // A stop of the outbound screen: his Approve of the same lines lets them out.
  screen: async () => {
    const db = open(':memory:');
    db.upsertTicket({ id: 'S', source: 's', title: 'S', intent: 'open' });
    const stops = [{ rule: 'deletions', lines: [{ path: 'a.txt', sign: '-', text: 'old' }] }];
    ask(db, 'S', { text: 'Let this change go out?', choices: [APPROVE, 'Refuse'], suggestion: APPROVE, evidence: ['e'], screen: approvalKey(stops) });
    answer(db, 'S', { round: 1, choice: APPROVE });
    let asked = null;
    try { cleared(db, 'S', stops); } catch (e) { asked = e.question?.text ?? String(e.message); }
    return { asked, raised: questions(db, ['S']) - 1 };
  },
  // A review's pick of findings: a later ticket of the same review that lists them again asks no new pick.
  picks: async () => {
    const db = open(':memory:');
    for (const [id, parent] of [['REVIEW', null], ['FIRST', 'REVIEW'], ['LATER', 'REVIEW']]) db.upsertTicket({ id, source: 's', title: id, job: 'build', intent: 'open', parent, roles: ['owner-review'] });
    ask(db, 'FIRST', { text: 'Which of the 3 site fixes do you want merged?', multi: true, class: 'brand', suggestion: 'One', evidence: ['e'], choices: ['One', 'Two', 'Three'].map(label => ({ label, description: `${label} is better.` })) });
    answer(db, 'FIRST', { round: 1, text: 'One, Two' });
    const findings = [{ key: 'one', title: 'One', problem: 'It wraps.', visible: false }, { key: 'two', title: 'Two', problem: 'It hides.', visible: false }];
    const adapters = { tracker: { ...local({ db }), roles: async id => db.ticket(id).roles }, agent: { run: async () => ({ status: 'done', result: 'x', findings }) } };
    const { code, waits } = builtins(adapters);
    db.startRun({ id: 'r', ticket: 'LATER', job: 'build' });
    const out = await runJob(db, { run: 'r', runbook: BUILD, ticket: db.ticket('LATER'), code, waits, adapters });
    return { state: out.state, raised: questions(db, ['LATER']) };
  },
  // The review round cap: his "Go on" starts the count again, so the next round files its work with no second cap question.
  cap: async () => {
    const db = open(':memory:');
    const tracker = filer();
    const agent = { run: async ({ step }) => (step.id === 'make' ? { status: 'done', result: 'built' } : { status: 'done', result: 'more', verdict: 'more', tickets: [{ title: 'Again' }] }) };
    const { code, waits } = builtins({ agent, tracker });
    const review = { ...REVIEW, steps: REVIEW.steps.map(s => (s.id === 'apply' ? { ...s, with: { rounds: 1 } } : s)) };
    const c = createController(db, { lanes: LANES, slots: 2, runbooks: { review, build: BUILD }, code, waits, adapters: { agent, tracker } });
    db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open' });
    for (let i = 0; i < 20 && db.ticket('G').stage !== 'waiting'; i++) await drive(c, 1);
    assert.equal(questions(db, ['G']), 1, 'the cap question is asked');
    answer(db, 'G', { round: 1, choice: 'Go on' });
    const filed = tracker.made.length;
    for (let i = 0; i < 20 && tracker.made.length === filed && questions(db, ['G']) === 1; i++) await drive(c, 1);
    return { filed: tracker.made.length - filed, raised: questions(db, ['G']) - 1 };
  },
  // A watched line at its date: his "Watch 30 more days" moves the date, so the next look asks nothing.
  watch: async () => {
    const clock = { now: T0 };
    const db = open(':memory:', { now: () => clock.now });
    const look = { status: 'done', result: 'r', verdict: 'wait', lines: [{ line: 1, result: 'wait', next: 1440, value: 'not yet', method: 'm' }] };
    const agent = { run: async () => look };
    const { code, waits } = builtins({ agent, tracker: filer() });
    const c = createController(db, { lanes: LANES, slots: 2, runbooks: { review: REVIEW, build: BUILD }, code, waits, adapters: { agent, tracker: filer() } });
    db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: 'Goal\n\n## Done when\n- A within 2 days' });
    filed(db, 'G');
    await drive(c);
    clock.now = T0 + 2 * DAY;
    await drive(c);
    assert.equal(questions(db, ['G']), 1, 'the look at the date asks');
    const looks = db.runsOf('G').length;
    answer(db, 'G', { round: 1, choice: WATCH_MORE });
    clock.now += MIN;
    await drive(c, 1);
    return { looked: db.runsOf('G').length - looks, raised: questions(db, ['G']) - 1 };
  },
  // A watcher's missed look: his "Keep watching" is the answer for that gap, and the next check in the same gap asks nothing.
  missed: async () => {
    const clock = { now: T0 };
    const db = open(':memory:', { now: () => clock.now });
    const agent = { run: async () => ({ status: 'done', result: 'watching', verdict: 'wait', lines: [{ line: 1, result: 'wait', next: 60, value: '1 of 4', method: 'm' }] }) };
    const tracker = { name: 'fake', create: async () => { throw new Error('no filing'); } };
    const { code, waits } = builtins({ agent, tracker });
    const c = createController(db, { lanes: LANES, slots: 2, runbooks: { review: REVIEW }, code, waits, adapters: { agent, tracker } });
    db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: 'Goal\n\n## Done when\n- Outcome G-7 meets all its lines' });
    filed(db, 'G');
    await drive(c);
    clock.now = T0 + 121 * MIN;
    assert.equal(await missedLooks(db), 1, 'the missed look asks');
    answer(db, 'G', { round: 1, choice: WATCH_KEEP });
    clock.now = T0 + 130 * MIN;
    return { raised: await missedLooks(db) };
  },
  // A proof line nothing produces: his answer settles the outcome, and the next producer pass asks nothing.
  producers: async () => {
    const db = open(':memory:', { now: () => T0 });
    db.upsertTicket({ id: 'P', source: 'local', job: 'review', intent: 'open', title: 'Outcome P', body: '## Done when\n- Real run reports\n      Proof: Happen >= 1 report; the report on this outcome; Clock every 5 minutes' });
    assert.equal((await producerPassStep(db, {})).length, 1, 'the producer question asks');
    answer(db, 'P', { round: 1, text: 'OSS-1 posts it' });
    return { raised: (await producerPassStep(db, {})).length };
  },
  // A tracker status nothing maps: his answer for the status holds for the next ticket seen in it.
  status: async () => {
    const db = open(':memory:');
    const c = createController(db, { adapters: {}, mapStatus: () => {} });
    const seen = id => db.addEvent({ key: `e:${id}`, source: 'linear', type: 'ticket.upsert', ticket: id, payload: { id, title: id, intent: 'held', unmapped: 'Parked' } });
    seen('T-1');
    await c.tick();
    assert.equal(questions(db, ['T-1']), 1, 'the status asks');
    answer(db, 'T-1', { round: 1, choice: 'held' });
    seen('T-2');
    await c.tick();
    return { raised: questions(db, ['T-1', 'T-2']) - 1 };
  },
  // An agent's own question: asked again after his answer, it is not shown, and the agent gets back what he said.
  plain: async () => {
    const db = open(':memory:');
    db.upsertTicket({ id: 'A', source: 's', title: 'A', job: 'build', intent: 'open' });
    const q = { text: 'Which name should the page use?', class: 'brand', suggestion: 'Old name', evidence: ['e'],
      choices: [{ label: 'Old name', description: 'Nothing changes for users.' }, { label: 'New name', description: 'Users see the new name.' }] };
    let calls = 0;
    const adapters = { tracker: local({ db }), agent: { run: async () => {
      if (++calls <= 2) throw Object.assign(new Error('blocked'), { blocked: true, question: structuredClone(q) });
      return { status: 'done', result: 'x' };
    } } };
    const { code, waits } = builtins(adapters);
    db.startRun({ id: 'r', ticket: 'A', job: 'build' });
    const go = () => runJob(db, { run: 'r', runbook: BUILD, ticket: db.ticket('A'), code, waits, adapters });
    assert.equal((await go()).state, 'waiting', 'the first ask is shown');
    answer(db, 'A', { round: 1, choice: 'New name' });
    const out = await go();
    return { state: out.state, raised: questions(db, ['A']) - 1 };
  },
};

test('every kind of question the engine stores has a case here', () => {
  const found = kinds();
  assert.ok(found.length >= 8, `the kinds read from ask(): ${found.join(', ')}`);
  assert.deepEqual(found.filter(k => !CASES[k]), [], 'a kind of question with no case: add one that proves an approval is not asked again');
  assert.deepEqual(Object.keys(CASES).filter(k => !found.includes(k)), [], 'a case for a kind ask() no longer stores');
});

test('a merge he already approved is not asked again, whichever way he said yes', async () => {
  const { merged, look, fixes } = await CASES.approval();
  for (const [how, r] of Object.entries({ merged, look, fixes })) {
    assert.equal(r.asked, null, `${how}: asked again: ${r.asked}`);
    assert.equal(r.raised, 0, how);
    assert.equal(r.armed, 1, `${how}: the merge arms`);
  }
});

for (const kind of ['screen', 'picks', 'cap', 'watch', 'missed', 'producers', 'status', 'plain']) {
  test(`a ${kind} question he already answered is not asked again`, async () => {
    const r = await CASES[kind]();
    assert.equal(r.asked ?? null, null, `asked again: ${r.asked}`);
    assert.equal(r.raised, 0, 'no second question');
    if ('state' in r) assert.equal(r.state, 'done', 'the work goes on');
    if ('filed' in r) assert.equal(r.filed, 1, 'the next round files its work');
    if ('looked' in r) assert.ok(r.looked >= 1, 'the next look runs');
  });
}
