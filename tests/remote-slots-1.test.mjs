// Remote slots (adapters.agent.remoteSlots): a run placed on another machine sends its agent steps through one plugged-in command,
// and its work comes back over the ticket branch. A job that was not taken, a stop and a dead job process lose no work.
// Part 1 of 3, split so the three run side by side: placement, the command and its refusals, the branch going there and back. The rest: tests/remote-slots-*.test.mjs; what they share: tests/fixtures/remote-slots.mjs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { placeRun, cellView, longestAgentMs } from '../src/place.mjs';
import { remoteCall, remoteOf, PLACE, DOWN, DIRECT } from '../adapters/agent/remote.mjs';
import { CELL, JOB } from '../src/burst.mjs';
import { freeCell } from '../src/place.mjs';
import { runJob } from '../src/runner.mjs';
import { remember, forget, MASK } from '../src/secrets.mjs';
import { noHooks } from './fixtures/no-hooks.mjs';
import { sh, until, world, agentRig, REVIEW, BUILD, receiverRig } from './fixtures/remote-slots.mjs';

// The fixture's repositories are throwaway ones in a temp folder. A push hook the machine sets for real work (it refuses every
// branch but the one a job owns) must not judge them: git there reads no hooks folder but an empty one, and nothing else changes.
noHooks({ before, after });

test('remote slots are off without a command or a count, 0 slots are not off, and the settings get their defaults', () => {
  assert.equal(remoteOf(undefined), null);
  assert.equal(remoteOf({ cmd: ['x'] }), null);
  assert.equal(remoteOf({ cmd: ['x'], slots: 1, timeoutMin: null }).noLimit, true, 'timeoutMin null says no time limit');
  assert.equal(remoteOf({ cmd: ['x'], slots: 1 }).noLimit, undefined);
  assert.equal(remoteOf({ cmd: ['x'], slots: 0 }).slots, 0, '0 slots keep the placement rules on');
  assert.equal(remoteOf({ cmd: [], slots: 2 }), null);
  assert.deepEqual(remoteOf({ cmd: ['x', 'y'], slots: 2 }), { cmd: ['x', 'y'], slots: 2, repos: [], timeoutMin: 120, downSec: 300, steps: true, guard: { loadPerCore: 1.5, freeRatio: 0.1 }, has: { here: ['signed-in-browser', 'board-data', 'engine', 'mac', 'desktop-app', 'long-run'], other: ['mac'], cells: [] }, repoNeeds: {} });
  assert.equal(remoteOf({ cmd: ['/opt/bin/runner'], slots: 1 }).steps, true, 'a job runner gets live steps with no setting');
  assert.equal(remoteOf({ cmd: ['/opt/bin/runner'], slots: 1, steps: false }).steps, undefined, 'steps: false turns them off');
  assert.equal(remoteOf({ cmd: ['/opt/bin/poolshark', 'x'], slots: 1 }).steps, undefined, 'poolshark does not take --steps: off by default');
  assert.equal(remoteOf({ cmd: ['node', 'x'], slots: 1 }).steps, true);
  assert.equal(remoteOf({ cmd: ['poolshark.mjs'], slots: 1, steps: true }).steps, true, 'steps: true turns them on for it too');
});

