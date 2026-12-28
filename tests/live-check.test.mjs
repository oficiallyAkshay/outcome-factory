// The last live check of a build (src/live-check.mjs): the build ships its code and names the check. The ticket closes when its work
// merges; the run never waits at a live check, and the line's proof reads the live parts after the close.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { parseResult } from '../adapters/agent/result.mjs';
import { PROOF_JOB, PROOF_RUNBOOK } from '../src/proof-read.mjs';
import { liveParts } from '../src/live-check.mjs';
import { endOldHolds, time } from '../src/until.mjs';
import { undoneEntries } from '../src/build-findings.mjs';
import { needsNote, remoteOf } from '../adapters/agent/remote.mjs';
import { readFileSync } from 'node:fs';

const PART = 'Does the board show the new badge on a live card?';
const LEFT = { leftOut: [{ part: PART, state: 'live' }] };
const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }, { id: 'ship', kind: 'code', run: 'ship' }] };
const HOUR = 3600_000;

function world({ makes = [LEFT] } = {}) {
  const clock = { now: 1_800_000_000_000 }, db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'T', source: 's', job: 'build', intent: 'open', title: 'Add the badge', repo: 'desk', blockers: [], labels: [] });
  const calls = { make: [], check: [], ship: 0 }, adapters = { tracker: local({ db }) };
  adapters.agent = { run: async a => {
    if (a.runbook.id === 'build') { calls.make.push(a); return { ...parseResult(`RESULT: ${JSON.stringify({ status: 'done', result: 'built', ...(makes[calls.make.length - 1] ?? makes.at(-1)) })}`, { build: true }), proof: { sessionId: `m${calls.make.length}`, turns: 1 } }; }
    calls.check.push(a);
    return { status: 'done', result: 'looked', proof: { sessionId: `c${calls.check.length}`, turns: 1 }, checkIns: a.outputs.due.proofs.map(p => ({ line: p.line, value: 1, saw: 'seen' })) };
  } };
  const { code, waits } = builtins(adapters), lanes = [{ id: 'main', catchAll: true, slots: 1 }];
  const make = () => createController(db, { lanes, slots: 1, minFreeGb: 0, disk: () => 1e12, runbooks: { build: BUILD, [PROOF_JOB]: structuredClone(PROOF_RUNBOOK) }, code: { ...code, ship: async () => `shipped ${++calls.ship}` }, waits, adapters });
  let ctl = null;
  const pass = async (n = 1) => { ctl ??= make(); for (let i = 0; i < n; i++) { clock.now += 1000; await ctl.tick(); await ctl.settle(); } };
  return { db, clock, calls, pass, runs: job => db.runsOf('T').filter(r => r.job === job) };
}

const liveWaits = (db, run) => db.runSteps(run).filter(s => /live-check/.test(s.id) && s.state === 'waiting');

test('a build that names a live check closes at its merge: no hold, no check of its own, no send-back', async () => {
  const w = world();
  await w.pass(3);
  const [run] = w.runs('build');
  assert.deepEqual([w.calls.make.length, w.calls.ship], [1, 1], 'the code went out once');
  assert.equal(w.db.run(run.id).state, 'done');
  assert.equal(w.db.ticket('T').stage, 'done', 'done at the merge');
  assert.equal(liveWaits(w.db, run.id).length, 0, 'the run never waited at a live check');
  assert.equal(w.runs(PROOF_JOB).length, 0, 'no proof check of the build itself');
  assert.equal(w.db.kvKeys('proofsched:pending:').length, 0);
});

test('a run held by a live check when the engine updates ends at start as done, and its build does not run again', async () => {
  const w = world();
  w.db.startRun({ id: 'T#1', ticket: 'T', job: 'build', lane: 'main', ttl: 60_000, runbook: BUILD });
  w.db.setStep('T#1', 'build/make', 'done', { status: 'done', result: 'built', ...LEFT });
  w.db.setStep('T#1', 'build/ship', 'done', { out: 'shipped 0' });
  const hold = w.clock.now + 6 * HOUR;
  w.db.setStep('T#1', 'build/live-check', 'waiting', { live: { run: 'T#1', round: 1, parts: [PART], hold }, until: time(hold) });
  assert.ok(w.db.moveRun('T#1', ['running'], 'waiting'));
  await w.pass(3);
  assert.equal(w.db.run('T#1').state, 'done', 'it did not wait the 6 hours');
  assert.equal(w.calls.make.length, 0, 'no agent of the build ran again');
  assert.equal(w.runs(PROOF_JOB).length, 0);
});

