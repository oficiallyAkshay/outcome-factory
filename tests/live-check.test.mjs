// The last live check of a build (src/live-check.mjs): the build ships its code and names the check, a proof check makes it on the
// engine machine after the merge, and the ticket is done only when it was seen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { parseResult } from '../adapters/agent/result.mjs';
import { PROOF_JOB, PROOF_RUNBOOK } from '../src/proof-read.mjs';
import { liveParts } from '../src/live-check.mjs';
import { undoneEntries } from '../src/build-findings.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { explainer, usage } from '../src/router.mjs';
import { needsNote, remoteOf } from '../adapters/agent/remote.mjs';
import { readFileSync } from 'node:fs';
import { hashOf, OTHER } from '../src/sheets.mjs';
import { liveNeeds } from '../src/live-check.mjs';
import { PLACE } from '../adapters/agent/remote.mjs';

const PART = 'Does the board show the new badge on a live card?';
const LEFT = { leftOut: [{ part: PART, state: 'live' }] };
const T0 = 1_800_000_000_000, PR = { type: 'pull-request', repo: 'desk', number: 7 };
const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }, { id: 'ship', kind: 'code', run: 'ship' }] };

// checks: what each proof check answers, in order (a check-in's fields, or an Error).
function world({ makes = [LEFT], checks = [{ value: 1, saw: 'the badge is on card 4' }], far = null, sheet = null } = {}) {
  const clock = { now: 1_800_000_000_000 }, db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'T', source: 's', job: 'build', intent: 'open', title: 'Add the badge', repo: 'desk', blockers: [], labels: [] });
  const calls = { make: [], check: [], ship: 0 }, adapters = { tracker: local({ db }) };
  if (far) adapters.agent = { remoteSlots: far };
  if (sheet) { const body = { os: 'mac', repos: ['desk'], minutes: 90, browser: false, board: true, rewrite: false, vault: false, build: 'r1', ...sheet }; db.sheetPut({ machine: OTHER, hash: hashOf(body), body: JSON.stringify(body), sent: true }); }
  Object.assign(adapters.agent ??= {}, { run: async a => {
    if (a.runbook.id === 'build') { calls.make.push(a); return { ...parseResult(`RESULT: ${JSON.stringify({ status: 'done', result: 'built', ...(makes[calls.make.length - 1] ?? makes.at(-1)) })}`, { build: true }), proof: { sessionId: `m${calls.make.length}`, turns: 1 } }; }
    calls.check.push(a); (calls.places ??= []).push(a.db.kv(`${PLACE}${a.run}`));
    const c = checks[calls.check.length - 1] ?? checks.at(-1);
    if (c instanceof Error) throw c;
    return { status: 'done', result: 'looked', proof: { sessionId: `c${calls.check.length}`, turns: 1 }, checkIns: a.outputs.due.proofs.map(p => ({ line: p.line, ...c })) };
  } });
  const { code, waits } = builtins(adapters), lanes = [{ id: 'main', catchAll: true, slots: 1 }];
  const ctl = createController(db, { lanes, slots: 1, sideJobs: far ? 1 : undefined, minFreeGb: 0, disk: () => 1e12, runbooks: { build: BUILD, [PROOF_JOB]: structuredClone(PROOF_RUNBOOK) }, code: { ...code, ship: async () => `shipped ${++calls.ship}` }, waits, adapters });
  const pass = async (n = 1) => { for (let i = 0; i < n; i++) { clock.now += 1000; await ctl.tick(); await ctl.settle(); } };
  return { db, clock, calls, pass, L: layoutOf(lanes, 1, []), runs: job => db.runsOf('T').filter(r => r.job === job) };
}