test('placement: a listed repository takes a remote cell first, every other run needs a free local cell, and a full kind waits', () => {
  let t = 1e12;
  const db = open(':memory:', { now: () => t });
  const remote = remoteOf({ cmd: ['x'], slots: 2, repos: ['priv'] }), total = 3; // 2 remote cells, 1 local cell
  const add = (id, repo) => { db.upsertTicket({ id, source: 'test', job: 'build', repo }); return db.ticket(id); };
  const start = (id, where) => { assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', owner: 'me' })); if (where === 'remote') db.kv(`${PLACE}${id}#1`, 'remote'); };
  assert.equal(placeRun(db, add('P1', 'priv'), { remote: null, total }), 'local', 'off: every run is local and nothing limits it');
  for (const id of ['P1', 'P2']) { assert.equal(placeRun(db, add(id, 'priv'), { remote, total }), 'remote'); start(id, 'remote'); }
  assert.equal(placeRun(db, add('P3', 'priv'), { remote, total }), 'local', 'the remote cells are full: a listed repository may take the local cell');
  assert.equal(placeRun(db, add('O1', 'open'), { remote, total }), 'local', 'a repository that is not listed never goes there');
  start('O1', 'local');
  assert.equal(placeRun(db, add('O2', 'open'), { remote, total }), null, 'the one local cell is taken: the run waits');
  assert.equal(placeRun(db, db.ticket('P3'), { remote, total }), null, 'and a listed one waits too while both kinds are full');
  const view = cellView(db, { remote, total });
  assert.deepEqual([view['local'].map(c => c?.ticket ?? null), view.remote.map(c => c?.ticket ?? null)], [['O1'], ['P1', 'P2']]);
  // A run that ended frees its cell, and its place is dropped.
  db.moveRun('P1#1', ['running'], 'done');
  assert.equal(placeRun(db, db.ticket('P3'), { remote, total }), 'remote');
  assert.equal(db.kv(`${PLACE}P1#1`), null);
  // After a job that was not taken, no run is placed there until the hold ends.
  db.kv(DOWN, t + 60_000);
  assert.equal(placeRun(db, db.ticket('P3'), { remote, total }), null);
  assert.equal(cellView(db, { remote, total }).remoteDownUntil, t + 60_000);
  t += 61_000;
  assert.equal(placeRun(db, db.ticket('P3'), { remote, total }), 'remote');
});

test('placement: a run whose longest agent step is longer than the other machine allows is placed local, and holds no remote cell', () => {
  const db = open(':memory:', { now: () => 1e12 });
  const remote = remoteOf({ cmd: ['x'], slots: 2, repos: ['priv'], timeoutMin: 120 }), total = 3;
  db.upsertTicket({ id: 'L1', source: 'test', job: 'build', repo: 'priv' });
  const limitMs = s => (s.timeout ?? 600) * 1000;
  const book = mins => ({ steps: [{ id: 'a', kind: 'agent', timeout: 30 * 60 }, { id: 'c', kind: 'code', timeout: 900 * 60 }, { id: 'b', kind: 'agent', timeout: mins * 60 }] });
  assert.equal(longestAgentMs(book(180), limitMs), 180 * 60_000, 'a code step does not count');
  assert.equal(longestAgentMs({ steps: [{ id: 'w', kind: 'workflow', workflow: 'child' }], children: { child: book(150) } }, limitMs), 150 * 60_000, 'a reached runbook counts');
  assert.equal(placeRun(db, db.ticket('L1'), { remote, total, longestMs: longestAgentMs(book(180), limitMs) }), 'local', 'a 180-minute step: the run is placed local');
  assert.equal(placeRun(db, db.ticket('L1'), { remote, total, longestMs: longestAgentMs(book(60), limitMs) }), 'remote', 'a 60-minute step still goes there');
});

test('the command gets the job without the job tag, the answer comes back, and each kind of end is told apart', async () => {
  const w = world();
  sh(w.repo, 'push', '-q', 'origin', 'HEAD:of/b-cd4a8a25abc2');
  const base = { cmd: w.cmd, cwd: w.repo, repo: 'r', branch: 'of/b-cd4a8a25abc2', prompt: 'do it on another machine', timeoutMs: 600_000, permissionMode: 'bypassPermissions', caller: 'of:T-1' };
  const notes = [];
  const text = await remoteCall({ ...base, env: { ...w.env('ok'), OF_JOB_TAG: 'tag-1' }, onNote: n => notes.push(n) });
  assert.match(text, /RESULT: \{"status":"done"/);
  assert.deepEqual(JSON.parse(w.said()[0].slice(4)), { repo: 'r', branch: 'of/b-cd4a8a25abc2', timeout: '10', mode: 'bypassPermissions', model: null, caller: 'of:T-1', cwd: realpathSync(w.repo), tag: null, told: true, steps: false });
  assert.deepEqual(notes, ['Queued on the other machine (job abc12345)', 'Running on the other machine (job abc12345)']);
  await assert.rejects(remoteCall({ ...base, env: w.env('busy') }), e => e.remoteDown === true && /no account has room/.test(e.message));
  // A runner with no remote service part names the job service in its last lane: that lane's words come first on the card (a copy
  // engine with the job runner pointed at a closed address, 2026-12-22: the card showed only the credit lane).
  await assert.rejects(remoteCall({ ...base, env: w.env('no-service') }), e => e.remoteDown === true && /^the other machine took no job, so it runs here: pool: a --repo job runs only through the job service, which this machine does not reach; \[runner\] lane=none reason=credit/.test(e.message));
  await assert.rejects(remoteCall({ ...base, env: w.env('usage') }), e => e.remoteDown === true && /push it first \| usage: runner/.test(e.message), 'a call the command does not accept starts no job: the step may run here');
  await assert.rejects(remoteCall({ ...base, env: w.env('fail') }), e => !e.remoteDown && e.code === 1 && e.kind === 'transient' && /the model call failed/.test(e.message));
  await assert.rejects(remoteCall({ ...base, steps: true, env: w.env('fail') }), e => /the model call failed/.test(e.message) && !/Reading src\/app\.mjs/.test(e.message), 'a step line is no part of the reason');
  await assert.rejects(remoteCall({ ...base, cmd: [join(w.root, 'no-such-command')], env: w.env('ok') }), e => e.remoteDown === true);
  assert.equal((await remoteCall({ ...base, timeoutMs: 9 * 3_600_000, timeoutMin: 120, model: 'm1', env: w.env('ok') }), JSON.parse(w.said().at(-1).slice(4)).timeout), '120', 'the step limit is cut to the most the other machine allows');
});

test('step lines reach the card: by default each one is the run\'s live act, in order', async () => {
  const w = world(), rig = agentRig(w, 'ok');
  const acts = [], note = rig.db.noteAct;
  rig.db.noteAct = (id, text) => { acts.push(text); note(id, text); };
  try {
    assert.equal((await rig.go()).status, 'done');
    assert.equal(JSON.parse(w.said()[0].slice(4)).steps, true, 'the command gets --steps');
    assert.deepEqual(acts.filter(a => !/on the other machine/.test(a)), ['Reading src/app.mjs', 'Running the tests']);
    assert.equal(rig.db.run('T-1#1').act, 'Running the tests');
  } finally { rig.done(); }
});

test('with steps: false the command gets no --steps, and no step line is read', async () => {
  const w = world(), rig = agentRig(w, 'ok', undefined, undefined, { steps: false });
  const acts = [], note = rig.db.noteAct;
  rig.db.noteAct = (id, text) => { acts.push(text); note(id, text); };
  try {
    assert.equal((await rig.go()).status, 'done');
    assert.equal(JSON.parse(w.said()[0].slice(4)).steps, false);
    assert.equal(acts.filter(a => !/on the other machine/.test(a)).length, 0);
  } finally { rig.done(); }
});

test('a runner that refuses --steps as an unknown argument gets the same job without it at once, and no more --steps after', async () => {
  const w = world();
  sh(w.repo, 'push', '-q', 'origin', 'HEAD:of/b-cd4a8a25abc2');
  const notes = [], call = { cmd: w.cmd, cwd: w.repo, repo: 'r', branch: 'of/b-cd4a8a25abc2', prompt: 'p', timeoutMs: 600_000, steps: true, caller: 'of:T-1', env: { ...w.env('ok'), FAKE_UNKNOWN: '--steps' }, onNote: n => notes.push(n) };
  assert.match(await remoteCall(call), /RESULT: \{"status":"done"/);
  assert.equal(w.said()[0], 'unknown --steps');
  assert.equal(JSON.parse(w.said()[1].slice(4)).steps, false, 'the same job again, without --steps');
  assert.equal(JSON.parse(w.said()[1].slice(4)).caller, 'of:T-1', 'the other flags stay');
  assert.deepEqual(notes, ['Queued on the other machine (job abc12345)', 'Running on the other machine (job abc12345)']);
  await remoteCall(call);
  assert.equal(w.said().length, 3, 'the next job goes without --steps at once');
  assert.equal(JSON.parse(w.said()[2].slice(4)).steps, false);
});

test('a refusal of --steps lasts ten minutes: the next job after that asks for the live steps again', async () => {
  const w = world();
  sh(w.repo, 'push', '-q', 'origin', 'HEAD:of/b-cd4a8a25abc2');
  const t0 = Date.now() + 86_400_000, notes = [];
  const call = { cmd: [...w.cmd, 'expiry'], cwd: w.repo, repo: 'r', branch: 'of/b-cd4a8a25abc2', prompt: 'p', timeoutMs: 600_000, steps: true, onNote: n => notes.push(n) };
  await remoteCall({ ...call, now: () => t0, env: { ...w.env('ok'), FAKE_UNKNOWN: '--steps' } });
  await remoteCall({ ...call, now: () => t0 + 60_000, env: w.env('ok') });
  assert.equal(JSON.parse(w.said().filter(l => l.startsWith('run ')).at(-1).slice(4)).steps, false, 'still dropped a minute later');
  await remoteCall({ ...call, now: () => t0 + 11 * 60_000, env: w.env('ok') });
  assert.equal(JSON.parse(w.said().filter(l => l.startsWith('run ')).at(-1).slice(4)).steps, true, 'asked again after ten minutes');
  assert.ok(notes.includes('Running the tests'), 'its step lines reach the card');
});

test('a last step line with no newline, written as the job ends, still reaches the card', async () => {
  const w = world();
  sh(w.repo, 'push', '-q', 'origin', 'HEAD:of/b-cd4a8a25abc2');
  const notes = [];
  await remoteCall({ cmd: [...w.cmd, 'nonl'], cwd: w.repo, repo: 'r', branch: 'of/b-cd4a8a25abc2', prompt: 'p', timeoutMs: 600_000, steps: true, env: { ...w.env('ok'), FAKE_NO_NEWLINE: '1' }, onNote: n => notes.push(n) });
  assert.equal(notes.at(-1), 'Last words');
});

test('a runner that refuses --caller gets the job without it; any other unknown argument is still a refusal', async () => {
  const w = world();
  sh(w.repo, 'push', '-q', 'origin', 'HEAD:of/b-cd4a8a25abc2');
  const call = { cmd: w.cmd, cwd: w.repo, repo: 'r', branch: 'of/b-cd4a8a25abc2', prompt: 'p', timeoutMs: 600_000, caller: 'of:T-1', env: { ...w.env('ok'), FAKE_UNKNOWN: '--caller' } };
  await remoteCall(call);
  assert.deepEqual([w.said()[0], JSON.parse(w.said()[1].slice(4)).caller], ['unknown --caller', null]);
  await assert.rejects(remoteCall({ ...call, model: 'm1', env: { ...w.env('ok'), FAKE_UNKNOWN: '--model' } }), e => e.remoteDown === true && /unknown argument --model/.test(e.refused), 'a flag the step asked for is not dropped');
});

test('a refused --steps holds no ticket, uses no try and does not pause the other machine', async () => {
  const w = world(), rig = agentRig(w, 'ok');
  process.env.FAKE_UNKNOWN = '--steps';
  try {
    const out = await rig.go();
    assert.equal(out.status, 'done');
    assert.deepEqual(rig.here, [], 'the step ran on the other machine');
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 1);
    assert.equal(rig.db.kv(DOWN), null, 'the other machine is not paused');
    assert.equal(rig.db.kv('remote:fails'), null, 'no failure is counted');
  } finally { rig.done(); }
});

test('a step line that holds a 1Password value of the step reaches the card masked', async () => {
  const w = world(), secret = 'fake-vault-value-7731';
  sh(w.repo, 'push', '-q', 'origin', 'HEAD:of/b-cd4a8a25abc2');
  remember(secret);
  try {
    const notes = [];
    await remoteCall({ cmd: w.cmd, cwd: w.repo, repo: 'r', branch: 'of/b-cd4a8a25abc2', prompt: 'p', timeoutMs: 600_000, steps: true, env: { ...w.env('ok'), FAKE_STEP_TEXT: `Running curl -H "key: ${secret}"` }, onNote: n => notes.push(n) });
    assert.equal(notes.at(-1), `Running curl -H "key: ${MASK}"`);
    assert.ok(!notes.some(n => n.includes(secret)));
  } finally { forget(); }
});

test('a stop here cancels the job there', async () => {
  const w = world();
  const stop = new AbortController();
  const going = remoteCall({ cmd: w.cmd, repo: 'r', branch: 'b', prompt: 'p', timeoutMs: 600_000, signal: stop.signal, env: { ...w.env('hang'), FAKE_CANCEL_MS: '800' } });
  assert.ok(await until(() => w.said().length === 1));
  await new Promise(r => setTimeout(r, 300)); // the job line is read
  stop.abort();
  let stopping;
  await assert.rejects(going, e => { stopping = e.stopping; return e.aborted === true; });
  assert.ok(stopping, 'the stop carries the wait for its cancel command');
  await stopping; // the cancel command has ended before the test ends: no child or pipe is left open
  assert.ok(w.said().includes('cancel abc12345'), w.said().join('\n'));
});

test('a job process that dies leaves a guard that ends the command and cancels the job there', async () => {
  const w = world();
  const script = join(w.root, 'job.mjs');
  writeFileSync(script, `import { remoteCall } from ${JSON.stringify(new URL('../adapters/agent/remote.mjs', import.meta.url).href)};
remoteCall({ cmd: ${JSON.stringify(w.cmd)}, repo: 'r', branch: 'b', prompt: 'p', timeoutMs: 600000 }).catch(() => {});
setTimeout(() => process.kill(process.pid, 'SIGKILL'), 1500);`);
  try { execFileSync(process.execPath, [script], { env: w.env('hang'), stdio: 'ignore' }); } catch { /* it kills itself */ }
  assert.ok(await until(() => w.said().includes('cancel abc12345'), 10_000), w.said().join('\n'));
});

test('a run placed there: the ticket branch goes out first, the step runs through the command, and its commits come into the worktree', async () => {
  const w = world(), rig = agentRig(w, 'ok');
  try {
    const out = await rig.go();
    assert.equal(out.status, 'done');
    assert.equal(out.result, 'added made-there.txt');
    assert.deepEqual(rig.here, [], 'no agent ran on this machine');
    const dir = rig.agent.dir({ run: 'T-1#1' });
    assert.ok(existsSync(join(dir, 'made-there.txt')), 'the commit made there is in the run worktree');
    assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), sh(w.origin, 'rev-parse', `refs/heads/${out.branch}`).trim());
    assert.equal(sh(dir, 'rev-parse', '--abbrev-ref', '@{upstream}').trim(), `origin/${out.branch}`, 'the run branch follows its copy on the remote');
    assert.equal(JSON.parse(w.said()[0].slice(4)).branch, out.branch);
    assert.equal(JSON.parse(w.said()[0].slice(4)).repo, 'origin', 'the repository is named by the last part of its remote address');
    assert.equal(realpathSync(JSON.parse(w.said()[0].slice(4)).cwd), realpathSync(dir), 'the command starts in the run worktree');
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), 'remote', 'the run keeps its place for its next step');
  } finally { rig.done(); }
});

