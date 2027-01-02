// What each proof line that is not met waits on (src/waiting.mjs): the proof check writes the rows on every check, code's rows from
// what code knows and the agent's rows from its answer when it is asked, and GET /api/waiting serves them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { parseResult } from '../adapters/agent/result.mjs';
import { PROOF_JOB, PROOF_RUNBOOK } from '../src/proof-read.mjs';
import { STATE, nextRun, readAnswer, askWaits, saveModel, keepWaits, waitingView, linkOf } from '../src/waiting.mjs';
import { filed } from './fixtures/filed.mjs';
import { typedProof } from './fixtures/proof.mjs';

const MIN = 60_000, HOUR = 60 * MIN, T0 = Date.UTC(2026, 11, 20, 15); // a Sunday, 15:00 UTC
const REVIEW = { id: 'review', steps: [{ id: 'wait', kind: 'wait', until: 'never' }] };
const DAY = 24 * HOUR;
const JUDGED = typedProof({ target: { comparison: '>=', number: 3, unit: 'count' }, trigger: { type: 'clock', every: 1, unit: 'days' } }); // a faster clock is locked while a build ticket is open
const plain = r => r.what.replace(/ \[.*\]$/, '');
const DISK = typedProof({ target: { comparison: '>=', number: 10, unit: 'percent' }, trigger: { type: 'clock', every: 5, unit: 'minutes' }, source: { type: 'command', command: 'printf 3', read: 'the free disk percent', select: 'number' }, readOn: 'engine Mac' });
const NEXT = 'The next check of this line';
const rowsOf = (db, key = 'G:1') => waitingView(db).lines[key]?.rows ?? [];
const own = (db, key) => rowsOf(db, key).filter(r => r.what !== NEXT); // without the next check, which every line with a clock has

// One open outcome G with one proof line that is not met, one open build ticket under it and one done; `answer` is the agent's answer.
function world({ answer = () => ({}), proof = JUDGED, slots = 2 } = {}) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal G', body: '## Done when\n- Posts have 3 reads' });
  db.setTypedProof('G', 1, proof);
  db.upsertTicket({ id: 'G-s1', source: 's', parent: 'G', outcome: 'G', job: 'build', intent: 'closed', repo: 'r', line: 1, title: 'Build line 1' });
  db.upsertTicket({ id: 'G-b', source: 's', parent: 'G', outcome: 'G', job: 'build', intent: 'open', repo: 'r', line: 1, title: 'Post the reads' });
  filed(db, 'G');
  const calls = [];
  const adapters = { tracker: local({ db }) };
  adapters.agent = { run: async a => { calls.push(a); return { ...parseResult(`RESULT: ${JSON.stringify({ status: 'done', result: 'read', checkIns: a.outputs.due.proofs.map(p => ({ line: p.line, unread: true, reason: 'the page is not there yet', method: 'read' })), ...answer(a, calls.length) })}`), proof: { sessionId: `s${calls.length}`, turns: 1 } }; } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots }], slots: 2, runbooks: { [PROOF_JOB]: structuredClone(PROOF_RUNBOOK), review: REVIEW }, code, waits: { ...waits, never: async () => false }, adapters, log: () => {} });
  const pass = async (n = 3) => { for (let i = 0; i < n; i++) { await c.tick(); await c.settle(); } };
  return { db, clock, calls, pass };
}
const checks = (db, id = 'G') => db.runsOf(id).filter(r => r.job === PROOF_JOB);
const reads = { 'G:1': { blocked: false, rows: [{ what: 'Reads get posted', ticket: 'G-b', line: 1 }, { what: 'A guess', file: null, url: null }] } };

test('a ticket that waits for the outcome is never named as what the outcome waits on', () => {
  const { db } = world();
  db.upsertTicket({ id: 'L', source: 's', job: 'review', intent: 'open', title: 'Later goal', body: '## Done when\n- It is live', blockers: ['G'] });
  db.upsertTicket({ id: 'L-1', source: 's', parent: 'L', outcome: 'L', job: 'build', intent: 'open', repo: 'r', line: 1, title: 'Build the later page' });
  db.upsertTicket({ id: 'L-2', source: 's', parent: 'L', outcome: 'L', job: 'build', intent: 'open', repo: 'r', line: 1, title: 'After the page', blockers: ['L-1'] });
  db.upsertTicket({ id: 'N', source: 's', job: 'review', intent: 'open', title: 'Another goal', body: '## Done when\n- It runs' });
  db.upsertTicket({ id: 'N-1', source: 's', parent: 'N', outcome: 'N', job: 'build', intent: 'open', repo: 'r', line: 1, title: 'Free work' });
  db.addCheckIns('G', 1, [{ unread: true, reason: 'the source could not be read: /bin/sh exited 1: only 4 of 10 published notes have run yet', made: T0 }]);
  const f = askWaits(db, db.ticket('G'));
  assert.deepEqual(f.lines[0].sameRepo.map(t => t.id), ['N-1'], 'the later work, direct or through its outcome, is left out');
  saveModel(db, db.ticket('G'), { waitingOn: { 'G:1': { blocked: true, rows: [{ what: 'The later page', ticket: 'L-1' }] } } }, f);
  keepWaits(db, 'G');
  assert.deepEqual(own(db).map(r => r.what), ['Post the reads', '6 more published notes (4 of 10 so far)'], 'the open ticket of the line and what is still to come; never the later page');
});

