// A fault fix the engine filed stays open after its merge until the fault is shown gone (src/fault-watch.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { holdReason } from '../src/router.mjs';
import { watchingLabel, watchFix, endFix, earlyReason, confirmation, closedEarly, closedEarlyList, landingFixReturns, endHeldFixes, LANDING_LOOK_MS, endOf, closeReason, mergeOf, freeKey, notePassesAll, fixesStayedGone } from '../src/fault-watch.mjs';
import { faultTestFault, parseResult } from '../adapters/agent/result.mjs';
import { DEFAULT_POLICY } from '../src/policy.mjs';

const HOUR = 3_600_000, DAY = 24 * HOUR;
const REC = { code: 'start-fail', step: 'build/merged', lastRun: { run: 'B-1#1', try: 0 }, place: { file: 'src/steps.mjs', function: 'x' }, ticket: 'B-1', run: 'B-1#1', engine: true, version: '1.0.0' };
const TEST = { file: 'tests/x.test.mjs', name: 'the cause' };

// A board: the broken ticket B (waits on the fix F), a clock we move, and a fake hub that says which release holds the merge commit.
function board({ files = [TEST.file], release = null } = {}) {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  const comments = [];
  db.upsertTicket({ id: 'O', source: 's', job: 'review', intent: 'open', title: 'Outcome' });
  db.upsertTicket({ id: 'F', source: 's', job: 'build', intent: 'open', parent: 'O', title: 'Fix the fault' });
  db.upsertTicket({ id: 'B', source: 's', job: 'build', intent: 'open', parent: 'O', title: 'Broken', blockers: ['F'] });
  db.addEntry({ ticket: 'O', kind: 'made', key: 'diagnose:B-1:B-1#1:build/merged:start-fail', body: { id: 'F' } });
  db.addEntry({ ticket: 'B', kind: 'fault', key: 'fault:B-1#1:build/merged:0', body: { ...REC, ticket: 'B', fix: 'F' } });
  const hub = { mergeCommit: async () => 'abc123', files: async () => files, releaseOf: async () => release, startRelease: async () => { hub.started = (hub.started ?? 0) + 1; } };
  const tracker = { name: 'local', comment: async (id, text) => { comments.push([id, text]); } };
  const look = (extra = {}) => watchFix(db, { ticket: db.ticket('F'), hub, tracker, pr: 7, outputs: { make: { faultTest: TEST } }, version: '1.2.0', holds: async () => false, ...extra });
  return { db, hub, tracker, comments, look, tick: ms => { t += ms; }, at: () => t };
}
// The broken ticket's step passes on a run after the engine holds the fix.
const pass = (b, run = 'B#2') => { b.db.startRun({ id: run, ticket: 'B', job: 'build' }); b.db.setStep(run, 'build/merged', 'done', {}); };

test('a merged fix stays open and its broken ticket waits until the engine holds the fix, then is free', async () => {
  const b = board({ release: '1.3.0' });
  assert.equal(await b.look(), false, 'the wait goes on');
  assert.equal(endOf(b.db, 'F'), null, 'the fix is not ended by its merge');
  assert.ok(mergeOf(b.db, 'F'));
  assert.equal(b.hub.started ?? 0, 0, 'a release holds the commit: none is started');
  assert.deepEqual(holdReason(b.db, b.db.ticket('B'))?.open, ['F'], 'the engine 1.2.0 is older than the release 1.3.0');
  assert.equal(await b.look({ version: '1.3.0' }), true, 'held: the fix ends at once, with no pass and no wait');
  assert.equal(b.db.kv(freeKey('F')), '1');
  assert.equal(holdReason(b.db, b.db.ticket('B')), null, 'free right after');
});

test('with no release that holds the merge, one is started once, and one alarm is raised after fixReleaseHours', async () => {
  const b = board({ release: null });
  await b.look(); await b.look();
  assert.equal(b.hub.started, 1);
  assert.equal(b.db.alarmed('fix-release:F').count, 0);
  b.tick(DEFAULT_POLICY.fixRelease + 1);
  await b.look(); await b.look();
  assert.equal(b.db.alarmed('fix-release:F').count, 1, 'one alarm');
  assert.equal(holdReason(b.db, b.db.ticket('B'))?.code, 'blocked');
});

