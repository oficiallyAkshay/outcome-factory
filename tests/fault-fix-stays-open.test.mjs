// A fault fix the engine filed stays open after its merge and watches (src/fault-watch.mjs): the broken ticket waits until the running
// engine holds the fix, the fix is confirmed only by a pass, the quiet time, no same fault and the named test, and `faults --closed-early`
// counts each way a fix closed before the fault was shown gone. A fake clock throughout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { fileFix } from '../src/diagnose.mjs';
import { recordFault } from '../src/fault-record.mjs';
import { DEFAULT_POLICY } from '../src/policy.mjs';
import { watchFix, endFix, confirmed, closedEarly, mergeOf, endOf, noteMerge, passOn, holds, UNCONFIRMED } from '../src/fault-watch.mjs';
import { faultTestFault } from '../adapters/agent/result.mjs';

const HOUR = 3_600_000, DAY = 24 * HOUR;
const rules = { filing: { alarms: { under: 'FIXES', repo: 'engine' } } };
const NAMED = { file: 'tests/gone.test.mjs', name: 'replays the run' };
const check = () => Object.assign(new Error('checks failed on pull request 7: gate'), { checksFailed: true, failing: ['gate'], failedTests: [{ name: 'adds up' }], failedLog: 'line a' });
const runbook = { id: 'build' };

function board() {
  const clock = { t: 1_800_000_000_000 };
  const db = open(':memory:', { now: () => clock.t });
  db.upsertTicket({ id: 'FIXES', source: 'local', title: 'Engine fixes', job: 'review' });
  db.upsertTicket({ id: 'O-1', source: 'local', title: 'An outcome', job: 'review' });
  const comments = [], tracker = local({ db });
  const hub = { release: '0.1.0', started: 0, files: ['src/a.mjs', NAMED.file],
    async mergedIn() { return { commit: 'c'.repeat(40), version: this.release }; }, async mergedFiles() { return this.files; },
    async releaseOf() { return this.release; }, async startRelease() { this.started++; } };
  const adapters = { tracker: { ...tracker, name: 'local', comment: async (id, text) => { comments.push([id, text]); } }, github: hub };
  return { db, clock, adapters, hub, comments };
}
// A broken ticket with a failed step, and the fix the engine files for it.
async function broken(b, id, sid = `build/${id}`) {
  b.db.upsertTicket({ id, source: 'local', title: id, job: 'build', parent: 'O-1', outcome: 'O-1' });
  recordFault(b.db, { code: 'checks-failed', ticket: id, run: `${id}#1`, sid, e: check(), error: 'checks failed' });
  const fix = await fileFix(b.db, { ticket: id, run: `${id}#1`, sid, error: 'checks failed', found: { where: 'engine', kind: 'checks-failed', cause: 'The checks fail.' } }, b.adapters, rules);
  return { id, sid, fix };
}
// The fix's own run, its merge, and one look of the watch.
const look = (b, x, outputs = { make: { faultTest: NAMED } }) => {
  if (!b.db.run(`${x.fix}#1`)) { b.db.startRun({ id: `${x.fix}#1`, ticket: x.fix, job: 'build' }); b.db.meta(`pr:${x.fix}#1`, '7'); }
  return watchFix(b.db, { run: `${x.fix}#1`, runbook, ticket: b.db.ticket(x.fix), outputs, adapters: b.adapters, rules, policy: DEFAULT_POLICY });
};
// The broken step runs again on the running engine.
const rerun = (b, x, n = 2) => { b.db.startRun({ id: `${x.id}#${n}`, ticket: x.id, job: 'build' }); b.db.setStep(`${x.id}#${n}`, x.sid, 'done', {}); };
const blockers = (b, id) => b.db.ticket(id).blockers ?? [];

test('a merged fault fix stays open, its broken ticket waits until the engine holds it and is free right after', async () => {
  const b = board(), x = await broken(b, 'S-1');
  assert.deepEqual(blockers(b, 'S-1'), [x.fix]);
  b.hub.release = null; // merged, and no release holds the merge yet
  const wait = await look(b, x);
  assert.equal(wait.state, 'waiting');
  assert.equal(b.db.ticket(x.fix).intent, 'open', 'the merge does not end it');
  assert.deepEqual(blockers(b, 'S-1'), [x.fix], 'the engine does not hold the fix, so the broken ticket waits');
  assert.equal(b.hub.started, 1, 'a release is started once');
  await look(b, x);
  assert.equal(b.hub.started, 1);
  b.clock.t += 25 * HOUR;
  await look(b, x);
  assert.equal(b.db.alarms?.().some?.(a => a.key === `fixrelease:${x.fix}`) ?? true, true);
  b.hub.release = '0.1.0'; // a release holds it, and the running engine is that release or a later one
  const again = await look(b, x);
  assert.equal(again.state, 'waiting', 'still open: nothing confirms it yet');
  assert.deepEqual(blockers(b, 'S-1'), [], 'free right after the engine holds the fix');
  assert.equal(b.db.ticket(x.fix).intent, 'open');
});