test('a step longer than the other machine allows runs here in the run worktree; a shorter one goes there with its own limit', async () => {
  const w = world(), rig = agentRig(w, 'ok');
  try {
    const out = await rig.agent.run({ db: rig.db, run: 'T-1#1', step: { id: 's1', timeout: 180 * 60 }, ticket: rig.db.ticket('T-1'), outputs: {} });
    assert.equal(out.result, 'ran here');
    assert.deepEqual(w.said(), [], 'a 180-minute step: the command is not called (timeoutMin 120)');
    assert.equal(rig.here.length, 1, 'the agent runs on this machine');
    const far = await rig.agent.run({ db: rig.db, run: 'T-1#1', step: { id: 's2', timeout: 60 * 60 }, ticket: rig.db.ticket('T-1'), outputs: {} });
    assert.equal(far.result, 'added made-there.txt');
    assert.equal(JSON.parse(w.said()[0].slice(4)).timeout, '60', 'a 60-minute step goes there with --timeout 60');
    assert.equal(rig.here.length, 1, 'and no agent ran here for it');
  } finally { rig.done(); }
});

// Live, 2026-12-27: the checks of a pull request passed, the engine made its branch one commit (adapters/github.mjs oneCommit), and the next
// step pushed the old commits of the worktree back over it. Every check ran again, passed, and the same happened again, without end.
test('the one commit the engine made of a branch stays: the next step takes it and never pushes the old commits back', async () => {
  for (const main of ['same main', 'newer main']) {
    const w = world(), rig = agentRig(w, 'ok');
    try {
      const { branch } = await rig.go();
      const dir = rig.agent.dir({ run: 'T-1#1' }), ref = `refs/heads/${branch}`;
      const old = sh(w.origin, 'rev-parse', ref).trim();
      if (main === 'newer main') {
        writeFileSync(join(w.repo, 'later.txt'), 'later\n');
        sh(w.repo, 'add', '.'); sh(w.repo, 'commit', '-q', '-m', 'main moves on'); sh(w.repo, 'push', '-q', 'origin', 'HEAD:main');
      }
      sh(w.repo, 'fetch', '-q', 'origin');
      const tree = sh(w.repo, 'merge-tree', '--write-tree', old, 'origin/main').split('\n')[0].trim();
      const env = { ...process.env, GIT_COMMITTER_DATE: `${Math.floor(Date.now() / 1000) + 60} +0000` };
      const one = execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', 'commit-tree', tree, '-p', 'origin/main', '-m', 'one commit'], { cwd: w.repo, encoding: 'utf8', env }).trim();
      sh(w.repo, 'push', '-q', '--force', 'origin', `${one}:${ref}`);
      assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), old, `${main}: the worktree still holds the old commits`);
      await rig.agent.run({ db: rig.db, run: 'T-1#1', step: { id: 's2' }, ticket: rig.db.ticket('T-1'), outputs: {} });
      const now = sh(w.origin, 'log', '--format=%H', ref).split('\n');
      assert.ok(now.includes(one), `${main}: the one commit is still on the branch`);
      assert.ok(!now.includes(old), `${main}: no old commit came back`);
    } finally { rig.done(); }
  }
});

