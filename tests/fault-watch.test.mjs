// A fault fix is done at its merge. Only the ticket it stopped waits, until the running engine holds the fix (src/fault-watch.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { holdReason, holdersOf, board as routes } from '../src/router.mjs';
import { holdsAsBlocker } from '../src/board-facts.mjs';
import { noteFixMerged, heldPass, checkHeld, mergeOf, heldOf, freeKey, notePassesAll, fixesStayedGone, HELD_LOOK_MS } from '../src/fault-watch.mjs';
import { DEFAULT_POLICY } from '../src/policy.mjs';

const HOUR = 3_600_000;
const REC = { code: 'start-fail', step: 'build/merged', lastRun: { run: 'B-1#1', try: 0 }, place: { file: 'src/steps.mjs', function: 'x' }, ticket: 'B-1', run: 'B-1#1', engine: true, version: '1.0.0' };

// A board: the broken ticket B (waits on the fix F), a clock we move, and a fake hub that says which release holds the merge commit.
function board({ release = null } = {}) {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'O', source: 's', job: 'review', intent: 'open', title: 'Outcome' });
  db.upsertTicket({ id: 'F', source: 's', job: 'build', intent: 'open', parent: 'O', title: 'Fix the fault' });
  db.upsertTicket({ id: 'B', source: 's', job: 'build', intent: 'open', parent: 'O', title: 'Broken', blockers: ['F'] });
  db.addEntry({ ticket: 'O', kind: 'made', key: 'diagnose:B-1:B-1#1:build/merged:start-fail', body: { id: 'F' } });
  db.addEntry({ ticket: 'B', kind: 'fault', key: 'fault:B-1#1:build/merged:0', body: { ...REC, ticket: 'B', fix: 'F' } });
  const hub = { mergeCommit: async () => 'abc123', files: async () => [], releaseOf: async () => release, startRelease: async () => { hub.started = (hub.started ?? 0) + 1; } };
  const merge = (more = {}) => noteFixMerged(db, 'F', { hub, pr: 7, ...more });
  return { db, hub, merge, tick: ms => { t += ms; }, at: () => t };
}
const done = b => b.db.setIntent('F', 'closed');
const held = (b, more = {}) => checkHeld(b.db, 'F', { hub: b.hub, holds: async () => false, version: '1.2.0', ...more });

test('a done fix still holds the ticket it stopped until the running engine holds it, and every reader agrees', async () => {
  const b = board({ release: '1.3.0' });
  await b.merge();
  done(b);
  assert.equal(b.db.ticket('F').stage, 'done');
  assert.equal(b.db.kv(freeKey('F')), '0');
  assert.deepEqual(holdReason(b.db, b.db.ticket('B'))?.open, ['F']);
  assert.equal(holdReason(b.db, b.db.ticket('B')).text, 'Waits for the engine version that has the fix F');
  assert.equal(holdsAsBlocker(b.db.ticket('F'), b.db), true);
  assert.deepEqual(holdersOf(b.db, b.db.ticket('B'), routes(b.db, { lanes: [], pools: [] })).map(h => h.id), ['F']);
  assert.equal(await held(b), false, '1.2.0 is older than the release');
  assert.equal(await held(b, { version: '1.3.0' }), true);
  assert.equal(holdReason(b.db, b.db.ticket('B')), null);
  assert.equal(holdsAsBlocker(b.db.ticket('F'), b.db), false);
});

test('a done fix with no flag holds nothing, and one at 0 with no merge record is set free', async () => {
  const b = board();
  done(b);
  assert.equal(holdReason(b.db, b.db.ticket('B')), null);
  b.db.kv(freeKey('F'), '0');
  assert.equal(holdReason(b.db, b.db.ticket('B'))?.code, 'blocked');
  await heldPass(b.db, {});
  assert.equal(b.db.kv(freeKey('F')), '1');
});

test('the pass starts one release, looks at a bounded rate and raises one alarm after fixReleaseHours', async () => {
  const b = board();
  await b.merge(); done(b);
  let asked = 0;
  b.hub.releaseOf = async () => { asked++; return null; };
  const pass = () => heldPass(b.db, { githubFor: () => b.hub }, { holds: async () => false });
  await pass(); await pass();
  assert.equal(asked, 1);
  assert.equal(b.hub.started, 1);
  assert.equal(b.db.alarmed('fix-release:F').count, 0);
  b.tick(DEFAULT_POLICY.fixRelease + HELD_LOOK_MS);
  await pass();
  assert.equal(asked, 2);
  assert.equal(b.db.alarmed('fix-release:F').count, 1);
});

