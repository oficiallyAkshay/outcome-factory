// His pick of pictured fixes to merge is his yes: the merge is not asked a second time (owner, 2026-12-09).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { runJob } from '../src/runner.mjs';
import { answer, giveInstructions, settleMergeAsks, takeNote } from '../src/questions.mjs';
import { local } from '../adapters/tracker/local.mjs';

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }, { id: 'arm', kind: 'code', run: 'github.pr.arm' }] };
const PIC = 'data:image/png;base64,AA';
const PICK = {
  text: 'Which of the 2 site fixes do you want merged to main?', multi: true, class: 'brand',
  choices: [{ label: '1. Still picture', description: 'A picture shows while it loads.', image: PIC }, { label: '2. Dark choice', description: 'The choice is seen.', image: PIC }],
  suggestion: '1. Still picture', evidence: ['the pairs'],
};
const BOTH = '1. Still picture, 2. Dark choice';

// A run whose ticket is for his look. `asks` are the questions its agent raises, one each time it runs, before it is done.
const world = ({ asks = [PICK] } = {}) => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T', source: 's', title: 'Change the page', job: 'build', intent: 'open', roles: ['owner-review'] });
  const queue = [...asks];
  const armed = [];
  const adapters = { tracker: local({ db }), github: { armMerge: async n => { armed.push(n); return 'armed'; } },
    agent: { run: async () => {
      const q = queue.shift();
      if (q) throw Object.assign(new Error('blocked'), { blocked: true, question: structuredClone(q) });
      return { status: 'done', result: 'x' };
    } } };
  const { code, waits } = builtins(adapters);
  db.startRun({ id: 'r', ticket: 'T', job: 'build' });
  db.setPr('r', 7);
  const go = () => runJob(db, { run: 'r', runbook: BUILD, ticket: db.ticket('T'), code, waits, adapters });
  const say = (text, choice = null) => answer(db, 'T', { round: db.openQuestion('T').round, choice, text });
  const mergeAsked = () => !!db.openQuestion('T')?.body.approval;
  const notes = () => db.entries('T', 'note').map(e => e.body.text ?? '').join('\n');
  return { db, go, say, armed, mergeAsked, notes, adapters, code };
};

test('a pick of pictured fixes to merge is his yes: the merge is not asked again', async () => {
  const w = world();
  await w.go();
  w.say(BOTH);
  const out = await w.go();
  assert.equal(out.state, 'done');
  assert.deepEqual(w.armed, [7]);
  assert.equal(w.mergeAsked(), false);
  assert.match(w.notes(), /your pick on question 1 \(1\. Still picture, 2\. Dark choice\) is your yes/);
});

test('a pick of one fix is a yes too', async () => {
  const w = world();
  await w.go();
  w.say('2. Dark choice');
  await w.go();
  assert.deepEqual(w.armed, [7]);
});

const ASKS = {
  'no pick was asked': { asks: [], text: null, bare: true },
  'the answer picked nothing': { text: 'None, all are broken. Skip' },
  'words beside the picks ask for a change': { text: `${BOTH}\nThe phone pictures are broken. Fix them.` },
  'the question was about a push for review, not a merge': { q: { ...PICK, text: 'Which of the 2 fixes go on the review branch, with no merge?' }, text: BOTH },
  'a statement about merging is not the question': { q: { ...PICK, text: 'Nothing is merged yet. Which fixes do you want shown?' }, text: BOTH },
  'the picked choices had no picture': { q: { ...PICK, choices: PICK.choices.map(({ image, ...c }) => c) }, text: BOTH, bare: true },
};

for (const [name, { asks, q = PICK, text, bare }] of Object.entries(ASKS)) {
  test(`the merge is still asked when ${name}`, async () => {
    const w = world({ asks: asks ?? [q] });
    await w.go();
    if (text) { w.say(text); await w.go(); }
    // With no picture anywhere, the agent goes back once for one (owner, 2026-12-18); then the merge is asked.
    if (bare) { assert.equal(w.mergeAsked(), false); assert.ok(w.db.entrySeq('look-pictures:T:7')); await w.go(); }
    assert.equal(w.mergeAsked(), true);
    assert.deepEqual(w.armed, []);
  });
}

