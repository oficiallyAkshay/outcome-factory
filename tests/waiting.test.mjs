// What each proof line that is not met waits on (src/waiting.mjs): one side run of the job `waiting` asks for an outcome, code checks
// and keeps the rows, and GET /api/waiting serves the kept answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { parseResult } from '../adapters/agent/result.mjs';
import { WAITING_JOB, WAITING_RUNBOOK, STATE, AGAIN_MS, STALE_MS, nextRun, readAnswer, keepAnswer, dueNow, printOf, waitingFacts, waitingView, linkOf } from '../src/waiting.mjs';
import { typedProof } from './fixtures/proof.mjs';

const MIN = 60_000, HOUR = 60 * MIN, T0 = Date.UTC(2026, 11, 20, 15); // a Sunday, 15:00 UTC
const REVIEW = { id: 'review', steps: [{ id: 'wait', kind: 'wait', until: 'never' }] };

// One open outcome G with one proof line that is not met, one open build ticket under it and one done.
function world({ answer = () => ({ waitingOn: {} }), mode = 'live' } = {}) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal G', body: '## Done when\n- Posts have 3 reads' });
  db.setTypedProof('G', 1, typedProof({ target: { comparison: '>=', number: 3, unit: 'count' } }));
  db.upsertTicket({ id: 'G-s1', source: 's', parent: 'G', outcome: 'G', job: 'build', intent: 'closed', repo: 'r', line: 1, title: 'Build line 1' });
  db.upsertTicket({ id: 'G-b', source: 's', parent: 'G', outcome: 'G', job: 'build', intent: 'open', repo: 'r', line: 1, title: 'Post the reads' });
  const calls = [];
  const adapters = { tracker: local({ db }) };
  adapters.agent = { run: async a => { calls.push(a); return { ...parseResult(`RESULT: ${JSON.stringify({ status: 'done', result: 'named', ...answer(a, calls.length) })}`), proof: { sessionId: `s${calls.length}`, turns: 1 } }; } };
  const make = () => {
    const { code, waits } = builtins(adapters);
    return createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 2, mode }], slots: 2, runbooks: { [WAITING_JOB]: structuredClone(WAITING_RUNBOOK), review: REVIEW }, code, waits: { ...waits, never: async () => false }, adapters, log: () => {} });
  };
  let c = make();
  const pass = async (n = 3) => { for (let i = 0; i < n; i++) { await c.tick(); await c.settle(); } };
  return { db, clock, calls, pass, restart: () => { c = make(); } };
}
const asks = (db, id = 'G') => db.runsOf(id).filter(r => r.job === WAITING_JOB);

test('a ticket that waits for the outcome is never named as what the outcome waits on', async () => {
  const { db } = world();
  db.upsertTicket({ id: 'L', source: 's', job: 'review', intent: 'open', title: 'Later goal', body: '## Done when\n- It is live', blockers: ['G'] });
  db.upsertTicket({ id: 'L-1', source: 's', parent: 'L', outcome: 'L', job: 'build', intent: 'open', repo: 'r', line: 1, title: 'Build the later page' });
  db.upsertTicket({ id: 'L-2', source: 's', parent: 'L', outcome: 'L', job: 'build', intent: 'open', repo: 'r', line: 1, title: 'After the page', blockers: ['L-1'] });
  db.upsertTicket({ id: 'N', source: 's', job: 'review', intent: 'open', title: 'Another goal', body: '## Done when\n- It runs' });
  db.upsertTicket({ id: 'N-1', source: 's', parent: 'N', outcome: 'N', job: 'build', intent: 'open', repo: 'r', line: 1, title: 'Free work' });
  db.addCheckIns('G', 1, [{ unread: true, reason: 'the source could not be read: /bin/sh exited 1: only 4 of 10 published notes have run yet', made: T0 }]);
  const f = (await waitingFacts(db)).get('G');
  assert.deepEqual(f.lines[0].sameRepo.map(t => t.id), ['N-1'], 'the later work, direct or through its outcome, is left out');
  const lines = readAnswer({ waitingOn: { 'G:1': { blocked: true, rows: [{ what: 'The later page', ticket: 'L-1' }] } } }, f);
  const kept = keepAnswer(db, f, lines);
  assert.deepEqual(kept['G:1'], { blocked: false, rows: [{ what: '6 more published notes (4 of 10 so far)', url: null, ticket: null, line: null, state: null, expected: null, exact: false, resolves: [] }] }, 'the count says what is still to come');
});