test('a ticket the kept answer named goes on the next check once it waits for the outcome', () => {
  const { db } = world();
  const later = blockers => db.upsertTicket({ id: 'L', source: 's', job: 'review', intent: 'open', title: 'Later goal', body: '## Done when\n- It is live', blockers });
  later([]);
  db.upsertTicket({ id: 'L-1', source: 's', parent: 'L', outcome: 'L', job: 'build', intent: 'open', repo: 'r', line: 1, title: 'Later page' });
  db.addCheckIns('G', 1, [{ unread: true, reason: 'the source could not be read: only 4 of 10 published notes have run yet', made: T0 }]);
  const f = askWaits(db, db.ticket('G'));
  saveModel(db, db.ticket('G'), { waitingOn: { 'G:1': { blocked: false, rows: [{ what: 'The later page', ticket: 'L-1' }] } } }, f);
  keepWaits(db, 'G');
  assert.ok(own(db).some(r => r.ticket === 'L-1'), 'it is named while it waits for nothing');
  later(['G']);
  keepWaits(db, 'G');
  assert.equal(own(db).some(r => r.ticket === 'L-1'), false);
  assert.ok(own(db).some(r => r.ticket === 'G-b'), 'the other rows stay');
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
  const { db } = world();
  const f = askWaits(db, db.ticket('G'));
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


test('code writes the rows of an unmet line on every check; the row of an off work stream is added by the view, and a closed outcome keeps none', () => {
  const { db } = world();
  keepWaits(db, 'G');
  assert.deepEqual(own(db).map(r => [r.what, r.ticket, r.line, r.state]), [['Post the reads', 'G-b', 1, STATE.new]]);
  assert.equal(rowsOf(db).at(-1).what, NEXT, 'the next check comes last, with its time');
  db.upsertTicket({ id: 'G-c', source: 's', parent: 'G', outcome: 'G', job: 'build', intent: 'open', repo: 'r', line: 1, title: 'More work' });
  keepWaits(db, 'G');
  assert.deepEqual(own(db).map(r => r.ticket), ['G-b', 'G-c'], 'the next check shows the new ticket');
  assert.deepEqual(waitingView(db, { off: () => 'Main' }).lines['G:1'].rows.map(r => r.what), ['The Main work stream is off, so nothing starts', 'Post the reads', 'More work', NEXT]);
  assert.equal(rowsOf(db).some(r => /is off/.test(r.what)), false, 'the off row is never kept');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'closed', title: 'Goal G', body: '## Done when\n- Posts have 3 reads' });
  keepWaits(db, 'G');
  assert.equal(db.kv('waiting:ans:G'), null, 'nothing is left for a closed outcome');
  assert.deepEqual(waitingView(db).lines, {});
});

test('the agent is asked only when there is no answer, the facts changed, a named time passed or a named ticket closed', () => {
  const { db, clock } = world();
  const ask = () => askWaits(db, db.ticket('G'));
  const keep = rows => { db.kvDelete('waiting:model:G'); saveModel(db, db.ticket('G'), { waitingOn: { 'G:1': { blocked: false, rows } } }, ask()); keepWaits(db, 'G'); };
  assert.ok(ask(), 'no answer yet');
  keep([{ what: 'Reads get posted', ticket: 'G-b', line: 1 }, { what: 'A later run', url: 'https://github.com/o/r/releases/tag/v1', estimate: new Date(T0 + 3 * HOUR).toISOString(), repeats: 'every 3 hours' }]);
  assert.equal(ask(), null, 'answered');
  clock.now += 5 * HOUR - 3 * HOUR;
  assert.equal(ask(), null, 'time alone asks nothing');
  db.upsertTicket({ id: 'G-c', source: 's', parent: 'G', outcome: 'G', job: 'build', intent: 'open', repo: 'r', line: 1, title: 'More work' });
  assert.ok(ask(), 'the facts changed');
  keep([{ what: 'Reads get posted', ticket: 'G-b', line: 1 }]);
  assert.equal(ask(), null);
  clock.now = T0 + 3 * HOUR + MIN;
  keep([{ what: 'A later run', url: 'https://github.com/o/r/releases/tag/v1', estimate: new Date(clock.now + HOUR).toISOString(), repeats: 'every 3 hours' }]);
  clock.now += HOUR + MIN;
  assert.ok(ask(), 'the named time passed');
  keep([{ what: 'Reads get posted', ticket: 'G-b', line: 1 }]);
  db.upsertTicket({ id: 'G-b', source: 's', parent: 'G', outcome: 'G', job: 'build', intent: 'closed', repo: 'r', line: 1, title: 'Post the reads' });
  assert.ok(ask(), 'the named ticket closed (its open ticket also left the facts)');
  keepWaits(db, 'G');
  assert.equal(rowsOf(db).some(r => r.ticket === 'G-b'), false, 'a closed ticket is not shown even before the agent is asked again');
});

