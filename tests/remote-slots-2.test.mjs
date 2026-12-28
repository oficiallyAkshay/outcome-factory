// Remote slots (adapters.agent.remoteSlots): a run placed on another machine sends its agent steps through one plugged-in command,
// and its work comes back over the ticket branch. A job that was not taken, a stop and a dead job process lose no work.
// Part 2 of 3, split so the three run side by side: the receiver of this machine, holds, outages and repeated failures. The rest: tests/remote-slots-*.test.mjs; what they share: tests/fixtures/remote-slots.mjs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { needRow, recordNeed } from '../src/needs.mjs';
import { placeRun, cellView, seats, railwayFits } from '../src/place.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { remoteCall, remoteOf, PLACE, DOWN, DIRECT, RECEIVER, RECEIVER_DOWN, FAILS, FAILS_IN_ROW, DOWN_WHY, STAYWHY } from '../adapters/agent/remote.mjs';
import { farFailed, OUT } from '../adapters/agent/cells.mjs';
import { seenFaults } from '../src/seen-build.mjs';
import { pictured } from '../src/pictures.mjs';
import { noHooks } from './fixtures/no-hooks.mjs';
import { PNG, sh, until, world, agentRig, receiverRig, holdThere, downAlarms, say } from './fixtures/remote-slots.mjs';

// The fixture's repositories are throwaway ones in a temp folder. A push hook the machine sets for real work (it refuses every
// branch but the one a job owns) must not judge them: git there reads no hooks folder but an empty one, and nothing else changes.
noHooks({ before, after });

test('the receiver of this machine: a step the engine alone can host is started by the engine', async () => {
  const cases = {
    'a need by name': r => r.db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', repo: 'r', title: 'Add a file', body: 'b', labels: ['needs:signed-in-browser'] }),
    'a run that stays here': r => r.db.kv(`${STAYWHY}T-1#1`, 'it stays on this machine'),
    'an earlier failure there': r => r.db.kv(`${DIRECT}T-1#1`, 'it failed'),
    'a receiver that is down': r => r.db.kv(RECEIVER_DOWN, r.now() + 1000),
    'a branch to rewrite': r => r.db.addEntry({ ticket: 'T-1', kind: 'instruction', key: 'i1', body: { text: 'rebase', rewrites: true } }),
  };
  for (const [name, set] of Object.entries(cases)) {
    const w = world(), rig = receiverRig(w, 'ok');
    try {
      set(rig);
      assert.equal((await rig.go()).result, 'ran here', name);
      assert.equal(w.said().filter(l => l.startsWith('run ')).length, 0, name);
    } finally { rig.done(); }
  }
});

test('the receiver of this machine takes no job: the step goes on here with no try charged, and the other machine is not held', async () => {
  const w = world(), rig = receiverRig(w, 'closed');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.kind, 'transient');
    assert.equal(e.retryAt, rig.now());
    assert.equal(rig.db.kv(DOWN), null, 'the other machine still takes runs');
    assert.equal(Number(rig.db.kv(RECEIVER_DOWN)), rig.now() + 300_000);
    assert.equal((await rig.go()).result, 'ran here');
  } finally { rig.done(); }
});

test('the receiver of this machine: a job that failed is tried next by the engine, and a stop cancels the job there', async () => {
  let w = world(), rig = receiverRig(w, 'fail');
  try {
    assert.match((await rig.go().catch(x => x)).message, /model call failed/);
    assert.ok(rig.db.kv(`${DIRECT}T-1#1`));
    assert.equal(rig.db.kv(FAILS), null, 'it counts as no failure of the other machine');
    assert.equal((await rig.go()).result, 'ran here');
  } finally { rig.done(); }
  w = world(); rig = receiverRig(w, 'hang');
  try {
    const stop = new AbortController();
    const p = rig.agent.run({ db: rig.db, run: 'T-1#1', step: { id: 's1' }, ticket: rig.db.ticket('T-1'), outputs: {}, signal: stop.signal }).catch(x => x);
    assert.ok(await until(() => w.said().some(l => l.startsWith('run '))));
    await until(() => /job abc12345/.test(JSON.stringify(rig.db.run('T-1#1'))), 2000);
    stop.abort();
    assert.ok((await p).aborted);
    assert.ok(await until(() => w.said().includes('cancel abc12345')));
    assert.equal(JSON.parse(rig.db.kv('stopped:T-1#1')).cell, RECEIVER);
    assert.equal(rig.db.kv(`${DIRECT}T-1#1`), null, 'a stop is no fault of the receiver');
  } finally { rig.done(); }
});

