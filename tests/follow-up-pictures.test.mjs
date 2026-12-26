// A follow-up question carries the pictures of the question it follows (owner, 2026-12-18: "the images should still be accessible
// from that follow up question screen"). After he answers a pictured question with words, the next question on the ticket holds
// those pictures with their captions, his words, and the question he answered, whoever asks it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { ask, answer } from '../src/questions.mjs';
import { runJob } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { kinds } from './fixtures/question-kinds.mjs';

const pic = n => `data:image/png;base64,${n}`;
const WORDS = 'Why is the label so small? Show me again';
const world = (path = ':memory:') => {
  const db = open(path);
  db.upsertTicket({ id: 'T', source: 's', title: 'Look', intent: 'open' });
  return db;
};
const pictured = db => {
  ask(db, 'T', { need: { kind: 'ticket' }, text: 'Which look should frames use?', suggestion: 'A', evidence: ['e'], choices: [
    { label: 'A', description: 'Frames drawn as look A.', image: pic('A') },
    { label: 'B', description: 'Frames drawn as look B.', images: [{ label: 'Add', image: pic('B1') }, { label: 'Held', image: pic('B2') }] },
  ] });
};
const SHOWN = [
  { caption: 'A', description: 'Frames drawn as look A.', image: pic('A') },
  { caption: 'B: Add', description: 'Frames drawn as look B.', image: pic('B1') },
  { caption: 'B: Held', description: 'Frames drawn as look B.', image: pic('B2') },
];
const follow = (q = {}) => ({ text: 'The label is 12 points. Make it 16 or 18?', class: 'brand', quoted: true, need: { kind: 'ticket' }, suggestion: '16', evidence: ['e'], choices: [{ label: '16', description: 'The label is 16 points.' }, { label: '18', description: 'The label is 18 points.' }], ...q });
const carried = (db, round = db.openQuestion('T').round) => db.entries('T', 'question').find(e => e.round === round).body.follows;

test('a follow-up holds the pictures, captions and words of the pictured question it follows', () => {
  for (const said of [{ text: WORDS }, { choice: 'B', text: WORDS }]) {
    const db = world();
    pictured(db);
    answer(db, 'T', { round: 1, ...said });
    ask(db, 'T', follow());
    assert.deepEqual(carried(db), { round: 1, asked: 'Which look should frames use?', said: WORDS, pictures: SHOWN }, JSON.stringify(said));
  }
});

test('an answer with no words, or a question with no pictures, carries nothing', () => {
  const chose = world();
  pictured(chose);
  answer(chose, 'T', { round: 1, choice: 'A' });
  ask(chose, 'T', follow());
  assert.equal(carried(chose), undefined);
  const bare = world();
  ask(bare, 'T', follow());
  answer(bare, 'T', { round: 1, text: WORDS });
  ask(bare, 'T', follow({ text: 'Then 14 points?' }));
  assert.equal(carried(bare), undefined);
});

test('a picture named by its attached file is carried as the kept file, and the attachment is not shown twice', () => {
  const db = world();
  ask(db, 'T', { need: { kind: 'ticket' }, text: 'Which look?', suggestion: 'A', evidence: ['e'], attachments: [{ hash: 'h1', name: 'a.png', type: 'image/png' }, { hash: 'h2', name: 'all.png', type: 'image/png', title: 'Both looks' }, { hash: 'h3', name: 'r.md', type: 'text/markdown' }],
    choices: [{ label: 'A', image: 'a.png' }, { label: 'B', image: pic('B') }] });
  answer(db, 'T', { round: 1, text: WORDS });
  ask(db, 'T', follow());
  assert.deepEqual(carried(db).pictures, [{ caption: 'A', image: 'h1' }, { caption: 'B', image: pic('B') }, { caption: 'Both looks', image: 'h2' }]);
});

test('words on the follow-up carry the pictures on, and a newer picture of the same screen replaces the older one', () => {
  const db = world();
  pictured(db);
  answer(db, 'T', { round: 1, text: WORDS });
  ask(db, 'T', follow({ choices: [{ label: 'B: Add', description: 'The label is 16 points.', image: pic('new') }, { label: 'C', description: 'A new look.', image: pic('C') }], suggestion: 'C' }));
  answer(db, 'T', { round: 2, text: 'and the frame?' });
  ask(db, 'T', follow({ text: 'The frame is grey. Keep it?' }));
  const E = c => `Earlier round: ${c}`;
  assert.deepEqual(carried(db), { round: 2, asked: 'The label is 12 points. Make it 16 or 18?', said: 'and the frame?', pictures: [
    { ...SHOWN[0], caption: E('A') }, { ...SHOWN[1], caption: E('B: Add') }, { ...SHOWN[2], caption: E('B: Held') },
    { caption: 'B: Add', description: 'The label is 16 points.', image: pic('new') }, { caption: 'C', description: 'A new look.', image: pic('C') },
  ] });
});

test('a follow-up with a picture on each choice shows its own first; an earlier picture only comes after, with an earlier-round caption', () => {
  const db = world();
  pictured(db);
  answer(db, 'T', { round: 1, text: WORDS });
  ask(db, 'T', follow({ choices: [{ label: 'C', description: 'A new look.', image: pic('C') }, { label: 'D', description: 'Another look.', image: pic('D') }, { label: 'E', description: 'A third look.', image: pic('E') }], suggestion: 'C' }));
  const q = db.openQuestion('T').body;
  assert.ok(q.choices.every(c => c.image));
  assert.ok(q.follows.pictures.length > 0 && q.follows.pictures.every(p => p.caption.startsWith('Earlier round: ')), JSON.stringify(q.follows.pictures));
});

