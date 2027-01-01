// A failed step of no owner class is retried by rule, then gets one fix ticket, and asks no one (owner, 2026-12-23: 43 "Try again" answers
// in 48 hours). A failure in an owner class is asked at once, with its class.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { unstick } from '../src/unstick.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { settleUnneeded } from '../src/questions.mjs';
import { mendWaits } from '../src/until.mjs';
import { clearStuckAlarms, handledSince } from '../src/step-fails.mjs';

const build = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }] };
const SID = 'build/make';
const rules = { filing: { alarms: { under: 'FIXES', repo: 'engine' } } };
const failedWith = (fields = {}, extra = {}) => Object.assign(new Error('agent failed: the API has no such endpoint'), { kind: 'fatal', failed: { reason: 'the API has no such endpoint', tried: 'the v1 and v2 routes', suggestion: 'use the export file', ...fields }, ...extra });

function world(now) {
  let t = Date.now();
  const db = open(':memory:', { now: now ?? (() => t) });
  db.tick = ms => { t += ms; }; // a new run of a held step starts no sooner than its hold ends: the tests move this clock
  db.upsertTicket({ id: 'FIXES', source: 'local', title: 'Engine fixes', job: 'review' });
  db.upsertTicket({ id: 'O-1', source: 'local', title: 'An outcome', job: 'review' });
  db.upsertTicket({ id: 'S-1', source: 'local', title: 'S-1', job: 'build', parent: 'O-1', outcome: 'O-1' });
  return db;
}
let serial = 0;
const startRun = (db, ticket) => {
  for (const r of db.runsOf(ticket)) if (['waiting', 'running', 'interrupted'].includes(r.state)) db.moveRun(r.id, [r.state], 'cancelled', { reason: 'withdrawn' }); // a withdrawn run, then a new one
  const run = `${ticket}#${++serial}`;
  assert.ok(db.startRun({ id: run, ticket, job: 'build', runbook: bundleOf({ build }, 'build') }));
  return run;
};
const resume = (db, run) => db.moveRun(run, ['waiting'], 'running', { claimUntil: db.now() + 60_000 });
const engineOf = (db, agent, withTracker = true) => ({ runbooks: { build }, rules: withTracker ? rules : {}, adapters: { ...(withTracker ? { tracker: local({ db }) } : {}), agent: { run: agent } } });
const fixesOf = db => db.tickets().filter(t => t.parent === 'O-1' && /^Unblock /.test(t.title ?? ''));
const heldOut = (db, res) => { if (res?.retryAt > db.now()) db.tick(res.retryAt - db.now() + 1); };
const stuck = db => db.alarms().filter(a => a.key.startsWith('engine:stuck:'));

test('an agent that ends failed twice and then passes asks no one, and the second try reads the first try\'s reason and what was tried', async () => {
  const db = world();
  let calls = 0;
  const engine = engineOf(db, async () => { if (++calls <= 2) throw failedWith(calls === 2 ? { reason: 'the export file is empty', tried: 'the export route' } : {}); return { status: 'done', result: 'built' }; });
  let run = startRun(db, 'S-1'), res;
  for (let i = 0; i < 5; i++) { res = await executeRun(db, run, engine); if (res.state === 'done') break; assert.equal(res.kind, 'retry'); assert.ok(resume(db, run)); }
  assert.equal(res.state, 'done');
  assert.equal(calls, 3);
  assert.equal(db.openQuestion('S-1'), null, 'no question');
  assert.equal(db.entries('S-1', 'question').length, 0);
  const told = db.entries('S-1', 'instruction').filter(e => e.key.startsWith(`retry:${run}:${SID}:auto`));
  assert.equal(told.length, 2);
  assert.match(told[0].body.text, /try 2 of 4/);
  assert.match(told[0].body.text, /the API has no such endpoint[\s\S]*the v1 and v2 routes[\s\S]*use the export file[\s\S]*Do not repeat what was tried/, 'the second try reads the first try');
  assert.match(told[1].body.text, /try 3 of 4[\s\S]*the export file is empty[\s\S]*the export route/);
  assert.equal(db.keyed('stephandled:S-1:').length, 2, 'what handled each failure is stored');
  assert.equal(handledSince(db, 'S-1', SID, 'retry').length, 0, 'the count starts again once the step passed');
});