test('the receiver of this machine: a job that says it needs the signed-in browser goes on here, and nobody is asked', async () => {
  const w = world(), rig = receiverRig(w, 'browser');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.lacks, true, e.message);
    assert.deepEqual(needRow(rig.db, 'T-1').needs, ['signed-in-browser']);
    assert.equal((await rig.go()).result, 'ran here');
  } finally { rig.done(); }
});

test('a job the other machine does not take: the run loses its place, placements hold, and the step waits as a fault that charges no try', async () => {
  const w = world(), rig = agentRig(w, 'busy');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.kind, 'transient');
    assert.equal(e.remote, true);
    assert.equal(e.retryAt, rig.now());
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), null);
    assert.equal(Number(rig.db.kv(DOWN)), rig.now() + 300_000);
    // Placed again as a local run, the same step runs here.
    const out = await rig.go();
    assert.equal(out.result, 'ran here');
    assert.deepEqual(rig.here, ['claude']);
  } finally { rig.done(); }
});

test('a hold keeps the reason line the command gave, and GET /api/cells carries it while the hold lasts', async () => {
  const w = world(), rig = agentRig(w, 'busy');
  try {
    await rig.go().catch(x => x);
    const view = cellView(rig.db, { remote: remoteOf({ cmd: w.cmd, slots: 1, repos: ['r'] }), total: 2 });
    assert.equal(view.remoteDownUntil, rig.now() + 300_000);
    assert.equal(view.remoteDownReason, '[runner] lane=none reason=no account has room');
  } finally { rig.done(); }
});

test('holds for a short outage raise no alarm, however many: a hold once it has taken no job for longer than downSec raises one with the reason; a finished step there closes it', async () => {
  const w = world(), rig = agentRig(w, 'closed');
  try {
    for (let i = 0; i < 5; i++) await holdThere(rig);
    // The card's 120 characters say where the step goes and why: the job service part of the runner's line, never a Node warning
    // before it (live, 2026-12-23).
    const e = await holdThere(rig);
    assert.match(String(e.message).slice(0, 120), /^the other machine took no job, so it runs here: the job service is unreachable \(ECONNREFUSED\); \[runner\] lane=none/);
    assert.doesNotMatch(rig.db.kv(DOWN_WHY), /node:|Warning/);
    rig.wait(300_000);
    await holdThere(rig);
    assert.equal(downAlarms(rig.db).length, 0, 'out for exactly downSec: no alarm yet');
    rig.wait(20_000);
    await holdThere(rig);
    assert.equal(downAlarms(rig.db).length, 1, 'out for longer than downSec: one alarm');
    assert.match(downAlarms(rig.db)[0].text, /has taken no job for 5 minutes: .*the job service is unreachable \(ECONNREFUSED\)/);
    rig.wait(300_000);
    await holdThere(rig);
    assert.deepEqual(downAlarms(rig.db).map(a => a.count), [1], 'a later hold raises no second alarm');
    process.env.FAKE_MODE = 'ok';
    rig.db.kv(`${PLACE}T-1#1`, 'remote');
    assert.equal((await rig.go()).result, 'added made-there.txt');
    assert.equal(downAlarms(rig.db).length, 0, 'a finished step there closes the alarm');
    assert.equal(JSON.parse(rig.db.alarmRows().find(a => a.key === "engine:remote-down").recovered_at).length, 1, "one recovery is kept: the line that says it is back");
    assert.equal(rig.db.kv(OUT), null);
  } finally { rig.done(); }
});

test('an outage that ends within downSec raises nothing, and the count starts again after it', async () => {
  const w = world(), rig = agentRig(w, 'closed');
  try {
    await holdThere(rig);
    rig.wait(200_000);
    process.env.FAKE_MODE = 'ok';
    rig.db.kv(`${PLACE}T-1#1`, 'remote');
    assert.equal((await rig.go()).result, 'added made-there.txt');
    assert.equal(rig.db.kv(OUT), null, 'the count is gone');
    process.env.FAKE_MODE = 'closed';
    rig.wait(200_000);
    await holdThere(rig);
    assert.equal(downAlarms(rig.db).length, 0, 'one hold after the finished step raises nothing');
    // A hold long after the last one, with no work there between them, starts a new count too.
    rig.wait(601_000);
    await holdThere(rig);
    assert.equal(downAlarms(rig.db).length, 0, 'no work went there for 10 minutes: nothing says it was out');
  } finally { rig.done(); }
});