test('a fix in another repository holds once merged and deployed, and a checkout asks git', async () => {
  const f = board();
  await f.look({ foreign: true });
  assert.equal(f.db.kv(freeKey('F')), '1');
  const c = board();
  await c.look({ holds: async commit => commit === 'abc123' });
  assert.equal(c.db.kv(freeKey('F')), '1');
});

test('a fix the running engine holds ends confirmed at the next look with no pass and no wait, when the named test is among the merged files', async () => {
  // the test is not among the merged files: held, but not confirmed
  let b = board({ files: ['src/other.mjs'] });
  assert.equal(await b.look({ foreign: true }), false); assert.ok(confirmation(b.db, 'F').miss.includes('the named test is not among the merged files'));
  // merged and held, no pass, no time passed: confirmed at the first look, with one comment
  b = board();
  assert.equal(await b.look({ foreign: true }), true);
  assert.equal(endOf(b.db, 'F').body.read.reason, 'confirmed');
  assert.equal(b.comments.length, 1); assert.match(b.comments[0][1], /Confirmed.*holds it/);
  assert.equal(b.db.kv(freeKey('F')), '1', 'the broken ticket and the outcome are free the same moment');
  // not held yet: the card says what it waits for
  b = board({ release: '1.3.0' });
  assert.equal(await b.look(), false); assert.equal(watchingLabel(b.db, 'F'), 'Waiting for the running engine to hold the fix');
  assert.equal(await b.look({ version: '1.3.0' }), true); assert.equal(watchingLabel(b.db, 'F'), null);
});

test('the fix of a fault ends once it is live, so the outcome that hit the fault can finish', async () => {
  const b = board();
  b.db.lines('O');
  assert.equal(await b.look({ foreign: true }), true, 'the deploy wait of the fix ends');
  assert.equal(endOf(b.db, 'F').body.read.reason, 'confirmed');
  assert.equal(holdReason(b.db, b.db.ticket('B')), null, 'the broken ticket no longer waits on the fix');
});

test('the same fault on a version that holds the fix is a miss of the confirmation and an early close', async () => {
  const b = board(); await b.look({ foreign: true }); b.tick(HOUR);
  b.db.addEntry({ ticket: 'B', kind: 'fault', key: 'fault:B#3:build/merged:0', body: { ...REC, ticket: 'B', run: 'B#3' } });
  assert.ok(confirmation(b.db, 'F').miss.some(m => /same fault came again/.test(m)));
  assert.equal(earlyReason(b.db, 'F'), 'fault-returned');
});

test('a fix with no pull request closes as duplicate when its result names the ticket that holds the change, else unconfirmed at once', async () => {
  const d = board(); d.db.upsertTicket({ id: 'G-9', source: 's', job: 'build', intent: 'open', parent: 'O', title: 'Other' });
  d.db.addEntry({ ticket: 'O', kind: 'made', key: 'diagnose:B-2:B-2#1:build/merged:x', body: { id: 'G-9' } });
  assert.equal(await d.look({ pr: null, outputs: { make: { result: 'G-9 holds the change' } } }), true);
  assert.equal(closeReason(d.db, 'F'), 'duplicate');
  const u = board();
  assert.equal(await u.look({ pr: null, outputs: { make: { result: 'nothing to do' } } }), true);
  assert.equal(closeReason(u.db, 'F'), 'unconfirmed');
  assert.equal(u.db.ticket('F').intent, 'cancelled');
});

