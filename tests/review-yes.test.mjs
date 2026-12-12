import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { ask, answer, reviewYes, settleMergeAsks, pickedBefore } from '../src/questions.mjs';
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
  ask(db, ticket, { text: 'Which of these fixes do I merge?', multi: true, picks: null, quoted: true, choices: ['One', 'Two', 'Three'].map(label => ({ label, ...(image ? { image } : {}) })), suggestion: 'One', evidence: ['e'] });
  answer(db, ticket, { round: db.openQuestion(ticket).round, text });
};

test('a pick of pictured fixes is the yes for a later merge ticket of the same review', () => {
  const db = world();
  assert.equal(reviewYes(db, 'M'), null);
  pick(db, 'P', 'One, Two');
  assert.deepEqual(reviewYes(db, 'M'), { ticket: 'P', round: 1, picked: ['One', 'Two'] });
});

test('a pick with no picture, or with words that ask for other work, is no yes', () => {
  const bare = world();
  pick(bare, 'P', 'One', null);
  assert.equal(reviewYes(bare, 'M'), null);
  const db = world();
  pick(db, 'P', 'One. The phone pictures are broken, fix them');
  assert.equal(reviewYes(db, 'M'), null);
});

test('"skip" to more fixes leaves the earlier pick standing, and a no to a merge ends it', () => {
  const db = world();
  pick(db, 'P', 'One. The others are broken, fix them');
  pick(db, 'P', 'None of them. Skip');
  assert.deepEqual(reviewYes(db, 'M')?.picked, ['One']);
  ask(db, 'M', { text: 'Merge it?', choices: ['Merge it', 'Do not merge'], suggestion: 'Do not merge', evidence: ['e'], approval: 'merge:M:1' });
  answer(db, 'M', { round: db.openQuestion('M').round, choice: 'Do not merge' });
  assert.equal(reviewYes(db, 'M'), null);
});

test('an open merge question the review already answered closes at the next start', () => {
  const db = world();
  pick(db, 'P', 'Three');
  db.startRun({ id: 'r', ticket: 'M', job: 'build' });
  const round = ask(db, 'M', { text: 'Merge it?', choices: ['Merge it', 'Do not merge'], suggestion: 'Do not merge', evidence: ['e'], approval: 'merge:M:1' });
  db.setStep('r', 'arm', 'waiting', { asked: round });
  db.moveRun('r', ['running'], 'waiting');
  assert.equal(settleMergeAsks(db), 1);
  assert.equal(db.openQuestion('M'), null);
});

test('an old "do not merge" note is not sent back after a later pick of his', async () => {
  const db = world();
  db.startRun({ id: 'r', ticket: 'M', job: 'build' });
  db.setPr('r', 1);
  ask(db, 'M', { text: 'Merge it?', choices: ['Merge it', 'Do not merge'], suggestion: 'Do not merge', evidence: ['e'], approval: 'merge:M:1' });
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
  ask(db, id, { text: 'Which look should frames use?', choices: ['A', 'B', 'C'].map(label => ({ label, image: pic, description: `Frames drawn as look ${label}.` })), suggestion: 'A', evidence: ['e'] });
  answer(db, id, { round: db.openQuestion(id).round, choice: 'B', text: words });
  if (!follow) return;
  ask(db, id, { text: 'Frames in look B: fit their cards, or drawn by hand?', choices: [{ label: 'Fit', description: 'A frame fits its cards.' }, { label: 'Hand', description: 'You draw each frame.' }], suggestion: 'Fit', evidence: ['e'] });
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