test('a machine that does not answer at all (the job runner exits 5): its failures hold it, and once out for longer than downSec, one alarm', async () => {
  const w = world(), rig = agentRig(w, 'unreachable');
  try {
    // Each failed run's next try runs here (the next test), so each failure there is a run placed there anew.
    for (let i = 0; i < FAILS_IN_ROW; i++) { const e = await holdThere(rig); assert.equal(e.remote, true, e.message); }
    assert.equal(Number(rig.db.kv(DOWN)), rig.now() + 300_000, 'no new run goes there');
    assert.equal(downAlarms(rig.db).length, 0);
    rig.wait(330_000);
    await holdThere(rig);
    assert.equal(downAlarms(rig.db).length, 1, 'out for longer than downSec: one alarm');
    assert.match(downAlarms(rig.db)[0].text, /has taken no job for 6 minutes: .*UND_ERR_CONNECT_TIMEOUT/);
    process.env.FAKE_MODE = 'ok';
    rig.db.kv(`${PLACE}T-1#1`, 'remote');
    assert.equal((await rig.go()).result, 'added made-there.txt');
    assert.equal(downAlarms(rig.db).length, 0, 'back: the alarm is closed');
  } finally { rig.done(); }
});

test('a job with no answer (exit 5): the next try asks for the old job, then goes there again as a new request; after two it runs here with no try charged; the reason is not the lane line', async () => {
  const w = world(), rig = agentRig(w, 'unreachable');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.kind, 'transient', e.message);
    assert.equal(e.remote, true);
    assert.equal(e.retryAt, rig.now(), 'tried again at once: a fault with its own retry time charges no try');
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), 'remote', 'the first no answer keeps the place: the step may go there again');
    // The card shows the first 120 characters (src/router.mjs waitWhy): they say what happened and where the step goes.
    // Live, 2026-12-22: the card held only the engine's own words, cut before the job runner's reason.
    assert.match(e.message.slice(0, 120), /^the other machine gave no answer, so the next try asks if its job is still there: \[runner\] settled: no answer/);
    assert.match(e.message, /still there: \[runner\] settled: no answer from the job service/, 'the job runner\'s lane line is left out');
    const e2 = await rig.go().catch(x => x);
    assert.match(e2.message.slice(0, 120), /^the other machine gave no answer 2 times, so the next try runs here: \[runner\] settled: no answer/);
    assert.notEqual(rig.db.kv(`${STAYWHY}T-1#1`), null, 'two tries with no answer: the next try runs on this machine');
    assert.equal((await rig.go()).result, 'ran here');
    assert.deepEqual(rig.here, ['claude']);
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 2, 'two requests there, no third');
  } finally { rig.done(); }
});

test('a run whose request got no answer is cancelled and started again: the new run is a new request and is sent to the other machine', async () => {
  const w = world(), rig = agentRig(w, 'noanswer');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.settled, true, e.message);
    rig.again('T-1#2');
    const out = await rig.go('T-1#2');
    assert.equal(out.status, 'done', out.result);
    assert.deepEqual(rig.here, [], 'the new run ran on the other machine');
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 2, 'two requests were sent, none answered from the store');
    assert.equal(rig.db.kv(FAILS), null);
  } finally { rig.done(); }
});

test('the same run, no answer and the old job gone: the step goes there again as a new request; with the old job still running, nothing is sent', async () => {
  const w = world(), rig = agentRig(w, 'noanswer');
  try {
    process.env.FAKE_RUNNING = '1';
    await rig.go().catch(x => x);
    const wait = await rig.go().catch(x => x);
    assert.equal(wait.waitsFor, 'abc12345', wait.message);
    assert.match(wait.message, /still runs on the other machine, so the step waits for it/);
    assert.equal(wait.retryAt, rig.now() + 30_000);
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 1, 'no second job for the ticket while the first runs there');
    assert.ok(w.said().includes('status abc12345'));
    delete process.env.FAKE_RUNNING;
    const out = await rig.go();
    assert.equal(out.status, 'done', out.result);
    assert.deepEqual(rig.here, []);
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 2);
  } finally { rig.done(); }
});