test('"none, skip" to more fixes leaves his earlier pick standing (owner, 2026-12-10)', async () => {
  const w = world({ asks: [PICK, { text: 'Which of the redone fixes do I add?', choices: [{ label: 'One header bar', description: 'The first person moves higher.', image: PIC }, { label: 'Full width cards', description: 'Each card uses the width.', image: PIC }], suggestion: 'One header bar', evidence: ['e'], multi: true }] });
  await w.go();
  w.say(`${BOTH}\nThe phone pictures are broken. Fix them.`);
  await w.go();
  assert.equal(w.db.openQuestion('T').round, 2, 'the redone fixes are shown');
  w.say('None. all are broken. Skip');
  await w.go();
  assert.equal(w.mergeAsked(), false);
  assert.deepEqual(w.armed, [7]);
});

test('the merge is still asked when he wrote a note after the pick', async () => {
  const w = world();
  await w.go();
  w.say(BOTH);
  await takeNote(w.db, 'T', { id: 'c1', text: 'Make the header blue first.' }, { interpret: async n => ({ kind: 'instruction', text: n.text }) });
  await w.go();
  assert.equal(w.mergeAsked(), true);
});

// A ticket that waits on the second question, as the engine of before left it.
const waiting = async ({ q = PICK, text = BOTH } = {}) => {
  const w = world({ asks: [] });
  w.db.addEntry({ ticket: 'T', kind: 'note', key: 'start', body: { text: 'start' } });
  await w.go(); // no picture: the agent goes back once for one
  await w.go(); // the old engine's merge question
  const merge = w.db.openQuestion('T');
  assert.equal(merge.body.approval, 'merge:T:7');
  const db = w.db;
  // The pick came first: write it as round 1 and the merge question as round 2.
  db.raw.exec('DROP TRIGGER entries_decision_kept');
  db.raw.prepare("UPDATE entries SET round=2, key='q:T:2' WHERE ticket='T' AND kind='question'").run();
  db.addEntry({ ticket: 'T', kind: 'question', round: 1, key: 'q:T:1', body: q });
  db.addEntry({ ticket: 'T', kind: 'answer', round: 1, key: 'a:T:1', body: { choice: null, text } });
  giveInstructions(db, 'T', 'r', 'make', ['answer:T:1']);
  db.raw.prepare("UPDATE steps SET output=json_set(output,'$.asked',2) WHERE run='r' AND state='waiting'").run();
  db.moveRun('r', ['running'], 'waiting');
  db.refreshStage('T');
  assert.equal(db.openQuestion('T').round, 2);
  return w;
};

test('a merge question already open for a pick closes with a note and the run merges, with no answer written for him', async () => {
  const w = await waiting();
  assert.equal(settleMergeAsks(w.db), 1);
  assert.equal(w.db.openQuestion('T'), null);
  assert.deepEqual(w.db.openQuestionIds(), []);
  assert.equal(w.db.entries('T', 'answer').length, 1);
  assert.match(w.notes(), /Question 2 is closed .* your pick on question 1/);
  w.db.moveRun('r', ['waiting'], 'running');
  const out = await w.go();
  assert.equal(out.state, 'done');
  assert.deepEqual(w.armed, [7]);
  assert.equal(settleMergeAsks(w.db), 0);
});

test('a merge question stays open when the pick before it carried a change he asked for', async () => {
  const w = await waiting({ text: `${BOTH}\nFix the phone view.` });
  assert.equal(settleMergeAsks(w.db), 0);
  assert.equal(w.db.openQuestion('T').round, 2);
});

test('an engine closes such a question when it starts', async () => {
  const { buildEngine } = await import('../src/engine.mjs');
  const w = await waiting();
  await buildEngine({ adapters: { tracker: { kind: 'local' }, accounts: [] }, runbooks: {}, port: 0 }, { db: w.db });
  assert.equal(w.db.openQuestion('T'), null);
});
