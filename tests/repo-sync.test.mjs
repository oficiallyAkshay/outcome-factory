// A command proof on a stale managed checkout fast-forwards it before it runs (src/repo-sync.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkoutsIn, syncCheckouts } from '../src/repo-sync.mjs';
import { open } from '../src/db.mjs';
import { readDue, checkNow } from '../src/proof-read.mjs';
import { scheduleProofs } from '../src/proof-schedule.mjs';

const ID = ['-c', 'user.name=t', '-c', 'user.email=' + ['t', 'example.invalid'].join(String.fromCharCode(64))];
const g = (cwd, ...a) => execFileSync('git', [...ID, ...a], { cwd, encoding: 'utf8' });

// A remote with one commit, a clone of it under <home>/.outcome-factory/repos/tools, then a second commit that adds check.mjs.
function world() {
  const root = mkdtempSync(join(tmpdir(), 'repo-sync-')), remote = join(root, 'remote'), home = join(root, 'home');
  mkdirSync(remote); g(remote, 'init', '-q', '-b', 'main'); writeFileSync(join(remote, 'a.txt'), '1'); g(remote, 'add', '.'); g(remote, 'commit', '-qm', 'one');
  mkdirSync(join(home, '.outcome-factory', 'repos'), { recursive: true });
  const dir = join(home, '.outcome-factory', 'repos', 'tools');
  g(root, 'clone', '-q', remote, dir);
  mkdirSync(join(remote, 'scripts')); writeFileSync(join(remote, 'scripts', 'check.mjs'), 'console.log(7)'); g(remote, 'add', '.'); g(remote, 'commit', '-qm', 'two');
  return { home, dir, remote };
}
const cmd = 'node "$HOME/.outcome-factory/repos/tools/scripts/check.mjs"';

test('checkoutsIn: finds each managed checkout a command names, in every spelling of home', () => {
  assert.deepEqual(checkoutsIn(cmd, '/h'), ['tools']);
  assert.deepEqual(checkoutsIn('node ~/.outcome-factory/repos/a/x && node ${HOME}/.outcome-factory/repos/b/y && node /h/.outcome-factory/repos/a/z', '/h'), ['a', 'b']);
  assert.deepEqual(checkoutsIn('echo 12', '/h'), []);
});

test('a stale clean checkout is fast-forwarded: the script appears', async () => {
  const w = world();
  assert.equal(existsSync(join(w.dir, 'scripts', 'check.mjs')), false);
  assert.equal(await syncCheckouts(cmd, { home: w.home }), null);
  assert.equal(existsSync(join(w.dir, 'scripts', 'check.mjs')), true);
});

test('an untracked file or an edit the update does not touch no longer blocks the fast-forward', async () => {
  const w = world();
  writeFileSync(join(w.dir, 'a.txt'), 'edited');
  writeFileSync(join(w.dir, 'stray.log'), 'x');
  assert.equal(await syncCheckouts(cmd, { home: w.home }), null);
  assert.equal(existsSync(join(w.dir, 'scripts', 'check.mjs')), true);
});

test('an edit the update would overwrite is set aside in a stash, and the fast-forward goes on', async () => {
  const w = world();
  writeFileSync(join(w.remote, 'a.txt'), '2'); g(w.remote, 'add', '.'); g(w.remote, 'commit', '-qm', 'three');
  writeFileSync(join(w.dir, 'a.txt'), 'edited');
  const fault = {};
  assert.equal(await syncCheckouts(cmd, { home: w.home, fault }), null);
  assert.equal(fault.code, undefined);
  assert.equal(existsSync(join(w.dir, 'scripts', 'check.mjs')), true);
  assert.equal(g(w.dir, 'show', 'HEAD:a.txt'), '2');
  assert.match(g(w.dir, 'stash', 'list'), /outcome-factory sync/);
});

test('an edit that cannot be set aside still gives checkout-dirty', async () => {
  const w = world();
  writeFileSync(join(w.remote, 'a.txt'), '2'); g(w.remote, 'add', '.'); g(w.remote, 'commit', '-qm', 'three');
  const run = async (dir, args) => {
    if (args[0] === 'stash') throw new Error('stash failed');
    return g(dir, ...args);
  };
  writeFileSync(join(w.dir, 'a.txt'), 'edited');
  const fault = {};
  assert.match(await syncCheckouts(cmd, { home: w.home, fault, run }), /tools checkout could not be fast-forwarded/);
  assert.equal(fault.code, 'checkout-dirty');
});

test('a checkout that cannot fast-forward gives a reason', async () => {
  const w = world();
  writeFileSync(join(w.dir, 'b.txt'), 'local'); g(w.dir, 'add', '.'); g(w.dir, 'commit', '-qm', 'local');
  assert.match(await syncCheckouts(cmd, { home: w.home }), /tools checkout could not be fast-forwarded/);
});

test('readDue: a checkout that cannot be synced gives an unread check-in with the reason, and the command never runs', async () => {
  const clock = { now: Date.UTC(2026, 11, 20, 15) }, db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'G', body: '## Done when\n- Count stays above 5 [n]' });
  db.setTypedProof('G', 1, { target: { comparison: '>=', number: 5, unit: '' }, window: null, trigger: { type: 'clock', every: 10, unit: 'minutes' },
    source: { type: 'command', command: cmd, select: 'number' }, readOn: 'engine Mac' });
  scheduleProofs(db); clock.now += 3_600_000; scheduleProofs(db);
  let ran = false;
  const out = await readDue(db, db.ticket('G'), { run: async () => { ran = true; return '7'; }, sync: async () => 'the tools checkout has uncommitted changes' });
  assert.equal(ran, false);
  assert.equal(out.coded[0].checkIn.unread, true);
  assert.match(out.coded[0].checkIn.reason, /tools checkout/);
  const ok = await readDue(db, db.ticket('G'), { run: async () => '7', sync: async () => null });
  assert.equal(ok.coded[0].checkIn.value, 7);
});

test('checkNow: a checkout that cannot be synced stores a manual unread check-in and runs nothing', async () => {
  const db = open(':memory:', { now: () => Date.UTC(2026, 11, 20, 15) });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'G', body: '## Done when\n- Count stays above 5 [n]' });
  db.setTypedProof('G', 1, { target: { comparison: '>=', number: 5, unit: '' }, window: null, trigger: { type: 'clock', every: 10, unit: 'minutes' },
    source: { type: 'command', command: cmd, select: 'number' }, readOn: 'engine Mac' });
  let ran = false;
  const got = await checkNow(db, 'G', db.lines('G')[0], { run: async () => { ran = true; return '7'; }, sync: async () => 'the tools checkout has uncommitted changes' });
  assert.deepEqual(got, { read: 'code' });
  assert.equal(ran, false);
  const row = db.checkIns('G', 1, { manual: true }).at(-1);
  assert.equal(row.unread, true);
  assert.match(row.reason, /tools checkout/);
});

test('a checkout on a detached head is fast-forwarded to the remote default branch', async () => {
  const w = world();
  g(w.dir, 'checkout', '-q', '--detach');
  assert.equal(await syncCheckouts(cmd, { home: w.home }), null);
  assert.equal(existsSync(join(w.dir, 'scripts', 'check.mjs')), true);
});
