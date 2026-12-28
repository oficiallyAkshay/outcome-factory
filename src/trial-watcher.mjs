// The trial of the "watcher" change: new jobs use the one shared watcher (src/job-watcher.mjs). The trial starts a watcher on a scratch
// folder, runs 20 jobs, each with a process group and a tagged process that left its group, and ends each job. It passes only when
// every job's processes are gone, one watcher ran and it held under 50 MB. Then the guard may switch the change on, and only jobs that
// start after the switch use the watcher; a job that runs now keeps its own to its end. `run({ jobs })` returns
// { checks, orphans, watchers, bytes }.
import { spawn, execFileSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { READERS, versionOf } from './trial.mjs';
import { ensureWatcher, running, listFile } from './job-watcher.mjs';

export const TRIAL_JOBS = 20;
const alive = p => { try { process.kill(p, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const until = async (f, ms) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) return false; await sleep(50); } return true; };
const hit = (p, sig = 'SIGKILL') => { try { process.kill(p, sig); } catch {} };
// What the watcher holds beyond a node that does nothing: on Linux its anonymous memory (the node program file is shared), elsewhere its
// resident size less that of an idle node process.
const rss = p => { try { return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(p)], { encoding: 'utf8' }).trim()) * 1024 || 0; } catch { return 0; } };
async function rssOf(pid) {
  try { const a = /^RssAnon:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8')); if (a) return Number(a[1]) * 1024; } catch {}
  const bare = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });
  await sleep(1000);
  const base = rss(bare.pid); bare.kill();
  return Math.max(1, rss(pid) - base);
}

async function say(socket, lines) {
  const c = createConnection(socket);
  await new Promise((ok, no) => { c.on('error', no); c.on('connect', ok); });
  await new Promise(ok => c.end(lines.map(l => `${JSON.stringify(l)}\n`).join(''), ok));
}

// The real run, on a scratch folder of its own: the live watcher and the live jobs are never touched.
export async function realRun({ jobs = TRIAL_JOBS } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'of-watch-trial-'));
  const env = { ...process.env }; delete env.OF_WATCHER; delete env.OF_JOB_TAG;
  const fleet = [];
  try {
    const sock = ensureWatcher(dir);
    if (!await until(() => running(dir), 20_000)) return { checks: 0, orphans: 0, watchers: 0, bytes: 0 };
    for (let i = 0; i < jobs; i++) {
      const tag = `trial-${process.pid}-${i}-${Date.now()}`;
      const job = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { detached: true, stdio: 'ignore', env });
      const group = spawn('sleep', ['120'], { detached: true, stdio: 'ignore', env });
      const tagged = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { detached: true, stdio: 'ignore', env: { ...env, OF_JOB_TAG: tag } });
      for (const p of [job, group, tagged]) p.unref();
      fleet.push({ job: job.pid, group: group.pid, tagged: tagged.pid, tag });
    }
    // A job is ended only once the watcher's list holds it and its group: on a slow machine 20 jobs take seconds to be listed, and a job
    // ended before that is one the watcher never knew.
    const listed = async f => until(() => { try { const { jobs: on } = JSON.parse(readFileSync(listFile(dir), 'utf8')); return fleet.every(j => on[j.job] && f(on[j.job], j)); } catch { return false; } }, 20_000);
    await say(sock, fleet.flatMap(j => [{ op: 'job', job: j.job, tag: j.tag }])); // the job's line comes before its groups'
    await listed(() => true);
    await say(sock, fleet.map(j => ({ op: 'group', job: j.job, pid: j.group })));
    await listed((e, j) => e.groups[j.group]);
    for (const j of fleet) hit(j.job);
    const left = () => fleet.filter(j => alive(j.job) || alive(j.group) || alive(j.tagged)).length;
    await until(() => left() === 0, 20_000);
    const w = running(dir);
    return { checks: jobs, orphans: left(), watchers: w ? 1 : 0, bytes: w ? await rssOf(w.pid) : 0 };
  } finally {
    for (const j of fleet) { hit(-j.job); hit(-j.group); hit(-j.tagged); hit(j.tagged); }
    const w = running(dir); if (w) hit(w.pid);
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function runWatcherTrial({ guard, jobs = TRIAL_JOBS, run = realRun, switchOn = true }) {
  let m;
  try { m = await run({ jobs }); } catch (e) { m = { checks: 0, orphans: 0, watchers: 0, bytes: 0, error: String(e?.message ?? e) }; }
  const reading = READERS.watcher(m);
  const record = guard.record('watcher', { checks: m.checks, mismatches: m.orphans + (reading.ok || m.orphans ? 0 : 1), jobs: m.checks, orphans: m.orphans, watchers: m.watchers, bytes: m.bytes });
  guard.reading('watcher', reading);
  let on = false;
  if (switchOn && record.result === 'passed') { guard.turnOn('watcher'); on = true; }
  return { record, on };
}

// The engine's start: a change that ships off has no way to switch itself on, so the start runs the trial when the files that run have no
// record yet (none, or one made for other files) and the owner has not turned it off. A record of the same files that failed, or a switch a
// fault put off, stays until `trial run watcher` runs again. Returns 'new' or 'old', the way new jobs start.
export async function watcherTrialAtStart({ guard, root, run }) {
  if (guard.active('watcher')) return 'new';
  const e = guard.entry('watcher');
  if (e.override === 'off' || e.record?.version === versionOf('watcher', root)) return 'old';
  await runWatcherTrial({ guard, ...(run ? { run } : {}) });
  return guard.active('watcher') ? 'new' : 'old';
}

// A job the watcher still lists although its leader is gone, while a process of its group lives: the pass ends these each second, so one
// still there after a short wait is a process of an ended job left alive.
const groupAlive = g => { try { process.kill(-g, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function leftOver(dir) {
  let list; try { list = JSON.parse(readFileSync(listFile(dir), 'utf8')); } catch { return 0; }
  return Object.entries(list.jobs ?? {}).filter(([k, e]) => !alive(Number(k)) && Object.keys(e.groups ?? {}).some(g => groupAlive(Number(g)))).length;
}

// One live reading of the watcher beside `dir`: one watcher runs, it holds little, and no job it lists has ended with a process left.
// Written to the trial file while the change is on. Never throws.
export async function watcherReading(guard, dir, { wait = 2000 } = {}) {
  if (!guard.active('watcher')) return null;
  try {
    const w = running(dir);
    let orphans = leftOver(dir);
    if (orphans) { await sleep(wait); orphans = leftOver(dir); }
    guard.reading('watcher', { ...READERS.watcher({ watchers: w ? 1 : 0, bytes: w ? await rssOf(w.pid) : 0, orphans }), each: true });
  } catch (e) { guard.reading('watcher', { ok: false, detail: `the reading failed: ${String(e?.message ?? e).slice(0, 120)}`, each: true }); }
  return true;
}