// Replays a run record: an earlier run left the ticket branch on the remote, cut from an older main, and the new run's worktree
// started again from fresh main. The two histories parted, and the step broke 4 times with "have parted; nothing is merged".
test('a ticket branch an earlier run left on the remote, parted from the fresh worktree, no longer stops the step', async () => {
  for (const left of ['merged', 'unmerged']) {
    const w = world();
    sh(w.repo, 'checkout', '-q', '-b', 'old');
    writeFileSync(join(w.repo, 'old.txt'), 'an earlier run\n');
    sh(w.repo, 'add', '.'); sh(w.repo, 'commit', '-q', '-m', 'an earlier run');
    sh(w.repo, 'push', '-q', 'origin', 'HEAD:of/b-cd4a8a25abc2');
    sh(w.repo, 'checkout', '-q', 'main');
    // merged: main took the earlier run's change as a squash; unmerged: main moved on without it.
    if (left === 'merged') sh(w.repo, 'merge', '-q', '--squash', 'old');
    writeFileSync(join(w.repo, 'b.txt'), 'b\n');
    sh(w.repo, 'add', '.'); sh(w.repo, 'commit', '-q', '-m', 'main moves on');
    sh(w.repo, 'push', '-q', 'origin', 'HEAD:main');
    sh(w.repo, 'branch', '-q', '-D', 'old');
    sh(w.repo, 'fetch', '-q', 'origin');
    const rig = agentRig(w, 'ok');
    try {
      const out = await rig.go();
      assert.equal(out.status, 'done', `${left}: the run ends done, with no question`);
      assert.equal(out.blocked, undefined);
      const dir = rig.agent.dir({ run: 'T-1#1' });
      assert.ok(existsSync(join(dir, 'made-there.txt')), `${left}: the work made there came back`);
      assert.ok(existsSync(join(dir, 'b.txt')), `${left}: the worktree keeps fresh main`);
      assert.ok(existsSync(join(dir, 'old.txt')), `${left}: the earlier run's change is kept`);
      assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim());
      const lines = sh(dir, 'log', '--format=%s').split('\n');
      assert.equal(lines.filter(l => l === 'an earlier run').length, left === 'merged' ? 0 : 1, `${left}: a stale copy is replaced, unmerged work is merged in`);
    } finally { rig.done(); }
  }
});