test('an answer the engine wrote is not carried as the owner\'s last words', () => {
  const db = world();
  pictured(db);
  answer(db, 'T', { round: 1, choice: 'A', text: WORDS, note: 'decided by the engine' });
  ask(db, 'T', follow());
  assert.equal(carried(db), undefined);
});

test('the carried pictures hold after an engine restart', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'of-follow-')), 'of.db');
  const db = world(path);
  pictured(db);
  answer(db, 'T', { round: 1, text: WORDS });
  ask(db, 'T', follow());
  db.close?.();
  const again = open(path);
  assert.deepEqual(again.openQuestion('T').body.follows?.pictures, SHOWN);
});

// Every kind of question the engine stores: the agent's own, the look approval, and each engine check.
const KIND = {
  approval: { approval: 'merge:T:7', text: 'This change is for your look. Merge it?', choices: ['Merge it', 'Do not merge'] },
  cap: { cap: true, text: 'Go on with more review rounds, or stop?', choices: ['Go on', 'Stop'] },
  watch: { watch: [1], text: 'Watch 30 more days, or stop watching?', choices: ['Watch 30 more days', 'Stop watching'] },
  missed: { missed: 1, text: 'Keep watching, or stop watching?', choices: ['Keep watching', 'Stop watching'] },
  status: { status: { source: 'linear', name: 'Parked' }, text: 'What does the status "Parked" mean?', choices: ['held', 'open'] },
  screen: { screen: 'k', text: 'Let this change go out?', choices: ['Send them', 'Stop'] },
  picks: { picks: [{ key: 'one', text: 'One' }], text: 'Which of these findings should be fixed?', choices: ['One', 'Two'] },
  plain: { text: 'Raise the budget so the checks can run?', class: 'money', choices: ['Raise it', 'Keep it'] },
};

test('every kind of question the engine raises carries the pictures', () => {
  assert.deepEqual(kinds().filter(k => !KIND[k]), [], 'a kind of question with no case here');
  for (const [kind, q] of Object.entries(KIND)) {
    const db = world();
    pictured(db);
    answer(db, 'T', { round: 1, text: WORDS });
    ask(db, 'T', { need: { kind: 'ticket' }, quoted: true, suggestion: q.choices[0], evidence: ['e'], ...q, choices: q.choices.map(label => ({ label, description: `${label} is done.` })) });
    assert.equal(db.openQuestion('T').round, 2, kind);
    assert.deepEqual(carried(db)?.pictures, SHOWN, kind);
  }
});

test('the agent\'s follow-up carries the pictures when his words send the run back, and a re-run of it keeps them', async () => {
  const db = world();
  const dir = mkdtempSync(join(tmpdir(), 'of-follow-'));
  writeFileSync(join(dir, 'a.png'), 'look a');
  const asks = [
    { text: 'Which look should frames use?', choices: [{ label: 'A', description: 'Frames drawn as look A.', image: 'a.png' }, { label: 'B', description: 'Frames drawn as look B.', image: pic('B') }], suggestion: 'A' },
    { text: 'The label is 12 points. Make it 16 or 18?', choices: [{ label: '16', description: 'The label is 16 points.' }, { label: '18', description: 'The label is 18 points.' }], suggestion: '16' },
  ];
  let runs = 0;
  const agent = { dir: async () => dir, run: async () => {
    const q = asks[Math.min(runs++, asks.length - 1)];
    throw Object.assign(new Error('blocked'), { blocked: true, question: { evidence: ['e'], quoted: true, ...q } });
  } };
  const RUNBOOK = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
  db.startRun({ id: 'T#1', ticket: 'T', job: 'build' });
  const go = () => runJob(db, { run: 'T#1', runbook: RUNBOOK, ticket: db.ticket('T'), adapters: { agent, tracker: local({ db }) }, code: {} });
  await go();
  const first = db.openQuestion('T');
  answer(db, 'T', { round: first.round, text: WORDS });
  await go();
  const shown = db.openQuestion('T');
  assert.equal(shown.round, first.round + 1);
  const kept = first.body.choices[0].image;
  assert.match(kept, /^[0-9a-f]{64}$/);
  const want = { round: first.round, asked: 'Which look should frames use?', said: WORDS, pictures: [{ caption: 'A', description: 'Frames drawn as look A.', image: kept }, { caption: 'B', description: 'Frames drawn as look B.', image: pic('B') }] };
  assert.deepEqual(shown.body.follows, want);
  await go();
  assert.equal(db.openQuestion('T').round, shown.round);
  assert.deepEqual(db.openQuestion('T').body.follows, want);
});

test('a brand pick of three choices with no picture goes back to the run and is not posted', async () => {
  const db = world();
  const q = { text: 'Which look should the frames take?', class: 'brand', suggestion: 'A', evidence: ['e'], quoted: true,
    choices: ['A', 'B', 'C'].map(label => ({ label, description: `Frames drawn as look ${label}.` })) };
  const agent = { dir: async () => mkdtempSync(join(tmpdir(), 'of-follow-')), run: async () => { runs++; throw Object.assign(new Error('blocked'), { blocked: true, question: runs === 1 ? q : { ...q, choices: q.choices.map(c => ({ ...c, image: pic(c.label) })) } }); } };
  let runs = 0;
  db.startRun({ id: 'T#1', ticket: 'T', job: 'build' });
  await runJob(db, { run: 'T#1', runbook: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] }, ticket: db.ticket('T'), adapters: { agent, tracker: local({ db }) }, code: {} });
  assert.equal(runs, 2);
  assert.ok(db.openQuestion('T').body.choices.every(c => c.image), 'only the pictured question is posted');
  const sent = db.entries('T', 'instruction').find(x => x.key?.startsWith('ask-pictures:'));
  assert.match(sent.body.text, /3 choices to pick a look from have no picture of their own: A; B; C/);
});
