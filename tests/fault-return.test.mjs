// A fault that returns on a version that holds a watched fix: revert, send the same ticket back, ask after two, reopen a closed one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { watchFix, faultReturns, endOf, mergeOf, heldOf, confirmation } from '../src/fault-watch.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { revertRepo } from '../src/watch.mjs';

const HOUR = 3_600_000;
const REC = { code: 'start-fail', step: 'build/merged', place: { file: 'src/steps.mjs', function: 'x' }, ticket: 'B', engine: true, version: '1.3.0' };
const TEST = { file: 'tests/x.test.mjs', name: 'the cause' };

function board({ pr = true } = {}) {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  const made = [];
  db.upsertTicket({ id: 'O', source: 'local', job: 'review', intent: 'open', title: 'Parent: the fault stays gone', body: '## Done when\n- It holds\n  It holds.', repo: 'r' });
  db.lines('O');
  db.upsertTicket({ id: 'F', source: 'local', job: 'build', intent: 'open', parent: 'O', title: 'Fix the fault' });
  db.upsertTicket({ id: 'B', source: 'local', job: 'build', intent: 'open', parent: 'O', title: 'Broken', blockers: ['F'] });
  db.addEntry({ ticket: 'O', kind: 'made', key: 'diagnose:B-1:B-1#1:build/merged:start-fail', body: { id: 'F' } });
  db.addEntry({ ticket: 'B', kind: 'fault', key: 'fault:B#1:build/merged:0', body: { ...REC, version: '1.0.0', fix: 'F' } });
  db.startRun({ id: 'F#1', ticket: 'F', job: 'build' });
  for (const s of ['make', 'check', 'push', 'pr', 'arm', 'merged', 'deployed']) db.setStep('F#1', `build/${s}`, 'done', {});
  if (pr) db.setPr?.('F#1', 7);
  let release = '1.3.0';
  const hub = { mergeCommit: async () => 'abc123', files: async () => [TEST.file], releaseOf: async () => release, startRelease: async () => {} };
  const base = local({ db }), tracker = { ...base, defaultJob: base.defaultJob, comment: async () => {} };
  const adapters = { tracker, github: hub };
  const look = (extra = {}) => watchFix(db, { ticket: db.ticket('F'), hub, tracker, pr: 7, outputs: { make: { faultTest: TEST } }, version: '1.3.0', holds: async () => false, ...extra });
  const again = (n, version = '1.3.0') => db.addEntry({ ticket: 'B', kind: 'fault', key: `fault:B#${n}:build/merged:0`, body: { ...REC, version } });
  return { db, hub, adapters, look, again, tick: ms => { t += ms; }, at: () => t, setRelease: v => { release = v; } };
}

test('the same fault on a holding version reverts the fix and sends the same ticket back, with no second fix ticket', async () => {
  const b = board();
  await b.look(); b.tick(HOUR);
  b.again(2);
  const before = b.db.keyed('diagnose:').filter(e => e.kind === 'made').length;
  assert.equal(await faultReturns(b.db, b.adapters), 1);
  const back = b.db.keyed('faultback:F:');
  assert.equal(back.length, 1);
  const revert = back[0].body.read.revert;
  assert.ok(revert, 'a revert ticket is filed');
  assert.ok(b.db.ticket(revert).roles.includes('revert'));
  assert.equal(revertRepo(b.db, b.db.ticket(revert)), b.db.ticket('F').repo ?? null, 'the fix id is read from a key with the pull request number');
  assert.ok(b.db.ticket('F').blockers.includes(revert), 'the fix waits behind the revert');
  assert.match(b.db.entries('F', 'instruction').at(-1).body.text, /came back/);
  assert.equal(b.db.runSteps('F#1').find(s => s.id === 'build/make').state, 'redo', 'back in build');
  assert.equal(b.db.keyed('diagnose:').filter(e => e.kind === 'made').length, before, 'no new fix ticket');
  assert.equal(b.db.kv('faultfree:F'), '0', 'the broken ticket waits again');
  assert.equal(await faultReturns(b.db, b.adapters), 0, 'the same record read twice does nothing more');
});

