#!/usr/bin/env node
// One watcher for all jobs: node src/job-watcher.mjs --dir <folder>
// It takes the place of the watcher each job starts (adapters/group-track.mjs). A job registers itself, the process groups it starts
// and its remote steps over a local socket; when the job's process is gone, the watcher ends what that job registered or tagged, and
// nothing else. Every process is named by its number and its start time, so a reused number is never ended. The list is kept in
// watcher.json in the folder: a watcher started again (the engine starts it when it is gone) reads it back and goes on. The watcher
// runs outside the engine's process group, so an engine update leaves it running. A job that cannot reach it starts its own
// watcher, as before. It ships off: the engine starts it only while the trial switch `watcher` is on (src/trial.mjs).
import { createServer } from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, renameSync, rmSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { startOf } from './proc-start.mjs';
import { sweepTag } from '../adapters/group-track.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
export const CANCEL_MS = 120_000; // a remote cancel that hangs does not keep the local command alive for ever

export const listFile = dir => join(dir, 'watcher.json');
export const pidFile = dir => join(dir, 'watcher.pid');
// A socket path has a short limit (104 bytes on macOS), so it lives in the temporary folder, named by the folder it serves.
export const socketOf = dir => join(tmpdir(), `of-watch-${createHash('sha256').update(resolve(dir)).digest('hex').slice(0, 12)}.sock`);