test('the build ships, its live check goes to a proof check here, and the ticket is done only after it passed', async () => {
  const w = world();
  await w.pass();
  assert.deepEqual([w.calls.make.length, w.calls.ship, w.calls.check.length], [1, 1, 0], 'the code went out first, and nobody was sent back');
  const [run] = w.runs('build');
  assert.equal(run.state, 'waiting');
  assert.equal(w.db.ticket('T').stage, 'waiting', 'not done yet');
  assert.equal(explainer(w.db, w.L)(w.db.ticket('T')), `waits for its live check on the engine machine: ${PART}`);
  assert.deepEqual(usage(w.db, w.L), { main: 0 }, 'it holds no slot');
  await w.pass();
  assert.equal(w.runs(PROOF_JOB).length, 1);
  const [proof] = w.calls.check[0].outputs.due.proofs;
  assert.deepEqual([proof.live, proof.readOn, proof.source.question, w.calls.check[0].outputs.due.live], [true, 'engine Mac', PART, true]);
  await w.pass(2);
  assert.equal(w.db.run(run.id).state, 'done');
  assert.equal(w.db.ticket('T').stage, 'done');
  assert.equal(w.calls.make.length, 1, 'no agent of the build ran again');
  assert.match(w.db.entries('T', 'note').find(e => e.key.startsWith('live-check:')).body.text, /seen: Does the board show .*card 4/);
});

test('a check that did not pass goes back to the build with what was seen, and the fix is checked again', async () => {
  const w = world({ checks: [{ value: 0, saw: 'no badge on any card' }, { value: 1, saw: 'the badge is there' }] });
  await w.pass(4);
  assert.equal(w.calls.make.length, 2);
  assert.match(w.calls.make[1].instructions.join('\n'), /did not pass\. "Does the board show[^"]*": no badge on any card/);
  assert.equal(w.calls.ship, 2, 'the fix goes out as a second change');
  assert.notEqual(w.db.ticket('T').stage, 'done');
  await w.pass(3);
  assert.equal(w.calls.check.length, 2);
  assert.equal(w.db.ticket('T').stage, 'done');
});

test('a check whose run fails is asked again, and one that never reads goes back with the reason', async () => {
  const once = world({ checks: [new Error('the reader fell over'), new Error('the reader fell over'), { value: 1 }] });
  await once.pass(7);
  assert.equal(once.db.ticket('T').stage, 'done', 'the check was not lost');
  const never = world({ checks: [new Error('the reader fell over')], makes: [LEFT, { leftOut: [] }] });
  await never.pass(4);
  assert.notEqual(never.db.ticket('T').stage, 'done');
  await never.pass(8);
  assert.equal(never.runs(PROOF_JOB).length, 3, 'three tries');
  assert.match(never.calls.make[1].instructions.join('\n'), /not checked: the proof check ended 3 times before it read anything/);
});

test('three checks that did not pass stop the build for a person, and a new round asks again', async () => {
  const w = world({ checks: [{ value: 0, saw: 'nothing' }] });
  await w.pass(12);
  assert.equal(w.calls.check.length, 3);
  assert.notEqual(w.db.ticket('T').stage, 'done');
  const [run] = w.runs('build');
  assert.match(JSON.stringify(w.db.runSteps(run.id)), /the live check did not pass 3 times/);
  const [rec] = w.db.keyed('fault:').filter(e => e.kind === 'fault');
  assert.equal(rec?.body.code, 'live-check-failed', 'its own cause code, never unknown');
  assert.equal(w.db.keyed('unknown:').length, 0, 'no timed retry as an unknown fault');
});

test('a check about something that has not happened yet is looked at again later, never sent back to the build', async () => {
  const notYet = { unread: true, notYet: true, watches: PR, reason: 'no such ticket has resolved yet', saw: 'status lists the only candidate as failing' };
  const w = world({ checks: [notYet, notYet, notYet, notYet, { value: 1, saw: 'a ticket resolved on another machine' }] });
  await w.pass(12);
  assert.equal(w.calls.check.length, 1, 'it waits before it looks again');
  assert.equal(w.calls.make.length, 1, 'the build was not sent back');
  for (let i = 0; i < 3; i++) { w.clock.now += 7 * 3600_000; await w.pass(4); }
  assert.ok(w.calls.check.length >= 4, 'asked again each time, more than the three tries that fail a check');
  assert.equal(w.calls.make.length, 1);
  assert.equal(w.db.keyed('fault:').length, 0, 'no fault record');
  w.clock.now += 7 * 3600_000; await w.pass(6);
  assert.equal(w.db.ticket('T').stage, 'done');
});