// Replays a run record: an earlier run of the ticket pushed its work to the ticket branch, main then changed the same lines, and the
// new run's worktree started again from fresh main. The merge conflicts, and the step broke 4 times with "have parted; nothing is merged".
test('a ticket branch on the remote that conflicts with a fresh worktree: the earlier work goes on, and the run ends with no question', async () => {
  const w = world();
  sh(w.repo, 'checkout', '-q', '-b', 'old');
  writeFileSync(join(w.repo, 'a.txt'), 'the earlier run\n');
  sh(w.repo, 'commit', '-q', '-am', 'an earlier run'); sh(w.repo, 'push', '-q', 'origin', 'HEAD:of/b-cd4a8a25abc2');
  sh(w.repo, 'checkout', '-q', 'main'); sh(w.repo, 'branch', '-q', '-D', 'old');
  writeFileSync(join(w.repo, 'a.txt'), 'main\n');
  sh(w.repo, 'commit', '-q', '-am', 'main moves on'); sh(w.repo, 'push', '-q', 'origin', 'HEAD:main');
  sh(w.repo, 'fetch', '-q', 'origin');
  const rig = agentRig(w, 'ok');
  try {
    const out = await rig.go();
    assert.equal(out.status, 'done', 'the run ends done');
    assert.equal(out.blocked, undefined, 'and asks the owner nothing');
    const dir = rig.agent.dir({ run: 'T-1#1' });
    assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'the earlier run\n', 'the earlier run\'s work is kept');
    assert.ok(existsSync(join(dir, 'made-there.txt')), 'the work made there came back');
    assert.equal(sh(dir, 'status', '--porcelain').trim(), '', 'no merge is left half done');
    assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim());
  } finally { rig.done(); }
});