test('the clock time comes from the declared schedule, never from the model', () => {
  assert.equal(nextRun({ at: ['09:30'], tz: 'UTC' }, T0), Date.UTC(2026, 11, 21, 9, 30), 'the next start after now');
  assert.equal(nextRun({ at: ['16:00', '09:30'], tz: 'UTC' }, T0), Date.UTC(2026, 11, 20, 16), 'the times are sorted');
  assert.equal(nextRun({ at: ['09:30'], tz: 'UTC', runs: 2 }, T0), Date.UTC(2026, 11, 22, 9, 30), 'a job that needs two runs gives the second');
  assert.equal(nextRun({ at: ['09:00'], days: ['Wed'], tz: 'America/New_York' }, T0), Date.UTC(2026, 11, 23, 14), 'a weekly job in its own zone');
  assert.equal(nextRun(null, T0), null);
  assert.equal(nextRun({ at: ['25:00'], tz: 'UTC' }, T0), null, 'no real time, no time');
});

test('a row needs a real link or a ticket of the facts; a time is kept only from a schedule in a file that is there, or an estimate ahead', async () => {
  const w = world();
  const f = (await waitingFacts(w.db)).get('G');
  assert.deepEqual(f.lines.map(l => [l.key, l.openTickets.map(t => t.id)]), [['G:1', ['G-b']]], 'the open ticket goes with the line; the done one does not');
  const repo = { path: '/repo', github: 'o/r' }, exists = p => p === '/repo/jobs/cron.txt';
  const lines = readAnswer({ waitingOn: { 'G:1': { blocked: true, rows: [
    { what: 'The nightly count', file: 'jobs/cron.txt:4', schedule: { at: ['09:30'], tz: 'UTC' }, estimate: '2020-01-01T00:00:00Z', job: 'count', runsOn: 'a cloud host' },
    { what: 'Reads get posted', ticket: 'G-b', line: 1 },
    { what: 'Something made up', file: 'nope.txt', expected: T0 + HOUR },
    { what: 'A ticket not in the facts', ticket: 'X-9' },
    { what: 'A release', url: 'https://github.com/o/r/releases/tag/v1', estimate: new Date(T0 + 2 * HOUR).toISOString(), repeats: 'every 2 hours' },
    { what: 'Outside the repository', file: '../etc/passwd' },
  ] } } }, f, { repo, now: T0, exists });
  const rows = lines['G:1'].rows;
  assert.deepEqual(rows.map(r => r.what), ['The nightly count', 'Reads get posted', 'A release'], 'rows with no real link or known ticket are thrown away');
  assert.equal(rows[0].url, 'https://github.com/o/r/blob/HEAD/jobs/cron.txt#L4');
  assert.deepEqual([rows[0].expected, rows[0].exact, rows[0].schedule], [Date.UTC(2026, 11, 21, 9, 30), true, 'every day 9:30 AM UTC'], 'the time is worked out by code');
  assert.deepEqual([rows[1].ticket, rows[1].line, rows[1].state, rows[1].url], ['G-b', 1, 'n', null]);
  assert.deepEqual([rows[2].expected, rows[2].exact, rows[2].schedule], [T0 + 2 * HOUR, false, 'every 2 hours'], 'an estimate ahead is approximate');
  assert.equal(lines['G:1'].blocked, true);
  assert.equal(linkOf({ url: 'https://example.com/x' }, null), null, 'only a GitHub address counts as a link');
  assert.throws(() => readAnswer({ result: 'x' }, f), /no "waitingOn" object/);
});