test('endOldHolds ends each look-again wait and live-check hold once, and leaves every other wait', () => {
  let now = 1_000_000_000;
  const db = open(':memory:', { now: () => now });
  const far = now + 24 * HOUR, wait = (run, sid, output) => {
    const ticket = run.split('#')[0];
    db.upsertTicket({ id: ticket, source: 'local', title: 'x', job: 'build', intent: 'open', repo: 'app' });
    assert.ok(db.startRun({ id: run, ticket, job: 'build', lane: 'x', ttl: 60_000, runbook: BUILD }));
    db.setStep(run, sid, 'waiting', output);
    assert.ok(db.moveRun(run, ['running'], 'waiting'));
  };
  wait('W-1#1', 'build/live-check', { live: { run: 'W-1#1', round: 1, parts: [PART] }, until: time(far) });
  wait('W-2#1', 'build/make', { look: { reason: 'the release is not out' }, until: time(far) });
  wait('W-3#1', 'build/make', { failure: { error: 'x' }, until: time(far) });
  wait('W-4#1', 'build/make', { look: { reason: 'old' }, ended: true, until: time(now - 5) });
  now += 10;
  assert.deepEqual(endOldHolds(db).ended.sort(), ['W-1#1', 'W-2#1']);
  for (const id of ['W-1#1', 'W-2#1']) {
    const held = db.waitingStep(id);
    assert.deepEqual([held.output.ended, held.output.until], [true, time(now)], id);
  }
  assert.equal(db.waitingStep('W-2#1').output.look.reason, 'the release is not out', 'what it waited for is kept');
  assert.deepEqual(db.waitingStep('W-3#1').output.until, time(far), 'a failure hold is not touched');
  assert.deepEqual(endOldHolds(db).ended, [], 'a second start ends nothing more');
});

test('the shape and the words: live is a state of leftOut, no other machine is asked for it, and the brief says so', () => {
  assert.deepEqual(liveParts({ status: 'done', leftOut: [{ part: ` ${PART} `, state: 'live' }, { part: PART, state: 'live' }, { part: 'x', state: 'own' }, { part: 'held', state: 'live', ticket: 'T-2' }] }), [PART]);
  assert.deepEqual(liveParts({ status: 'blocked', leftOut: LEFT.leftOut }), []);
  assert.equal(undoneEntries({ status: 'done', ...LEFT })[0].state, 'live');
  assert.throws(() => parseResult('RESULT: {"status":"done","leftOut":[{"part":"x","state":"later"}]}', { build: true }), /leftOut/);
  assert.match(needsNote(remoteOf({ cmd: ['x'], slots: 1, repos: [] }), 'other'), /"leftOut" with the state "live"/);
  const brief = readFileSync(new URL('../template/index/build.md', import.meta.url), 'utf8');
  assert.match(brief, /you never wait for the engine machine to make a last check there/);
  assert.match(brief, /end blocked and name that thing in `needs`/);
});

// OSS-6360 and OSS-6501 handed over steps to do on the engine machine as live checks; the proof check only looks, so each run waited
// 6 hours at a time for a step nobody did.
const DOING = [
  { leftOut: [{ part: 'Set the flag in the plist, then run the probe once on the engine machine', state: 'live' }] },
  { leftOut: [{ part: 'Has the engine machine run schedule-probe.mjs --write', state: 'live' }, { part: PART, state: 'live' }] },
];
for (const [i, doing] of DOING.entries()) {
  test(`a live part that asks for a step to do never starts a wait (case ${i + 1})`, async () => {
    const w = world({ makes: [doing, { leftOut: [] }] });
    await w.pass(6);
    assert.equal(w.calls.check.length, 0, 'no proof check was asked for the step');
    assert.equal(w.db.runsOf('T').flatMap(r => liveWaits(w.db, r.id)).length, 0, 'no wait at the live check');
    assert.equal(w.db.ticket('T').stage, 'done');
  });
}