test('a fix is confirmed only after a pass plus the quiet time, with the named test among the merged files', async () => {
  const b = board(), x = await broken(b, 'S-2');
  await look(b, x);
  b.clock.t += 30 * HOUR;
  assert.equal((await look(b, x)).state, 'waiting', 'quiet alone confirms nothing');
  rerun(b, x);
  assert.equal((await look(b, x)).state, 'waiting', 'a pass alone confirms nothing');
  assert.equal(confirmed(b.db, x.fix).passes, 1);
  b.clock.t += 23 * HOUR;
  assert.equal((await look(b, x)).state, 'waiting', '23 quiet hours are not 24');
  b.clock.t += 2 * HOUR;

  assert.equal(await look(b, x), null, 'a pass and 24 quiet hours confirm it');
  const [id, text] = b.comments.at(-1);
  assert.equal(id, x.fix);
  assert.match(text, /^Confirmed: .*0\.3\.\d+.* 25 hours .*Passes of the broken step: 1\./);
});

test('no named test among the merged files, or the same fault again on a holding version, blocks the confirmation', async () => {
  const b = board(), x = await broken(b, 'S-3');
  b.hub.files = ['src/a.mjs'];
  await look(b, x); rerun(b, x); b.clock.t += 30 * HOUR;
  assert.equal((await look(b, x)).state, 'waiting');
  assert.match(confirmed(b.db, x.fix).why.join(), /named test/);
  const c = board(), y = await broken(c, 'S-4');
  await look(c, y); rerun(c, y); c.clock.t += 10 * HOUR;
  recordFault(c.db, { code: 'checks-failed', ticket: 'S-4', run: 'S-4#3', sid: y.sid, e: check(), error: 'checks failed' }); // on the running engine, which holds the fix
  c.clock.t += 30 * HOUR;
  assert.match(confirmed(c.db, y.fix).why.join(), /same fault came again/);
  assert.equal((await look(c, y)).state, 'waiting');
});

test('a record of the same fault on a version without the fix changes nothing', async () => {
  const b = board(), x = await broken(b, 'S-5');
  b.hub.release = '99.0.0';
  await look(b, x);
  recordFault(b.db, { code: 'checks-failed', ticket: 'S-5', run: 'S-5#3', sid: x.sid, e: check(), error: 'checks failed' }); // this engine is older than the fix
  assert.ok(!confirmed(b.db, x.fix).why.some(w => /came again/.test(w)));
  assert.equal(holds(mergeOf(b.db, x.fix).body, { version: '0.3.0' }), false);
});

test('no pass for 7 days ends the fix unconfirmed, never done, and frees the broken ticket; a fix with no pull request ends at once', async () => {
  const b = board(), x = await broken(b, 'S-6');
  b.hub.release = '99.0.0';
  await look(b, x);
  b.clock.t += 6 * DAY;
  assert.equal((await look(b, x)).state, 'waiting');
  b.clock.t += 2 * DAY;
  assert.equal(await look(b, x), null);
  assert.equal(endOf(b.db, x.fix).body.reason, 'unconfirmed');
  assert.equal(b.db.ticket(x.fix).intent, 'cancelled');
  assert.notEqual(b.db.ticket(x.fix).stage, 'done');
  assert.match(b.comments.at(-1)[1], new RegExp(`^${UNCONFIRMED}`));
  assert.deepEqual(blockers(b, 'S-6'), []);
  const c = board(), y = await broken(c, 'S-7');
  c.db.startRun({ id: `${y.fix}#1`, ticket: y.fix, job: 'build' });
  assert.equal(await watchFix(c.db, { run: `${y.fix}#1`, runbook, ticket: c.db.ticket(y.fix), outputs: { make: { result: 'nothing changed' } }, adapters: c.adapters, rules }), null);
  assert.equal(endOf(c.db, y.fix).body.reason, 'unconfirmed');
  // A no-change result that names the ticket holding the change closes as a duplicate.
  const z = await broken(c, 'S-8'), keep = await broken(c, 'S-9');
  c.db.startRun({ id: `${z.fix}#1`, ticket: z.fix, job: 'build' });
  await watchFix(c.db, { run: `${z.fix}#1`, runbook, ticket: c.db.ticket(z.fix), outputs: { make: { result: `${keep.fix} holds the change` } }, adapters: c.adapters, rules });
  assert.equal(endOf(c.db, z.fix).body.reason, 'duplicate');
});

