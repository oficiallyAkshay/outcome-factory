// One miss files one fix (src/fixes.mjs coveredBy, linkLine). Two Done-when lines can miss for one cause: the factory filed a near-copy
// of an open fix under the second line and built both. Before a proof miss or an outcome review files a fix, it is compared with
// every open build ticket of the whole outcome, not only of its own line: one that already covers the cause takes the second line,
// and nothing new is filed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { PROOF_JOB, PROOF_RUNBOOK } from '../src/proof-read.mjs';
import { nearCopy, coveredBy } from '../src/fixes.mjs';
import { filed, isSession } from './fixtures/filed.mjs';
import { parseResult } from '../adapters/agent/result.mjs';

const MIN = 60_000, HOUR = 60 * MIN, T0 = Date.UTC(2026, 11, 20, 15);
const LINES = '## Done when\n- The desk restarts on a merge [restarts]\n- The canary stop clears [canary]';
const WAIT = { id: 'review', steps: [{ id: 'wait', kind: 'wait', until: 'never' }] };
const proof = name => ({ target: { comparison: '>=', number: 1, unit: 'count' }, window: null, trigger: { type: 'clock', every: 1, unit: 'hours' }, source: { type: 'judged-text', text: name, question: `How many ${name}?`, evidence: [{ type: 'command', command: 'od -An -N8 -tx1 /dev/urandom', read: 'a new value on every read', select: 'number' }] }, readOn: 'engine Mac' });
const down = { unread: true, reason: 'the desk answered 503' };
const body = 'The desk keeps the old build after a merge, so the canary stop stays.\n\nDone when:\n- A merge restarts the desk';

// One open outcome with two proof lines. `read(line, n)` is the check-in of each line; the why step answers `why`.
function proofWorld({ read, why }) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal G', body: LINES });
  db.setTypedProof('G', 1, proof('desk restarts'));
  db.setTypedProof('G', 2, proof('canary clears'));
  filed(db, 'G');
  const calls = [], adapters = { tracker: local({ db }) };
  adapters.agent = { run: async a => {
    calls.push(a);
    const made = new Date(clock.now).toISOString();
    const said = a.step.id === 'read' ? { status: 'done', result: 'read', checkIns: a.outputs.due.proofs.map(p => ({ line: p.line, made, ...read(p.line, calls.length) })) }
      : { status: 'done', result: 'why', why: why(a) };
    return { ...parseResult(`RESULT: ${JSON.stringify(said)}`), proof: { sessionId: `s${calls.length}`, turns: 2 } };
  } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 2 }], slots: 2, runbooks: { [PROOF_JOB]: structuredClone(PROOF_RUNBOOK), review: WAIT }, code, waits: { ...waits, never: async () => false }, adapters, log: () => {} });
  const pass = async (n = 3) => { for (let i = 0; i < n; i++) { await c.tick(); await c.settle(); } };
  const hour = async () => { clock.now += HOUR; await pass(); };
  return { db, calls, pass, hour };
}
const work = db => db.children('G').filter(t => t.job === 'build' && !isSession(t));
const linesOf = t => [t.line].flat();
const notes = db => db.entries('G', 'note').filter(e => e.key.startsWith('proofwhy:')).map(e => e.body.text).join('\n');
const pick = (line, title, more = {}) => ({ line, pick: 'work', reason: 'the restart hook never runs', ticket: { title, body }, ...more });

test('two lines miss for one cause in one proof check: one fix is filed, and the second line is linked to it', async () => {
  const w = proofWorld({ read: () => down, why: () => [pick(1, 'Restart the desk on merge and clear the canary stop'), pick(2, 'Restart the desk on a merge, and clear the canary stop')] });
  await w.pass();
  await w.hour();
  const [fix, ...more] = work(w.db);
  assert.ok(fix, 'the first line files its fix');
  assert.equal(more.length, 0, `one cause files one ticket, never a near-copy (${more.map(t => t.title).join('; ')})`);
  assert.deepEqual(linesOf(w.db.ticket(fix.id)), [1, 2], 'the second line is linked to that ticket');
  assert.match(notes(w.db), new RegExp(`Line 2 is red[^\\n]*${fix.id} is open in this outcome and already covers the cause, so nothing new is filed`));
  await w.pass();
  assert.deepEqual(w.db.lines('G').map(l => l.mark?.state), ['locked', 'locked'], 'both proofs wait for the one fix');
});

test('a line that misses later for the cause of an open fix under another line files nothing: the session names the ticket', async () => {
  let seen = null;
  const w = proofWorld({ read: (line, n) => (line === 1 || n > 2 ? down : { value: 0 }),
    why: a => a.outputs.count.red.map(r => (r.line === 1 ? pick(1, 'Restart the desk on merge')
      : (seen = r.outcomeOpen, pick(2, 'Clear the stop file of the canary', { covered: r.outcomeOpen[0]?.id })))) });
  await w.pass();
  await w.hour();
  const [fix] = work(w.db);
  assert.deepEqual(linesOf(fix), [1], 'line 1 alone is red at first');
  await w.hour();
  assert.deepEqual(seen?.map(t => [t.id, t.lines]), [[fix.id, [1]]], 'the why step is shown the open tickets of the whole outcome, with their lines');
  assert.equal(work(w.db).length, 1, 'no second ticket for the cause the open one covers');
  assert.deepEqual(linesOf(w.db.ticket(fix.id)), [1, 2]);
});

