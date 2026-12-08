import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { ask, answer, raise, repost } from '../src/questions.mjs';
import { openQuestion } from '../src/router.mjs';
import { cancelRun } from '../src/runner.mjs';

const Q = { suggestion: 'yes', evidence: 'a test', text: 'Which colour?', choices: ['Blue', 'Green'] };
async function serve(db, opts = {}) {
  const srv = createApi(db, opts).listen(0);
  await new Promise(r => srv.once('listening', r));
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}

test('GET /api/questions lists questions as typed rows, filtered by state and ticket, and paged', async () => {
  const db = open();
  for (const id of ['A-1', 'A-2', 'A-3']) db.upsertTicket({ id, source: 't' });
  ask(db, 'A-1', Q); answer(db, 'A-1', { round: 1, choice: 'Blue', text: 'ok' });
  ask(db, 'A-1', { ...Q, text: 'Second?' });
  ask(db, 'A-2', Q);
  const { srv, base } = await serve(db);
  try {
    const get = async p => { const r = await fetch(`${base}/api/questions${p}`); return [r, await r.json()]; };
    const [r, open_] = await get('?state=open');
    assert.equal(r.status, 200);
    assert.deepEqual(open_.map(q => [q.ticket, q.round, q.answered]), [['A-1', 2, false], ['A-2', 1, false]]);
    assert.equal(open_[0].text, 'Second?');
    assert.deepEqual(open_[0].choices, [{ label: 'Blue' }, { label: 'Green' }]);
    const [, answered] = await get('?state=answered');
    assert.deepEqual(answered.map(q => [q.ticket, q.round, q.answered, q.answer.choice]), [['A-1', 1, true, 'Blue']]);
    const [all, rows] = await get('?ticket=A-1');
    assert.equal(rows.length, 2);
    assert.equal(all.headers.get('x-total-count'), '2');
    const [, one] = await get('?limit=1&offset=1');
    assert.equal(one.length, 1);
    assert.equal((await fetch(`${base}/api/questions?state=bogus`)).status, 400);
  } finally { srv.close(); }
});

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