test('a step that fails on every try runs four times across withdrawn runs, then gets exactly one fix of kind unfinished, and the ticket waits on it', async () => {
  const db = world();
  let calls = 0;
  const engine = engineOf(db, async () => { calls++; throw failedWith(); });
  let run = startRun(db, 'S-1');
  for (let i = 1; i <= 4; i++) {
    const res = await executeRun(db, run, engine);
    if (i < 4) {
      assert.equal(res.kind, 'retry');
      if (i === 2) { assert.ok(db.moveRun(run, ['waiting'], 'cancelled', { reason: 'withdrawn' })); run = startRun(db, 'S-1'); } else assert.ok(resume(db, run));
    } else assert.equal(res.by, 'fix', 'the fourth failure files the fix and withdraws the run');
  }
  assert.equal(calls, 4, 'the step runs four times in all');
  assert.equal(db.entries('S-1', 'question').length, 0);
  const [fix, ...more] = fixesOf(db);
  assert.equal(more.length, 0, 'one fix ticket');
  assert.equal(fix.title, 'Unblock S-1: its step could not finish');
  assert.match(fix.body, /S-1[\s\S]*build\/make[\s\S]*the API has no such endpoint[\s\S]*the v1 and v2 routes[\s\S]*use the export file/);
  assert.deepEqual(db.ticket('S-1').blockers, [fix.id], 'the ticket waits on it');
  // A repeat of the pass files nothing more, and asks no one.
  const again = startRun(db, 'S-1');
  const res = await executeRun(db, again, engine);
  assert.equal(res.state, 'waiting');
  assert.equal(fixesOf(db).length, 1, 'no second fix ticket');
  assert.equal(db.openQuestion('S-1'), null);
  assert.equal(stuck(db).length, 1, 'one alarm for the ticket and the step');
  assert.match(stuck(db)[0].text, /S-1[\s\S]*build\/make[\s\S]*no such endpoint/);
});

test('a fix that failed releases the wait; the step runs again and, when it still breaks, asks no one, files no second fix, doubles the wait and keeps one alarm', async () => {
  const db = world();
  const engine = engineOf(db, async () => { throw failedWith(); });
  let run = startRun(db, 'S-1');
  for (let i = 0; i < 4; i++) { await executeRun(db, run, engine); resume(db, run); }
  const [fix] = fixesOf(db);
  assert.deepEqual(db.ticket('S-1').blockers, [fix.id]);
  // The fix ticket's own run failed: it is stopped. It holds nothing, and no "Drop the blocker" question is asked.
  db.upsertTicket({ id: fix.id, source: 'local', job: 'build', repo: 'engine' });
  db.startRun({ id: `${fix.id}#9`, ticket: fix.id, job: 'build', lane: 'oss', ttl: 60_000, owner: 't' });
  db.moveRun(`${fix.id}#9`, ['running'], 'failed'); db.refreshStage(fix.id);
  assert.equal(db.ticket(fix.id).stage, 'stopped');
  const L = layoutOf([{ id: 'oss', slots: 3, mode: 'live' }], 3, []);
  await unstick(db, L, {}, {});
  assert.deepEqual(db.ticket('S-1').blockers, [], 'the blocker is off');
  assert.equal(db.openQuestion('S-1'), null, 'no question about the blocker');
  const waits = [];
  for (let i = 0; i < 3; i++) {
    run = startRun(db, 'S-1');
    const res = await executeRun(db, run, engine);
    assert.equal(res.state, 'waiting');
    waits.push(res.retryAt - db.now());
    heldOut(db, res);
  }
  assert.equal(fixesOf(db).length, 1, 'no second fix ticket');
  assert.equal(db.openQuestion('S-1'), null);
  assert.ok(waits[1] > waits[0] && waits[2] > waits[1], `the wait doubles: ${waits.join(', ')}`);
  assert.equal(stuck(db).length, 1, 'one alarm');
});

