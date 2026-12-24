import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { ask, answer, raise, repost } from '../src/questions.mjs';
import { cancelRun } from '../src/runner.mjs';

const Q = { need: { kind: 'ticket' }, suggestion: 'yes', evidence: 'a test', text: 'Which colour?', choices: ['Blue', 'Green'] };
test('an answer wakes the controller at once, from the answer route and from answer()', async () => {
  const db = open();
  db.upsertTicket({ id: 'W-1', source: 't' });
  ask(db, 'W-1', Q);
  const woke = [];
  db.on('event', () => woke.push(1));
  assert.equal(answer(db, 'W-1', { round: 1, choice: 'Blue' }), true);
  assert.equal(woke.length, 1, 'a new answer wakes the tick');
  answer(db, 'W-1', { round: 1, choice: 'Green' });
  assert.equal(woke.length, 1, 'a repeat adds nothing and wakes nothing');
});

test('a cancel wakes the controller at once', () => {
  const db = open();
  db.upsertTicket({ id: 'C-1', source: 't', job: 'build' });
  db.startRun({ id: 'C-1#1', ticket: 'C-1', job: 'build' });
  const woke = [];
  db.on('event', () => woke.push(1));
  cancelRun(db, 'C-1#1');
  assert.ok(woke.length >= 1, 'the cancel reaches the job without waiting for the safety loop');
});

test('a question whose post failed, or never ran before a crash, is posted once more and then no more', async () => {
  const db = open();
  db.upsertTicket({ id: 'P-1', source: 't' });
  db.upsertTicket({ id: 'P-2', source: 't' });
  const posts = [];
  const tracker = { comment: async (t, text, key) => { posts.push(key); } };
  const down = { comment: async () => { throw new Error('tracker down'); } };
  await raise(db, 'P-1', Q, { tracker: down });
  // The engine dies after the question commits and before the post: only the question is on record.
  ask(db, 'P-2', Q);
  await repost(db, { tracker });
  assert.deepEqual(posts.sort(), ['q:P-1:1', 'q:P-2:1']);
  assert.ok(db.entries('P-1', 'note').some(e => e.key === 'qt:P-1:1'), 'a post that landed is recorded');
  await repost(db, { tracker });
  assert.equal(posts.length, 2, 'a posted question is not posted again');
});

test('an answered question is not posted again', async () => {
  const db = open();
  db.upsertTicket({ id: 'P-3', source: 't' });
  await raise(db, 'P-3', Q, { tracker: { comment: async () => { throw new Error('down'); } } });
  answer(db, 'P-3', { round: 1, choice: 'Blue' });
  const posts = [];
  await repost(db, { tracker: { comment: async (t, x, key) => { posts.push(key); } } });
  assert.deepEqual(posts.filter(k => k.startsWith('q:')), [], 'the question is not posted again (its answer is)');
});