test('a check that has an agent gets the waits in the same session, and its answer is kept with code\'s rows; the next check asks nothing new', async () => {
  const w = world({ answer: (a, n) => (a.outputs.due.waits ? { waitingOn: { 'G:1': { blocked: false, rows: [{ what: 'Reads get posted', ticket: 'G-b', line: 1 }, { what: 'Made up', file: null }, { what: 'The nightly release', url: 'https://github.com/o/r/releases' }] } } } : {}) });
  await w.pass();
  assert.deepEqual(w.calls, [], 'not due before its clock');
  w.clock.now = T0 + DAY;
  await w.pass();
  assert.equal(w.calls.length, 1, 'one session reads the proof and names the waits');
  assert.deepEqual(w.calls[0].outputs.due.waits.lines.map(l => l.key), ['G:1']);
  assert.deepEqual(rowsOf(w.db).map(plain), ['Post the reads', 'The nightly release', NEXT], 'the ticket comes once, from code');
  assert.equal(rowsOf(w.db).at(-1).expected, T0 + 2 * DAY, 'the next check has its time, worked out by code');
  w.clock.now = T0 + 2 * DAY;
  await w.pass();
  assert.equal(checks(w.db).length, 2);
  assert.equal(w.calls[1].outputs.due.waits, undefined, 'nothing changed: the second check asks nothing');
  assert.equal(rowsOf(w.db).at(-1).expected, T0 + 3 * DAY, 'the rows are refreshed on every check');
  assert.ok(rowsOf(w.db).some(r => r.what === 'The nightly release'), 'the answer stays');
});

test('a check code reads, with no run of its own, leaves one run for the agent when the waits are due, once', async () => {
  const w = world({ proof: DISK, answer: a => ({ waitingOn: { 'G:1': { blocked: false, rows: [{ what: 'Reads get posted', ticket: 'G-b', line: 1 }] } } }) });
  await w.pass();
  w.clock.now = T0 + 5 * MIN;
  await w.pass();
  assert.equal(w.db.checkIns('G', 1)[0].value, 3, 'code read the command');
  assert.deepEqual(rowsOf(w.db).map(plain), ['Post the reads', NEXT], 'its rows are written by the same pass, before any agent');
  assert.equal(checks(w.db).length, 1, 'the same check went on in one run for the waits');
  const asked = () => w.calls.filter(a => a.step.id === 'read' && a.outputs.due.waits); // the read step, not the why step after it
  assert.deepEqual(asked()[0].outputs.due.proofs, [], 'the agent reads no proof');
  assert.equal(asked().length, 1);
  w.clock.now = T0 + 10 * MIN;
  await w.pass();
  assert.equal(w.db.checkIns('G', 1).length, 2, 'the next code read is made');
  assert.equal(asked().length, 1, 'and it asks for the waits no second time: the answer stands');
});

test('a work stream with no slot reads nothing, yet its lines get their rows again on each check, and no agent is asked', async () => {
  const w = world({ slots: 0, answer: () => { throw new Error('no agent'); } });
  await w.pass();
  w.clock.now = T0 + DAY;
  w.db.upsertTicket({ id: 'G-c', source: 's', parent: 'G', outcome: 'G', job: 'build', intent: 'open', repo: 'r', line: 1, title: 'More work' });
  await w.pass();
  assert.deepEqual(w.calls, []);
  assert.equal(w.db.checkIns('G', 1).at(-1)?.skipped, 'stream paused');
  assert.deepEqual(own(w.db).map(r => r.ticket), ['G-b', 'G-c']);
});

test('an open run of the removed waiting job, left by an older engine, ends cleanly on startup and a tick', async () => {
  for (const state of ['running', 'waiting']) {
    const w = world();
    assert.ok(w.db.startRun({ id: `G#waiting-1-${state}`, ticket: 'G', job: 'waiting', ttl: 3600_000, runbook: { id: 'waiting', steps: [{ id: 'ask', kind: 'agent' }] } }));
    if (state === 'waiting') w.db.setStep(`G#waiting-1-${state}`, 'waiting/ask', 'waiting', { until: { kind: 'time', at: T0 + HOUR } });
    await w.pass();
    const r = w.db.run(`G#waiting-1-${state}`);
    assert.ok(!['running', 'waiting', 'interrupted', 'cancelling'].includes(r.state), `${state}: the old run is ended, not ${r.state}`);
  }
});

test('the names the waits are kept under are declared', async () => {
  const { ownerOfKey, checkFamilies } = await import('../src/db.mjs');
  for (const name of ['waiting:ans:G', 'waiting:model:G']) assert.equal(ownerOfKey(name)?.owner, 'src/waiting.mjs', name);
  checkFamilies();
});
