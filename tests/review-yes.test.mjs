import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { ask, answer, reviewYes, settleUnneeded, pickedBefore } from '../src/questions.mjs';
import { builtins } from '../src/steps.mjs';
import { runJob } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';

const pic = 'data:image/png;base64,AA';
const world = () => {
  const db = open(':memory:');
  const roles = ['owner-review'];
  db.upsertTicket({ id: 'R', source: 's', title: 'Review', intent: 'open', roles });
  for (const id of ['P', 'M']) db.upsertTicket({ id, source: 's', title: id, parent: 'R', intent: 'open', roles });
  return db;
};
const pick = (db, ticket, text, image = pic) => {
  ask(db, ticket, { need: { kind: 'ticket' }, text: 'Which of these fixes do I merge?', multi: true, picks: null, quoted: true, choices: ['One', 'Two', 'Three'].map(label => ({ label, ...(image ? { image } : {}) })), suggestion: 'One', evidence: ['e'] });
  answer(db, ticket, { round: db.openQuestion(ticket).round, text });
};

test('a pick of pictured fixes is the yes for a later merge ticket of the same review', () => {
  const db = world();
  assert.equal(reviewYes(db, 'M'), null);
  pick(db, 'P', 'One, Two');
  assert.deepEqual(reviewYes(db, 'M'), { ticket: 'P', round: 1, picked: ['One', 'Two'] });
});

test('a pick is a yes with or without pictures; words that ask for other work are no yes', () => {
  const bare = world();
  pick(bare, 'P', 'One', null);
  assert.deepEqual(reviewYes(bare, 'M')?.picked, ['One']);
  const db = world();
  pick(db, 'P', 'One. The phone pictures are broken, fix them');
  assert.equal(reviewYes(db, 'M'), null);
});

test('"skip" to more fixes leaves the earlier pick standing, and a no to a merge ends it', () => {
  const db = world();
  pick(db, 'P', 'One. The others are broken, fix them');
  pick(db, 'P', 'None of them. Skip');
  assert.deepEqual(reviewYes(db, 'M')?.picked, ['One']);
  ask(db, 'M', { need: { kind: 'ticket' }, text: 'Merge it?', choices: ['Merge it', 'Do not merge'], suggestion: 'Do not merge', evidence: ['e'], approval: 'merge:M:1' });
  answer(db, 'M', { round: db.openQuestion('M').round, choice: 'Do not merge' });
  assert.equal(reviewYes(db, 'M'), null);
});

test('an open merge question the review already answered closes at the next start', () => {
  const db = world();
  pick(db, 'P', 'Three');
  db.startRun({ id: 'r', ticket: 'M', job: 'build' });
  const round = ask(db, 'M', { need: { kind: 'ticket' }, text: 'Merge it?', choices: ['Merge it', 'Do not merge'], suggestion: 'Do not merge', evidence: ['e'], approval: 'merge:M:1' });
  db.setStep('r', 'arm', 'waiting', { asked: round, until: { kind: 'question', ticket: 'M', round } });
  db.moveRun('r', ['running'], 'waiting');
  assert.equal(settleUnneeded(db), 1);
  assert.equal(db.openQuestion('M'), null);
});

test('an old "do not merge" note is not sent back after a later pick of his', async () => {
  const db = world();
  db.startRun({ id: 'r', ticket: 'M', job: 'build' });
  db.setPr('r', 1);
  ask(db, 'M', { need: { kind: 'ticket' }, text: 'Merge it?', choices: ['Merge it', 'Do not merge'], suggestion: 'Do not merge', evidence: ['e'], approval: 'merge:M:1' });
  answer(db, 'M', { round: 1, choice: 'Do not merge', text: 'Give me one choice for each fix.' });
  pick(db, 'M', 'One, Two');
  let armed = 0;
  const { code } = builtins({ github: { armMerge: async () => { armed++; } } });
  await code['github.pr.arm']({ db, run: 'r', ticket: db.ticket('M'), outputs: {} });
  assert.equal(armed, 1);
});

