// A fix the watcher filed stays open after its merge and is confirmed only when an install ran a version that holds it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { watchFix, backToBuild, endOf, closeReason, closedEarly, faultFixes } from '../src/fault-watch.mjs';
import { readFixes, noteRan, heldFixes, recordFindings, revertFixes, setFinding } from '../src/watch.mjs';
import { ranOf, queries } from '../src/posthog-watch.mjs';
import { DEFAULT_POLICY } from '../src/policy.mjs';

const HOUR = 3_600_000, DAY = 24 * HOUR;
const FP = 'engine_fault:crash:src/engine.mjs#tick', TEST = { file: 'tests/x.test.mjs', name: 'the cause' };

function board({ files = [TEST.file], placed = true, fp = FP } = {}) {
  let t = Date.parse('2026-12-20T00:00:00Z');
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'O', source: 'local', job: 'review', intent: 'open', title: 'Parent: the fixes hold', body: '## Done when\n- It holds\n  It holds.', repo: 'r' });
  db.lines('O');
  db.upsertTicket({ id: 'W', source: 'local', job: 'review', intent: 'open', title: 'Watcher' });
  db.upsertTicket({ id: 'F', source: 'local', job: 'build', intent: 'open', parent: 'O', title: 'Fix the crash' });
  db.addEntry({ ticket: 'W', kind: 'watchfix', key: `findingq:W:Q:${fp}`, body: { text: 'q', fingerprint: fp, ask: 'Q', outcome: 'O', group: 'g' } });
  db.putFinding('W', { fingerprint: fp, title: 'Crash in tick', detail: 'd', measure: 3, seen: '1.4.0', state: 'fixing', fix: 'F', looks: 1, cause: placed ? 'src/engine.mjs#tick' : null });
  db.startRun({ id: 'F#1', ticket: 'F', job: 'build' });
  for (const s of ['make', 'check', 'push', 'pr', 'arm', 'merged']) db.setStep('F#1', `build/${s}`, 'done', {});
  db.setPr('F#1', 12);
  const hub = { mergeCommit: async () => 'abc123', files: async () => files, mergedIn: async () => ({ version: '1.5.0' }), releaseOf: async () => '1.5.0', startRelease: async () => {} };
  const base = local({ db }), tracker = { ...base, defaultJob: base.defaultJob, comment: async () => {} };
  const look = (extra = {}) => watchFix(db, { ticket: db.ticket('F'), hub, tracker, pr: 12, outputs: { make: { faultTest: TEST } }, version: '1.5.0', foreign: true, ...extra });
  return { db, hub, tracker, adapters: { tracker, github: hub }, look, tick: ms => { t += ms; }, at: () => t, finding: () => db.findings('W')[0] };
}
const settle = async b => { await b.look(); await readFixes(b.db, 'W', b.adapters); };
const ran = (b, version = '1.5.0') => [{ event: 'engine_started', version, at: b.at() }];

test('a merged watched fix stays open and its finding is fixed with its version', async () => {
  const b = board();
  assert.equal(await b.look(), false, 'the wait goes on');
  assert.notEqual(b.db.ticket('F').stage, 'done');
  assert.equal(b.finding().state, 'fixing');
  await readFixes(b.db, 'W', b.adapters);
  assert.deepEqual([b.finding().state, b.finding().fixedIn], ['fixed', '1.5.0'], 'counted as fixed, so the release and the hold still run');
  assert.deepEqual(faultFixes(b.db), ['F']);
});

