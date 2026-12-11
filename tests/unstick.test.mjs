// Bad ticket data never waits in silence: the repository is taken from the tickets beside, and work nothing can move is asked about.
import test from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { unstick } from '../src/unstick.mjs';
import { answer } from '../src/questions.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { schedule } from '../src/router.mjs';
import { OWED_INTENT } from '../src/stage.mjs';

const L = layoutOf([{ id: 'oss', slots: 3, mode: 'live', outcomes: ['O', 'P'] }], 3, []);
const rules = { repos: ['web', 'api'] };
const board = (...rows) => {
  const db = open();
  for (const [id, parent, extra = {}] of rows) db.upsertTicket({ id, parent, source: 'local', title: id, job: 'build', blockers: [], ...extra });
  return db;
};

test('a ticket with no repository takes its parent\'s, else the one its siblings share, and starts', async () => {
  const db = board(['O', null, { job: 'review', repo: 'web' }], ['O-1', 'O'], ['P', null, { job: 'review' }], ['P-1', 'P', { repo: 'api', intent: 'closed' }], ['P-2', 'P']);
  await unstick(db, L, {}, rules);
  assert.equal(db.ticket('O-1').repo, 'web');
  assert.equal(db.ticket('P-2').repo, 'api');
  assert.equal(db.openQuestionIds().length, 0);
});

test('with nothing to go by, he is asked which repository, once, and the answer sets it', async () => {
  const db = board(['O', null, { job: 'review' }], ['O-1', 'O']);
  await unstick(db, L, {}, rules);
  await unstick(db, L, {}, rules);
  assert.equal(db.entries('O-1', 'question').length, 1);
  assert.ok(!schedule(db, L).some(p => p.ticket.id === 'O-1'), 'it does not start while he is asked');
  answer(db, 'O-1', { round: 1, text: 'api' });
  await unstick(db, L, {}, rules);
  assert.equal(db.ticket('O-1').repo, 'api');
  assert.ok(schedule(db, L).some(p => p.ticket.id === 'O-1'));
});

const parked = () => board(['O', null, { job: 'review', repo: 'web' }], ['O-1', 'O', { repo: 'web', intent: 'held' }], ['O-2', 'O', { repo: 'web', blockers: ['O-1'] }],
  ['P', null, { job: 'review', repo: 'web', blockers: ['O'] }], ['P-1', 'P', { repo: 'web' }]);

test('an outcome others wait on, with only parked tickets left, is asked about once', async () => {
  const db = parked();
  await unstick(db, L, {}, rules);
  assert.deepEqual(db.openQuestionIds(), ['O']);
  assert.match(db.openQuestion('O').body.text, /O-1: O-1/);
  assert.match(db.openQuestion('O').body.text, /2 tickets wait behind it|1 ticket waits behind it/);
  answer(db, 'O', { round: 1, choice: 'Leave them parked' });
  await unstick(db, L, {}, rules);
  await unstick(db, L, {}, rules);
  assert.equal(db.entries('O', 'question').length, 1, 'not asked again for the same tickets');
  assert.equal(db.ticket('O-1').intent, 'held');
});

test('"Do them now" owes the tracker an open status for the parked tickets, "Drop them" a cancelled one; the intent waits for the read back', async () => {
  for (const [choice, intent] of [['Do them now', 'open'], ['Drop them', 'cancelled']]) {
    const db = parked();
    const tracker = { name: 'linear' };
    db.raw.prepare("UPDATE tickets SET source='linear'").run();
    await unstick(db, L, { tracker }, rules);
    answer(db, 'O', { round: 1, choice });
    await unstick(db, L, { tracker }, rules);
    assert.equal(db.kv(`${OWED_INTENT}O-1`), intent);
    assert.equal(db.ticket('O-1').intent, 'held', 'only a read of the tracker sets the intent');
  }
});

test('a local-board ticket takes the answer at once', async () => {
  const db = parked();
  await unstick(db, L, { tracker: { name: 'local' } }, rules);
  answer(db, 'O', { round: 1, choice: 'Do them now' });
  await unstick(db, L, { tracker: { name: 'local' } }, rules);
  assert.equal(db.ticket('O-1').intent, 'open');
  assert.deepEqual(db.kvKeys(OWED_INTENT), []);
});

test('nothing is asked while some open work in the outcome can still move', async () => {
  const db = parked();
  db.upsertTicket({ id: 'O-3', parent: 'O', source: 'local', title: 'O-3', job: 'build', repo: 'web', blockers: [] });
  await unstick(db, L, {}, rules);
  assert.equal(db.openQuestionIds().length, 0);
});

