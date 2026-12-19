// One engine per Mac: the claim file, the refusal of a second serve, stale claims, and the planned restart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startOf } from '../src/proc-start.mjs';
import { claim, release, running, readClaim, claimFile, lock, lockFile, engineHome } from '../src/claim.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = () => mkdtempSync(join(tmpdir(), 'of-claim-'));
const listen = srv => new Promise(ok => srv.listen(0, '127.0.0.1', () => ok(srv.address().port)));
const deadPid = () => { const r = spawnSync(process.execPath, ['-e', '0']); return r.pid; };

test('the claim holds pid, port, url, version and start time, and OF_HOME picks the folder', () => {
  const home = tmp();
  assert.equal(engineHome({ OF_HOME: home }), home);
  const c = claim({ home, port: 7420, version: '1.2.3', now: new Date('2026-01-02T03:04:05Z') });
  assert.deepEqual(readClaim(home), { pid: process.pid, port: 7420, url: 'http://127.0.0.1:7420', version: '1.2.3', startedAt: '2026-01-02T03:04:05.000Z', procStart: startOf(process.pid) });
  assert.deepEqual(JSON.parse(readFileSync(claimFile(home), 'utf8')), c);
});

test('a live pid that answers refuses a second engine; a stale claim is replaced', async () => {
  const home = tmp();
  const srv = createServer((q, r) => r.end(JSON.stringify({ version: '1' })));
  const port = await listen(srv);
  claim({ home, port, version: '1' });
  assert.equal((await running({ home }))?.port, port);
  // the pid is alive but nothing answers on the port
  await new Promise(ok => srv.close(ok));
  assert.equal(await running({ home }), null);
  // the pid is gone
  claim({ home, port, version: '1', pid: deadPid() });
  assert.equal(await running({ home }), null);
  claim({ home, port: 1, version: '2' }); // a new engine overwrites the stale claim
  assert.equal(readClaim(home).version, '2');
});

test('release removes the claim only while it names this process', () => {
  const home = tmp();
  claim({ home, port: 1, version: '1', pid: process.pid + 1 });
  assert.equal(release({ home }), false);
  assert.ok(existsSync(claimFile(home)));
  claim({ home, port: 1, version: '1' });
  assert.equal(release({ home }), true);
  assert.ok(!existsSync(claimFile(home)));
});

test('a planned restart is not refused by the engine it replaces', async () => {
  const home = tmp();
  const srv = createServer((q, r) => r.end(JSON.stringify({ version: '1' })));
  const port = await listen(srv);
  claim({ home, port, version: '1' }); // the old engine, still answering
  assert.equal(await running({ home }) !== null, true);
  assert.equal(await running({ home, except: [process.pid] }), null);
  await new Promise(ok => srv.close(ok));
});

// Real processes: serve claims on start, a second serve says so and exits 0, SIGTERM frees the claim.
function serve(cwd, env, ...args) {
  const p = spawn(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), 'serve', ...args], { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.out = '';
  p.stdout.on('data', d => { p.out += d; });
  p.stderr.on('data', d => { p.out += d; });
  p.exited = new Promise(ok => p.on('exit', (code) => ok(code)));
  return p;
}
const until = async (f, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await f(); if (v) return v; await new Promise(r => setTimeout(r, 50)); } throw new Error('timed out'); };

test('serve claims the real port, a second serve exits 0 without starting, and the first one frees the claim on SIGTERM', async () => {
  const home = tmp(), work = tmp();
  const init = spawnSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), 'init', '.'], { cwd: work, env: { ...process.env, OF_HOME: home } });
  assert.equal(init.status, 0);
  const env = { OF_HOME: home, OF_PORT: '0' };
  const first = serve(work, env);
  try {
    const c = await until(() => readClaim(home));
    assert.equal(c.pid, first.pid);
    assert.ok(c.port > 0, 'the claim holds the bound port, not the requested 0');
    assert.equal(c.url, `http://127.0.0.1:${c.port}`);
    const second = serve(work, env, '--port', '7999');
    assert.equal(await second.exited, 0);
    assert.match(second.out, new RegExp(`Outcome Factory already runs on port ${c.port} \\(pid ${first.pid}\\)`));
    assert.equal(readClaim(home).pid, first.pid);
    const st = spawnSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), 'status'], { cwd: work, env: { ...process.env, ...env }, encoding: 'utf8' });
    assert.match(st.stdout, new RegExp(`engine http://127.0.0.1:${c.port} pid ${first.pid}`));
    first.kill('SIGTERM');
    await first.exited;
    assert.ok(!existsSync(claimFile(home)));
  } finally { first.kill('SIGKILL'); rmSync(home, { recursive: true, force: true }); }
});