test('answers the job runner gave again from its store are no failure of the other machine: three in a row hold nothing', () => {
  const db = open(':memory:', { now: () => 1e12 });
  const replay = Object.assign(new Error('the job on the other machine failed (exit 5): [poolshark] settled: an identical request settled at 2026-12-22T19:42:26.331Z'), { kind: 'transient', remote: true, settled: true });
  for (let i = 0; i < FAILS_IN_ROW + 2; i++) farFailed(db, `T-${i}#1`, replay, 300, `of/T-${i}`);
  assert.equal(db.kv(DOWN), null, 'the other machine is not paused');
  assert.equal(db.kv(FAILS), null, 'and the replays are not counted');
});

test('the job runner\'s lane line alone is still the reason', async () => {
  const w = world();
  sh(w.repo, 'push', '-q', 'origin', 'HEAD:of/b-cd4a8a25abc2');
  const call = { cmd: w.cmd, cwd: w.repo, repo: 'r', branch: 'of/b-cd4a8a25abc2', prompt: 'p', timeoutMs: 600_000, env: { ...w.env('unreachable'), FAKE_MODE: 'laneOnly' } };
  await assert.rejects(remoteCall(call), e => /\(exit 7\): \[runner\] lane=remote account=service model=default cost=not reported$/.test(e.message));
});

test('a job for a repository the other machine does not hold: the card gives the refusal\'s own words, this run goes on here, and the ticket is not held', async () => {
  const w = world(), rig = agentRig(w, 'rejected');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.kind, 'transient', e.message);
    assert.equal(e.retryAt, rig.now(), 'tried again at once');
    assert.match(e.message, /the job service rejected the job: repo must be one of alpha, beta, gamma/);
    assert.doesNotMatch(e.message, /no lane/);
    // The words are the job service's own line: no lane line before it, and no repository named as the thing lacked.
    assert.equal(e.message, 'the job was refused: [runner] job failed: the job service rejected the job: repo must be one of alpha, beta, gamma');
    assert.notEqual(rig.db.kv(`${STAYWHY}T-1#1`), null, 'this run goes on here');
    assert.match(rig.db.kv('stayswhy:T-1#1'), /^its job was refused: \[runner\] job failed: the job service rejected the job: repo must be one of alpha/);
    assert.equal(placeRun(rig.db, rig.db.ticket('T-1'), { remote: remoteOf({ cmd: ['x'], slots: 1, repos: ['r'] }), total: 3 }), 'remote', 'its next run may go there');
    assert.equal(rig.db.kv(DOWN), null, 'the other machine still takes the other tickets');
    assert.equal(rig.db.kv(OUT), null);
  } finally { rig.done(); }
});

// Replays a run record: an outcome review of a repository that was archived on GitHub was placed on the other machine. The branch
// it pushes first was refused ("This repository was archived so it is read-only", a 403), and the step broke 4 times alike.
test('a run placed there for an archived repository runs its step here and asks nobody', async () => {
  const w = world(), rig = agentRig(w, 'ok');
  const archived = 'git exited 128: remote: This repository was archived so it is read-only.\nfatal: unable to access \'https://github.com/someone/old-tool.git/\': The requested URL returned error: 403';
  const agent = cliAgent({ repo: w.repo, worktrees: join(w.root, 'wt'), base: 'origin/main', output: 'text', permissionMode: 'bypassPermissions', timeout: 600, remoteSlots: { cmd: w.cmd, slots: 1, repos: ['r'] },
    run: async (cmd, args, o) => {
      if (cmd !== 'git') { rig.here.push(cmd); rig.prompts.push(o?.input); return 'RESULT: {"status":"done","result":"ran here"}\n'; }
      if (args.includes('push')) throw Object.assign(new Error(archived), { code: 128 });
      return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: o?.cwd, encoding: 'utf8' });
    } });
  try {
    const go = () => agent.run({ db: rig.db, run: 'T-1#1', step: { id: 'review' }, ticket: rig.db.ticket('T-1'), outputs: {} });
    await assert.rejects(go(), e => e.lacks === true && e.blocked === undefined && /waits for a free local slot/.test(e.message));
    assert.deepEqual(rig.here, [], 'no agent started before the local slot is asked for');
    const out = await go();
    assert.equal(out.status, 'done', 'no fault and no question to the owner');
    assert.equal(out.result, 'ran here');
    assert.deepEqual(w.said(), [], 'no job went to the other machine');
    assert.deepEqual(rig.here, ['claude'], 'the agent ran on this machine');
    assert.match(rig.db.kv('stayswhy:T-1#1'), /archived/);
    assert.notEqual(rig.db.kv(`${STAYWHY}T-1#1`), null, 'the run stays here');
  } finally { rig.done(); }
});