test('with no place to file, and for a fix ticket that breaks, no question is asked, the step waits longer each time and one alarm is open', async () => {
  const noPlace = world();
  const engine = engineOf(noPlace, async () => { throw new Error('disk image is malformed in worktree'); }, false);
  const waits = [];
  for (let i = 0; i < 7; i++) {
    const run = startRun(noPlace, 'S-1');
    const res = await executeRun(noPlace, run, engine);
    if (i >= 3) waits.push(res.retryAt - noPlace.now());
    else assert.equal(res.kind, 'retry');
    heldOut(noPlace, res);
  }
  assert.equal(noPlace.entries('S-1', 'question').length, 0);
  assert.ok(waits.every((w, i) => !i || w > waits[i - 1]), `longer each time: ${waits.join(', ')}`);
  assert.equal(stuck(noPlace).length, 1);

  // A fix ticket that breaks files no fix of its own.
  const db = world();
  const files = engineOf(db, async () => { throw new Error('disk image is malformed in worktree'); });
  let run = startRun(db, 'S-1');
  for (let i = 0; i < 4; i++) { await executeRun(db, run, files); resume(db, run); }
  const [fix] = db.tickets().filter(t => t.parent === 'O-1' && /^Fix the engine fault/.test(t.title ?? ''));
  assert.ok(fix, 'the fix of S-1 is filed');
  for (let i = 0; i < 6; i++) { run = startRun(db, fix.id); heldOut(db, await executeRun(db, run, files)); }
  assert.equal(db.tickets().filter(t => /^Fix the engine fault/.test(t.title ?? '')).length, 1, 'a fix ticket never gets one of its own');
  assert.equal(db.entries(fix.id, 'question').length, 0);
  assert.ok(stuck(db).some(a => a.ticket === fix.id));
});

test('a person\'s move to Canceled closes the question and clears the alarm', async () => {
  const db = world();
  const engine = engineOf(db, async () => { throw new Error('disk image is malformed in worktree'); }, false);
  for (let i = 0; i < 5; i++) await executeRun(db, startRun(db, 'S-1'), engine);
  assert.equal(stuck(db).length, 1);
  const money = world();
  await executeRun(money, startRun(money, 'S-1'), engineOf(money, async () => { throw failedWith({}, { class: 'money' }); }, false));
  assert.ok(money.openQuestion('S-1'));
  for (const d of [db, money]) d.upsertTicket({ id: 'S-1', source: 'local', intent: 'cancelled' });
  settleUnneeded(money);
  assert.equal(money.openQuestion('S-1'), null, 'the question closes');
  clearStuckAlarms(db);
  assert.equal(stuck(db).length, 0, 'the alarm is cleared');
});

test('a failure of class money is asked at once with that class, and a step refused with Stop on the outbound screen is not retried', async () => {
  const db = world();
  let calls = 0;
  const res = await executeRun(db, startRun(db, 'S-1'), engineOf(db, async () => { calls++; throw failedWith({}, { class: 'money' }); }));
  assert.equal(res.asked > 0, true);
  assert.equal(calls, 1, 'no retry');
  assert.equal(db.openQuestion('S-1').body.class, 'money');
  assert.deepEqual(db.openQuestion('S-1').body.choices.map(c => c.label), ['Try again', 'Drop it']);

  const stop = world();
  let tries = 0;
  const out = await executeRun(stop, startRun(stop, 'S-1'), engineOf(stop, async () => { tries++; throw Object.assign(new Error('outbound screen refused: a key-shaped line; the owner refused'), { kind: 'fatal', class: 'security' }); }));
  assert.equal(tries, 1);
  assert.notEqual(out.kind, 'retry');
  assert.ok(stop.openQuestion('S-1'), 'asked as before');
});