test('of tick refuses to run a second controller while an engine runs, and ticks once the engine is gone', async () => {
  const home = tmp(), work = tmp();
  const cli = (...a) => spawnSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), ...a], { cwd: work, env: { ...process.env, OF_HOME: home, OF_PORT: '0' }, encoding: 'utf8' });
  assert.equal(cli('init', '.').status, 0);
  const first = serve(work, { OF_HOME: home, OF_PORT: '0' });
  try {
    const c = await until(() => readClaim(home));
    const t = cli('tick');
    assert.equal(t.status, 1);
    assert.match(t.stderr, new RegExp(`already runs on port ${c.port} \\(pid ${first.pid}\\)`));
    first.kill('SIGTERM');
    await first.exited;
    assert.equal(cli('tick').status, 0);
  } finally { first.kill('SIGKILL'); rmSync(home, { recursive: true, force: true }); }
});

test('a lock file with no pid yet belongs to a starter that is writing it; one left empty for long is stale', () => {
  const home = tmp();
  writeFileSync(lockFile(home), '');
  assert.equal(lock({ home, pid: process.pid + 1 }), false, 'a second starter does not take a lock that is being written');
  const old = new Date(Date.now() - 10_000);
  utimesSync(lockFile(home), old, old);
  assert.equal(lock({ home, pid: process.pid + 1 }), true, 'an empty lock left by a dead starter is taken over');
});

test('the engine lock is exclusive while its pid lives, and stale when the pid is dead or replaced', () => {
  const home = tmp();
  assert.equal(lock({ home, pid: process.pid }), true);
  assert.equal(lock({ home, pid: process.pid + 1 }), false, 'a live holder refuses a second start');
  assert.equal(lock({ home, pid: process.pid + 1, except: [process.pid] }), true, 'a planned restart takes over from the engine it replaces');
  assert.equal(release({ home, pid: process.pid }), false, 'the old engine never removes the new lock');
  assert.ok(existsSync(lockFile(home)));
  assert.equal(release({ home, pid: process.pid + 1 }), true);
  writeFileSync(lockFile(home), `${deadPid()}\n`);
  assert.equal(lock({ home }), true, 'a dead holder is stale');
  assert.equal(release({ home }), true);
  assert.ok(!existsSync(lockFile(home)));
});

test('serve stands down when the lock is held by a live process, even with no claim and no API', async () => {
  const home = tmp(), work = tmp();
  assert.equal(spawnSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), 'init', '.'], { cwd: work, env: { ...process.env, OF_HOME: home } }).status, 0);
  writeFileSync(lockFile(home), `${process.pid}\n`); // a booting engine: it holds the lock, nothing answers yet
  const p = serve(work, { OF_HOME: home, OF_PORT: '0' });
  try {
    assert.equal(await p.exited, 0);
    assert.match(p.out, /already starts or runs/);
    assert.equal(readClaim(home), null);
  } finally { p.kill('SIGKILL'); rmSync(home, { recursive: true, force: true }); }
});

test('serve exits non-zero and frees its lock when the port cannot be bound', async () => {
  const home = tmp(), work = tmp();
  assert.equal(spawnSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), 'init', '.'], { cwd: work, env: { ...process.env, OF_HOME: home } }).status, 0);
  const squatter = createServer((q, r) => r.end('x'));
  const port = await listen(squatter);
  const p = serve(work, { OF_HOME: home, OF_PORT: String(port) });
  try {
    const code = await Promise.race([p.exited, new Promise(r => setTimeout(() => r('still running'), 15000))]);
    assert.equal(code, 1, p.out);
    assert.equal(readClaim(home), null);
    assert.ok(!existsSync(lockFile(home)));
  } finally { p.kill('SIGKILL'); await new Promise(ok => squatter.close(ok)); rmSync(home, { recursive: true, force: true }); }
});

test('a pid reused by another process does not hold the lock or the claim', async () => {
  const home = tmp();
  // the lock names a live pid (this process) with a start time it never had: the number was reused
  writeFileSync(lockFile(home), `${process.pid}\nMon Jan  1 00:00:00 1990\n`);
  assert.equal(lock({ home, pid: deadPid() }), true, 'a lock whose pid now has another start time is stale');
  rmSync(lockFile(home), { force: true });
  // the same pid and the same start time is a live holder
  writeFileSync(lockFile(home), `${process.pid}\n${startOf(process.pid)}\n`);
  assert.equal(lock({ home, pid: deadPid() }), false);
  // the claim: a live pid with a wrong start time is not the engine, even when the port answers
  const srv = createServer((q, r) => r.end(JSON.stringify({ version: '1' })));
  const port = await listen(srv);
  try {
    claim({ home, port, version: '1' });
    writeFileSync(claimFile(home), JSON.stringify({ ...readClaim(home), procStart: 'Mon Jan  1 00:00:00 1990' }));
    assert.equal(await running({ home }), null);
  } finally { await new Promise(ok => srv.close(ok)); }
});

test('a service on the old port that is not the engine does not count as the engine', async () => {
  const home = tmp();
  const srv = createServer((q, r) => r.end('<html>hello</html>'));
  const port = await listen(srv);
  try {
    claim({ home, port, version: '1' });
    assert.equal(await running({ home }), null);
  } finally { await new Promise(ok => srv.close(ok)); }
});