test('a check that stays not yet for three days goes back like one that did not pass', async () => {
  const notYet = { unread: true, notYet: true, watches: PR, reason: 'still nothing', saw: 'nothing' };
  const w = world({ checks: [notYet], makes: [LEFT, { leftOut: [] }] });
  await w.pass(4);
  w.clock.now += 73 * 3600_000; await w.pass(8);
  assert.equal(w.calls.make.length, 2, 'sent back with what was seen');
});

test('a check that could not be made (the release is not installed yet) holds the run and is not sent back', async () => {
  const w = world({ checks: [{ unread: true, reason: 'the installed engine is older than the release' }, { unread: true, reason: 'the installed engine is older than the release' }, { unread: true, reason: 'the installed engine is older than the release' }, { unread: true, reason: 'the installed engine is older than the release' }, { value: 1, saw: 'prints 0' }] });
  for (let i = 0; i < 8; i++) { await w.pass(3); w.clock.now += 31 * 60_000; }
  await w.pass(3);
  assert.equal(w.calls.make.length, 1, 'the build was never sent back for a check it cannot fix');
  assert.equal(w.calls.check.length, 5, 'asked again until the release was there');
  assert.equal(w.db.ticket('T').stage, 'done');
  assert.equal(w.db.keyed('fault:').filter(e => e.kind === 'fault').length, 0);
});

test('replay of a stopped run: two live checks that the installed engine cannot answer three times do not end the run', async () => {
  const one = 'After release, does `slots check --old-marks` print 0 on the live system?', two = 'After release, does `slots check --unexplained` print 0 on the live system?';
  const old = { unread: true, reason: 'The installed engine does not hold the change: the option is unknown to it.' };
  const w = world({ makes: [{ leftOut: [{ part: one, state: 'live' }, { part: two, state: 'live' }] }], checks: [old, old, old, { value: 1, saw: 'prints 0' }] });
  for (let i = 0; i < 6; i++) { await w.pass(3); w.clock.now += 31 * 60_000; }
  await w.pass(3);
  assert.equal(w.calls.make.length, 1, 'the build was never sent back');
  assert.equal(w.db.keyed('fault:').filter(e => e.kind === 'fault').length, 0, 'no fault of live-check-failed');
  assert.equal(w.db.ticket('T').stage, 'done');
});

test('replay: a load reading that cannot be taken on a young engine process three times holds the run, never a fault', async () => {
  const young = { unread: true, reason: 'The engine serve process has run only 1 min 25 s and has used 22.6 percent CPU so far, so a 5-minute reading started well after a restart is not possible now. I also could not confirm that 5 or more runs were waiting for a slot.' };
  const w = world({ checks: [young, young, young, { value: 1, saw: 'CPU stayed under 30 percent over 5 minutes' }] });
  for (let i = 0; i < 6; i++) { await w.pass(3); w.clock.now += 31 * 60_000; }
  await w.pass(3);
  assert.equal(w.db.keyed('fault:').filter(e => e.kind === 'fault').length, 0, 'no live-check-failed fault');
  assert.equal(w.calls.make.length, 1, 'the build was not sent back');

  assert.equal(w.db.ticket('T').stage, 'done');
});