test('--closed-early lists a fix whose fault came again and a ticket that still waits, and not a fix with no pass', async () => {
  const closedFix = async b => { await b.look({ foreign: true }); b.db.setIntent('F', 'closed'); };
  // no pass, no quiet time: not listed
  let b = board(); await closedFix(b);
  assert.deepEqual(closedEarlyList(b.db), []);
  // a fix that merged with no named test among its files is closed wrongly
  b = board({ files: ['src/other.mjs'] }); await b.look({ foreign: true }); b.db.setIntent('F', 'closed');
  assert.deepEqual(closedEarlyList(b.db), [{ id: 'F', reason: 'not-confirmed' }]);
  // a closed fix whose same fault came again and is not open again
  b = board(); await closedFix(b); b.tick(HOUR);
  b.db.addEntry({ ticket: 'B', kind: 'fault', key: 'fault:B#7:build/merged:0', body: { ...REC, ticket: 'B', run: 'B#7' } });
  assert.deepEqual(closedEarlyList(b.db), [{ id: 'F', reason: 'fault-returned' }]);
  // a ticket still waiting on a fix the running engine holds
  b = board(); await closedFix(b);
  b.db.upsertTicket({ id: 'W', source: 's', job: 'build', intent: 'open', parent: 'O', title: 'Fix 4' });
  b.db.addEntry({ ticket: 'O', kind: 'made', key: 'diagnose:B-5:x', body: { id: 'W' } });
  b.db.addEntry({ ticket: 'W', kind: 'note', key: 'faultheld:W', body: { text: 'held', read: { version: '1.2.0' } } });
  b.db.upsertTicket({ id: 'C', source: 's', job: 'build', intent: 'open', parent: 'O', title: 'Waits', blockers: ['W'] });
  assert.equal(closedEarly(b.db), 1);
  b.db.kv(freeKey('W'), '1');
  assert.equal(closedEarly(b.db), 0, 'with the flag the router frees the ticket');
});

test('a fix is refused as confirmed before the running engine holds it', async () => {
  const b = board(); await b.look();
  assert.equal(await endFix(b.db, null, 'F', 'confirmed', 'x'), false);
  assert.equal(endOf(b.db, 'F'), null);
  assert.equal(earlyReason(b.db, 'F'), 'not-confirmed');
});

test('the result of a fault fix gives faultTest, in a file the change holds', () => {
  const ok = { status: 'done', faultTest: TEST };
  assert.equal(faultTestFault(ok, [TEST.file]), null);
  assert.match(faultTestFault({ status: 'done' }, [TEST.file]), /faultTest: required/);
  assert.match(faultTestFault(ok, ['src/a.mjs']), /not a file this change holds/);
  assert.equal(faultTestFault({ status: 'done', noChange: true }, []), null);
  assert.deepEqual(parseResult(`RESULT: ${JSON.stringify({ status: 'done', result: 'ok', faultTest: TEST, leftOut: [] })}`, { build: true }).faultTest, TEST);
});

test('a RESULT line with "faultTest": null is read, and the faultTest check names the missing test', () => {
  const line = `RESULT: ${JSON.stringify({ status: 'done', result: 'ok', faultTest: null, leftOut: [] })}`;
  const got = parseResult(line, { build: true });
  assert.equal(got.faultTest, undefined);
  assert.match(faultTestFault(got, [TEST.file]), /faultTest: required/);
});

test('faults --closed-early is listed in outcome-factory help and in the faults usage', async () => {
  const { execFileSync } = await import('node:child_process');
  const { join, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const bin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin/of.mjs');
  assert.match(execFileSync('node', [bin, 'help'], { encoding: 'utf8' }), /faults --closed-early/);
  const { spawnSync } = await import('node:child_process');
  const usage = spawnSync('node', [bin, 'faults'], { encoding: 'utf8' });
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /faults --closed-early/);
});

// A fix for a landing closes only when the pull request is merged or closed (src/fault-watch.mjs landingFixReturns).
function landing(state = 'open', failing = ['gate']) {
  const b = board();
  b.db.addEntry({ ticket: 'B', kind: 'fault', key: 'fault:B-1#1:build/landed:0', body: { ...REC, step: 'build/landed', ticket: 'B', fix: 'F' } });
  b.db.startRun({ id: 'B#1', ticket: 'B', job: 'build' });
  b.db.setPr('B#1', 112);
  b.db.upsertTicket({ id: 'F', source: 's', job: 'build', intent: 'cancelled', parent: 'O', title: 'Fix the fault' });
  b.reads = 0;
  b.adapters = { tracker: b.tracker, github: { pr: async n => { b.reads++; return { state, checks: { failing, ran: ['77'] }, number: n }; } } };
  return b;
}

