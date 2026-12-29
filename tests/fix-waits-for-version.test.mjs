// A merged fault fix that the running engine does not hold yet: what joins it, what restarts after it, and what a merge still owes.
// The tickets and repositories here are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { fileFix } from '../src/diagnose.mjs';
import { recordFault } from '../src/fault-record.mjs';
import { restartCheck } from '../src/restart-gate.mjs';
import { noteFixMerged, checkHeld, heldPass, mergeOf, freeKey, HELD_LOOK_MS } from '../src/fault-watch.mjs';
import { builtins } from '../src/steps.mjs';
import { fileFollowUp } from '../src/follow-up.mjs';
import { ask, answer, giveInstructions, answerInstruction, ordersOwed } from '../src/questions.mjs';
import { DEFAULT_POLICY } from '../src/policy.mjs';
import { local } from '../adapters/tracker/local.mjs';

const hub = { slug: 'o/r', mergeCommit: async () => 'abc123', files: async () => [], releaseOf: async () => null, startRelease: async () => {}, findPr: async () => null,
  pr: async () => null, changed: async () => false, localHead: async () => null, branchFacts: async () => ({ tip: null, prs: [] }), deleteBranch: async () => {} };

function board() {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'O', source: 'local', job: 'review', intent: 'open', title: 'Parent: the fault stays gone', body: '## Done when\n- It holds\n  It holds.', repo: 'r' });
  for (const id of ['B', 'C']) db.upsertTicket({ id, source: 'local', job: 'build', intent: 'open', parent: 'O', title: `Broken ${id}`, repo: 'r' });
  return { db, tick: ms => { t += ms; } };
}
const rules = { filing: { alarms: { under: 'O', repo: 'r' } }, policy: DEFAULT_POLICY };
const breakOn = (db, ticket) => {
  db.startRun({ id: `${ticket}#1`, ticket, job: 'build' });
  recordFault(db, { code: 'start-fail', ticket, run: `${ticket}#1`, sid: 'build/make', error: 'boom' });
  return fileFix(db, { ticket, run: `${ticket}#1`, sid: 'build/make', error: 'boom', found: { where: 'engine', kind: 'loop', cause: 'a loop' } }, { tracker: local({ db }) }, rules);
};

test('the same fault joins a done fix that waits for its version, and no second fix is filed', async () => {
  const { db } = board();
  const fix = await breakOn(db, 'B');
  await noteFixMerged(db, fix, { hub, pr: 7 });
  db.setIntent(fix, 'closed');
  assert.equal(await breakOn(db, 'C'), fix);
  assert.ok(db.ticket('C').blockers.includes(fix));
});

test('the held time ends the wait of a run that started after the fix closed', async () => {
  const { db, tick } = board();
  const fix = await breakOn(db, 'B');
  await noteFixMerged(db, fix, { hub, pr: 7 });
  db.setIntent(fix, 'closed');
  tick(1000);
  db.upsertTicket({ id: 'D', source: 'local', job: 'build', intent: 'open', title: 'Waits', repo: 'r', blockers: [fix] });
  db.startRun({ id: 'D#1', ticket: 'D', job: 'build' });
  db.noteEnd?.('D#1');
  db.addEntry({ ticket: 'D', kind: 'stopped', key: 'stopped:D#1', body: { run: 'D#1', reason: 'it waits', on: [fix] } });
  db.moveRun('D#1', ['running'], 'cancelled', { reason: 'withdrawn', by: 'waits' });
  assert.equal(restartCheck(db, db.ticket('D')).ok, false, 'not held yet, and nothing ended since the run');
  tick(1000);
  assert.equal(await checkHeld(db, fix, { hub, holds: async () => true }), true);
  assert.deepEqual(restartCheck(db, db.ticket('D')), { ok: true, rule: 'b' });
});

// A run that ends at "nothing left on main" after an earlier run of the ticket recorded a merge, with an owner order owed.
async function afterRecordedMerge({ lines = null, create = null } = {}) {
  const { db } = board();
  const fix = await breakOn(db, 'B');
  if (lines) db.upsertTicket({ id: fix, source: 'local', line: lines, repo: 'r' });
  db.startRun({ id: `${fix}#1`, ticket: fix, job: 'build' });
  db.addEvent({ key: `engine:merged:${fix}#1:7`, source: 'engine', type: 'pr.merged', ticket: fix, payload: { number: 7 } }, { handled: true });
  db.moveRun(`${fix}#1`, ['running'], 'cancelled', { reason: 'withdrawn', by: 'pause' });
  db.startRun({ id: `${fix}#2`, ticket: fix, job: 'build' });
  ask(db, fix, { need: { kind: 'step', step: 'build/make' }, text: 'Add a second field too?', suggestion: 'Yes', evidence: ['the ticket'], choices: [{ label: 'Yes', description: 'one more' }, { label: 'No', description: 'nothing' }] });
  answer(db, fix, { round: 1, choice: 'Yes', text: 'add the field price' });
  const round = 1, q = db.entries(fix, 'question')[0].body;
  db.addEntry({ ticket: fix, kind: 'instruction', key: `answer:${fix}:${round}`, body: { text: answerInstruction(q, 'Yes', 'add the field price') } });
  assert.equal(ordersOwed(db, fix).length, 1);
  const tracker = local({ db });
  if (create) tracker.create = create;
  const { waits } = builtins({ github: hub, agent: {}, tracker }, rules);
  const run = () => waits['github.pr.merged']({ db, run: `${fix}#2`, ticket: db.ticket(fix), outputs: {}, step: { id: 'build/merged' } });
  return { db, fix, run, tracker };
}
const followUps = db => db.tickets().filter(t => t.title.startsWith('Follow-up:'));