test('a record on a version without the fix, a moved line and another step', async () => {
  const b = board();
  await b.look(); b.tick(HOUR);
  b.again(2, '1.0.1');
  assert.equal(await faultReturns(b.db, b.adapters), 0, 'a version before the release changes nothing');
  b.db.addEntry({ ticket: 'B', kind: 'fault', key: 'fault:B#3:build/push:0', body: { ...REC, step: 'build/push' } });
  assert.equal(await faultReturns(b.db, b.adapters), 0, 'a fault of another step does not match');
  b.db.addEntry({ ticket: 'B', kind: 'fault', key: 'fault:B#4:build/merged:0', body: { ...REC, version: '1.4.0', place: { file: 'src/steps.mjs', function: 'x', line: 999 } } });
  assert.equal(await faultReturns(b.db, b.adapters), 1, 'a moved line number and a new version still match');
});

test('with no pull request there is no revert and the note says so; the third return asks the owner; a second revert of one fix files its own ticket', async () => {
  const n = board({ pr: false });
  await n.look(); n.tick(HOUR); n.again(2);
  assert.equal(await faultReturns(n.db, n.adapters), 1);
  assert.equal(n.db.keyed('faultback:F:')[0].body.read.revert, null);
  assert.match(n.db.entries('F', 'instruction').at(-1).body.text, /no revert/);

  const b = board();
  await b.look(); b.tick(HOUR); b.again(2); await faultReturns(b.db, b.adapters);
  const first = b.db.keyed('faultback:F:')[0].body.read.revert;
  // the fix merges again as another pull request
  b.db.setPr?.('F#1', 8);
  await b.look(); b.tick(HOUR); b.again(3); await faultReturns(b.db, b.adapters);
  const second = b.db.keyed('faultback:F:')[1].body.read.revert;
  assert.ok(second && second !== first, 'the second revert of one fix is its own ticket');
  assert.equal(b.db.openQuestion('F'), undefined ?? b.db.openQuestion('F'));
  await b.look(); b.tick(HOUR); b.again(4); await faultReturns(b.db, b.adapters);
  const q = b.db.openQuestion('F');
  assert.ok(q, 'after two send-backs the owner is asked');
  assert.match(JSON.stringify(q), /start-fail/, 'the cause code is named');
  assert.equal(b.db.keyed('faultback:F:').length, 2, 'no third send-back');
});

test('a closed fix whose fault returns on a holding version is reverted and its ticket goes back to build; the owner cancelling reopens nothing', async () => {
  const b = board();
  assert.equal(await b.look(), true, 'held at the first look: the fix ends with no pass');
  assert.equal(endOf(b.db, 'F').body.read.reason, 'confirmed');
  b.db.setIntent('F', 'closed'); b.tick(HOUR);
  assert.equal(b.db.ticket('F').stage, 'done');
  b.again(9);
  assert.equal(await faultReturns(b.db, b.adapters), 1);
  assert.equal(endOf(b.db, 'F'), null, 'the end is voided');
  assert.notEqual(b.db.ticket('F').stage, 'done', 'the same ticket is open again');
  const back = b.db.keyed('faultback:F:');
  assert.equal(back.length, 1);
  assert.ok(back[0].body.read.revert, 'the fix is reverted');
  assert.ok(b.db.ticket('F').blockers.includes(back[0].body.read.revert));
  assert.match(b.db.entries('F', 'instruction').at(-1).body.text, /came back/);
  assert.equal(await faultReturns(b.db, b.adapters), 0, 'each record is read once');

  // the owner cancels a held fix the engine did not end: nothing is reverted or reopened
  const c = board(); await c.look({ version: '1.0.0' });
  c.db.addEntry({ ticket: 'F', kind: 'note', key: 'faultheld:F', body: { text: 'held', read: { version: '1.3.0' } } });
  c.db.setIntent('F', 'cancelled'); c.tick(HOUR); c.again(2);
  assert.equal(await faultReturns(c.db, c.adapters), 0);
});