test('of tick stands down while engine.lock is held by a live process, and frees the lock when it ends', () => {
  const home = tmp(), work = tmp();
  const cli = (...a) => spawnSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), ...a], { cwd: work, env: { ...process.env, OF_HOME: home, OF_PORT: '0' }, encoding: 'utf8' });
  try {
    assert.equal(cli('init', '.').status, 0);
    assert.equal(lock({ home }), true); // a serve that is still booting: the lock, no claim file yet
    const t = cli('tick');
    assert.equal(t.status, 1);
    assert.match(t.stderr, /engine\.lock/);
    release({ home });
    assert.equal(cli('tick').status, 0);
    assert.ok(!existsSync(lockFile(home)), 'a finished tick leaves no lock behind');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('of status does not build a controller: it leaves a stale cached stage alone', async () => {
  const home = tmp(), work = tmp();
  const cli = (...a) => spawnSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), ...a], { cwd: work, env: { ...process.env, OF_HOME: home, OF_PORT: '0' }, encoding: 'utf8' });
  try {
    assert.equal(cli('init', '.').status, 0);
    const { DatabaseSync } = await import('node:sqlite');
    const file = join(work, 'state/work.db');
    const made = (await import('../src/db.mjs')).open(file); made.upsertTicket({ id: 'G-1', source: 'local', job: 'review', intent: 'open' }); made.close(); // a goal appends an event that the engine applies, so the ticket is made here
    const stage = () => { const d = new DatabaseSync(file); try { return d.prepare('SELECT stage FROM tickets').get().stage; } finally { d.close(); } };
    const d = new DatabaseSync(file); d.prepare(`UPDATE tickets SET stage='running'`).run(); d.close();
    assert.equal(cli('status').status, 0);
    assert.equal(stage(), 'running', 'status is read only');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('a stale lock is taken over by one starter at a time: a live takeover guard keeps the others out', () => {
  const home = tmp();
  const stale = `${deadPid()}\n`;
  writeFileSync(lockFile(home), stale);
  // another starter judged the lock stale first and holds the guard (a live process, this one)
  writeFileSync(`${lockFile(home)}.takeover`, `${process.pid}\n${startOf(process.pid)}\n`);
  assert.equal(lock({ home, pid: process.pid + 1 }), false, 'the second starter does not remove the lock');
  assert.equal(readFileSync(lockFile(home), 'utf8'), stale, 'the stale lock is still there');
  // a guard whose starter died is not a hold
  writeFileSync(`${lockFile(home)}.takeover`, `${deadPid()}\n`);
  assert.equal(lock({ home, pid: process.pid }), true);
  assert.ok(!existsSync(`${lockFile(home)}.takeover`), 'a takeover leaves no guard behind');
  assert.equal(Number(readFileSync(lockFile(home), 'utf8').split('\n')[0]), process.pid);
});

test('a supervised serve beside a live engine waits instead of ending (an end is a crash to the Mac app), then takes over', async () => {
  const home = tmp(), work = tmp();
  assert.equal(spawnSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), 'init', '.'], { cwd: work, env: { ...process.env, OF_HOME: home } }).status, 0);
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], { stdio: 'ignore' }); // the engine that runs: it holds the lock
  writeFileSync(lockFile(home), `${other.pid}\n${startOf(other.pid) ?? ''}\n`);
  const p = serve(work, { OF_HOME: home, OF_PORT: '0', OF_SUPERVISED: '1' });
  let code = null; p.exited.then(c => { code = c; });
  try {
    await until(() => /already starts or runs on this Mac.*; waiting for it to end/.test(p.out));
    await new Promise(r => setTimeout(r, 1500));
    assert.equal(code, null, `it ended (exit ${code}) while the other engine ran: ${p.out}`);
    assert.equal((await until(() => readClaim(home), 15000)).pid, p.pid, p.out);
  } finally { p.kill('SIGKILL'); other.kill(); rmSync(home, { recursive: true, force: true }); }
});

test('serve waits for an engine that is still stopping, then starts (a quit and reopen of the app)', async () => {
  const home = tmp(), work = tmp();
  assert.equal(spawnSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), 'init', '.'], { cwd: work, env: { ...process.env, OF_HOME: home } }).status, 0);
  // the engine that stops: alive, its API closed, its lock held and marked, gone 3 s later
  const old = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: 'ignore' });
  writeFileSync(lockFile(home), `${old.pid}\n${startOf(old.pid) ?? ''}\nstopping\n`);
  const p = serve(work, { OF_HOME: home, OF_PORT: '0' });
  try {
    assert.equal((await until(() => readClaim(home), 15000)).pid, p.pid, p.out);
  } finally { p.kill('SIGKILL'); old.kill(); rmSync(home, { recursive: true, force: true }); }
});