test('a step that still fails seven days after its fix ended parks its ticket in Backlog with one note, keeps its alarm and starts no further run', async () => {
  let clock = 1_800_000_000_000;
  const db = world(() => clock);
  const engine = engineOf(db, async () => { throw failedWith(); }, false);
  let res;
  for (let i = 0; i < 4; i++) res = await executeRun(db, startRun(db, 'S-1'), engine);
  assert.equal(db.ticket('S-1').intent ?? 'open', 'open', 'not parked yet');
  clock += 6 * 86_400_000;
  await executeRun(db, startRun(db, 'S-1'), engine);
  assert.notEqual(db.ticket('S-1').intent, 'held');
  clock += 2 * 86_400_000;
  await executeRun(db, startRun(db, 'S-1'), engine);
  assert.equal(db.ticket('S-1').intent, 'held', 'moved to Backlog');
  const notes = db.entries('S-1', 'note').filter(e => /Moved to Backlog/.test(e.body.text));
  assert.equal(notes.length, 1);
  assert.match(notes[0].body.text, /build\/make[\s\S]*no such endpoint/);
  assert.equal(stuck(db).length, 1, 'the alarm stays');
  await executeRun(db, startRun(db, 'S-1'), engine);
  assert.equal(db.entries('S-1', 'note').filter(e => /Moved to Backlog/.test(e.body.text)).length, 1, 'parked once');
  assert.ok(res);
});

test('the alarm of a held step goes once its step runs or waits on a look again, not only when it passes', () => {
  let clock = 1_800_000_000_000; // the alarm and the step share one instant until the clock moves
  const db = world(() => clock);
  const run = startRun(db, 'S-1');
  db.alarm({ key: `engine:stuck:S-1:${SID}`, ticket: 'S-1', text: 'S-1: the step build/make keeps failing and is not asked about.' });
  db.setStep(run, SID, 'waiting', { failure: { error: 'x' }, holds: 2, until: { kind: 'time', at: db.now() + 3600_000 } });
  clearStuckAlarms(db);
  assert.equal(stuck(db).length, 1, 'a step held on its failure keeps the alarm');
  db.setStep(run, SID, 'waiting', { thing: { type: 'time', at: db.now() + 3600_000 }, until: { kind: 'time', at: db.now() + 3600_000 } });
  clearStuckAlarms(db);
  assert.equal(stuck(db).length, 0, 'a step that waits on a look again is no longer failing');
});

test('a held step that only runs again clears its alarm with no recovery counted; a pass counts one', () => {
  let clock = 1_000_000;
  const db = world(() => clock);
  const run = startRun(db, 'S-1');
  const key = `engine:stuck:S-1:${SID}`;
  db.alarm({ key, ticket: 'S-1', text: 'S-1: the step build/make keeps failing and is not asked about.' });
  db.setStep(run, SID, 'running', {});
  clearStuckAlarms(db);
  assert.equal(stuck(db).length, 0, 'the alarm is cleared');
  assert.equal(JSON.parse(db.alarmRows().find(r => r.key === key).recovered_at ?? '[]').length, 0, 'a retry start is no recovery');
  db.alarm({ key, ticket: 'S-1', text: 'S-1: the step build/make keeps failing and is not asked about.' });
  clock += 1000;
  db.setStep(run, SID, 'done', {});
  clearStuckAlarms(db);
  assert.equal(JSON.parse(db.alarmRows().find(r => r.key === key).recovered_at).length, 1, 'a pass is one recovery');
});

test('the alarm of a step whose ticket is stopped goes with no recovery counted', () => {
  const db = world(() => 1_000_000);
  startRun(db, 'S-1');
  const key = `engine:stuck:S-1:${SID}`;
  db.alarm({ key, ticket: 'S-1', text: 'S-1: the step build/make keeps failing and is not asked about.' });
  db.setIntent('S-1', 'cancelled');
  clearStuckAlarms(db);
  assert.equal(stuck(db).length, 0, 'the alarm is cleared');
  assert.equal(JSON.parse(db.alarmRows().find(r => r.key === key).recovered_at ?? '[]').length, 0, 'an ended ticket with a failing step is no recovery');
});

test('a new run of a held step waits out the hold the retry rule wrote and starts no agent before it ends', async () => {
  const db = world();
  let calls = 0, last;
  const engine = engineOf(db, async () => { calls++; throw new Error('disk image is malformed in worktree'); }, false);
  for (let i = 0; i < 6; i++) { if (i) heldOut(db, last); last = await executeRun(db, startRun(db, 'S-1'), engine); }
  const held = handledSince(db, 'S-1', SID, 'hold').at(-1);
  assert.ok(held, 'the step is held');
  const before = calls;
  // The run is placed again or handed over: a new run of the same step, before the hold ends.
  const res = await executeRun(db, startRun(db, 'S-1'), engine);
  assert.equal(calls, before, 'no agent session starts while the hold lasts');
  assert.equal(res.state, 'waiting');
  assert.ok(res.retryAt > db.now(), 'the new run waits until the hold ends');
});

