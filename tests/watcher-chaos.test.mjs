// Break the one watcher on purpose (src/job-watcher.mjs): eight jobs run on a scratch folder, each with a process group and a tagged
// process that left its group, and each part is killed in turn. After a killed job, a killed watcher, both, an engine update and an
// engine crash, nothing of a dead job is left and the seven others finish. A dead remote step cancels its remote job once, a process
// given a reused number lives, and the watcher stays under 50 MB. The watcher here is the real one, started as the engine starts it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { ensureWatcher, running, starts, listFile } from '../src/job-watcher.mjs';

const MODULE = new URL('../src/job-watcher.mjs', import.meta.url).href;
const alive = p => { try { process.kill(p, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const until = async (f, ms = 20000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) return false; await sleep(50); } return true; };
const hit = (p, sig = 'SIGKILL') => { try { process.kill(p, sig); } catch {} };
const hitGroup = p => hit(-p);

// A job runs until the file `go` appears, then writes its own done file and ends.
const JOB = `const { existsSync, writeFileSync } = require('fs');
const [go, done] = process.argv.slice(1);
const t = setInterval(() => { if (existsSync(go)) { writeFileSync(done, 'done'); clearInterval(t); } }, 50);`;

async function say(socket, lines) {
  const c = createConnection(socket);
  await new Promise((ok, no) => { c.on('error', no); c.on('connect', ok); });
  await new Promise(ok => c.end(lines.map(l => `${JSON.stringify(l)}\n`).join(''), ok));
}

function setup(t, { jobs = 8 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'of-chaos-'));
  const fleet = [];
  const env = { ...process.env };
  delete env.OF_WATCHER; delete env.OF_JOB_TAG;
  const go = join(dir, 'go');
  for (let i = 0; i < jobs; i++) {
    const done = join(dir, `done-${i}`), tag = `chaos-${process.pid}-${i}-${Date.now()}`;
    const job = spawn(process.execPath, ['-e', JOB, go, done], { detached: true, stdio: 'ignore', env });
    const group = spawn('sleep', ['120'], { detached: true, stdio: 'ignore', env });
    // Node, not `sleep`: macOS hides the environment, and so the tag, of the programs it ships.
    const tagged = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { detached: true, stdio: 'ignore', env: { ...env, OF_JOB_TAG: tag } });
    for (const p of [job, group, tagged]) p.unref();
    fleet.push({ i, job: job.pid, group: group.pid, tagged: tagged.pid, tag, done });
  }
  t.after(() => {
    for (const j of fleet) { hitGroup(j.job); hitGroup(j.group); hitGroup(j.tagged); }
    const w = running(dir); if (w) hit(w.pid);
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, fleet, go };
}

// The engine starts the watcher; the jobs tell it what they started.
async function register(dir, fleet) {
  const sock = ensureWatcher(dir);
  assert.ok(await until(() => running(dir)), 'the watcher runs');
  await until(() => fleet.every(j => starts().has(j.group) && starts().has(j.tagged)));
  const lines = fleet.flatMap(j => [{ op: 'job', job: j.job, tag: j.tag }, { op: 'group', job: j.job, pid: j.group }]);
  await say(sock, lines);
  // Each job's group is a line of its own, after the job's: a watcher killed between the two never knew the group (a slow Mac did this).
  const listed = () => { const { jobs } = JSON.parse(readFileSync(listFile(dir), 'utf8')); return fleet.every(j => jobs[j.job]?.groups[j.group]); };
  assert.ok(await until(() => { try { return listed(); } catch { return false; } }), 'all jobs and their groups are listed');
  return sock;
}

const gone = j => !alive(j.job) && !alive(j.group) && !alive(j.tagged);
const intact = j => alive(j.job) && alive(j.group) && alive(j.tagged);

async function othersFinish(fleet, dead, go) {
  const rest = fleet.filter(j => !dead.includes(j));
  assert.ok(rest.every(intact), 'the other jobs and what they started are untouched');
  writeFileSync(go, '');
  assert.ok(await until(() => rest.every(j => existsSync(j.done))), `the ${rest.length} other jobs finish`);
  assert.ok(dead.every(j => !existsSync(j.done)));
}

test('eight jobs, one job killed: nothing of it is left and the seven others finish', async t => {
  const { dir, fleet, go } = setup(t);
  await register(dir, fleet);
  const dead = fleet[3];
  hit(dead.job);
  assert.ok(await until(() => gone(dead)), 'its job, its group and its tagged process are gone');
  await othersFinish(fleet, [dead], go);
});

test('the watcher killed: a new one reads the list back and a job that dies after that is still cleaned up', async t => {
  const { dir, fleet, go } = setup(t);
  await register(dir, fleet);
  const first = running(dir);
  hit(first.pid);
  assert.ok(await until(() => !alive(first.pid)));
  assert.ok(fleet.every(intact), 'no job is touched by the watcher dying');
  ensureWatcher(dir);
  assert.ok(await until(() => running(dir) && running(dir).pid !== first.pid), 'started again');
  const dead = fleet[0];
  hit(dead.job);
  assert.ok(await until(() => gone(dead)), 'the list read back ends the dead job');
  await othersFinish(fleet, [dead], go);
});

test('the watcher and a job killed together: the new watcher ends the job; the seven others finish', async t => {
  const { dir, fleet, go } = setup(t);
  await register(dir, fleet);
  const first = running(dir), dead = fleet[7];
  hit(first.pid); hit(dead.job);
  assert.ok(await until(() => !alive(first.pid) && !alive(dead.job)));
  ensureWatcher(dir);
  assert.ok(await until(() => gone(dead)), 'the job that died with the watcher is ended by its successor');
  await othersFinish(fleet, [dead], go);
});