// Replays a run record: a run on the other machine pushed its work to the ticket branch and was stopped; a later run here started
// again from fresh main, made commits of its own and was stopped before it pushed them. The next run, placed there, held both, the
// two conflict, and the step broke 4 times with "have parted, and their work conflicts". The newer work goes on, the other is kept.
test('a ticket branch on the remote whose work conflicts with work of the worktree\'s own: the newer work goes on, the other is kept, and the run ends with no question', async () => {
  for (const newer of ['worktree', 'remote']) {
    const w = world();
    const at = (s, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: w.repo, encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: `${s} +0000`, GIT_AUTHOR_DATE: `${s} +0000` } });
    sh(w.repo, 'checkout', '-q', '-b', 'old');
    writeFileSync(join(w.repo, 'a.txt'), 'the earlier run\n');
    at(newer === 'worktree' ? 1_800_000_000 : 1_800_009_000, 'commit', '-q', '-am', 'the run there');
    sh(w.repo, 'push', '-q', 'origin', 'HEAD:of/b-cd4a8a25abc2');
    sh(w.repo, 'checkout', '-q', 'main'); sh(w.repo, 'branch', '-q', '-D', 'old');
    // A stopped run left a local ticket branch with commits only this machine has; the new worktree carries on from it.
    sh(w.repo, 'checkout', '-q', '-b', 'of/b-cd4a8a25abc2');
    writeFileSync(join(w.repo, 'a.txt'), 'here only\n');
    at(1_800_005_000, 'commit', '-q', '-am', 'work only here');
    sh(w.repo, 'checkout', '-q', 'main');
    const there = sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim(), here = sh(w.repo, 'rev-parse', 'of/b-cd4a8a25abc2').trim();
    const rig = agentRig(w, 'ok');
    try {
      const out = await rig.go();
      assert.equal(out.status, 'done', `${newer}: the run ends done`);
      assert.equal(out.blocked, undefined, `${newer}: and asks the owner nothing`);
      const dir = rig.agent.dir({ run: 'T-1#1' });
      assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), newer === 'worktree' ? 'here only\n' : 'the earlier run\n', `${newer}: the newer work goes on`);
      assert.ok(existsSync(join(dir, 'made-there.txt')), `${newer}: the work made there came back`);
      assert.equal(sh(dir, 'status', '--porcelain').trim(), '', `${newer}: no merge is left half done`);
      assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim());
      const kept = newer === 'worktree' ? there : here;
      assert.equal(sh(w.repo, 'rev-parse', `refs/parted/of/b-cd4a8a25abc2/${kept.slice(0, 12)}`).trim(), kept, `${newer}: the other side's work is kept`);
    } finally { rig.done(); }
  }
});