test('a held step of any kind waits its hold in the same run, however often the run is woken, and runs again once it ends', async () => {
  for (const kind of ['agent', 'code']) {
    const db = world();
    let calls = 0;
    const one = kind === 'agent'
      ? { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }] }
      : { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'boom' }] };
    const engine = { runbooks: { build: one }, rules: {}, adapters: { agent: { run: async () => { calls++; throw new Error('disk image is malformed in worktree'); } } }, code: { boom: async () => { calls++; throw new Error('disk image is malformed in worktree'); } } };
    const run = db.startRun({ id: `S-1#k${kind}`, ticket: 'S-1', job: 'build', runbook: bundleOf({ build: one }, 'build') }) && `S-1#k${kind}`;
    let res;
    // Run until the step is held a third time: its hold is then longer than the recheck (15 minutes).
    for (let i = 0; i < 20; i++) {
      res = await executeRun(db, run, engine);
      if (res.retryAt && handledSince(db, 'S-1', SID, 'hold').length >= 3) break;
      if (res.retryAt) db.tick(res.retryAt - db.now() + 1);
      assert.ok(resume(db, run));
    }
    assert.ok(res.retryAt - db.now() > 2 * 15 * 60_000, `${kind}: a long hold`);
    const before = calls;
    for (let i = 0; i < 2; i++) {
      db.tick(15 * 60_000); // the recheck wakes the run; the hold is longer
      assert.ok(db.now() < res.retryAt);
      assert.ok(resume(db, run));
      const again = await executeRun(db, run, engine);
      assert.equal(calls, before, `${kind}: no run before the hold ends`);
      assert.equal(again.retryAt, res.retryAt);
    }
    db.tick(res.retryAt - db.now() + 1);
    assert.ok(resume(db, run));
    await executeRun(db, run, engine);
    assert.ok(calls > before, `${kind}: runs again once the hold ends`);
  }
});

test('a step held and woken every recheck for more than seven days with no pass parks its ticket in Backlog and keeps its alarm', async () => {
  let clock = 1_800_000_000_000;
  const db = world(() => clock);
  const engine = engineOf(db, async () => { throw new Error('disk image is malformed in worktree'); }, false);
  const run = startRun(db, 'S-1');
  for (let i = 0; i < 8 * 96 && db.ticket('S-1').intent !== 'held'; i++) {
    await executeRun(db, run, engine);
    clock += 15 * 60_000;
    if (db.ticket('S-1').intent !== 'held') resume(db, run);
  }
  assert.equal(db.ticket('S-1').intent, 'held', 'parked in Backlog');
  assert.equal(db.entries('S-1', 'note').filter(e => /Moved to Backlog/.test(e.body.text)).length, 1);
  assert.ok(clock - 1_800_000_000_000 >= 7 * 86_400_000, 'not before seven days');
  assert.equal(stuck(db).length, 1, 'the alarm stays');
});

test('a failure held until tomorrow runs again at most once on three new engine versions, and its until stays after the first', async () => {
  const db = world();
  let calls = 0;
  const engine = engineOf(db, async () => { calls++; throw new Error('disk image is malformed in worktree'); }, false);
  const run = startRun(db, 'S-1');
  let res;
  for (let i = 0; i < 30; i++) { res = await executeRun(db, run, engine); if (res.retryAt - db.now() >= 86_000_000) break; heldOut(db, res); assert.ok(resume(db, run)); }
  assert.ok(res.retryAt - db.now() >= 86_000_000, 'held for a day');
  const tries = calls, until = () => db.waitingStep(run).output.until.at;
  assert.deepEqual(mendWaits(db, { version: 'v1' }).rerun, [run], 'the first new version runs it again');
  const first = until();
  assert.ok(first <= db.now());
  db.tick(60_000);
  for (const v of ['v2', 'v3']) assert.deepEqual(mendWaits(db, { version: v }).rerun, [], `${v} runs nothing again`);
  assert.equal(until(), first, 'the until stays');
  assert.equal(calls, tries);
});