test('an engine update and an engine crash leave one watcher running, and no job is touched', async t => {
  const { dir, fleet, go } = setup(t);
  const start = `import { ensureWatcher } from ${JSON.stringify(MODULE)}; ensureWatcher(${JSON.stringify(dir)}); setInterval(() => {}, 1000);`;
  const engine = () => spawn(process.execPath, ['--input-type=module', '-e', start], { detached: true, stdio: 'ignore' });
  const one = engine();
  assert.ok(await until(() => running(dir)));
  const w = running(dir);
  await register(dir, fleet);
  // An update: the engine ends and the next one starts.
  one.kill('SIGTERM');
  assert.ok(await until(() => !alive(one.pid)));
  assert.equal(alive(w.pid), true, 'the watcher outlives an engine that ended');
  const two = engine();
  await sleep(500);
  assert.equal(running(dir).pid, w.pid, 'the next engine finds the same watcher');
  // A crash: the engine's whole group is killed.
  hitGroup(two.pid);
  assert.ok(await until(() => !alive(two.pid)));
  assert.equal(alive(w.pid), true, 'the watcher outlives an engine that crashed');
  assert.ok(fleet.every(intact));
  const dead = fleet[5];
  hit(dead.job);
  assert.ok(await until(() => gone(dead)));
  await othersFinish(fleet, [dead], go);
});

test('a dead remote step cancels its remote job once, also when the watcher and the job die together', async t => {
  const { dir, fleet } = setup(t, { jobs: 2 });
  const sock = await register(dir, fleet);
  const log = join(dir, 'cancels.log'), idDir = join(dir, 'remote');
  mkdirSync(idDir); writeFileSync(join(idDir, 'job'), 'remote-7\n');
  const script = join(dir, 'far.mjs');
  writeFileSync(script, `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');`);
  const client = spawn('sleep', ['120'], { detached: true, stdio: 'ignore' }); client.unref();
  t.after(() => hitGroup(client.pid));
  await until(() => starts().has(client.pid));
  await say(sock, [{ op: 'remote', job: fleet[0].job, pid: client.pid, idFile: join(idDir, 'job'), cmd: [process.execPath, script, '--x'] }]);
  assert.ok(await until(() => JSON.parse(readFileSync(listFile(dir), 'utf8')).jobs[fleet[0].job]?.remotes.length === 1));
  const first = running(dir);
  hit(first.pid); hit(fleet[0].job);
  assert.ok(await until(() => !alive(first.pid) && !alive(fleet[0].job)));
  ensureWatcher(dir);
  assert.ok(await until(() => existsSync(log)), 'the remote job is cancelled');
  assert.ok(await until(() => !alive(client.pid)), 'then the local command ends');
  await sleep(2500); // several passes, and a restart of the watcher, give no second cancel
  hit(running(dir).pid);
  await until(() => !running(dir));
  ensureWatcher(dir);
  await until(() => running(dir));
  await sleep(1500);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['--x cancel remote-7']);
});

test('a process given a reused number lives, also when the watcher is started again', async t => {
  const { dir, fleet } = setup(t, { jobs: 1 });
  const stranger = spawn('sleep', ['120'], { detached: true, stdio: 'ignore', env: process.env }); stranger.unref();
  t.after(() => hitGroup(stranger.pid));
  await until(() => starts().has(stranger.pid));
  // The list names the stranger's number as a job and as a group, with the start time of a process that no longer exists.
  const old = 'Thu Jan  1 00:00:00 1970';
  writeFileSync(listFile(dir), JSON.stringify({ jobs: { [stranger.pid]: { start: old, tag: null, groups: { [stranger.pid]: old }, remotes: [] } } }));
  await register(dir, fleet);
  await sleep(2500);
  assert.equal(alive(stranger.pid), true, 'the process that has the number now lives');
  assert.equal(Object.keys(JSON.parse(readFileSync(listFile(dir), 'utf8')).jobs).includes(String(stranger.pid)), false, 'the stale entry left the list');
});

test('the watcher holds under 50 MB with eight jobs listed', async t => {
  const { dir, fleet } = setup(t);
  await register(dir, fleet);
  await sleep(2500);
  const pid = running(dir).pid;
  // What the watcher holds is its own memory. On Linux the resident size also counts about 41 MB of the node program file, shared
  // with every node process, so the count there is its anonymous memory. Elsewhere the resident size of a bare node process (the
  // same program file, idle) is taken off, so the count is what the watcher holds beyond a node that does nothing.
  const anon = process.platform === 'linux' && /^RssAnon:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'));
  const rss = p => Number(execFileSync('ps', ['-o', 'rss=', '-p', String(p)], { encoding: 'utf8' }).trim());
  let kb;
  if (anon) kb = Number(anon[1]);
  else {
    const bare = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });
    await sleep(1000);
    const base = rss(bare.pid); bare.kill();
    kb = rss(pid) - base;
    t.diagnostic(`bare node ${(base / 1024).toFixed(1)} MB`);
  }
  assert.ok(kb > 0 && kb < 50 * 1024, `the watcher holds ${(kb / 1024).toFixed(1)} MB`);
  const own = readdirSync(dir).filter(f => f.startsWith('watcher'));
  assert.ok(own.includes('watcher.json'));
});
