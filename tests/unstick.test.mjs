// Bad ticket data never waits in silence: the repository is taken from the tickets beside, and work nothing can move is asked about.
import test from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { unstick, namedRepos } from '../src/unstick.mjs';
import { answer } from '../src/questions.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { schedule, explainer, holdReason } from '../src/router.mjs';
import { OWED_INTENT } from '../src/stage.mjs';

const L = layoutOf([{ id: 'oss', slots: 3, mode: 'live' }], 3, []);
const LISTED = ['O', 'P', 'S']; // the outcomes labelled stream:oss
const rules = { repos: ['web', 'api'] };
const board = (...rows) => {
  const db = open();
  for (const [id, parent, extra = {}] of rows) db.upsertTicket({ id, parent, source: 'local', title: id, job: 'build', blockers: [], ...(LISTED.includes(id) ? { labels: ['stream:oss'] } : {}), ...extra });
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

test('a revert filed with no repository takes the one of the fix it reverts, and its open repository question closes', async () => {
  const db = board(['O', null, { job: 'review' }], ['O-1', 'O', { repo: 'api', intent: 'closed' }], ['O-2', 'O', { repo: 'web' }], ['O-3', 'O', { roles: ['revert'] }]);
  // Before its filing record is read (an engine from before this rule), the siblings disagree and he is asked which repository.
  await unstick(db, L, {}, rules);
  assert.ok(db.openQuestion('O-3'));
  db.addEntry({ ticket: 'O', kind: 'made', key: 'revert:O-1', body: { id: 'O-3' } });
  await unstick(db, L, {}, rules);
  assert.equal(db.ticket('O-3').repo, 'api');
  await unstick(db, L, {}, rules); // the next pass closes a question whose cause is gone
  assert.equal(db.openQuestion('O-3'), null);
  assert.ok(schedule(db, L).some(p => p.ticket.id === 'O-3'), 'it starts the revert');
});

const parked = () => board(['O', null, { job: 'review', repo: 'web' }], ['O-1', 'O', { repo: 'web', intent: 'held' }], ['O-2', 'O', { repo: 'web', blockers: ['O-1'] }],
  ['P', null, { job: 'review', repo: 'web', blockers: ['O'] }], ['P-1', 'P', { repo: 'web' }]);

test('an outcome others wait on, with only parked tickets left, is asked about once', async () => {
  const db = parked();
  await unstick(db, L, {}, rules);
  assert.deepEqual(db.openQuestionIds(), ['O']);
  assert.match(db.openQuestion('O').body.body, /O-1: O-1/);
  assert.match(db.openQuestion('O').body.body, /2 tickets wait behind it|1 ticket waits behind it/);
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
  assert.equal(db.openQuestion('P').body.text, 'Start the parked tickets of "P"?');
  assert.match(db.openQuestion('P').body.body, /Only parked tickets are left in "P", so it cannot finish\.\n- P-1: P-1\n- P-2: P-2/);
  answer(db, 'P', { round: 1, choice: 'Leave them parked' });
  await unstick(db, L, {}, rules);
  await unstick(db, L, {}, rules);
  assert.equal(db.entries('P', 'question').length, 1, 'not asked again for the same tickets');
  db.upsertTicket({ id: 'P-3', parent: 'P', source: 'local', title: 'P-3', job: 'build', repo: 'web', blockers: [], intent: 'held' });
  await unstick(db, L, {}, rules);
  assert.equal(db.entries('P', 'question').length, 2, 'a new set of parked tickets asks again');
});

test('a parked ticket that deletes or cannot be undone turns the suggestion to leave them parked, and the question names it', async () => {
  const db = board(['P', null, { job: 'review', repo: 'web' }], ['P-1', 'P', { repo: 'web', intent: 'held', title: 'Tidy the log folder' }],
    ['P-2', 'P', { repo: 'web', intent: 'held', title: 'Clear old snapshots', body: 'Permanently deletes the backup copies older than a week.' }]);
  await unstick(db, L, {}, rules);
  const q = db.openQuestion('P').body;
  assert.equal(q.suggestion, 'Leave them parked');
  assert.match(q.body, /P-2 deletes data or cannot be undone, so the suggestion is to leave them parked\./);
  assert.doesNotMatch(q.body, /P-1 deletes/);
  const safe = board(['S', null, { job: 'review', repo: 'web' }], ['S-1', 'S', { repo: 'web', intent: 'held', title: 'Tidy the log folder' }]);
  await unstick(safe, L, {}, rules);
  assert.equal(safe.openQuestion('S').body.suggestion, 'Do them now', 'with no such ticket the suggestion stays to start them');
});

test('an outcome inside an outcome asks one question, on the outer one', async () => {
  const db = board(['P', null, { job: 'review', repo: 'web' }], ['S', 'P', { job: 'review', repo: 'web' }], ['S-1', 'S', { repo: 'web', intent: 'held' }], ['P-1', 'P', { repo: 'web', intent: 'held' }]);
  await unstick(db, L, {}, rules);
  assert.deepEqual(db.openQuestionIds(), ['P']);
  assert.match(db.openQuestion('P').body.body, /P-1: P-1\n- S-1: S-1/);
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

// A cancelled blocker never holds work in silence (owner, 2026-12-10): two chains of outcomes sat behind blockers cancelled in the tracker.
const chain = () => board(['O', null, { job: 'review', repo: 'web' }], ['O-1', 'O', { repo: 'web' }], ['O-2', 'O', { repo: 'web', blockers: ['O-1'] }]);
const fail = (db, id) => {
  db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'oss', ttl: 60_000, owner: 't' });
  db.moveRun(`${id}#1`, ['running'], 'failed'); db.refreshStage(id);
};

test('a ticket whose only blocker was cancelled starts on the next tick, and its why names the cancelled blocker', async () => {
  const db = chain();
  db.upsertTicket({ id: 'O-1', source: 'local', intent: 'cancelled' });
  assert.equal(db.ticket('O-1').stage, 'stopped');
  await unstick(db, L, {}, rules);
  assert.equal(db.openQuestionIds().length, 0, 'a cancel asks nothing');
  assert.ok(schedule(db, L).some(p => p.ticket.id === 'O-2'));
  assert.match(explainer(db, L)(db.ticket('O-2')), /no longer waits on O-1: cancelled/);
});

test('a ticket behind a failed blocker raises one question; Drop the blocker lets it start', async () => {
  const db = chain();
  fail(db, 'O-1');
  assert.equal(db.ticket('O-1').stage, 'stopped');
  assert.match(explainer(db, L)(db.ticket('O-2')), /Blocked by O-1 \(stopped\)/);
  await unstick(db, L, {}, rules);
  await unstick(db, L, {}, rules);
  assert.equal(db.entries('O-2', 'question').length, 1);
  assert.deepEqual(db.openQuestion('O-2').body.choices.map(c => c.label), ['Drop the blocker', 'Keep waiting']);
  assert.ok(!schedule(db, L).some(p => p.ticket.id === 'O-2'));
  const calls = [];
  db.raw.prepare("UPDATE tickets SET source='linear' WHERE id='O-2'").run();
  answer(db, 'O-2', { round: 1, choice: 'Drop the blocker' });
  await unstick(db, L, { tracker: { unblock: async (...a) => calls.push(a) } }, rules);
  assert.deepEqual(calls, [['O-1', 'O-2']]);
  assert.deepEqual(db.ticket('O-2').blockers, []);
  assert.ok(schedule(db, L).some(p => p.ticket.id === 'O-2'));
});

test('Keep waiting holds the ticket and is not asked again; a blocker cancelled before the answer closes the question', async () => {
  const db = chain();
  fail(db, 'O-1');
  await unstick(db, L, {}, rules);
  answer(db, 'O-2', { round: 1, choice: 'Keep waiting' });
  await unstick(db, L, {}, rules);
  await unstick(db, L, {}, rules);
  assert.equal(db.entries('O-2', 'question').length, 1);
  assert.ok(!schedule(db, L).some(p => p.ticket.id === 'O-2'));

  const db2 = chain();
  fail(db2, 'O-1');
  await unstick(db2, L, {}, rules);
  db2.upsertTicket({ id: 'O-1', source: 'local', intent: 'cancelled' });
  await unstick(db2, L, {}, rules);
  assert.equal(db2.openQuestion('O-2'), null);
  assert.ok(schedule(db2, L).some(p => p.ticket.id === 'O-2'));
});

// The repository question closes by itself once its cause is fixed, suggests the repository the ticket text names, and says what
// each answer does (a wrong pick cost a run cancel and restart, 2026-12-10).
test('a repo label added after the ask closes the open repository question, and the ticket starts', async () => {
  const db = board(['O', null, { job: 'review' }], ['O-1', 'O']);
  await unstick(db, L, {}, rules);
  assert.deepEqual(db.openQuestionIds(), ['O-1']);
  db.upsertTicket({ id: 'O-1', source: 'local', repo: 'web' });
  await unstick(db, L, {}, rules);
  assert.deepEqual(db.openQuestionIds(), []);
  assert.ok(schedule(db, L).some(p => p.ticket.id === 'O-1'));
  await unstick(db, L, {}, rules);
  assert.equal(db.entries('O-1', 'question').length, 1, 'not asked again');
});

test('the question suggests the repository the ticket text names, and each choice says what it does', async () => {
  const three = { repos: ['web', 'api', 'cli'] };
  const db = board(['O', null, { job: 'review' }], ['O-1', 'O', { repo: 'web' }], ['O-2', 'O', { repo: 'cli' }],
    ['O-3', 'O', { title: 'Fix the login page', body: 'The api service returns 500 on login (see web-api, not this).' }]);
  await unstick(db, L, {}, three);
  const q = db.openQuestion('O-3').body;
  assert.equal(q.suggestion, 'api');
  assert.equal(q.choices[0].label, 'api');
  assert.match(q.evidence, /text names api/);
  assert.match(q.choices.find(c => c.label === 'api').description, /repo:api label/);
  assert.match(q.choices.find(c => c.label === 'Drop it').description, /cancelled/);
  assert.match(q.body, /label .* closes this question/);
});

// A homepage ticket named its repository at the top and mentioned another product's footer further down; the question suggested
// the footer's repository because it came first in the config list (2026-12-12). The one named first in the text leads.
test('the repository a ticket names first leads its repository question', () => {
  const t = { title: 'The homepage scene', body: 'Repository: outcome-factory-engine, site/\n\n* The Footfall footer takes its colours from the page.' };
  assert.deepEqual(namedRepos(t, ['footfall', 'outcome-factory-app', 'outcome-factory-engine']), ['outcome-factory-engine', 'footfall']);
});

// OSS-2427 was asked "Which repository" with Drop it as its only choice: nothing in it or beside it named one (2026-12-12).
// With nothing named and nothing near, the question offers the repositories of the outcome's work stream.
test('with nothing named or near, the repository question offers the work stream\'s repositories', async () => {
  const S = layoutOf([{ id: 'oss', key: 'repo', values: ['web', 'api'], slots: 3, mode: 'live' }], 3, []);
  const db = board(['O', null, { job: 'review' }], ['O-1', 'O', { title: 'Make the restart gentle' }]);
  await unstick(db, S, {}, rules);
  const q = db.openQuestion('O-1')?.body;
  assert.ok(q, 'it is asked');
  assert.deepEqual(q.choices.map(c => c.label).filter(l => l !== 'Drop it').sort(), ['api', 'web']);
});

// A ticket that arrives with no repo label is parked by a flag of its own, not only by the question (2026-12-12: tickets with no
// repository looped). The question is asked after other owed tracker writes; one that hangs left the ticket free to start with no
// repository. The flag is written once, holds it before any ask, names the missing field, and a repository lifts it.
test('a ticket with no repository at intake gets one flag that names the field, no run and no send-back, even before it is asked', async () => {
  const db = board(['O', null, { job: 'review' }], ['P', null, { job: 'review', repo: 'web' }], ['P-1', 'P', { repo: 'web' }], ['P-2', 'P', { repo: 'web', blockers: ['P-1'] }]);
  fail(db, 'P-1');
  await unstick(db, L, {}, rules);
  answer(db, 'P-2', { round: 1, choice: 'Drop the blocker' });
  db.upsertTicket({ id: 'O-1', parent: 'O', source: 'local', title: 'O-1', job: 'build', blockers: [] }); // arrives now, with no repo label
  db.raw.prepare("UPDATE tickets SET source='linear' WHERE id='P-2'").run();
  const hung = { tracker: { unblock: () => new Promise(() => {}) } }; // an owed tracker write that never answers
  unstick(db, L, hung, rules);
  unstick(db, L, hung, rules);
  assert.equal(db.openQuestion('O-1'), null, 'not asked yet');
  assert.ok(!schedule(db, L).some(p => p.ticket.id === 'O-1'), 'it starts no run');
  assert.equal(db.keyed('norepo:O-1:').length, 1, 'one flag');
  assert.match(explainer(db, L)(db.ticket('O-1')), /repo: label/);
  assert.equal(db.entries('O-1', 'instruction').length, 0, 'no send-back');
  db.upsertTicket({ id: 'O-1', source: 'local', repo: 'api' });
  assert.ok(schedule(db, L).some(p => p.ticket.id === 'O-1'), 'a repository lifts the flag');
});

// The engine never splits a ticket by repository: the session that files it does (the filing check refuses two repo: labels).
import { local } from '../adapters/tracker/local.mjs';
import { ticketParts } from '../adapters/tracker/core.mjs';

test('a ticket with two repo: labels is held with one reason naming both, starts no run, and gets no split children', async () => {
  // As the tracker adapter reads a hand edit that gave a filed ticket a second repo: label: no job, no repository.
  const parts = ticketParts({ title: 'S', body: '', labels: ['repo:web', 'repo:api'], kids: false, parent: null, state: null, rules: { isGate: () => false, skipped: () => false, jobOf: () => 'build' }, map: { stageOf: () => 'ready', unmapped: () => false, intentOf: () => 'open' }, repos: rules.repos, parentJob: 'review' });
  assert.equal(parts.job, null);
  const two = { job: parts.job, repo: parts.repo ?? null, labels: ['stream:oss', 'repo:web', 'repo:api'] };
  const db = board(['S', null, two], ['O', null, { job: 'review', repo: 'web' }], ['O-1', 'O', { ...two, labels: two.labels.slice(1) }]);
  const tracker = local({ db });
  await unstick(db, L, { tracker }, rules);
  await unstick(db, L, { tracker }, rules);
  const why = 'held: it has 2 repo labels (repo:web, repo:api). Keep one, or file one ticket per repository';
  for (const id of ['S', 'O-1']) {
    assert.equal(db.children(id).length, 0, `${id}: no child per repository`);
    assert.equal(db.ticket(id).repo, null, `${id}: no repository guessed`);
    assert.ok(!schedule(db, L).some(p => p.ticket.id === id), `${id}: it starts no run`);
    assert.deepEqual(holdReason(db, db.ticket(id)), { code: 'tworepos', text: why });
  }
  assert.equal(db.keyed('split:').length, 0);
  assert.equal(db.openQuestionIds().length, 0, 'not asked which repository');
  assert.equal(explainer(db, L)(db.ticket('O-1')), why, 'the one reason he reads');
});

test('a top ticket whose text names two repositories is never split', async () => {
  const db = board(['S', null, { body: 'Change web and api together.' }]);
  await unstick(db, L, { tracker: local({ db }) }, rules);
  await unstick(db, L, { tracker: local({ db }) }, rules);
  assert.equal(db.children('S').length, 0);
  assert.equal(db.keyed('split:').length, 0);
});

test('a top ticket that names no repository asks for one repository; an answer naming two sets the first', async () => {
  const db = board(['S', null]);
  const tracker = local({ db });
  await unstick(db, L, { tracker }, rules);
  assert.match(db.openQuestion('S').body.text, /Which repository is/);
  assert.notEqual(db.openQuestion('S').body.multi, true);
  answer(db, 'S', { round: 1, text: 'api, web' });
  await unstick(db, L, { tracker }, rules);
  assert.equal(db.children('S').length, 0);
  assert.equal(db.ticket('S').repo, 'api');
});

test('children added by hand close an open "which repository" question with a note, and lift its hold', async () => {
  const db = board(['S', null]);
  await unstick(db, L, {}, rules);
  assert.ok(db.openQuestion('S'));
  db.upsertTicket({ id: 'S-1', parent: 'S', source: 'local', title: 'S-1', job: 'build', repo: 'web', blockers: [] });
  db.upsertTicket({ id: 'S', source: 'local', job: 'review' });
  await unstick(db, L, {}, rules);
  assert.equal(db.openQuestion('S'), null);
  assert.match(db.keyed('settled:S:').at(-1).body.text, /1 child ticket/);
});