test('after the one rerun fails, the next hold is longer than the one before, capped at a day', async () => {
  const db = world();
  const engine = engineOf(db, async () => { throw new Error('disk image is malformed in worktree'); }, false);
  const run = startRun(db, 'S-1');
  let res, version = 0, wait = 0, prev = 0, doubled = false;
  for (let i = 0; i < 40; i++) {
    res = await executeRun(db, run, engine);
    wait = res.retryAt - db.now();
    if (prev && prev < 86_400_000 && res.retryAt) { assert.ok(wait > prev, 'the hold after a rerun is longer'); doubled = true; }
    assert.ok(wait <= 86_400_000, 'never over a day');
    prev = wait;
    if (res.retryAt && db.waitingStep(run)?.output?.failure) {
      db.tick(wait); // a version rerun waits the length of the hold since the last one
      assert.deepEqual(mendWaits(db, { version: `v${++version}` }).rerun, [run]);
      assert.deepEqual(mendWaits(db, { version: `v${++version}` }).rerun, [], 'once per hold');
      db.tick(1);
    } else heldOut(db, res);
    assert.ok(resume(db, run));
  }
  assert.ok(doubled);
  assert.equal(prev, 86_400_000, 'capped at a day');
});

test('a step held for a day runs at most twice in that day across 72 engine versions 20 minutes apart', async () => {
  const db = world();
  let calls = 0;
  const engine = engineOf(db, async () => { calls++; throw new Error('disk image is malformed in worktree'); }, false);
  const run = startRun(db, 'S-1');
  let res;
  for (let i = 0; i < 30; i++) { res = await executeRun(db, run, engine); if (res.retryAt - db.now() >= 86_000_000) break; heldOut(db, res); assert.ok(resume(db, run)); }
  assert.ok(res.retryAt - db.now() >= 86_000_000, 'held for a day');
  const start = db.now(), tries = calls;
  for (let v = 1; v <= 72; v++) {
    db.tick(20 * 60_000);
    mendWaits(db, { version: `v${v}`, recheck: 10 * 60_000 });
    if (db.waitingStep(run)?.output?.until?.at <= db.now()) { assert.ok(resume(db, run)); res = await executeRun(db, run, engine); }
  }
  assert.equal(db.now() - start, 72 * 20 * 60_000);
  assert.ok(calls - tries <= 2, `ran ${calls - tries} times in the day`);
  assert.ok(calls - tries >= 1);
});

test('a held step whose failure has a fix done since its last try runs on the next new version', async () => {
  const db = world();
  let calls = 0;
  const engine = engineOf(db, async () => { calls++; throw new Error('disk image is malformed in worktree'); }, false);
  const run = startRun(db, 'S-1');
  let res;
  for (let i = 0; i < 30; i++) { res = await executeRun(db, run, engine); if (res.retryAt - db.now() >= 86_000_000) break; heldOut(db, res); assert.ok(resume(db, run)); }
  assert.deepEqual(mendWaits(db, { version: 'v1' }).rerun, [run]);
  assert.ok(resume(db, run)); await executeRun(db, run, engine);
  db.tick(60_000);
  assert.deepEqual(mendWaits(db, { version: 'v2' }).rerun, [], 'no fix yet: no rerun');
  db.upsertTicket({ id: 'FX-1', source: 'local', title: 'Unblock S-1: its step could not finish', job: 'build' });
  db.startRun({ id: 'FX-1#1', ticket: 'FX-1', job: 'build', lane: 'oss', ttl: 60_000, owner: 't' });
  db.moveRun('FX-1#1', ['running'], 'done'); db.refreshStage('FX-1');
  assert.equal(db.ticket('FX-1').stage, 'done');
  assert.deepEqual(mendWaits(db, { version: 'v3' }).rerun, [run], 'the fix merged: it runs once on the next version');
});