// Replays a run record: the branch push before a step goes to the other machine was refused by the push screen, and the step broke
// 4 times alike (the send-back went to an agent that never started). The step now runs here, where the build can write the text another way.
test('a run placed there whose first push the screen refuses runs its step here and asks nobody', async () => {
  const w = world(), rig = agentRig(w, 'ok');
  const refused = 'git exited 1: spillproof pre-push: no settings file: private patterns not checked\nspillproof pre-push: refused: private-word x1\nspillproof pre-push: the file and line of each finding are in the private findings record on this machine\nerror: failed to push some refs';
  const agent = cliAgent({ repo: w.repo, worktrees: join(w.root, 'wt'), base: 'origin/main', output: 'text', permissionMode: 'bypassPermissions', timeout: 600, remoteSlots: { cmd: w.cmd, slots: 1, repos: ['r'] },
    run: async (cmd, args, o) => {
      if (cmd !== 'git') { rig.here.push(cmd); rig.prompts.push(o?.input); return 'RESULT: {"status":"done","result":"ran here"}\n'; }
      if (args.includes('push')) throw Object.assign(new Error(refused), { code: 1, faultCause: 'push-screen-refused', sendBack: 'The push screen refused the branch.' });
      return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: o?.cwd, encoding: 'utf8' });
    } });
  try {
    const go = () => agent.run({ db: rig.db, run: 'T-1#1', step: { id: 'make' }, ticket: rig.db.ticket('T-1'), outputs: {} });
    await assert.rejects(go(), e => e.lacks === true && e.blocked === undefined && /waits for a free local slot/.test(e.message));
    const out = await go();
    assert.equal(out.status, 'done', 'no fault and no question to the owner');
    assert.deepEqual(w.said(), [], 'no job went to the other machine');
    assert.notEqual(rig.db.kv(`${STAYWHY}T-1#1`), null, 'the run stays here');
  } finally { rig.done(); }
});

test('the first refusal of the engine\'s push reaches the agent with the rule, file and line, and a second refusal of the same finding stops the ticket', async () => {
  const w = world(), rig = agentRig(w, 'ok');
  const SECRET = 'zebra-marker-text';
  const refused = 'git exited 1: spillproof pre-push: refused: private-word x1\nerror: failed to push some refs';
  const diff = `diff --git a/src/a.mjs b/src/a.mjs\n--- a/src/a.mjs\n+++ b/src/a.mjs\n@@ -3,0 +4,1 @@\n+const x = '${SECRET}';\n`;
  const agent = cliAgent({ repo: w.repo, worktrees: join(w.root, 'wt'), base: 'origin/main', output: 'text', permissionMode: 'bypassPermissions', timeout: 600, remoteSlots: { cmd: w.cmd, slots: 1, repos: ['r'] }, words: async () => [/zebra-[a-z]+-text/],
    run: async (cmd, args, o) => {
      if (cmd !== 'git') { rig.here.push(cmd); rig.prompts.push(o?.input); return 'RESULT: {"status":"done","result":"ran here"}\n'; }
      if (args.includes('push')) throw Object.assign(new Error(refused), { code: 1, faultCause: 'push-screen-refused' });
      if (args.includes('diff') && args.includes('-U0')) return diff;
      return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: o?.cwd, encoding: 'utf8' });
    } });
  try {
    const go = run => agent.run({ db: rig.db, run, step: { id: 'make' }, ticket: rig.db.ticket('T-1'), outputs: {} });
    await assert.rejects(go('T-1#1'), e => e.lacks === true);
    const told = rig.db.kv('pushfaults:T-1');
    assert.match(told, /private-words in src\/a\.mjs line 4/);
    assert.ok(!told.includes(SECRET), 'no private text in the brief');
    await go('T-1#1');
    assert.match(String(rig.prompts.at(-1)), /private-words in src\/a\.mjs line 4/);
    assert.ok(!rig.prompts.join('\n').includes(SECRET), 'no private text in the prompt: ' + rig.prompts.join('').split(SECRET).map(p => p.slice(-150)).join('<<>>'));
    rig.db.moveRun('T-1#1', ['running'], 'cancelled'); assert.ok(rig.db.startRun({ id: 'T-1#2', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' })); rig.db.kv(`${PLACE}T-1#2`, 'remote');
    const again = await go('T-1#2').catch(e => e);
    assert.equal(again.kind, 'fatal');
    assert.match(again.message, /refused the same findings twice \(private-words in src\/a\.mjs line 4\)/);
    assert.ok(!again.message.includes(SECRET), 'no private text in the stop');
    assert.equal(rig.here.length, 1, 'no further try ran');
  } finally { rig.done(); }
});

test('a remote run blocked on a missing signed-in browser runs again here with no question, as its answer names the need', async () => {
  const w = world(), rig = agentRig(w, 'browser');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.kind, 'transient', e.message);
    assert.equal(e.blocked, undefined, 'no question to the owner');
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), null);
    assert.match(needRow(rig.db, 'T-1').why, /sign-in page/);
    assert.equal((await rig.go()).result, 'ran here');
  } finally { rig.done(); }
});