test('a clean pick closes the question for its own ticket too, whatever words the next ask uses; words from him reopen it', () => {
  const db = world();
  pick(db, 'M', 'One, Two');
  assert.equal(pickedBefore(db, 'M'), null);
  assert.equal(pickedBefore(db, 'M', { own: true })?.said, 'One, Two');
  pick(db, 'M', 'One. Redo the phone view');
  assert.equal(pickedBefore(db, 'M', { own: true }), null);
});

test('after his pick, findings the agent lists again make no second pick and the change merges', async () => {
  const db = world();
  const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }, { id: 'arm', kind: 'code', run: 'github.pr.arm' }] };
  let armed = 0, runs = 0;
  const asked = { blocked: true, question: { text: 'Which of the 3 fixes do you approve to merge?', multi: true, choices: ['One', 'Two', 'Three'].map(label => ({ label, description: `${label} is seen.`, image: pic })), suggestion: 'One', evidence: ['e'] } };
  const adapters = { tracker: local({ db }), github: { armMerge: async () => { armed++; return 'armed'; } },
    agent: { run: async () => { if (!runs++) throw Object.assign(new Error('blocked'), structuredClone(asked)); return { status: 'done', result: 'For the owner to pick:', findings: [{ title: 'The one fix, in other words' }] }; } } };
  const { code, waits } = builtins(adapters);
  db.startRun({ id: 'r', ticket: 'M', job: 'build' });
  db.setPr('r', 7);
  const go = () => runJob(db, { run: 'r', runbook: BUILD, ticket: db.ticket('M'), code, waits, adapters });
  await go();
  answer(db, 'M', { round: db.openQuestion('M').round, text: 'One, Two' });
  const out = await go();
  assert.equal(db.openQuestion('M'), null);
  assert.equal(out.state, 'done');
  assert.equal(armed, 1);
});

// OSS-2533 (2026-12-12): he picked look B from three pictures with a note, then answered a follow-up about that look with a
// choice, and was still asked "This change is for your look. Merge it?".
const lookPick = (db, id, { words = 'B. Show the editing too', follow = { choice: 'Fit' } } = {}) => {
  ask(db, id, { need: { kind: 'ticket' }, text: 'Which look should frames use?', choices: ['A', 'B', 'C'].map(label => ({ label, image: pic, description: `Frames drawn as look ${label}.` })), suggestion: 'A', evidence: ['e'] });
  answer(db, id, { round: db.openQuestion(id).round, choice: 'B', text: words });
  if (!follow) return;
  ask(db, id, { need: { kind: 'ticket' }, text: 'Frames in look B: fit their cards, or drawn by hand?', choices: [{ label: 'Fit', description: 'A frame fits its cards.' }, { label: 'Hand', description: 'You draw each frame.' }], suggestion: 'Fit', evidence: ['e'] });
  answer(db, id, { round: db.openQuestion(id).round, ...follow });
};

test('a pick between pictured looks is his yes to merging that look, once a follow-up settles his words', () => {
  const db = world();
  lookPick(db, 'P');
  assert.deepEqual(reviewYes(db, 'P')?.picked, ['B']);
});

test('a look pick whose words are not settled, or a follow-up with words, still asks', () => {
  const open1 = world();
  lookPick(open1, 'P', { follow: null });
  assert.equal(reviewYes(open1, 'P'), null);
  const more = world();
  lookPick(more, 'P', { follow: { choice: 'Fit', text: 'and make the label bigger' } });
  assert.equal(reviewYes(more, 'P'), null);
  const plain = world();
  lookPick(plain, 'P', { words: null, follow: null });
  assert.deepEqual(reviewYes(plain, 'P')?.picked, ['B']);
});