test('confirmed only after an install ran the fix, the window passed, and a named test is among the merged files', async () => {
  const b = board();
  await settle(b);
  b.tick(100 * HOUR); await heldFixes(b.db, 'W', b.adapters, DEFAULT_POLICY, b.at());
  assert.equal(await b.look(), false, 'quiet alone confirms nothing');
  noteRan(b.db, 'W', ran(b));
  b.tick(10 * HOUR); await heldFixes(b.db, 'W', b.adapters, DEFAULT_POLICY, b.at());
  assert.equal(await b.look(), false, 'a used install alone confirms nothing: the window has not passed');
  b.tick(DEFAULT_POLICY.fixStop); await heldFixes(b.db, 'W', b.adapters, DEFAULT_POLICY, b.at());
  assert.equal(await b.look(), true);
  assert.equal(endOf(b.db, 'F').body.read.reason, 'confirmed');
  b.db.setIntent('F', 'closed');
  assert.equal(closedEarly(b.db, { now: b.at() }), 0);

  const n = board({ files: ['src/a.mjs'] });
  await settle(n); noteRan(n.db, 'W', ran(n)); n.tick(DEFAULT_POLICY.fixStop + HOUR); await heldFixes(n.db, 'W', n.adapters, DEFAULT_POLICY, n.at());
  assert.equal(await n.look(), false, 'no named test among the merged files: not confirmed');
  assert.equal(n.db.keyed('fixheld:').length, 0);
});

test('with no install of the fixed version in 7 days the fix ends unconfirmed, not done', async () => {
  const b = board();
  await settle(b);
  noteRan(b.db, 'W', ran(b, '1.4.0'));
  b.tick(8 * DAY);
  assert.equal(await b.look(), true);
  assert.equal(closeReason(b.db, 'F'), 'unconfirmed');
  assert.equal(b.db.ticket('F').intent, 'cancelled');
});

test('the owner skipping the finding closes the watching fix with cancelled-by-owner', async () => {
  const b = board();
  await settle(b);
  setFinding(b.db, 'W', FP, { state: 'skipped' });
  assert.equal(await b.look(), true);
  assert.equal(closeReason(b.db, 'F'), 'cancelled-by-owner');
});

test('a placed finding that returns is reverted and the same ticket goes back to build; an unplaced one goes back with no revert', async () => {
  const b = board();
  await settle(b);
  const seenAgain = [{ fingerprint: FP, measure: 3, title: 'Crash in tick', detail: 'd', state: '1.5.0', cause: 'src/engine.mjs#tick' }];
  const reverts = [], stillSeen = [];
  recordFindings(b.db, 'W', seenAgain, { reverts, stillSeen });
  assert.equal(reverts.length, 1);
  const made = await revertFixes(b.db, 'W', reverts, b.adapters);
  assert.equal(made.length, 1);
  const sent = backToBuild(b.db, 'W', reverts, new Map(made.map(v => [v.fingerprint, v.id])), b.tracker);
  assert.deepEqual([...sent], [FP]);
  assert.equal(b.db.keyed('faultback:F:')[0].body.read.revert, made[0].id);
  assert.equal(b.finding().state, 'fixing');
  assert.equal(b.db.runSteps('F#1').find(s => s.id === 'build/make').state, 'redo');
  assert.equal(b.db.ticket('F').blockers.includes(made[0].id), true);

  const UF = 'engine_fault:crash';
  const u = board({ placed: false, fp: UF });
  await settle(u);
  const bare = [{ fingerprint: UF, measure: 3, title: 'Crash in tick', detail: 'd', state: '1.5.0' }];
  const rv = [], ss = [];
  u.db.putFinding('W', { ...u.finding(), cause: null });
  recordFindings(u.db, 'W', bare, { reverts: rv, stillSeen: ss });
  assert.equal(rv.length, 0); assert.equal(ss.length, 1);
  backToBuild(u.db, 'W', ss, new Map(), u.tracker);
  assert.equal(u.db.keyed('faultback:F:')[0].body.read.revert, null, 'no revert');
  assert.match(u.db.entries('F', 'instruction').at(-1).body.text, /no revert/);
});

test('the watcher reads an engine install in the numbering of the engine release', () => {
  assert.match(queries().usage, /engine_version/);
  const rows = [{ event: 'engine_started', at: '2026-12-20 10:00:00', install: 'i', is_test: false, engine_version: '1.5.0', app_version: '0.85.0' },
    { event: 'engine_started', at: '2026-12-20 09:00:00', install: 'j', is_test: true, engine_version: '1.9.0' }, { event: 'app_opened', at: '2026-12-20 11:00:00', install: 'k', is_test: false, app_version: '0.81.16' }];
  assert.deepEqual(ranOf(rows).map(r => [r.event, r.version]), [['engine_started', '1.5.0'], ['app_opened', '0.81.16']]);
});