test('a cancelled ticket needs no check', async () => {
  const w = world();
  await w.pass();
  w.db.setIntent('T', 'cancelled');
  await w.pass(2);
  assert.equal(w.calls.check.length, 0);
  assert.equal(w.db.kvKeys('proofsched:pending:').length, 0);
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

test('a check that read 0 because a needed event on another machine has not happened is looked at again, never sent back', async () => {
  const zero = { value: 0, notYet: true, watches: PR, saw: 'works.seen holds 3 builds items; merge other mac, merge railway and fork pull request are not seen' };
  const w = world({ checks: [zero, zero, zero, zero, { value: 1, saw: 'all builds items seen' }] });
  await w.pass(12);
  assert.equal(w.calls.make.length, 1, 'the build was not sent back');
  for (let i = 0; i < 3; i++) { w.clock.now += 7 * 3600_000; await w.pass(4); }
  assert.ok(w.calls.check.length >= 4);
  assert.equal(w.calls.make.length, 1);
  assert.equal(w.db.keyed('fault:').length, 0);
  w.clock.now += 7 * 3600_000; await w.pass(6);
  assert.equal(w.db.ticket('T').stage, 'done');
});

// OSS-6360 and OSS-6501 handed over steps to do on the engine machine as live checks; the proof check only looks, so each run waited
// 6 hours at a time for a step nobody did.
const DOING = [
  { leftOut: [{ part: 'Set the flag in the plist, then run the probe once on the engine machine', state: 'live' }] },
  { leftOut: [{ part: 'Has the engine machine run schedule-probe.mjs --write', state: 'live' }, { part: PART, state: 'live' }] },
];
for (const [i, doing] of DOING.entries()) {
  test(`a live part that asks for a step to do goes back to the build with the rule, and no wait starts (case ${i + 1})`, async () => {
    const w = world({ makes: [doing, { leftOut: [] }] });
    await w.pass(2);
    assert.equal(w.calls.make.length, 2, 'the build was sent back at once');
    assert.match(w.calls.make[1].instructions.join('\n'), /Do the step in this run\. When it must run on the engine machine, end blocked with "needs": \["engine"\]/);
    assert.equal(w.calls.check.length, 0, 'no proof check was asked for the step');
    const live = w.db.runsOf('T').flatMap(r => w.db.runSteps(r.id)).filter(s => /live-check/.test(s.id) && s.state === 'waiting');
    assert.equal(live.length, 0, 'no 6 hour wait at the live check');
    await w.pass(4);
    assert.equal(w.db.ticket('T').stage, 'done', 'the run ends done with the step done in the build');
  });
}

test('a live check that read "not yet" and declares that no event can change it goes back to the build with what was seen', async () => {
  const stuck = { unread: true, notYet: true, noEvent: true, reason: 'the flag is off and nothing is queued', saw: 'the probe never ran' };
  const w = world({ checks: [stuck], makes: [LEFT, { leftOut: [] }] });
  await w.pass(5);
  assert.equal(w.calls.make.length, 2, 'no 6 hour wait: sent back with what was seen');
  assert.match(w.calls.make[1].instructions.join('\n'), /nothing is queued/);
});

test('an instruction of the owner ends the 6 hour hold of a live check at once, and the build reads it', async () => {
  const notYet = { unread: true, notYet: true, watches: PR, reason: 'not yet', saw: 'nothing yet' };
  const w = world({ checks: [notYet], makes: [LEFT, { leftOut: [] }] });
  await w.pass(5);
  assert.equal(w.calls.make.length, 1, 'held');
  w.db.addEntry({ ticket: 'T', kind: 'instruction', key: 'n:T:said1', body: { text: 'The flag is set now. Go on.' } });
  await w.pass(4);
  assert.equal(w.calls.make.length, 2, 'the step ran again with no clock change');
  assert.match(w.calls.make[1].instructions.join('\n'), /The flag is set now/);
});

// A side job holds the one side place of the engine machine; the other Mac has a free slot and a sheet.
const FAR = { cmd: ['runner'], slots: 2, repos: ['desk'], timeoutMin: 90, home: 'desk', has: { here: ['signed-in-browser', 'board-data', 'engine', 'mac', 'desktop-app', 'long-run'], other: ['mac'], cells: [] } };
const fullHere = w => { w.db.upsertTicket({ id: 'S', source: 's', job: 'report', intent: 'open', title: 'x', blockers: [], labels: [] }); w.db.startRun({ id: 'R#1', ticket: 'S', job: 'report', lane: 'main', ttl: 1e9, owner: 'o', runbook: { id: 'report', steps: [] } }); w.db.kv('cell:goes:R#1', w.clock.now); };

test('a live check starts on the other Mac when the engine Mac has no free place and its sheet reports what the check needs', async () => {
  const w = world({ far: FAR, sheet: { board: true } });
  await w.pass(); fullHere(w);
  await w.pass(2);
  assert.equal(w.runs(PROOF_JOB).length, 1, 'the check started');
  assert.deepEqual(w.calls.places, ['remote'], 'on the other Mac');
});

test('a live check that declares it needs the engine machine waits for it, and its card says why', async () => {
  const w = world({ far: FAR, sheet: { board: true }, makes: [{ leftOut: [{ part: PART, state: 'live', needs: ['engine'] }] }] });
  assert.deepEqual(liveNeeds({ status: 'done', leftOut: [{ part: PART, state: 'live', needs: ['engine'] }] }), ['engine']);
  await w.pass(); fullHere(w);
  await w.pass(3);
  assert.equal(w.runs(PROOF_JOB).length, 0, 'it waits for the engine machine');
  assert.match(explainer(w.db, w.L)(w.db.ticket('T')), /live check on the engine machine, which has what it needs \(engine\)/);
});

// A "not yet" answer names what it waits for (src/moot.mjs lookThing), or it is an ordinary failed check.
test('a bare "not yet" goes back to the build at once and starts no hold', async () => {
  const bare = { unread: true, notYet: true, reason: 'the job has not run' };
  const w = world({ checks: [bare], makes: [LEFT, { leftOut: [] }] });
  await w.pass(5);
  assert.equal(w.calls.make.length, 2, 'sent back with what was seen, no 6 hour wait');
  assert.match(w.calls.make[1].instructions.join('\n'), /the job has not run[^]*no valid thing it waits for \(it names no thing\)/);
  assert.equal(w.db.runSteps(w.runs('build')[0].id).filter(s => /live-check/.test(s.id) && s.state === 'waiting' && s.output?.live?.hold).length, 0);
});

test('a "not yet" that names a pull request waits for it, and for no more than the hold', async () => {
  const named = { unread: true, notYet: true, watches: PR, reason: 'the pull request is open', saw: 'pull request 7 is not merged' };
  const w = world({ checks: [named, { value: 1, saw: 'it is merged and live' }] });
  await w.pass(5);
  assert.equal(w.calls.make.length, 1, 'not sent back');
  const held = w.db.runSteps(w.runs('build')[0].id).find(s => /live-check/.test(s.id) && s.state === 'waiting');
  assert.deepEqual([held.output.thing.type, held.output.thing.number], ['pull-request', 7], 'the wait names its thing');
  w.clock.now += 7 * 3600_000; await w.pass(6);
  assert.equal(w.db.ticket('T').stage, 'done');
});

test('a named time holds once for a part, and a second time for it goes back to the build', async () => {
  const at = h => ({ unread: true, notYet: true, watches: { type: 'time', at: T0 + h * 3600_000 }, saw: 'the nightly job runs at the named time' });
  const w = world({ checks: [at(3), at(7)], makes: [LEFT, { leftOut: [] }] });
  await w.pass(5);
  assert.deepEqual([w.calls.check.length, w.calls.make.length], [1, 1], 'held once for the time');
  w.clock.now = T0 + 3.5 * 3600_000; await w.pass(5);
  assert.equal(w.calls.check.length, 2, 'asked again when the time came');
  assert.equal(w.calls.make.length, 2, 'a second time for the same part is refused: back to the build');
  assert.match(w.calls.make[1].instructions.join('\n'), /its time was used already/);
});

test('an old stored hold with no named thing ends at its time and gets a new check under the rule', async () => {
  const named = { unread: true, notYet: true, watches: PR, saw: 'not merged' }, bare = { unread: true, notYet: true, saw: 'still nothing' };
  const w = world({ checks: [named, bare], makes: [LEFT, { leftOut: [] }] });
  await w.pass(5);
  const [run] = w.runs('build'), held = w.db.runSteps(run.id).find(s => /live-check/.test(s.id) && s.state === 'waiting');
  const { thing: _t, timed: _d, ...old } = held.output.live, hold = w.clock.now + 3600_000; // the shape stored before the rule: a hold with no thing
  w.db.setStep(run.id, held.id, 'waiting', { live: { ...old, hold }, until: { kind: 'time', at: hold } });
  w.clock.now += 1800_000; await w.pass(3);
  assert.equal(w.calls.check.length, 1, 'the old hold still runs to its time');
  w.clock.now += 1900_000; await w.pass(6);
  assert.equal(w.calls.check.length, 2, 'then it gets a new check');
  assert.equal(w.calls.make.length, 2, 'and the new check, naming nothing, goes back to the build');
});
