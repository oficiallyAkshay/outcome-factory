// One watcher for all jobs (src/job-watcher.mjs): it names each process by number and start time, ends only what a job registered
// or tagged, reads its list back when started again, outlives the process that started it, and a job that cannot reach it starts
// its own watcher.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { createWatch, ensureWatcher, running, starts } from '../src/job-watcher.mjs';

const alive = p => { try { process.kill(p, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const until = async (f, ms = 15000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) return false; await sleep(50); } return true; };
const sleeper = (env = {}) => { const p = spawn('sleep', ['60'], { detached: true, stdio: 'ignore', env: { ...process.env, ...env } }); p.unref(); return p; };
const job = () => { const p = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' }); p.unref(); return p; };
const tmp = () => mkdtempSync(join(tmpdir(), 'of-watch-test-'));

test('a job that is gone has its groups ended; a neighbour job and its groups are never touched', async t => {
  const dir = tmp(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = job(), b = job(), ga = sleeper(), gb = sleeper();
  t.after(() => { for (const p of [a, b, ga, gb]) { try { process.kill(-p.pid, 'SIGKILL'); } catch {} } });
  await until(() => starts().has(gb.pid));
  const w = createWatch({ dir });
  w.take({ op: 'job', job: a.pid }); w.take({ op: 'group', job: a.pid, pid: ga.pid });
  w.take({ op: 'job', job: b.pid }); w.take({ op: 'group', job: b.pid, pid: gb.pid });
  process.kill(-a.pid, 'SIGKILL');
  assert.ok(await until(() => !alive(a.pid)));
  w.pass();
  assert.ok(await until(() => !alive(ga.pid)), 'the gone job\'s group is ended');
  assert.equal(alive(gb.pid), true, 'the neighbour\'s group lives');
  assert.equal(alive(b.pid), true, 'the neighbour job lives');
  assert.deepEqual(Object.keys(w.list.jobs), [String(b.pid)]);
});

test('a number that names a process with another start time is never ended', async t => {
  const dir = tmp(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const other = sleeper(); t.after(() => { try { process.kill(-other.pid, 'SIGKILL'); } catch {} });
  await until(() => starts().has(other.pid));
  const killed = [];
  const w = createWatch({ dir, kill: (p, s) => { if (s) killed.push(p); else process.kill(p, s); } });
  // The job and its group were recorded with start times that the live numbers no longer carry: both numbers were given out again.
  w.list.jobs[process.pid] = { start: 'Thu Jan  1 00:00:00 1970', tag: null, groups: { [other.pid]: 'Thu Jan  1 00:00:00 1970' }, remotes: [] };
  w.pass();
  assert.deepEqual(killed, [], 'nothing is ended');
  assert.equal(alive(process.pid), true);
  assert.equal(alive(other.pid), true);
  assert.deepEqual(w.list.jobs, {}, 'the stale job leaves the list');
});

test('it ends what carries a gone job\'s tag, and nothing with another tag', async t => {
  const dir = tmp(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = job(); t.after(() => { try { process.kill(-a.pid, 'SIGKILL'); } catch {} });
  await until(() => starts().has(a.pid));
  const swept = [];
  const w = createWatch({ dir, sweep: tag => swept.push(tag) });
  w.take({ op: 'job', job: a.pid, tag: 'tag-a' });
  w.take({ op: 'job', job: process.pid, tag: 'tag-me' });
  process.kill(-a.pid, 'SIGKILL');
  await until(() => !alive(a.pid));
  w.pass();
  assert.deepEqual(swept, ['tag-a']);
});

test('a remote step: the job on the other machine is cancelled first, then the local command ends', async t => {
  const dir = tmp(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = job(), client = sleeper();
  t.after(() => { for (const p of [a, client]) { try { process.kill(-p.pid, 'SIGKILL'); } catch {} } });
  await until(() => starts().has(client.pid));
  const idDir = join(dir, 'remote'); mkdirSync(idDir); writeFileSync(join(idDir, 'job'), 'job-7\n');
  const order = [];
  const run = (cmd, args) => {
    order.push(`cancel ${args.at(-1)} (command ${alive(client.pid) ? 'alive' : 'gone'})`);
    const p = spawn('true'); return p;
  };
  const w = createWatch({ dir, run, kill: (p, s) => { if (s === 'SIGKILL' && -p === client.pid) order.push('kill command'); process.kill(p, s); } });
  w.take({ op: 'job', job: a.pid });
  w.take({ op: 'remote', job: a.pid, pid: client.pid, idFile: join(idDir, 'job'), cmd: ['far', '--x'] });
  process.kill(-a.pid, 'SIGKILL');
  await until(() => !alive(a.pid));
  w.pass();
  assert.ok(await until(() => !alive(client.pid)));
  assert.deepEqual(order, ['cancel job-7 (command alive)', 'kill command']);
});

test('started again, it reads its list back; it outlives the process that started it', async t => {
  const dir = tmp();
  const a = job(), g = sleeper();
  t.after(() => { for (const p of [a, g]) { try { process.kill(-p.pid, 'SIGKILL'); } catch {} } });
  await until(() => starts().has(g.pid));
  // A first watcher, started by a process that then ends (an engine update), takes the job's list over its socket.
  const starter = spawn(process.execPath, ['--input-type=module', '-e', `import { ensureWatcher } from ${JSON.stringify(new URL('../src/job-watcher.mjs', import.meta.url).href)}; ensureWatcher(${JSON.stringify(dir)});`], { stdio: 'ignore' });
  await new Promise(ok => starter.on('exit', ok));
  assert.ok(await until(() => running(dir)), 'the watcher runs after its starter ended');
  const first = running(dir);
  t.after(() => { try { process.kill(running(dir)?.pid ?? first.pid, 'SIGKILL'); } catch {} rmSync(dir, { recursive: true, force: true }); });
  const { createConnection } = await import('node:net');
  const c = createConnection(first.socket);
  c.write(`${JSON.stringify({ op: 'job', job: a.pid })}\n${JSON.stringify({ op: 'group', job: a.pid, pid: g.pid })}\n`);
  await new Promise(ok => c.end(ok));
  await sleep(300);
  // It dies; the engine's next tick starts it again, and the new one reads the list back.
  process.kill(first.pid, 'SIGKILL');
  await until(() => !alive(first.pid));
  assert.equal(running(dir), null);
  ensureWatcher(dir);
  assert.ok(await until(() => running(dir)), 'started again');
  assert.notEqual(running(dir).pid, first.pid);
  assert.equal(ensureWatcher(dir), running(dir).socket, 'a live watcher is not started twice');
  process.kill(-a.pid, 'SIGKILL');
  assert.ok(await until(() => !alive(g.pid)), 'the list read back ends the gone job\'s group');
});

test('a job that cannot reach the shared watcher starts its own, as before', async t => {
  const dir = tmp(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pidFile = join(dir, 'child');
  const url = new URL('../adapters/group-track.mjs', import.meta.url).href;
  // The job sets a socket nobody listens on, tracks a group, then is killed: its own watcher must end the group.
  const script = `import { tagJob, trackGroup } from ${JSON.stringify(url)};
import { spawn } from 'node:child_process'; import { writeFileSync } from 'node:fs';
tagJob();
const p = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' }); trackGroup(p);
writeFileSync(${JSON.stringify(pidFile)}, String(p.pid));
setTimeout(() => {}, 60000);`;
  const j = spawn(process.execPath, ['--input-type=module', '-e', script], { detached: true, stdio: 'ignore', env: { ...process.env, OF_WATCHER: join(dir, 'nobody.sock') } });
  t.after(() => { try { process.kill(-j.pid, 'SIGKILL'); } catch {} });
  let child = 0;
  assert.ok(await until(() => { try { child = Number(readFileSync(pidFile, "utf8")); } catch {} return child > 0 && alive(child); }));
  await sleep(500);
  process.kill(j.pid, 'SIGKILL');
  assert.ok(await until(() => !alive(child)), 'the job\'s own watcher ended its group');
});