test('a landing fix that closes while its pull request is open with a failed check goes back to build, with the check and run named', async () => {
  const b = landing();
  assert.equal(await landingFixReturns(b.db, b.adapters), 1);
  assert.notEqual(b.db.ticket('F').stage, 'stopped', 'the fix is open again');
  const said = b.db.entries('F', 'instruction').map(e => e.body.text).join('\n');
  assert.match(said, /pull request 112 of B is still open and its check still fails: gate \(run 77\)/);
  b.tick(LANDING_LOOK_MS + 1);
  assert.equal(await landingFixReturns(b.db, b.adapters), 0, 'not sent back twice for one close');
});

test('a landing fix whose pull request is merged or closed stays closed, and is never read again', async () => {
  const b = landing('merged');
  assert.equal(await landingFixReturns(b.db, b.adapters), 0);
  assert.equal(b.db.ticket('F').stage, 'stopped');
  b.tick(LANDING_LOOK_MS + 1);
  await landingFixReturns(b.db, b.adapters);
  assert.equal(b.reads, 1);
});

test('--closed-early counts done fault fixes with no end record also when no fix was ever confirmed', () => {
  const b = board();
  b.db.setIntent('F', 'closed');
  assert.equal(b.db.ticket('F').stage, 'done');
  assert.deepEqual(closedEarlyList(b.db), [{ id: 'F', reason: 'not-confirmed' }]);
});

// Passes on other tickets: a run of any ticket that completed the broken step after the engine held the fix counts once.
const other = (b, n) => { for (let i = 0; i < n; i++) { const id = `X${i}`; if (!b.db.ticket(id)) b.db.upsertTicket({ id, source: 's', job: 'build', intent: 'open', parent: 'O', title: id }); pass2(b, id, `${id}#r`); b.tick(1000); } };
const pass2 = (b, ticket, run) => { b.db.startRun({ id: run, ticket, job: 'build' }); b.db.setStep(run, 'build/merged', 'done', {}); };

test('passes of a closed fix are recorded with no open ticket and no run, on any ticket', async () => {
  const b = board(); await b.look({ foreign: true }); b.tick(HOUR);
  assert.equal(endOf(b.db, 'F').body.read.reason, 'confirmed');
  other(b, 3);
  assert.equal(notePassesAll(b.db), 3);
  assert.equal(b.db.keyed('faultpass:F:').length, 3);
  assert.equal(notePassesAll(b.db), 0, 'looked at once an hour');
  b.tick(2 * HOUR); other(b, 1);
  assert.equal(notePassesAll(b.db), 0, 'a run already written is written once');
});

// The proof of the line: closed fixes in a row whose broken step ran again with no return of the fault.
function fixTicket(b, id, { pass = true, closed = true } = {}) {
  b.db.upsertTicket({ id, source: 's', job: 'build', intent: 'open', parent: 'O', title: id });
  b.db.addEntry({ ticket: 'O', kind: 'made', key: `diagnose:${id}:x`, body: { id } });
  b.db.addEntry({ ticket: 'B', kind: 'fault', key: `fault:${id}:1`, body: { ...REC, ticket: 'B', fix: id, code: `c-${id}`, place: { file: `src/${id}.mjs`, function: 'x' } } });
  b.db.addEntry({ ticket: id, kind: 'note', key: `faultmerged:${id}`, body: { text: 'm', read: { commit: 'c', files: [], foreign: true, at: b.at() } } });
  b.db.addEntry({ ticket: id, kind: 'note', key: `faultheld:${id}`, body: { text: 'h', read: { version: '1.2.0' } } });
  if (closed) b.db.addEntry({ ticket: id, kind: 'note', key: `faultend:${id}`, body: { text: 'e', read: { reason: 'confirmed', at: b.at() } } });
  if (pass) b.db.addEntry({ ticket: id, kind: 'note', key: `faultpass:${id}:r`, body: { text: 'p', read: { at: b.at() + 1 } } });
  b.tick(10);
}
test('the proof counts only closed fixes whose broken step ran again with no return, ignores untested ones and goes to 0 on a return', () => {
  const b = board();
  b.db.addEntry({ ticket: 'F', kind: 'note', key: 'faultmerged:F', body: { text: 'm', read: { commit: 'c', files: [], at: b.at() } } });
  assert.equal(fixesStayedGone(b.db), 0, 'a fix that is not closed and has no pass counts nothing');
  fixTicket(b, 'G1'); fixTicket(b, 'G2');
  assert.equal(fixesStayedGone(b.db), 2);
  fixTicket(b, 'G3', { pass: false });
  assert.equal(fixesStayedGone(b.db), 2, 'a fix whose step has not run again is not counted and does not reset');
  fixTicket(b, 'G4');
  assert.equal(fixesStayedGone(b.db), 3);
  b.tick(HOUR);
  b.db.addEntry({ ticket: 'B', kind: 'fault', key: 'fault:B#9:build/merged:0', body: { ...REC, ticket: 'B', run: 'B#9', code: 'c-G2', place: { file: 'src/G2.mjs', function: 'x' } } });
  assert.equal(fixesStayedGone(b.db), 0, 'a return of the fault sets the count to 0');
  fixTicket(b, 'G5');
  assert.equal(fixesStayedGone(b.db), 1, 'it counts again from the next fix');
});