test('a remote run blocked on anything else still asks the owner', async () => {
  const w = world(), rig = agentRig(w, 'other');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.blocked, true, e.message);
    assert.equal(e.question.text, 'Which colour should the badge be?');
  } finally { rig.done(); }
});

test('the words of a ticket place nothing: only a declared need does', () => {
  const remote = remoteOf({ cmd: ['x'], slots: 1, repos: ['r'] });
  const db = open(':memory:');
  const t = (body, labels = []) => ({ id: 'T-9', repo: 'r', job: 'build', body, labels });
  for (const body of ['Check the page signed in to the app.', 'Open the page with OF_BROWSER_CDP.', "Read the board's database for the held rows.", 'Build the Mac app and take a screenshot of the Mac app window.', 'Fix the footer text.']) {
    assert.equal(seats(db, { remote, total: 3 })(t(body)), 'remote', body);
    assert.equal(railwayFits(db, t(body), remote), true, body);
  }
  const named = t('Fix the footer text.', ['needs:signed-in-browser']);
  assert.equal(seats(db, { remote, total: 3 })(named), 'local');
  assert.equal(railwayFits(db, named, remote), false);
});

test('a step here that names a need this machine has asks the owner once, as any blocked step', async () => {
  const w = world(), rig = agentRig(w, 'ok', 'RESULT: {"status":"blocked","needs":["signed-in-browser"],"result":"Sign in to the 1Password app?","class":"accounts","suggestion":"Sign in","evidence":"op says signed out"}\n');
  try {
    rig.db.kvDelete(`${PLACE}T-1#1`);
    recordNeed(rig.db, 'T-1', ['signed-in-browser'], { why: 'it needs the 1Password sign-in' });
    const e = await rig.go().catch(x => x);
    assert.equal(e.blocked, true, e.message);
    assert.equal(e.kind, 'fatal');
    assert.equal(e.question.text, 'Sign in to the 1Password app?');
    assert.deepEqual(w.said(), [], 'nothing went to the other machine');
  } finally { rig.done(); }
});