test('a new run after a recorded merge files the owed order and records the fix merge', async () => {
  const w = await afterRecordedMerge();
  await w.run();
  assert.equal(followUps(w.db).length, 1);
  assert.match(followUps(w.db)[0].body, /add the field price/);
  assert.equal(mergeOf(w.db, w.fix).body.read.pr, 7);
  assert.equal(w.db.kv(freeKey(w.fix)), '0');
  assert.equal(ordersOwed(w.db, w.fix).length, 0);
});

test('a line the outcome no longer has is dropped from the follow-up', async () => {
  const w = await afterRecordedMerge({ lines: 3 });
  await w.run();
  assert.equal(followUps(w.db).length, 1);
  assert.notEqual(followUps(w.db)[0].line, 3);
});

test('a refused follow-up raises an alarm that holds the order, and the ticket ends', async () => {
  const w = await afterRecordedMerge({ create: async () => { throw Object.assign(new Error('the filing check refuses it'), { kind: 'refused' }); } });
  await w.run();
  const alarm = w.db.alarms().find(a => a.key === `owed:followup:${w.fix}`);
  assert.match(alarm.text, /add the field price/);
  assert.equal(ordersOwed(w.db, w.fix).length, 0);
});

test('a follow-up filed twice with one key is one ticket', async () => {
  const { db } = board(), adapters = { tracker: local({ db }) };
  const a = await fileFollowUp(db, adapters, 'B', { key: 'k', text: 't' });
  assert.equal(await fileFollowUp(db, adapters, 'B', { key: 'k', text: 't' }), a);
});

test('a fix the tracker closed before the merge check is looked up once, and holds until the engine holds it', async () => {
  const { db, tick } = board();
  let asked = 0;
  const gh = { ...hub, branchFacts: async () => { asked++; return { tip: null, prs: [{ number: 7, state: 'MERGED', head: 'h' }] }; } };
  const adapters = { githubFor: () => gh };
  const old = await breakOn(db, 'C');
  db.startRun({ id: `${old}#1`, ticket: old, job: 'build' });
  db.setIntent(old, 'closed');
  tick(1000);
  await heldPass(db, adapters, { holds: async () => false });
  assert.equal(asked, 0, 'a fix that ended before the upgrade holds nothing');
  db.upsertTicket({ id: 'E', source: 'local', job: 'build', intent: 'open', parent: 'O', title: 'Fix two', repo: 'r' });
  db.addEntry({ ticket: 'O', kind: 'made', key: 'diagnose:B:x', body: { id: 'E' } });
  db.startRun({ id: 'E#1', ticket: 'E', job: 'build' });
  tick(1000);
  db.setIntent('E', 'closed');
  await heldPass(db, adapters, { holds: async () => false });
  assert.equal(db.kv(freeKey('E')), '0');
  assert.equal(mergeOf(db, 'E').body.read.pr, 7);
  tick(HELD_LOOK_MS);
  await heldPass(db, adapters, { holds: async () => false });
  assert.equal(asked, 1);
});

test('at the start, an old "what now?" question on a fault fix closes by itself', async () => {
  const { db } = board();
  const fix = await breakOn(db, 'B');
  db.startRun({ id: `${fix}#1`, ticket: fix, job: 'build' });
  ask(db, fix, { text: `The fault x came back again after the fix ${fix} was sent back 2 times: what now?`, class: 'owner', need: { kind: 'step', step: 'build/make' }, suggestion: 'Leave the fix stopped', evidence: ['e'], choices: [{ label: 'Leave the fix stopped', description: 'a' }, { label: 'Send the fix back once more', description: 'b' }] });
  db.addEntry({ ticket: fix, kind: 'note', key: `faultreturn:${fix}:r`, body: { text: 'r', read: { asked: true } } });
  assert.ok(db.openQuestion(fix));
  await heldPass(db, {});
  assert.equal(db.openQuestion(fix), null);
});

test('a merged fix whose commit cannot be read raises the release alarm', async () => {
  const { db, tick } = board();
  const fix = await breakOn(db, 'B');
  await noteFixMerged(db, fix, { hub: { mergeCommit: async () => null }, pr: 7 });
  tick(DEFAULT_POLICY.fixRelease);
  await checkHeld(db, fix, { hub: { mergeCommit: async () => { throw new Error('no access'); } } });
  assert.equal(db.alarmed(`fix-release:${fix}`).count, 1);
});
