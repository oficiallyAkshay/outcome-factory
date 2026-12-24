// A step stopped on another machine keeps its work (adapters/agent/cli.mjs remoteSaved, stopHold; remote.mjs stopJob): the cancel is
// answered with a time limit, the ticket branch is fetched, and the entry says `whole` only when the job service said it ended and saved.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { PLACE, REMOTE_GRACE, stopJob, jobMinutes } from '../adapters/agent/remote.mjs';
import { railwayCells } from '../adapters/agent/railway.mjs';
import { CELLSAVE } from '../adapters/agent/cells.mjs';
import { WANT } from '../src/burst.mjs';
import { standIn, world as burstWorld, TOKEN, RAILWAY } from './fixtures/railway-stand-in.mjs';

const NO_HOOKS = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath' };
const hadEnv = {};
before(() => { for (const k of [...Object.keys(NO_HOOKS), 'GIT_CONFIG_VALUE_0']) hadEnv[k] = process.env[k]; Object.assign(process.env, NO_HOOKS, { GIT_CONFIG_VALUE_0: mkdtempSync(join(tmpdir(), 'of-no-hooks-')) }); });
after(() => { for (const [k, v] of Object.entries(hadEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

const sh = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
const until = async (ok, ms = 8000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await new Promise(r => setTimeout(r, 25)); return ok(); };

// A job runner with the shape the engine asks for. `run` works in a clone of the ticket branch, leaves one edit no commit holds and
// waits. CANCEL: saves (a cancel commits the edit, pushes it and answers "cancelled; saved <commit>"), nothing (answers "cancelled; nothing
// to save"), vague (answers "cancelled" only), silent (never answers). `status` answers "job <id> cancelled" once the job was cancelled,
// else "running"; STATUS_SILENT makes it answer nothing.
function runner(root) {
  const file = join(root, 'runner.mjs');
  writeFileSync(file, `import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [verb, ...rest] = process.argv.slice(2), e = process.env, log = l => appendFileSync(e.FAKE_LOG, l + '\\n');
const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
const state = join(e.FAKE_TMP, 'job-state');
if (verb === 'cancel') {
  log('cancel ' + rest[0]);
  if (e.CANCEL === 'silent') setInterval(() => {}, 1000);
  else {
    const dir = readFileSync(state, 'utf8').trim(), c = join(dir, 'c');
    writeFileSync(join(e.FAKE_TMP, 'ended'), '1');
    if (e.CANCEL === 'saves') { g(c, 'add', '-A'); g(c, 'commit', '-q', '-m', 'of: unfinished'); g(c, 'push', '-q', 'origin', 'HEAD:' + readFileSync(join(e.FAKE_TMP, 'branch'), 'utf8').trim()); process.stdout.write('job ' + rest[0] + ' cancelled; saved ' + g(c, 'rev-parse', 'HEAD').trim() + '\\n'); }
    else process.stdout.write('job ' + rest[0] + ' cancelled' + (e.CANCEL === 'nothing' ? '; nothing to save' : '') + '\\n');
    process.exit(0);
  }
} else if (verb === 'status') {
  log('status ' + rest[0]);
  if (e.STATUS_SILENT) process.exit(1);
  process.stdout.write('job ' + rest[0] + (existsSync(join(e.FAKE_TMP, 'ended')) ? ' cancelled' : ' running') + '\\n');
  process.exit(0);
} else {
  const arg = n => rest[rest.indexOf(n) + 1];
  readFileSync(0, 'utf8');
  const dir = mkdtempSync(join(e.FAKE_TMP, 'far-'));
  g(dir, 'clone', '-q', '--branch', arg('--branch'), e.FAKE_ORIGIN, 'c');
  if (e.FAKE_EDIT !== 'none') writeFileSync(join(dir, 'c', 'half-done.txt'), 'no commit holds this\\n');
  writeFileSync(state, dir); writeFileSync(join(e.FAKE_TMP, 'branch'), arg('--branch'));
  log('run ' + arg('--branch'));
  process.stderr.write('[runner] job abc12345 is running on the job service\\n');
  setInterval(() => {}, 1000);
}
`);
  return [process.execPath, file];
}

function world(mode = {}) {
  const root = mkdtempSync(join(tmpdir(), 'of-stop-saved-')), origin = join(root, 'origin.git'), repo = join(root, 'repo'), log = join(root, 'log');
  writeFileSync(log, '');
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(root, 'clone', '-q', origin, repo);
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  sh(repo, 'add', '.'); sh(repo, 'commit', '-q', '-m', 'first'); sh(repo, 'push', '-q', 'origin', 'HEAD:main');
  const cmd = runner(root);
  const env = { FAKE_LOG: log, FAKE_ORIGIN: origin, FAKE_TMP: root, ...mode };
  const said = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
  let t = 1e12;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', repo: 'r', title: 'Add a file', body: 'Add a file' });
  assert.ok(db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' }));
  db.kv(`${PLACE}T-1#1`, 'remote');
  const here = [];
  const local = async (c, args, o) => {
    if (c !== 'git') { here.push(c); return 'RESULT: {"status":"done","result":"ran here","leftOut":[]}\n'; }
    return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: o?.cwd, encoding: 'utf8' });
  };
  const saved = { ...process.env };
  Object.assign(process.env, env);
  const agent = cliAgent({ repo, worktrees: join(root, 'wt'), base: 'origin/main', run: local, git: local, output: 'text', permissionMode: 'bypassPermissions', timeout: 600,
    remoteSlots: { cmd, slots: 1, repos: ['r'], stopWaitSec: mode.CANCEL === 'silent' ? 1 : 25 } });
  const done = () => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); };
  const stopped = async () => {
    const abort = new AbortController();
    const going = agent.run({ db, run: 'T-1#1', step: { id: 's1' }, ticket: db.ticket('T-1'), outputs: {}, signal: abort.signal });
    assert.ok(await until(() => existsSync(join(root, 'branch'))), 'the job started');
    await new Promise(r => setTimeout(r, 400)); // the job line is read
    abort.abort();
    await assert.rejects(going, e => e.aborted === true);
    db.moveRun('T-1#1', ['running'], 'cancelled');
  };
  const finish = () => agent.finish({ run: 'T-1#1', db, done: false, ticket: db.ticket('T-1') });
  const branchFiles = () => sh(repo, 'ls-tree', '-r', '--name-only', 'of/T-1').trim().split('\n');
  return { root, origin, repo, db, agent, said, stopped, finish, done, here, branchFiles, now: () => t, wait: ms => { t += ms; } };
}

test('a cancel that answers "ended, saved" keeps the uncommitted file on the fetched ticket branch and the entry is whole', async () => {
  const w = world({ CANCEL: 'saves' });
  try {
    await w.stopped();
    const saved = await w.finish();
    assert.equal(saved.whole, true);
    assert.ok(w.branchFiles().includes('half-done.txt'), 'the edit is on the ticket branch, fetched and committed in the worktree');
    assert.ok(saved.files.some(f => f.path === 'half-done.txt'), JSON.stringify(saved.files));
    assert.match(saved.machine, /other machine/);
    assert.equal(saved.remote.notes, 'none (other machine)');
    assert.equal(w.db.kv('stopheld:T-1'), null, 'the job ended: nothing holds the next step');
    // The entry the controller writes from it.
    const ctl = createController(w.db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 1 }], slots: 1, runbooks: {}, adapters: { agent: { finish: async () => saved } } });
    await ctl.tick(); await ctl.settle();
    const [e, ...more] = w.db.raw.prepare("SELECT key, body FROM entries WHERE kind='saved'").all().map(r => ({ key: r.key, ...JSON.parse(r.body) }));
    assert.equal(more.length, 0);
    assert.equal(e.key, 'saved:T-1#1:1');
    assert.equal(e.whole, true);
    assert.ok(e.files.some(f => f.path === 'half-done.txt'));
    assert.equal(e.remote.notes, 'none (other machine)');
  } finally { w.done(); }
});