test('a run with no repository: with a home repository it takes a remote cell and its step runs there on the default branch; without one it is local', async () => {
  let t = 1e12;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'R-1', source: 'test', job: 'review', title: 'Review the outcome' });
  const total = 2;
  assert.equal(placeRun(db, db.ticket('R-1'), { remote: remoteOf({ cmd: ['x'], slots: 1, repos: ['r'] }), total }), 'local', 'no home: a run with no repository is local');
  const homed = { remote: remoteOf({ cmd: ['x'], slots: 1, repos: ['r'], home: 'r' }), total };
  assert.equal(placeRun(db, db.ticket('R-1'), homed), 'local', 'an outcome review is a side job of this machine');
  db.upsertTicket({ id: 'R-2', source: 'test', job: 'audit', title: 'Read the web' });
  assert.equal(placeRun(db, db.ticket('R-2'), homed), 'remote', 'any other job with no repository goes there');
  // A review that an earlier version placed there ends there.
  const w = world();
  sh(w.repo, 'fetch', '-q', 'origin'); sh(w.repo, 'remote', 'set-head', 'origin', 'main');
  assert.ok(db.startRun({ id: 'R-1#1', ticket: 'R-1', job: 'review', lane: 'x', owner: 'me' }));
  db.kv(`${PLACE}R-1#1`, 'remote');
  const here = [];
  const local = async (cmd, args, o) => { if (cmd !== 'git') { here.push(cmd); return 'RESULT: {"status":"done","result":"ran here"}\n'; } return execFileSync('git', args, { cwd: o?.cwd, encoding: 'utf8' }); };
  const saved = { ...process.env };
  Object.assign(process.env, w.env('ok'));
  try {
    const make = slots => cliAgent({ run: local, git: local, output: 'text', permissionMode: 'bypassPermissions', timeout: 600, remoteSlots: slots }, { scratch: join(w.root, 'scratch') });
    const out = await make({ cmd: w.cmd, slots: 1, home: 'r', homeDir: w.repo }).run({ db, run: 'R-1#1', step: { id: 's1' }, ticket: db.ticket('R-1'), outputs: {} });
    assert.equal(out.status, 'done');
    assert.deepEqual(here, [], 'no agent ran on this machine');
    const asked = JSON.parse(w.said()[0].slice(4));
    assert.deepEqual([asked.repo, asked.branch, realpathSync(asked.cwd)], ['origin', 'main', realpathSync(w.repo)]);
    // The same run with no home repository in the settings runs here.
    assert.equal((await make({ cmd: w.cmd, slots: 1 }).run({ db, run: 'R-1#1', step: { id: 's1' }, ticket: db.ticket('R-1'), outputs: {} })).result, 'ran here');
    assert.equal(w.said().length, 1);
  } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); }
});

// Pictures (OSS bug: a build of a screen placed on the other machine lost its screenshots, was sent back once and ended blocked).
test('a remote step whose RESULT names screenshots ends with those pictures kept, and the ticket branch holds none of them', async () => {
  for (const named of ['work', 'pictures']) {
    const w = world(), rig = agentRig(w, 'shots');
    if (named === 'pictures') process.env.FAKE_NAME_SHOTS = '1'; // the agent names its pictures commit as its last
    try {
      const out = await rig.go();
      assert.equal(out.status, 'done', named);
      assert.ok(!w.said().some(l => l.startsWith('refused')), 'the runner took the brief');
      const dir = rig.agent.dir({ run: 'T-1#1' });
      const { lacks, screens } = seenFaults(rig.db, dir, out, false);
      assert.deepEqual(lacks, [], 'the build is not sent back for missing screenshots');
      assert.equal(screens.length, 1);
      assert.deepEqual(Buffer.from(rig.db.blob(screens[0].hash).data), PNG, 'the kept picture is the one made there');
      assert.match(pictured(rig.db, dir, out.findings[0]).image, /^[0-9a-f]{64}$/, 'a finding picture is kept too');
      // Neither the ticket branch nor anything the engine adds in the worktree holds a picture; the pictures commit left the branch.
      assert.equal(sh(w.origin, 'ls-tree', '-r', '--name-only', out.branch).split('\n').filter(f => /\.png$/.test(f)).length, 0);
      assert.equal(readFileSync(join(dir, '.report', 'plan.md'), 'utf8'), '# The plan\n\nTwo steps.\n', 'the report the step wrote is in the run folder, where the question reads it');
      assert.equal(sh(w.origin, 'ls-tree', '-r', '--name-only', out.branch).split('\n').filter(f => f.startsWith('.report/')).length, 0, 'the branch holds no report');
      assert.equal(sh(w.origin, 'log', '-1', '--format=%s', out.branch).trim(), 'ignore the shots');
      assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), sh(w.origin, 'rev-parse', out.branch).trim());
      sh(dir, 'add', '-A');
      assert.equal(sh(dir, 'diff', '--cached', '--name-only', 'HEAD').trim(), '', 'git add takes no picture');
      assert.equal(sh(w.origin, 'branch', '--list', 'pictures/*').trim(), '', 'no second branch');
    } finally { delete process.env.FAKE_NAME_SHOTS; rig.done(); }
  }
});
