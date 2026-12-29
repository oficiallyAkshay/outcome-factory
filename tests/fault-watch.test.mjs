// A fault fix the engine filed stays open after its merge until the fault is shown gone (src/fault-watch.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { holdReason } from '../src/router.mjs';
import { watchingLabel, watchFix, endFix, earlyReason, confirmation, closedEarly, closedEarlyList, landingFixReturns, LANDING_LOOK_MS, endOf, closeReason, mergeOf, freeKey, reopenAgain } from '../src/fault-watch.mjs';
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
  assert.equal(await b.look({ version: '1.3.0' }), false, 'still watching');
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

test('confirmed only after a pass plus the quiet hours with the named test among the merged files', async () => {
  // quiet alone: no pass
  let b = board(); await b.look({ foreign: true }); b.tick(30 * HOUR);
  assert.equal(await b.look({ foreign: true }), false); assert.ok(confirmation(b.db, 'F', { now: b.at() }).miss.includes('no pass of the broken step'));
  // a pass alone: no quiet time
  b = board(); await b.look({ foreign: true }); b.tick(HOUR); pass(b);
  assert.equal(await b.look({ foreign: true }), false); assert.ok(confirmation(b.db, 'F', { now: b.at() }).miss.includes('the quiet time has not passed'));
  // a pass and quiet, but the test is not among the merged files
  b = board({ files: ['src/other.mjs'] }); await b.look({ foreign: true }); b.tick(HOUR); pass(b); await b.look({ foreign: true }); b.tick(25 * HOUR);
  assert.equal(await b.look({ foreign: true }), false); assert.ok(confirmation(b.db, 'F', { now: b.at() }).miss.includes('the named test is not among the merged files'));
  // a pass, the quiet hours and the test: confirmed, one comment
  b = board(); await b.look({ foreign: true }); b.tick(HOUR); pass(b); await b.look({ foreign: true }); b.tick(25 * HOUR);
  assert.equal(await b.look({ foreign: true }), true);
  assert.equal(endOf(b.db, 'F').body.read.reason, 'confirmed');
  assert.equal(b.comments.length, 1); assert.match(b.comments[0][1], /Confirmed.*25 hours.*1 pass/);
});

test('the same fault on a holding version blocks confirming; on a version without the fix it changes nothing', async () => {
  const b = board(); await b.look({ foreign: true }); b.tick(HOUR); pass(b); await b.look({ foreign: true });
  const before = b.at(); b.tick(2 * HOUR);
  // a record from before the engine held the fix is no matter; this one is after
  b.db.addEntry({ ticket: 'B', kind: 'fault', key: 'fault:B#3:build/merged:0', body: { ...REC, ticket: 'B', run: 'B#3' } });
  b.tick(25 * HOUR);
  assert.equal(await b.look({ foreign: true }), false);
  assert.ok(before < b.at());
  assert.ok(confirmation(b.db, 'F', { now: b.at() }).miss.some(m => /same fault came again/.test(m)));
});