test('an outcome nothing waits on, with only parked tickets left, is asked about once and never again for the same set', async () => {
  const db = board(['P', null, { job: 'review', repo: 'web' }], ['P-1', 'P', { repo: 'web', intent: 'held' }], ['P-2', 'P', { repo: 'web', intent: 'held' }]);
  await unstick(db, L, {}, rules);
  await unstick(db, L, {}, rules);
  assert.deepEqual(db.openQuestionIds(), ['P']);
  assert.match(db.openQuestion('P').body.text, /Only parked tickets are left in "P", so it cannot finish\.\n- P-1: P-1\n- P-2: P-2/);
  answer(db, 'P', { round: 1, choice: 'Leave them parked' });
  await unstick(db, L, {}, rules);
  await unstick(db, L, {}, rules);
  assert.equal(db.entries('P', 'question').length, 1, 'not asked again for the same tickets');
  db.upsertTicket({ id: 'P-3', parent: 'P', source: 'local', title: 'P-3', job: 'build', repo: 'web', blockers: [], intent: 'held' });
  await unstick(db, L, {}, rules);
  assert.equal(db.entries('P', 'question').length, 2, 'a new set of parked tickets asks again');
});

test('an outcome inside an outcome asks one question, on the outer one', async () => {
  const db = board(['P', null, { job: 'review', repo: 'web' }], ['S', 'P', { job: 'review', repo: 'web' }], ['S-1', 'S', { repo: 'web', intent: 'held' }], ['P-1', 'P', { repo: 'web', intent: 'held' }]);
  await unstick(db, L, {}, rules);
  assert.deepEqual(db.openQuestionIds(), ['P']);
  assert.match(db.openQuestion('P').body.text, /P-1: P-1\n- S-1: S-1/);
});

test('an outcome with work that waits on something other than a parked ticket asks nothing', async () => {
  const db = board(['P', null, { job: 'review', repo: 'web' }], ['P-1', 'P', { repo: 'web', intent: 'held' }], ['P-2', 'P', { repo: 'web', blockers: ['X'] }],
    ['O', null, { job: 'review', repo: 'web' }], ['X', 'O', { repo: 'web' }]);
  await unstick(db, L, {}, rules);
  assert.equal(db.openQuestionIds().length, 0);
});

// A guessed repository is written to the tracker ticket as its repo: label (owner, 2026-12-10), and every way to find one is tried.
const linearBoard = (...rows) => { const db = board(...rows); db.raw.prepare("UPDATE tickets SET source='linear'").run(); return db; };
const labeller = (fail = 0) => { const set = []; return { set, tracker: { setRepo: async (id, repo) => { if (fail-- > 0) throw new Error('down'); set.push([id, repo]); } } }; };

test('a guessed repository is written to the ticket as a repo: label, once, and again after a failed write', async () => {
  const db = linearBoard(['O', null, { job: 'review', repo: 'web' }], ['O-1', 'O']);
  const { set, tracker } = labeller(1);
  await assert.rejects(unstick(db, L, { tracker }, rules));
  assert.equal(db.ticket('O-1').repo, 'web');
  await unstick(db, L, { tracker }, rules);
  await unstick(db, L, { tracker }, rules);
  assert.deepEqual(set, [['O-1', 'web']]);
});

test('a "Repository:" line in the ticket text comes before its parent', async () => {
  const db = linearBoard(['O', null, { job: 'review', repo: 'web' }], ['O-1', 'O', { body: 'Fix it.\n\nRepository: api\n' }]);
  const { set, tracker } = labeller();
  await unstick(db, L, { tracker }, rules);
  assert.deepEqual(set, [['O-1', 'api']]);
});

test('with no parent repository, the tickets that serve the same Done-when line decide before the others beside it', async () => {
  const db = linearBoard(['O', null, { job: 'review' }], ['O-1', 'O', { repo: 'web', line: 1 }], ['O-2', 'O', { repo: 'api', line: 2 }], ['O-3', 'O', { line: 2 }]);
  const { set, tracker } = labeller();
  await unstick(db, L, { tracker }, rules);
  assert.deepEqual(set, [['O-3', 'api']]);
  assert.equal(db.openQuestionIds().length, 0);
});

test('the owner\'s answer to "which repository" is written as the label too', async () => {
  const db = linearBoard(['O', null, { job: 'review' }], ['O-1', 'O']);
  const { set, tracker } = labeller();
  await unstick(db, L, { tracker }, rules);
  answer(db, 'O-1', { round: 1, text: 'api' });
  await unstick(db, L, { tracker }, rules);
  await unstick(db, L, { tracker }, rules);
  assert.deepEqual(set, [['O-1', 'api']]);
});