// OSS-2390 (2026-12-18): he picked pictured looks, then answered a money question about the Actions budget with "ive raised the
// budget", and was asked "This change is for your look. Merge it?" again. Only a question about the look holds or settles that yes.
const WORDS = 'ive raised the budget';
const plain = (text, cls, choices, extra = {}) => ({ text, class: cls, quoted: true, need: { kind: 'ticket' }, suggestion: choices[0], evidence: ['e'], choices: choices.map(label => ({ label, description: `${label} is done.` })), ...extra });
const ASIDE = {
  approval: [plain('This change is for your look. Merge it?', 'brand', ['Merge it', 'Do not merge'], { approval: 'merge:M:7' })],
  cap: [plain('Go on with more review rounds, or stop?', 'other', ['Go on', 'Stop'], { cap: true })],
  watch: [plain('Watch 30 more days, or stop watching?', 'other', ['Watch 30 more days', 'Stop watching'], { watch: [1] })],
  missed: [plain('Keep watching, or stop watching?', 'other', ['Keep watching', 'Stop watching'], { missed: 1 })],
  status: [plain('What does the status "Parked" mean?', 'other', ['held', 'open'], { status: { source: 'linear', name: 'Parked' } })],
  screen: [plain('Let this change go out?', 'other', ['Approve', 'Refuse'], { screen: 'k' })],
  picks: [plain('Which of these findings should be fixed?', 'other', ['One', 'Two'], { picks: [{ key: 'one', text: 'One' }, { key: 'two', text: 'Two' }] })],
  plain: [
    plain('Raise the GitHub Actions budget so the checks can run?', 'money', ['Raise the budget', 'Keep the budget']),
    plain('May the agent read the client sheet?', 'client data', ['Read it', 'Do not read it']),
    plain('Rotate the leaked key?', 'security', ['Rotate it', 'Keep it']),
    plain('Publish version 2 to npm?', 'release', ['Publish', 'Wait']),
    plain('Did the command run?', 'other', ['It ran', 'It failed'], { commands: ['gh api user'] }),
    plain('This step keeps breaking. Try again, or drop it?', 'other', ['Try again', 'Drop it']),
    plain('Drop the blocker X-1, or keep waiting?', 'other', ['Drop the blocker', 'Keep waiting']),
    plain('Is the billing of the code host fixed?', 'money', ['Billing fixed']),
  ],
};

test('after a pick of pictured looks, words on any other kind of question never bring the merge question back', async () => {
  const { kinds } = await import('./fixtures/question-kinds.mjs');
  assert.deepEqual(kinds().filter(k => !ASIDE[k]), [], 'a kind of question with no case here');
  for (const [kind, qs] of Object.entries(ASIDE)) for (const q of qs) {
    const db = world();
    lookPick(db, 'M', { words: null, follow: null });
    ask(db, 'M', q);
    answer(db, 'M', { round: db.openQuestion('M').round, choice: q.choices[0].label, text: WORDS });
    const why = `${kind}: "${q.text}"`;
    assert.deepEqual(reviewYes(db, 'M')?.picked, ['B'], why);
    let armed = 0, asked = null;
    const { code } = builtins({ tracker: local({ db }), github: { armMerge: async () => { armed++; return 'armed'; } } });
    db.startRun({ id: 'r', ticket: 'M', job: 'build' });
    db.setPr('r', 7);
    try { await code['github.pr.arm']({ db, run: 'r', ticket: db.ticket('M'), outputs: {} }); } catch (e) { asked = e.question?.text ?? String(e.message); }
    assert.equal(asked, null, `${why}: asked ${asked}`);
    assert.equal(armed, 1, why);
  }
});

test('words on a refinement of the look still hold the yes until he answers it with a choice', () => {
  for (const cls of ['brand', 'other']) {
    const db = world();
    lookPick(db, 'M', { words: null, follow: null });
    ask(db, 'M', plain('Frames in look B: fit their cards, or drawn by hand?', cls, ['Fit', 'Hand']));
    answer(db, 'M', { round: db.openQuestion('M').round, choice: 'Fit', text: 'and make the label bigger' });
    assert.equal(reviewYes(db, 'M'), null, cls);
    ask(db, 'M', plain('The label in look B: 16 or 18 points?', cls, ['16', '18']));
    answer(db, 'M', { round: db.openQuestion('M').round, choice: '18' });
    assert.deepEqual(reviewYes(db, 'M')?.picked, ['B'], cls);
  }
});