test('no pass for 7 days: unconfirmed, cancelled and never done; a later same fault opens it again; the owner reopens nothing', async () => {
  const b = board(); await b.look({ foreign: true });
  b.tick(6 * DAY); assert.equal(await b.look({ foreign: true }), false);
  b.tick(2 * DAY); assert.equal(await b.look({ foreign: true }), true);
  assert.equal(closeReason(b.db, 'F'), 'unconfirmed');
  assert.equal(b.db.ticket('F').intent, 'cancelled');
  assert.notEqual(b.db.ticket('F').stage, 'done');
  assert.match(b.comments.at(-1)[1], /Unconfirmed: the broken step did not run/);
  b.tick(HOUR); b.db.addEntry({ ticket: 'B', kind: 'fault', key: 'fault:B#9:build/merged:0', body: { ...REC, ticket: 'B', run: 'B#9' } });
  assert.equal(reopenAgain(b.db, null), 1);
  assert.equal(b.db.ticket('F').intent, 'open');
  assert.equal(endOf(b.db, 'F'), null);
  // the owner's cancel: no engine reason, nothing reopened
  const c = board(); await c.look({ foreign: true }); c.db.setIntent('F', 'cancelled');
  assert.equal(closeReason(c.db, 'F'), 'cancelled-by-owner');
  c.tick(HOUR); c.db.addEntry({ ticket: 'B', kind: 'fault', key: 'fault:B#9:build/merged:0', body: { ...REC, ticket: 'B', run: 'B#9' } });
  assert.equal(reopenAgain(c.db, null), 0);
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

test('--closed-early reads 1 for each of its four parts', async () => {
  const confirmedFix = async b => { await b.look({ foreign: true }); b.tick(HOUR); pass(b); await b.look({ foreign: true }); b.tick(25 * HOUR); assert.equal(await b.look({ foreign: true }), true); b.db.setIntent('F', 'closed'); };
  // no fix confirmed yet is no wrongly closed fix
  assert.equal(closedEarly(board().db), 0);
  // 1: done since the first confirmed one, but not confirmed and with no typed reason
  let b = board(); await confirmedFix(b);
  b.db.upsertTicket({ id: 'H', source: 's', job: 'build', intent: 'closed', parent: 'O', title: 'Fix 2' });
  b.db.addEntry({ ticket: 'O', kind: 'made', key: 'diagnose:B-3:x', body: { id: 'H' } });
  assert.equal(closedEarly(b.db, { now: b.at() }), 1);
  // 2: a confirmed fix whose same fault came again on a holding version and is not open again
  b = board(); await confirmedFix(b); b.tick(HOUR);
  b.db.addEntry({ ticket: 'B', kind: 'fault', key: 'fault:B#7:build/merged:0', body: { ...REC, ticket: 'B', run: 'B#7' } });
  assert.equal(closedEarly(b.db, { now: b.at() }), 1);
  // 3: an unconfirmed fix that has a pass entry
  b = board(); await confirmedFix(b);
  b.db.upsertTicket({ id: 'U', source: 's', job: 'build', intent: 'cancelled', parent: 'O', title: 'Fix 3' });
  b.db.addEntry({ ticket: 'O', kind: 'made', key: 'diagnose:B-4:x', body: { id: 'U' } });
  b.db.addEntry({ ticket: 'U', kind: 'note', key: 'faultend:U', body: { text: 'u', read: { reason: 'unconfirmed', at: b.at() } } });
  b.db.addEntry({ ticket: 'U', kind: 'note', key: 'faultpass:U:r1', body: { text: 'p', read: { at: b.at() } } });
  assert.equal(closedEarly(b.db, { now: b.at() }), 1);
  // 4: a ticket still waiting on a fix the running engine holds 
  b = board(); await confirmedFix(b);
  b.db.upsertTicket({ id: 'W', source: 's', job: 'build', intent: 'open', parent: 'O', title: 'Fix 4' });
  b.db.addEntry({ ticket: 'O', kind: 'made', key: 'diagnose:B-5:x', body: { id: 'W' } });
  // the running engine holds W (its entry), but the flag the router reads is not set: the ticket C still waits on it
  b.db.addEntry({ ticket: 'W', kind: 'note', key: 'faultheld:W', body: { text: 'held', read: { version: '1.2.0' } } });
  b.db.upsertTicket({ id: 'C', source: 's', job: 'build', intent: 'open', parent: 'O', title: 'Waits', blockers: ['W'] });
  assert.equal(closedEarly(b.db, { now: b.at() }), 1);
  b.db.kv(freeKey('W'), '1');
  assert.equal(closedEarly(b.db, { now: b.at() }), 0, 'with the flag the router frees the ticket');
});

test('a fix closed before 24 hours after the pass, or before its step ran, is refused and listed with its typed reason', async () => {
  // the step never ran: confirming is refused, the fix stays open
  let b = board(); await b.look({ foreign: true }); b.tick(30 * HOUR);
  assert.equal(await endFix(b.db, null, 'F', 'confirmed', 'x', { now: b.at() }), false);
  assert.equal(endOf(b.db, 'F'), null);
  assert.equal(earlyReason(b.db, 'F', { now: b.at() }), 'step-never-ran');
  // a pass but under the quiet hours
  b = board(); await b.look({ foreign: true }); b.tick(HOUR); pass(b); await b.look({ foreign: true }); b.tick(2 * HOUR);
  assert.equal(await endFix(b.db, null, 'F', 'confirmed', 'x', { now: b.at() }), false);
  assert.equal(earlyReason(b.db, 'F', { now: b.at() }), 'under-quiet-hours');
  // a fix done anyway after one confirmed fix is listed with its id and reason
  const ok = board(); await ok.look({ foreign: true }); ok.tick(HOUR); pass(ok); await ok.look({ foreign: true }); ok.tick(25 * HOUR); await ok.look({ foreign: true }); ok.db.setIntent('F', 'closed');
  ok.db.upsertTicket({ id: 'H', source: 's', job: 'build', intent: 'closed', parent: 'O', title: 'Fix 2' });
  ok.db.addEntry({ ticket: 'O', kind: 'made', key: 'diagnose:B-3:x', body: { id: 'H' } });
  assert.deepEqual(closedEarlyList(ok.db, { now: ok.at() }), [{ id: 'H', reason: 'step-never-ran' }]);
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
  assert.deepEqual(closedEarlyList(b.db, { now: b.at() }), [{ id: 'F', reason: 'step-never-ran' }]);
});

// Passes on other tickets: a run of any ticket that completed the broken step after the engine held the fix counts once.
const other = (b, n) => { for (let i = 0; i < n; i++) { const id = `X${i}`; if (!b.db.ticket(id)) b.db.upsertTicket({ id, source: 's', job: 'build', intent: 'open', parent: 'O', title: id }); pass2(b, id, `${id}#r`); b.tick(1000); } };
const pass2 = (b, ticket, run) => { b.db.startRun({ id: run, ticket, job: 'build' }); b.db.setStep(run, 'build/merged', 'done', {}); };

test('5 passes on other tickets with no repeat confirm the fix before 24 hours, and the card shows the count', async () => {
  const b = board(); await b.look({ foreign: true }); b.tick(HOUR);
  other(b, 3); await b.look({ foreign: true });
  assert.match(watchingLabel(b.db, 'F'), /3 of 5 clean passes/);
  assert.equal(await b.look({ foreign: true }), false);
  other(b, 5); 
  assert.equal(await b.look({ foreign: true }), true);
  assert.equal(endOf(b.db, 'F').body.read.reason, 'confirmed');
  assert.match(b.comments.at(-1)[1], /5 clean passes/);
  assert.ok(b.at() - 1_000_000 < DAY);
  // a fix closed on the count is not listed by --closed-early
  b.db.setIntent('F', 'closed');
  assert.deepEqual(closedEarlyList(b.db, { now: b.at() }), []);
});

test('a repeat of the fault sets the clean count to 0 and the fix stays open', async () => {
  const b = board(); await b.look({ foreign: true }); b.tick(HOUR);
  other(b, 4); await b.look({ foreign: true });
  b.db.addEntry({ ticket: 'B', kind: 'fault', key: 'fault:B#3:build/merged:0', body: { ...REC, ticket: 'B', run: 'B#3' } });
  b.tick(1000);
  assert.match(watchingLabel(b.db, 'F'), /0 of 5 clean passes/);
  const x = b.db.ticket('X9') ?? b.db.upsertTicket({ id: 'X9', source: 's', job: 'build', intent: 'open', parent: 'O', title: 'x' });
  pass2(b, 'X9', 'X9#r'); await b.look({ foreign: true });
  assert.match(watchingLabel(b.db, 'F'), /1 of 5 clean passes/);
  assert.equal(endOf(b.db, 'F'), null);
  assert.ok(confirmation(b.db, 'F', { now: b.at() }).miss.some(m => /same fault came again/.test(m)));
});

test('one pass and fewer than 5 still closes after 24 quiet hours', async () => {
  const b = board(); await b.look({ foreign: true }); b.tick(HOUR); other(b, 1); await b.look({ foreign: true });
  assert.equal(await b.look({ foreign: true }), false);
  b.tick(25 * HOUR);
  assert.equal(await b.look({ foreign: true }), true);
  assert.match(b.comments.at(-1)[1], /Confirmed.*hours.*1 pass/);
});