// The start time of every process, by number, in one read: a pass costs one `ps`, however many jobs are listed.
export function starts() {
  const m = new Map();
  try {
    const out = execFileSync('ps', ['-A', '-o', 'pid=,lstart='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
    for (const l of out.split('\n')) { const x = /^\s*(\d+)\s+(.+?)\s*$/.exec(l); if (x) m.set(Number(x[1]), x[2]); }
  } catch {}
  return m;
}

// The watcher's list. jobs: { [pid]: { start, tag, groups: { [pid]: start }, remotes: [{ client, start, idFile, cmd }] } }
export function createWatch({ dir, now = starts, kill = process.kill.bind(process), sweep = sweepTag, run = spawn, cancelMs = CANCEL_MS } = {}) {
  let list = { jobs: {} };
  try { list = { jobs: {}, ...JSON.parse(readFileSync(listFile(dir), 'utf8')) }; } catch {}
  const save = () => { const t = `${listFile(dir)}.${process.pid}.tmp`; try { writeFileSync(t, JSON.stringify(list)); renameSync(t, listFile(dir)); } catch {} };
  const ending = new Set(); // the remote steps whose cancel is on its way
  const groupGone = g => { try { kill(-g, 0); return false; } catch (e) { return e.code === 'ESRCH'; } };

  // A remote step keeps its order: the job on the other machine is cancelled first, then the local command ends.
  function endRemote(r) {
    const key = `${r.client}:${r.start}`;
    if (ending.has(key)) return;
    ending.add(key);
    const stopClient = () => {
      // The command is ended only while its number still names it; a number given to another process is left alone.
      if (now().get(r.client) === r.start) { try { kill(-r.client, 'SIGKILL'); } catch {} }
      try { rmSync(dirname(r.idFile), { recursive: true, force: true }); } catch {}
      ending.delete(key);
    };
    let id = ''; try { id = readFileSync(r.idFile, 'utf8').trim(); } catch {}
    if (!id || !r.cmd?.length) return stopClient();
    let done = false;
    const once = () => { if (!done) { done = true; clearTimeout(t); stopClient(); } };
    const t = setTimeout(once, cancelMs); t.unref?.();
    try { const c = run(r.cmd[0], [...r.cmd.slice(1), 'cancel', id], { stdio: 'ignore', detached: true }); c.on('error', once); c.on('exit', once); c.unref?.(); }
    catch { once(); }
  }

  const watch = {
    get list() { return list; },
    // One message from a job. The start time is read when the message comes, so the entry names the process that sent it.
    take(msg, seen = now()) {
      const job = Number(msg.job);
      if (!job) return;
      if (msg.op === 'job') {
        const start = seen.get(job);
        if (!start) return;
        const e = list.jobs[job];
        list.jobs[job] = e?.start === start ? { ...e, tag: msg.tag ?? e.tag ?? null } : { start, tag: msg.tag ?? null, groups: {}, remotes: [] };
      } else {
        const e = list.jobs[job];
        if (!e) return;
        const pid = Number(msg.pid);
        if (msg.op === 'group') { const s = seen.get(pid); if (s) e.groups[pid] = s; }
        else if (msg.op === 'ungroup') delete e.groups[pid];
        else if (msg.op === 'remote') { const s = seen.get(pid); if (s && msg.idFile) e.remotes.push({ client: pid, start: s, idFile: msg.idFile, cmd: msg.cmd ?? [] }); }
        else if (msg.op === 'unremote') e.remotes = e.remotes.filter(r => r.client !== pid);
        else return;
      }
      save();
    },
    // One pass: each job whose process is gone (its number is free, or names a process with another start time) has what it
    // registered and what carries its tag ended, then leaves the list.
    pass(seen = now()) {
      let changed = false;
      for (const [k, e] of Object.entries(list.jobs)) {
        const pid = Number(k);
        if (seen.get(pid) === e.start) {
          // A remote command that ended by itself, and a group that is empty, leave the list.
          const before = e.remotes.length;
          e.remotes = e.remotes.filter(r => seen.get(r.client) === r.start);
          for (const g of Object.keys(e.groups)) if (groupGone(Number(g))) { delete e.groups[g]; changed = true; }
          if (e.remotes.length !== before) changed = true;
          continue;
        }
        for (const r of e.remotes) if (seen.get(r.client) === r.start) endRemote(r);
        for (const [g, s] of Object.entries(e.groups)) {
          // A leader alive with another start time is a reused number: never ended. A leader gone while its group lives keeps the
          // number: a number is not given out again while a group of that number exists.
          const at = seen.get(Number(g));
          if (at !== undefined && at !== s) continue;
          try { kill(-Number(g), 'SIGKILL'); } catch {}
        }
        if (e.tag) sweep(e.tag);
        delete list.jobs[k];
        changed = true;
      }
      if (changed) save();
    },
  };
  return watch;
}

// The watcher itself: the socket, the pass each second, and its own number and start time in watcher.pid.
export function serve(dir, { every = 1000 } = {}) {
  mkdirSync(dir, { recursive: true });
  const watch = createWatch({ dir });
  const sock = socketOf(dir);
  rmSync(sock, { force: true });
  const server = createServer(c => {
    let buf = '';
    c.on('error', () => {});
    c.on('data', d => {
      buf += d; const lines = buf.split('\n'); buf = lines.pop();
      for (const l of lines) { try { watch.take(JSON.parse(l)); } catch {} }
    });
  });
  server.on('error', () => process.exit(1));
  server.listen(sock, () => writeFileSync(pidFile(dir), JSON.stringify({ pid: process.pid, start: startOf(process.pid), socket: sock })));
  const timer = setInterval(() => watch.pass(), every);
  return { watch, server, sock, stop: () => { clearInterval(timer); server.close(); } };
}

// The watcher of a folder while it runs: its record when the number in watcher.pid still names the process that wrote it, else null.
export function running(dir) {
  try { const w = JSON.parse(readFileSync(pidFile(dir), 'utf8')); return w.pid && w.start && startOf(w.pid) === w.start && existsSync(w.socket) ? w : null; }
  catch { return null; }
}

// The engine calls this on each start and each tick: a watcher that died is started again, and reads its list back. It runs in a
// group of its own, outside the engine's, so an engine update leaves it running. Returns the socket a job reaches it on.
export function ensureWatcher(dir, { node = process.execPath, spawner = spawn } = {}) {
  const w = running(dir);
  if (w) return w.socket;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'OF_JOB_TAG' && k !== 'OF_WATCHER'));
  try { const c = spawner(node, [SCRIPT, '--dir', resolve(dir)], { detached: true, stdio: 'ignore', env }); c.on?.('error', () => {}); c.unref?.(); } catch {}
  return socketOf(dir);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { values } = parseArgs({ options: { dir: { type: 'string' } } });
  if (!values.dir) { console.error('job-watcher: --dir <folder> is needed'); process.exit(2); }
  // One watcher for a folder: a second one started at the same moment leaves.
  if (running(values.dir)) process.exit(0);
  serve(values.dir);
}