test('a second cancel of the ended job answers the same and changes nothing', async () => {
  const w = world({ CANCEL: 'nothing', FAKE_EDIT: 'none' });
  try {
    await w.stopped();
    const first = await w.finish();
    assert.equal(first.whole, true, 'ended and "nothing to save": whole');
    const again = await stopJob({ cmd: w.agent.remoteSlots.cmd, id: 'abc12345', waitMs: 2000 });
    assert.equal(again.state, 'ended');
    assert.deepEqual(again.saved, { nothing: true });
  } finally { w.done(); }
});

test('an answer that ends the job but does not say that it saved is not whole, and one alarm goes through the failure route', async () => {
  const w = world({ CANCEL: 'vague' });
  try {
    await w.stopped();
    const saved = await w.finish();
    assert.equal(saved.whole, false);
    assert.equal(saved.record, true);
    assert.match(saved.remote.missing, /did not say that it saved/);
    assert.equal(w.db.alarms().filter(a => a.key === 'saved:unsaid:T-1#1').length, 1);
  } finally { w.done(); }
});

test('a cancel that never answers: whole is false, the next step does not start while the job may run, and starts once after the limit from the branch', async () => {
  const w = world({ CANCEL: 'silent', STATUS_SILENT: '1' });
  try {
    const t0 = w.now();
    await w.stopped();
    const saved = await w.finish();
    assert.equal(saved.whole, false);
    assert.equal(saved.record, true);
    assert.equal(saved.remote.job, 'abc12345');
    const limit = t0 + jobMinutes(600_000, 120) * 60_000;
    assert.ok(Math.abs(Date.parse(saved.remote.limit) - limit) < 60_000, saved.remote.limit);
    assert.match(saved.remote.missing, /may be missing/);
    const hold = JSON.parse(w.db.kv('stopheld:T-1'));
    assert.equal(hold.job, 'abc12345');
    // The job's saver pushes at its limit, as the service does.
    const dir = mkdtempSync(join(w.root, 'saver-'));
    sh(dir, 'clone', '-q', '--branch', hold.branch, w.origin, 'c');
    writeFileSync(join(dir, 'c', 'half-done.txt'), 'saved by the saver\n');
    sh(join(dir, 'c'), 'add', '-A'); sh(join(dir, 'c'), 'commit', '-q', '-m', 'of: unfinished'); sh(join(dir, 'c'), 'push', '-q', 'origin', `HEAD:${hold.branch}`);
    w.db.startRun({ id: 'T-1#2', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' });
    const next = () => w.agent.run({ db: w.db, run: 'T-1#2', step: { id: 's1' }, ticket: w.db.ticket('T-1'), outputs: {} });
    await assert.rejects(next(), e => e.waitsFor === 'abc12345' && e.kind === 'transient');
    w.wait(limit - w.now() + REMOTE_GRACE - 1000);
    await assert.rejects(next(), e => e.waitsFor === 'abc12345', 'one second before the limit and REMOTE_GRACE: still no start');
    w.wait(2000);
    const out = await next();
    assert.equal(out.result, 'ran here');
    assert.equal(w.here.length, 1, 'exactly one start');
    assert.equal(w.db.kv('stopheld:T-1'), null);
    const wt = w.agent.dir({ run: 'T-1#2' });
    assert.equal(readFileSync(join(wt, 'half-done.txt'), 'utf8'), 'saved by the saver\n', 'the new step starts from what the branch holds');
  } finally { w.done(); }
});

test('a cell whose cancel is not answered is not removed before the job limit and REMOTE_GRACE; one whose cancel ended is removed at once', async () => {
  const s = await standIn();
  try {
    const { db, burst, tick } = burstWorld();
    const p = railwayCells({ settings: { ...RAILWAY, api: s.url, upMinutes: 10 }, vaults: ['Builds'], reader: async () => TOKEN, log: () => {} });
    db.kv(WANT, 2);
    await p.tick(db, burst); tick(30_000); await p.tick(db, burst);
    const [a, b] = s.services ? [...s.services.keys()].filter(x => x !== 'svc-template') : [];
    assert.ok(a && b, 'two cells are up');
    const dead = id => db.kv(`burst:cell:${id}`) && db.kv(`burst:cell:${id}`, JSON.stringify({ ...JSON.parse(db.kv(`burst:cell:${id}`)), state: 'dead', run: null, why: 'its job was stopped here' }));
    db.kv(`${CELLSAVE}${a}`, JSON.stringify({ until: db.now() + 30 * 60_000 }));
    dead(a); dead(b);
    await p.tick(db, burst);
    assert.ok(!s.services.has(b), 'the cell with no wait is removed');
    assert.ok(s.services.has(a), 'the cell whose edits may not be saved yet stays');
    tick(31 * 60_000);
    await p.tick(db, burst);
    assert.ok(!s.services.has(a), 'removed once the wait is over');
  } finally { await s.close(); }
});

// A removed Railway service takes its disk with it (the stop is a serviceDelete): an edit no commit holds, or one not pushed, is gone.
// So the engine removes a cell only after the edits are on the remote, and the test reads the remote at the moment of the removal.
test('the edits of a stopped cell are on the remote when Railway removes it, and not before the save is answered', async () => {
  const s = await standIn();
  const root = mkdtempSync(join(tmpdir(), 'of-cell-disk-'));
  try {
    const origin = join(root, 'origin.git'), disk = join(root, 'cell-disk');
    sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
    sh(root, 'clone', '-q', origin, disk);
    writeFileSync(join(disk, 'a.txt'), 'a\n');
    sh(disk, 'add', '.'); sh(disk, 'commit', '-q', '-m', 'first'); sh(disk, 'push', '-q', 'origin', 'HEAD:main');
    writeFileSync(join(disk, 'half-done.txt'), 'no commit holds this\n'); // the edit that lives only on the cell's disk
    const onRemote = () => sh(root, '--git-dir', origin, 'ls-tree', '-r', '--name-only', 'main').includes('half-done.txt');
    const { db, burst, tick } = burstWorld();
    const p = railwayCells({ settings: { ...RAILWAY, api: s.url, upMinutes: 10 }, vaults: ['Builds'], reader: async () => TOKEN, log: () => {} });
    db.kv(WANT, 1);
    await p.tick(db, burst); tick(30_000); await p.tick(db, burst);
    const id = [...s.services.keys()].find(x => x !== 'svc-template');
    assert.ok(id, 'a cell is up');
    const seen = [];
    s.onStop = sid => { if (sid === id) seen.push(onRemote()); };
    db.kv(`burst:cell:${id}`, JSON.stringify({ ...JSON.parse(db.kv(`burst:cell:${id}`)), state: 'dead', run: null, why: 'its job was stopped here' }));
    db.kv(`${CELLSAVE}${id}`, JSON.stringify({ until: db.now() + 30 * 60_000 }));
    await p.tick(db, burst);
    assert.deepEqual(seen, [], 'no removal is asked while the save is not answered');
    assert.ok(s.services.has(id));
    sh(disk, 'add', '-A'); sh(disk, 'commit', '-q', '-m', 'of: unfinished'); sh(disk, 'push', '-q', 'origin', 'HEAD:main'); // the job service saves
    db.kvDelete(`${CELLSAVE}${id}`); // the cancel is answered
    await p.tick(db, burst);
    assert.deepEqual(seen, [true], 'the removal is asked once, with the edit already on the remote');
    assert.ok(!s.services.has(id));
  } finally { await s.close(); }
});