test('a pick that names the line whose ticket covers it files one ticket for both, however the titles read', async () => {
  const w = proofWorld({ read: () => down, why: () => [pick(1, 'Clear the stop file of the canary', { covered: 2 }), pick(2, 'Restart the desk on merge')] });
  await w.pass();
  await w.hour();
  const all = work(w.db);
  assert.deepEqual(all.map(t => t.title.replace(/ \[.*$/, '')), ['Restart the desk on merge']);
  assert.deepEqual(linesOf(all[0]), [1, 2]);
});

test('two lines that miss for two causes still file two fixes, and a cover that names no open ticket of the outcome is not taken', async () => {
  const w = proofWorld({ read: () => down, why: () => [pick(1, 'Restart the desk on merge'), pick(2, 'Give the canary its own stop file', { covered: 'NOPE-1' })] });
  await w.pass();
  await w.hour();
  assert.deepEqual(work(w.db).map(linesOf), [[1], [2]]);
});

// ---- The outcome review -------------------------------------------------------------------------------------------------
const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };
const judged = [{ line: 2, result: 'not met', value: 'the stop file is still there', evidence: 'a merge on the desk' }];

// Line 1 has an open fix (FIX1); line 2's own ticket is done, so the line review judges line 2 and files `tickets`.
function reviewWorld(tickets) {
  const db = open(':memory:');
  const adapters = { tracker: local({ db }), agent: { run: async () => ({ status: 'done', result: 'Line 2 is not met.', verdict: 'more', lines: judged, tickets }) } };
  const { code, waits } = builtins(adapters, { repos: ['desk'] });
  db.upsertTicket({ id: 'G', source: 's', title: 'The desk follows main', job: 'review', intent: 'open', body: LINES });
  db.upsertTicket({ id: 'FIX1', source: 's', parent: 'G', job: 'build', intent: 'open', repo: 'desk', line: 1, title: 'Restart the desk on merge and clear the canary stop [restarts]' });
  db.upsertTicket({ id: 'S2', source: 's', parent: 'G', job: 'build', intent: 'closed', repo: 'desk', line: 2, title: 'Add the canary stop' });
  db.startRun({ id: 'G#1', ticket: 'G', job: 'review' });
  const go = () => runJob(db, { run: 'G#1', runbook: REVIEW, ticket: db.ticket('G'), adapters, code, waits, rules: { repos: ['desk'] } });
  return { db, go, made: () => db.children('G').filter(t => !['FIX1', 'S2'].includes(t.id)) };
}

test('a review\'s fix for a second line that is a near-copy of an open ticket of the outcome files nothing, and that ticket takes the line', async () => {
  const { db, go, made } = reviewWorld([{ title: 'Restart the desk on a merge and clear the canary stop', body, line: 2, repo: 'desk' }]);
  const res = await go();
  assert.equal(res.state, 'done', res.error);
  assert.deepEqual(made().map(t => t.title), [], 'no near-copy is filed');
  assert.deepEqual(linesOf(db.ticket('FIX1')), [1, 2], 'line 2 is linked to the open ticket');
  assert.match(db.entries('G', 'note').map(e => e.body.text).join('\n'), /FIX1 is open in this outcome and already covers the cause/);
});

test('a review names the open ticket that covers its finding, and files what no open ticket covers', async () => {
  const other = { title: 'Show the canary state on the desk page', body, line: 2, repo: 'desk' };
  const { db, go, made } = reviewWorld([{ title: 'Clear the stop file of the canary', body, line: 2, repo: 'desk', covered: 'FIX1' }, other]);
  const res = await go();
  assert.equal(res.state, 'done', res.error);
  assert.deepEqual(made().map(t => t.title.replace(/ \[.*$/, '')), [other.title]);
  assert.deepEqual(linesOf(db.ticket('FIX1')), [1, 2]);
});

test('a near-copy shares most of its words; another number, another repository or a closed ticket is no cover', () => {
  assert.ok(nearCopy('Fix: Keep the engine memory between passes [memory]', 'Keep engine memory between two passes [passes]'));
  assert.ok(!nearCopy('Restart the desk on merge', 'Restart the phone on merge'), 'one word of four differs');
  assert.ok(!nearCopy('Try round 2 of the reads count on the desk page', 'Try round 3 of the reads count on the desk page'), 'another number is other work');
  assert.ok(!nearCopy('Fix it', 'Fix it'), 'too few words to compare');
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal G', body: LINES });
  db.upsertTicket({ id: 'H', source: 's', parent: 'G', job: 'review', intent: 'open', line: 1, title: 'Fix the desk findings' });
  db.upsertTicket({ id: 'DEEP', source: 's', parent: 'H', job: 'build', intent: 'open', repo: 'desk', title: 'Restart the desk on merge' });
  db.upsertTicket({ id: 'DONE', source: 's', parent: 'G', job: 'build', intent: 'closed', repo: 'desk', line: 1, title: 'Clear the canary stop on a merge' });
  assert.equal(coveredBy(db, 'G', { title: 'Restart the desk on a merge' }), 'DEEP', 'a ticket at any depth of the outcome counts');
  assert.equal(coveredBy(db, 'G', { title: 'Restart the desk on a merge', repo: 'phone' }), null, 'another repository is other work');
  assert.equal(coveredBy(db, 'G', { title: 'Clear the canary stop on a merge' }), null, 'a closed ticket covers nothing');
  assert.equal(coveredBy(db, 'G', { title: 'Anything', covered: 'DONE' }), null);
});