// A fix stored in the old shape (the rule that closed after clean passes or quiet hours): merged, maybe held, with the test named, and no end.
const oldShape = (b, { held = false, release = null } = {}) => {
  b.db.addEntry({ ticket: 'F', kind: 'note', key: 'faultmerged:F', body: { text: 'm', read: { commit: 'abc123', files: [TEST.file], foreign: false, at: b.at() } } });
  b.db.addEntry({ ticket: 'F', kind: 'note', key: 'faulttest:F', body: { text: 't', read: TEST } });
  if (release) b.db.addEntry({ ticket: 'F', kind: 'note', key: 'faultrel:F', body: { text: 'r', read: { version: release } } });
  if (held) b.db.addEntry({ ticket: 'F', kind: 'note', key: 'faultheld:F', body: { text: 'h', read: { version: '1.2.0' } } });
  b.tick(10);
};
const sweep = (b, extra = {}) => endHeldFixes(b.db, { tracker: b.tracker, github: b.hub }, { version: '1.2.0', holds: async () => false, ...extra });

test('a fix stored in the old shape moves to the new one at the first look, in each of the four states', async () => {
  // merged and held: ends at the first look, with no pass and no wait
  let b = board(); oldShape(b, { held: true });
  assert.equal(await sweep(b), 1); assert.equal(endOf(b.db, 'F').body.read.reason, 'confirmed'); assert.equal(b.db.kv(freeKey('F')), '1');
  assert.equal(await sweep(b), 0, 'ends once');
  // merged, not yet held: waits, then ends once the engine holds it
  b = board({ release: '1.3.0' }); oldShape(b);
  assert.equal(await sweep(b), 0); assert.equal(endOf(b.db, 'F'), null);
  assert.equal(await sweep(b, { version: '1.3.0' }), 1); assert.equal(endOf(b.db, 'F').body.read.reason, 'confirmed');
  // not merged yet: keeps its work, nothing ends
  b = board();
  assert.equal(await sweep(b), 0); assert.equal(endOf(b.db, 'F'), null); assert.equal(b.db.ticket('F').stage === 'done', false);
  assert.equal(await b.look({ foreign: true }), true, 'it ends by the new rule after its merge');
  // closed earlier under the old rule: records kept, the proof counts it, a return reverts it
  b = board(); fixTicket(b, 'G1');
  assert.equal(fixesStayedGone(b.db), 1);
  assert.equal(await sweep(b), 0, 'a closed fix is not written again');
  b.tick(HOUR);
  b.db.addEntry({ ticket: 'B', kind: 'fault', key: 'fault:B#9:build/merged:0', body: { ...REC, ticket: 'B', run: 'B#9', code: 'c-G1', place: { file: 'src/G1.mjs', function: 'x' } } });
  assert.equal(fixesStayedGone(b.db), 0, 'its return sets the count to 0');
});