test('an outcome is asked again only when its facts change, a named time passes, a named ticket closes, or 6 hours pass; never twice in 30 minutes', async () => {
  const w = world(), { db, clock } = w;
  const f = () => waitingFacts(db).then(m => m.get('G'));
  assert.equal(dueNow(db, await f()), true, 'never asked');
  keepAnswer(db, await f(), { 'G:1': { blocked: false, rows: [{ what: 'Reads get posted', ticket: 'G-b', url: null, expected: T0 + 3 * HOUR, exact: false, resolves: [] }] } });
  assert.equal(dueNow(db, await f()), false, 'just asked');
  db.upsertTicket({ id: 'G-c', source: 's', parent: 'G', outcome: 'G', job: 'build', intent: 'open', repo: 'r', line: 1, title: 'More work' });
  assert.equal(dueNow(db, await f()), false, 'changed facts wait out the 30 minutes');
  clock.now = T0 + AGAIN_MS;
  assert.equal(dueNow(db, await f()), true, 'changed facts after 30 minutes');
  keepAnswer(db, await f(), { 'G:1': { blocked: false, rows: [{ what: 'Reads get posted', ticket: 'G-b', url: null, expected: T0 + 3 * HOUR, exact: false, resolves: [] }] } });
  clock.now += AGAIN_MS;
  assert.equal(dueNow(db, await f()), false, 'nothing changed');
  clock.now = T0 + 3 * HOUR + MIN;
  assert.equal(dueNow(db, await f()), true, 'the named time passed');
  keepAnswer(db, await f(), { 'G:1': { blocked: false, rows: [{ what: 'Reads get posted', ticket: 'G-b', url: null, expected: null, exact: false, resolves: [] }] } });
  clock.now += AGAIN_MS;
  assert.equal(dueNow(db, await f()), false);
  db.upsertTicket({ id: 'G-b', source: 's', parent: 'G', outcome: 'G', job: 'build', intent: 'closed', repo: 'r', line: 1, title: 'Post the reads' });
  const kept = db.kvJson('waiting:ans:G');
  db.kvJson('waiting:ans:G', { ...kept, print: printOf((await f()).lines) });
  assert.equal(dueNow(db, await f()), true, 'the named ticket closed');
  keepAnswer(db, await f(), { 'G:1': { blocked: false, rows: [] } });
  clock.now += STALE_MS - MIN;
  assert.equal(dueNow(db, await f()), false);
  clock.now += MIN;
  assert.equal(dueNow(db, await f()), true, 'six hours with nothing changed');
});

test('one side run asks for the outcome beside its review; the answer is kept, served and not asked again after a restart', async () => {
  const w = world({ answer: () => ({ waitingOn: { 'G:1': { blocked: false, rows: [{ what: 'Reads get posted', ticket: 'G-b', line: 1 }, { what: 'A guess', file: null, url: null }] } } }) });
  assert.ok(w.db.startRun({ id: 'G#review-1', ticket: 'G', job: 'review', runbook: REVIEW }), 'the outcome\'s own run is open');
  await w.pass();
  assert.equal(asks(w.db).length, 1, 'one waiting run');
  assert.equal(asks(w.db)[0].state, 'done');
  assert.ok(w.db.runsOf('G').some(r => r.job === 'review' && r.state !== 'done'), 'beside the outcome\'s own review run');
  assert.deepEqual(w.calls[0].outputs.facts.lines.map(l => l.key), ['G:1'], 'the agent gets the facts of the line');
  const view = waitingView(w.db);
  assert.equal(view.made, T0);
  assert.deepEqual(view.lines['G:1'].rows.map(r => [r.what, r.ticket, r.state]), [['Reads get posted', 'G-b', STATE[w.db.ticket('G-b').stage]]], 'the made-up row is thrown away; the ticket\'s stage is read as it is now');
  w.restart();
  w.clock.now = T0 + 2 * HOUR;
  await w.pass();
  assert.equal(w.calls.length, 1, 'a restart asks nothing again');
});

test('a work stream that is off still gets its waits worked out, under a row that says it is off', async () => {
  const w = world({ mode: 'off', answer: () => ({ waitingOn: { 'G:1': { blocked: false, rows: [{ what: 'Reads get posted', ticket: 'G-b', line: 1 }] } } }) });
  await w.pass();
  assert.equal(w.calls.length, 1);
  assert.deepEqual(waitingView(w.db).lines['G:1'].rows.map(r => [r.what, r.ticket]), [['The main work stream is off, so nothing starts', null], ['Reads get posted', 'G-b']]);
});

test('a kept "stream is off" row is not served once the stream is on, and its outcome is asked at once', async () => {
  const w = world(), { db } = w;
  const f = (await waitingFacts(db)).get('G');
  db.kvJson('waiting:ans:G', { at: T0, print: 'old', lines: { 'G:1': { blocked: false, rows: [{ what: 'The main work stream is off, so nothing starts' }] } } });
  assert.deepEqual(waitingView(db).lines['G:1'].rows, []);
  assert.equal(dueNow(db, f), true);
});