test('a commit the other machine could not push: the step fails with the reason, and nothing closes it as already on main', async () => {
  for (const mode of ['unpushed', 'unnamed']) {
    const w = world(), rig = agentRig(w, mode);
    try {
      const e = await rig.go().catch(x => x);
      assert.ok(e instanceof Error, `${mode}: the step does not end done`);
      assert.equal(e.kind, 'fatal');
      assert.equal(e.final, true, 'no retry: the same push is refused again there');
      assert.match(e.failed.reason, /did not reach|named no commit/);
      assert.ok(e.failed.tried && e.failed.suggestion, 'the owner reads what was tried and what to do');
      if (mode === 'unpushed') assert.match(e.message, /[0-9a-f]{12}/, 'the commit the other machine kept is named');
      assert.ok(!existsSync(join(rig.agent.dir({ run: 'T-1#1' }), 'made-there.txt')), 'the worktree holds no work, so no later step may call it on main');
      assert.equal(JSON.parse(w.said()[0].slice(4)).told, true, 'the agent there was told to push and name its commit');
    } finally { rig.done(); }
  }
});

test('a build whose branch moved and whose typed commit id has a right start and a wrong rest passes, with the branch head as its commit', async () => {
  const w = world(), rig = agentRig(w, 'mistyped');
  try {
    const out = await rig.agent.run({ db: rig.db, run: 'T-1#1', runbook: BUILD, step: BUILD.steps[0], ticket: rig.db.ticket('T-1'), outputs: {} });
    assert.equal(out.status, 'done');
    assert.equal(out.commit, sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim(), 'the head of the fetched branch is the commit');
  } finally { rig.done(); }
});

test('a step that left the branch where it was and named an id with the head\'s first 7 characters and a wrong rest passes, with the head as its commit', async () => {
  const w = world(), rig = agentRig(w, 'headtyped');
  try {
    const out = await rig.agent.run({ db: rig.db, run: 'T-1#1', runbook: REVIEW, step: REVIEW.steps[0], ticket: rig.db.ticket('T-1'), outputs: {} });
    assert.equal(out.status, 'done');
    const head = sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim();
    assert.equal(head, sh(w.origin, 'rev-parse', 'refs/heads/main').trim(), 'the branch did not move');
    assert.equal(out.commit, head, 'the head of the branch is the commit');
  } finally { rig.done(); }
});

test('a job there that made no commit and says so ends done: the branch did not move and nothing was left there', async () => {
  const w = world(), rig = agentRig(w, 'none');
  try {
    const out = await rig.go();
    assert.equal(out.status, 'done');
    assert.equal(out.commit, null);
  } finally { rig.done(); }
});

test('a review on another machine that ends done with no commit field is applied, and no question opens', async () => {
  const w = world(), rig = agentRig(w, 'review');
  try {
    const applied = [];
    const res = await runJob(rig.db, { run: 'T-1#1', runbook: REVIEW, ticket: rig.db.ticket('T-1'), adapters: { agent: rig.agent }, code: { 'outcome.apply': ({ outputs }) => { applied.push(outputs.review); return 'applied'; } } });
    assert.equal(res.state, 'done', JSON.stringify(res));
    assert.deepEqual(applied.map(o => [o.status, o.result]), [['done', 'every line is met']], 'the verdict is applied');
    assert.deepEqual(rig.db.openQuestionIds(), [], 'no question opens');
    assert.deepEqual(w.said().filter(l => l.startsWith('run ')).length, 1, 'one job, not sent again');
    assert.deepEqual(rig.here, [], 'no agent ran on this machine');
  } finally { rig.done(); }
});

test('a commit a review on another machine names that the branch does not hold still fails the step', async () => {
  const w = world(), rig = agentRig(w, 'unpushed');
  try {
    const e = await rig.agent.run({ db: rig.db, run: 'T-1#1', runbook: REVIEW, step: REVIEW.steps[0], ticket: rig.db.ticket('T-1'), outputs: {} }).catch(x => x);
    assert.ok(e instanceof Error, 'the step does not end done');
    assert.match(e.failed.reason, /did not reach the branch/);
  } finally { rig.done(); }
});