test('a fix in another repository holds once merged, and a checkout asks git', async () => {
  const f = board();
  await f.merge({ foreign: true });
  assert.equal(f.db.kv(freeKey('F')), '1');
  const c = board();
  await c.merge();
  assert.equal(await held(c, { holds: async commit => commit === 'abc123' }), true);
});

test('passes are recorded on any ticket after the engine holds the fix', async () => {
  const b = board(); await b.merge({ foreign: true }); b.tick(HOUR);
  b.db.startRun({ id: 'B#2', ticket: 'B', job: 'build' }); b.db.setStep('B#2', 'build/merged', 'done', {});
  assert.equal(notePassesAll(b.db), 1);
  assert.equal(b.db.keyed('faultpass:F:').length, 1);
});

// The proof of the line: merged, held fixes in a row whose broken step ran again with no return of the fault.
function fixTicket(b, id, { pass = true } = {}) {
  b.db.upsertTicket({ id, source: 's', job: 'build', intent: 'open', parent: 'O', title: id });
  b.db.addEntry({ ticket: 'O', kind: 'made', key: `diagnose:${id}:x`, body: { id } });
  b.db.addEntry({ ticket: 'B', kind: 'fault', key: `fault:${id}:1`, body: { ...REC, ticket: 'B', fix: id, code: `c-${id}`, place: { file: `src/${id}.mjs`, function: 'x' } } });
  b.db.addEntry({ ticket: id, kind: 'note', key: `faultmerged:${id}`, body: { text: 'm', read: { commit: 'c', files: [], foreign: true, at: b.at() } } });
  b.db.addEntry({ ticket: id, kind: 'note', key: `faultheld:${id}`, body: { text: 'h', read: { version: '1.2.0' } } });
  if (pass) b.db.addEntry({ ticket: id, kind: 'note', key: `faultpass:${id}:r`, body: { text: 'p', read: { at: b.at() + 1 } } });
  b.tick(10);
}
test('the proof counts merged held fixes with a pass, with no end record, and goes to 0 on a return', () => {
  const b = board();
  fixTicket(b, 'G1'); fixTicket(b, 'G2');
  assert.equal(fixesStayedGone(b.db), 2);
  fixTicket(b, 'G3', { pass: false });
  assert.equal(fixesStayedGone(b.db), 2, 'a fix whose step has not run again is not counted and does not reset');
  b.tick(HOUR);
  b.db.addEntry({ ticket: 'B', kind: 'fault', key: 'fault:B#9:build/merged:0', body: { ...REC, ticket: 'B', run: 'B#9', code: 'c-G2', place: { file: 'src/G2.mjs', function: 'x' } } });
  assert.equal(fixesStayedGone(b.db), 0);
  fixTicket(b, 'G5');
  assert.equal(fixesStayedGone(b.db), 1);
});

test('entries an older engine stored still read: an end record, a send-back and a return', () => {
  const b = board();
  fixTicket(b, 'G1');
  b.db.addEntry({ ticket: 'G1', kind: 'note', key: 'faultend:G1', body: { text: 'e', read: { reason: 'confirmed', at: b.at() } } });
  b.db.addEntry({ ticket: 'G1', kind: 'note', key: 'faultreturn:G1:x', body: { text: 'r', read: {} } });
  assert.ok(mergeOf(b.db, 'G1') && heldOf(b.db, 'G1'));
  assert.equal(fixesStayedGone(b.db), 0);
});

// The hourly look walked every run of every ticket for each fix: 8 to 15 seconds with no answer from the engine, each hour (2026-12-30).
test('the look at the passes walks no ticket and no run, and writes one note for each run that completed the step', async () => {
  const b = board({ release: '1.3.0' });
  await b.merge();
  done(b);
  assert.equal(await held(b, { version: '1.3.0' }), true);
  b.tick(HOUR);
  for (let i = 0; i < 5; i++) {
    b.db.upsertTicket({ id: `P-${i}`, source: 's', job: 'build', intent: 'open', parent: 'O', title: `Later ${i}` });
    b.db.startRun({ id: `P-${i}#1`, ticket: `P-${i}`, job: 'build' });
    b.db.setStep(`P-${i}#1`, 'build/merged', i < 4 ? 'done' : 'failed', {});
  }
  const walked = [], seen = new Proxy(b.db, { get: (t, k) => { if (k === 'runsOf' || k === 'step' || k === 'tickets') walked.push(k); return t[k]; } });
  assert.equal(notePassesAll(seen), 4, 'one for each run whose step is done');
  b.tick(HOUR);
  assert.equal(notePassesAll(seen), 0, 'a run that is written is not written again');
  assert.deepEqual(walked, []);
});
