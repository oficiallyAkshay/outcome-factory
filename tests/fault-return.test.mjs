// A fault that returns on a version that holds an ended fix: no revert, no reopen, no send-back; the return is written and one new fix is filed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { watchFix, faultReturns, holdMergedFixes, endOf, fixesStayedGone, closedEarlyList, notePassesAll } from '../src/fault-watch.mjs';
import { holdReason } from '../src/router.mjs';
import { local } from '../adapters/tracker/local.mjs';

const HOUR = 3_600_000;
const REC = { code: 'start-fail', step: 'build/merged', lastRun: { run: 'B#1', try: 0 }, place: { file: 'src/steps.mjs', function: 'x' }, ticket: 'B', run: 'B#1', engine: true, version: '1.3.0' };
const TEST = { file: 'tests/x.test.mjs', name: 'the cause' };

function board() {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'O', source: 'local', job: 'review', intent: 'open', title: 'Parent: the fault stays gone', body: '## Done when\n- It holds\n  It holds.', repo: 'r' });
  db.lines('O');
  db.upsertTicket({ id: 'F', source: 'local', job: 'build', intent: 'open', parent: 'O', title: 'Fix the fault' });
  db.upsertTicket({ id: 'B', source: 'local', job: 'build', intent: 'open', parent: 'O', title: 'Broken', blockers: ['F'] });
  db.addEntry({ ticket: 'O', kind: 'made', key: 'diagnose:B-1:B-1#1:build/merged:start-fail', body: { id: 'F' } });
  db.addEntry({ ticket: 'B', kind: 'fault', key: 'fault:B#1:build/merged:0', body: { ...REC, version: '1.0.0', fix: 'F' } });
  db.startRun({ id: 'F#1', ticket: 'F', job: 'build' });
  for (const s of ['make', 'check', 'push', 'pr', 'arm', 'merged', 'deployed']) db.setStep('F#1', `build/${s}`, 'done', {});
  db.setPr('F#1', 7);
  const hub = { mergeCommit: async () => 'abc123', files: async () => [TEST.file], releaseOf: async () => '1.3.0', startRelease: async () => {} };
  const comments = [], base = local({ db }), tracker = { ...base, defaultJob: base.defaultJob, comment: async (id, text) => { comments.push([id, text]); } };
  const adapters = { tracker, github: hub };
  const look = (extra = {}) => watchFix(db, { ticket: db.ticket('F'), hub, tracker, pr: 7, outputs: { make: { faultTest: TEST } }, version: '1.2.0', holds: async () => false, ...extra });
  const again = (n, version = '1.3.0') => db.addEntry({ ticket: 'B', kind: 'fault', key: `fault:B#${n}:build/merged:0`, body: { ...REC, version } });
  return { db, adapters, comments, look, again, tick: ms => { t += ms; }, hold: v => holdMergedFixes(db, adapters, { version: v, holds: async () => false }) };
}

test('a fix ends done at its merge and its broken ticket stays held until the running engine holds the merge', async () => {
  const b = board();
  assert.equal(await b.look(), true, 'the fix ends at the merge, with the engine on an older version');
  assert.equal(endOf(b.db, 'F').body.read.reason, 'merged');
  b.db.setIntent('F', 'closed');
  assert.equal(b.db.ticket('F').stage, 'done');
  assert.deepEqual(holdReason(b.db, b.db.ticket('B'))?.open, ['F'], 'the broken ticket is still held');
  assert.equal(await b.hold('1.3.0'), 1);
  assert.equal(holdReason(b.db, b.db.ticket('B')), null, 'free once the engine holds the merge');
});

test('the same fault after a fix ended: no revert, no reopen, one new fix that names the earlier fix and its pull request, count back to 0', async () => {
  const b = board();
  await b.look(); await b.hold('1.3.0');
  b.db.setIntent('F', 'closed'); b.db.addEntry({ ticket: 'F', kind: 'note', key: 'faultpass:F:r', body: { text: 'p', read: { at: b.db.now() + 1 } } });
  b.tick(HOUR);
  assert.equal(fixesStayedGone(b.db), 1);
  const made = () => b.db.keyed('diagnose:').filter(e => e.kind === 'made').length, before = made(), tickets = b.db.tickets().length;
  b.again(2);
  assert.equal(await faultReturns(b.db, b.adapters), 1);
  assert.equal(b.db.ticket('F').stage, 'done', 'the fix stays done');
  assert.equal(b.db.keyed('faultreopen:').length, 0, 'it is not opened again');
  assert.equal(b.db.keyed('faultback:').length, 0, 'it is not sent back');
  assert.ok(!b.db.tickets().some(x => (x.roles ?? []).includes('revert')), 'no revert ticket');
  assert.equal(b.db.tickets().length, tickets + 1, 'one new fix ticket');
  const ret = b.db.keyed('faultreturn:F:');
  assert.equal(ret.length, 1);
  const next = ret[0].body.read.next;
  assert.ok(next && next !== 'F');
  assert.ok(b.comments.some(([id, text]) => id === next && /fix F \(pull request 7\)/.test(text)), 'the new fix names the earlier fix and its pull request');
  assert.ok(b.db.ticket('B').blockers.includes(next), 'the broken ticket waits on the new fix');
  assert.equal(fixesStayedGone(b.db), 0, 'the return sets the count to 0');
  assert.deepEqual(closedEarlyList(b.db), [], 'nothing was closed early');
  assert.equal(await faultReturns(b.db, b.adapters), 0, 'each record is read once');
  assert.ok(made() >= before);
});

test('a record on a version without the fix, and one whose fix the normal path already filed, files nothing more', async () => {
  const b = board();
  await b.look(); await b.hold('1.3.0'); b.tick(HOUR);
  b.again(2, '1.0.1');
  assert.equal(await faultReturns(b.db, b.adapters), 0, 'a version before the release changes nothing');
  b.db.upsertTicket({ id: 'N', source: 'local', job: 'build', intent: 'open', parent: 'O', title: 'Fix the fault again' });
  const tickets = b.db.tickets().length;
  b.db.addEntry({ ticket: 'B', kind: 'fault', key: 'fault:B#5:build/merged:0', body: { ...REC, fix: 'N' } });
  assert.equal(await faultReturns(b.db, b.adapters), 1);
  assert.equal(b.db.tickets().length, tickets, 'no second new ticket');
  assert.equal(b.db.keyed('faultreturn:F:')[0].body.read.next, 'N');
});
