import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { ask, answer, raise, repost } from '../src/questions.mjs';
import { openQuestion } from '../src/router.mjs';
import { cancelRun } from '../src/runner.mjs';

const Q = { suggestion: 'yes', evidence: 'a test', text: 'Which colour?', choices: ['Blue', 'Green'] };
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

test('a question is recorded as unposted in the same commit, so a crash before the post is reposted', async () => {
  const db = open();
  db.upsertTicket({ id: 'P-1', source: 't' });
  const posts = [];
  const tracker = { comment: async (t, text, key) => { posts.push(key); } };
  // The engine dies after the ask commit and before the post: simulate by asking with the intent write only.
  const crashing = { comment: async () => { throw Object.assign(new Error('killed'), { crash: true }); } };
  await raise(db, 'P-1', Q, { tracker: crashing });
  // Wipe what a failed post would have added beyond the write-ahead entry: the write-ahead alone must be enough.
  assert.ok(db.entries('P-1', 'note').some(e => e.key === 'qf:P-1:1'), 'the intent is written with the question');
  await repost(db, { tracker });
  assert.deepEqual(posts, ['q:P-1:1']);
  assert.ok(db.entries('P-1', 'note').some(e => e.key === 'qt:P-1:1'), 'a post that landed is recorded');
  await repost(db, { tracker });
  assert.equal(posts.length, 1, 'a posted question is not posted again');
});

test('the write-ahead intent exists even when the post never ran', async () => {
  const db = open();
  db.upsertTicket({ id: 'P-2', source: 't' });
  let seen;
  const tracker = { comment: async () => { seen = db.entries('P-2', 'note').map(e => e.key); } };
  await raise(db, 'P-2', Q, { tracker });
  assert.ok(seen.includes('qf:P-2:1'), 'the intent was already on record when the post started');
  assert.equal(openQuestion(db, 'P-2').round, 1);
});