test('a later same fault on a version that holds an unconfirmed fix opens that fix again', async () => {
  const b = board(), x = await broken(b, 'S-10');
  await look(b, x);
  b.clock.t += 8 * DAY;
  assert.equal(await look(b, x), null);
  assert.equal(b.db.ticket(x.fix).stage, 'stopped');
  recordFault(b.db, { code: 'checks-failed', ticket: 'S-10', run: 'S-10#2', sid: x.sid, e: check(), error: 'checks failed' });
  const next = await fileFix(b.db, { ticket: 'S-10', run: 'S-10#2', sid: x.sid, error: 'checks failed', found: { where: 'engine', kind: 'checks-failed', cause: 'The checks fail.' } }, b.adapters, rules);
  assert.equal(next, x.fix);
  assert.equal(b.db.ticket(x.fix).intent, 'open');
});

test('faultTest is typed in the result, and a done without it or naming another file is a fault', () => {
  assert.match(faultTestFault({ status: 'done' }, ['a.mjs']), /\$\.faultTest: required/);
  assert.match(faultTestFault({ status: 'done', faultTest: { file: 'other.test.mjs', name: 'n' } }, ['a.mjs']), /not a file this change holds/);
  assert.equal(faultTestFault({ status: 'done', faultTest: { file: 'a.mjs', name: 'n' } }, ['a.mjs']), null);
  assert.equal(faultTestFault({ status: 'done', noChange: true }, []), null);
});

// ---- faults --closed-early: one planted case for each part reads 1 ---------------------------------------------------------
async function confirmedFix(b, id) { // a baseline: one confirmed fix, so "no fix confirmed yet" adds nothing
  const x = await broken(b, id);
  await look(b, x); rerun(b, x); b.clock.t += 25 * HOUR;
  assert.equal(await look(b, x), null);
  b.db.startRun({ id: 'run-' + id, ticket: x.fix, job: 'build' }); b.db.moveRun('run-' + id, ['running'], 'done');
  b.db.setIntent(x.fix, 'closed');
  return x;
}
test('closed-early reads 1 for no confirmed fix yet, and 0 once one is confirmed', async () => {
  const b = board();
  assert.equal(closedEarly(b.db), 1);
  await confirmedFix(b, 'S-20');
  assert.equal(closedEarly(b.db), 0);
});
test('closed-early reads 1 for a fix done since the first confirmed one that is not confirmed', async () => {
  const b = board(); await confirmedFix(b, 'S-21');
  b.clock.t += HOUR;
  const x = await broken(b, 'S-22');
  b.db.startRun({ id: 'r22', ticket: x.fix, job: 'build' }); b.db.moveRun('r22', ['running'], 'done'); b.db.setIntent(x.fix, 'closed');
  assert.equal(closedEarly(b.db), 1);
  b.db.addEntry({ ticket: x.fix, kind: 'faultwatch', key: `faultwatch:${x.fix}:end`, body: { reason: 'duplicate' } });
  assert.equal(closedEarly(b.db), 0, 'a close with the reason duplicate is excused');
});
test('closed-early reads 1 for a confirmed fix whose fault came again on a holding version with no fix open', async () => {
  const b = board(); await confirmedFix(b, 'S-23');
  b.clock.t += HOUR;
  recordFault(b.db, { code: 'checks-failed', ticket: 'S-23', run: 'S-23#9', sid: 'build/S-23', e: check(), error: 'checks failed' });
  assert.equal(closedEarly(b.db), 1);
});
test('closed-early reads 1 for a fix that ended unconfirmed with a pass entry', async () => {
  const b = board(); await confirmedFix(b, 'S-24');
  const x = await broken(b, 'S-25');
  b.db.addEntry({ ticket: x.fix, kind: 'faultwatch', key: `faultwatch:${x.fix}:pass:r:s`, body: { fix: x.fix } });
  await endFix(b.db, b.adapters, x.fix, 'unconfirmed', UNCONFIRMED);
  assert.equal(closedEarly(b.db), 1);
});
test('closed-early reads 1 for a ticket still waiting on a fix that is merged and held by the running engine', async () => {
  const b = board(); await confirmedFix(b, 'S-26');
  const x = await broken(b, 'S-27');
  await noteMerge(b.db, { fix: x.fix, pr: 7, hub: b.hub, engine: true, faultTest: NAMED });
  assert.equal(closedEarly(b.db), 1);
  void passOn;
});