test('a build on another machine that ends done with no commit field and an unmoved branch goes back once, then fails with the reason', async () => {
  const w = world(), rig = agentRig(w, 'unnamed');
  try {
    const e = await rig.agent.run({ db: rig.db, run: 'T-1#1', runbook: BUILD, step: BUILD.steps[0], ticket: rig.db.ticket('T-1'), outputs: {} }).catch(x => x);
    assert.ok(e instanceof Error, 'the step does not end done');
    assert.deepEqual(w.said().map(l => l.split(' ')[0]), ['run', 'run', 'again'], 'the step went back once for the commit, and no more');
    assert.equal(e.kind, 'fatal');
    assert.equal(e.final, true);
    assert.match(e.failed.reason, /came back from the other machine with no new commit, and the agent there named no commit/);
  } finally { rig.done(); }
  // A build that names its commit when it is asked ends done: one more job, and no failure.
  const w2 = world(), named = agentRig(w2, 'forgot');
  try {
    const out = await named.agent.run({ db: named.db, run: 'T-1#1', runbook: BUILD, step: BUILD.steps[0], ticket: named.db.ticket('T-1'), outputs: {} });
    assert.deepEqual([out.status, out.commit], ['done', null]);
    assert.deepEqual(w2.said().map(l => l.split(' ')[0]), ['run', 'run', 'again']);
  } finally { named.done(); }
});

test('a step on a burst cell that is stopped here leaves that cell unused, since its job may still run there; a step that ends there frees it', async () => {
  const w = world(), rig = agentRig(w, 'hang');
  try {
    const cell = { id: 'cell-1', state: 'up', url: 'https://cell-1.example.invalid', startedAt: 1, upAt: 1, idleSince: null, run: 'T-1#1' };
    rig.db.kv(`${CELL}cell-1`, JSON.stringify(cell));
    rig.db.kv(`${PLACE}T-1#1`, 'burst:cell-1');
    const stop = new AbortController();
    const going = rig.agent.run({ db: rig.db, run: 'T-1#1', step: { id: 's1' }, ticket: rig.db.ticket('T-1'), outputs: {}, signal: stop.signal }).catch(e => e);
    assert.ok(await until(() => w.said().some(l => l.startsWith('run '))), w.said().join('\n'));
    const open = rig.db.kv(`${JOB}cell-1`);
    stop.abort();
    assert.equal(open, 'T-1#1', 'the job is open on the cell while the call runs');
    assert.equal((await going).aborted, true);
    // The job runner's cancel reaches only the production host: the cell still runs the job, so it takes no new run.
    assert.equal(JSON.parse(rig.db.kv(`${CELL}cell-1`)).state, 'dead');
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), null, 'the run is placed again');
    assert.equal(freeCell(rig.db), null);
  } finally { rig.done(); }
  // A job that ends there with an answer closes its mark: the cell is free for the next run.
  const w2 = world(), ok = agentRig(w2, 'ok');
  try {
    ok.db.kv(`${CELL}cell-2`, JSON.stringify({ id: 'cell-2', state: 'up', url: 'https://cell-2.example.invalid', startedAt: 1, upAt: 1, idleSince: null, run: 'T-1#1' }));
    ok.db.kv(`${PLACE}T-1#1`, 'burst:cell-2');
    assert.equal((await ok.go()).status, 'done');
    assert.equal(ok.db.kv(`${JOB}cell-2`), null);
    assert.equal(JSON.parse(ok.db.kv(`${CELL}cell-2`)).state, 'up');
  } finally { ok.done(); }
});

test('a step placed on a Railway cell with no address, or held by another run, is sent nowhere and is placed again', async () => {
  for (const [name, cell] of [['gone', null], ['starting', { state: 'starting', url: null }], ['another run', { state: 'up', url: 'https://cell-1.example.invalid', run: 'O-1#1' }]]) {
    const w = world(), rig = agentRig(w, 'ok');
    try {
      if (cell) rig.db.kv(`${CELL}cell-1`, JSON.stringify({ id: 'cell-1', startedAt: 1, upAt: 1, idleSince: null, ...cell }));
      rig.db.kv(`${PLACE}T-1#1`, 'burst:cell-1');
      const e = await rig.go().catch(x => x);
      assert.deepEqual(w.said(), [], `${name}: no job goes to the other machine`);
      assert.deepEqual([e.kind, e.remote], ['transient', true], name);
      assert.match(e.message, /the burst cell cell-1 is gone or held by another run/);
      assert.equal(rig.db.kv(`${PLACE}T-1#1`), null, `${name}: the run is placed again`);
    } finally { rig.done(); }
  }
});

test('the receiver of this machine: a step of a run in a local slot goes to it, its commits come back, and the slot stays a local one', async () => {
  const w = world(), rig = receiverRig(w, 'ok');
  try {
    const out = await rig.go();
    assert.equal(out.result, 'added made-there.txt');
    assert.deepEqual(rig.here, [], 'the engine started no agent itself');
    assert.ok(existsSync(join(rig.agent.dir({ run: 'T-1#1' }), 'made-there.txt')));
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), null);
    assert.equal(rig.db.kv(`${DIRECT}T-1#1`), null);
  } finally { rig.done(); }
});
