// Every child that runs in a process group of its own (an agent CLI, a repo.check, a shell step, git, gh) is tracked
// here. A kill of the job's group does not reach them, so: (1) the job's killAgents and onLost read the shared set,
// and (2) one small watcher process outside both ends every tracked group once the job's pid is gone (a SIGKILL
// cannot be caught). The watcher starts on the first tracked child and learns of each group over its stdin.
// A group stays on the watcher's list after its first process exits, until it is empty: a server a step started in the
// background lives on in that group. A process that leaves its group (a test browser starts a session of its own)
// still carries the job's tag in its environment, so the watcher also ends every process with that tag. Only the process that
// made the tag sweeps it: a command that inherited it (an engine test an agent runs) ending must never end the job's agent.
// With OF_WATCHER set (the engine sets it while the shared watcher is on, src/job-watcher.mjs), the job tells that one watcher
// instead of starting its own. A job that cannot reach it, or loses it, starts its own watcher as before, with every group it holds.
import { spawn, execFileSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { readdirSync, readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

export const groups = (globalThis[Symbol.for('outcome-factory.agent-groups')] ??= new Set());

// Marks this process as a job: each command it starts, and everything those start, inherits the tag.
let made = null; // the tag this process made, the only one its watcher sweeps
export function tagJob() {
  return (made = process.env.OF_JOB_TAG = `${process.pid}-${randomBytes(6).toString('hex')}`);
}

// The pids of this user's processes whose environment holds the tag, except this process.
export function tagged(tag) {
  const mark = `OF_JOB_TAG=${tag}`;
  const found = [];
  if (process.platform === 'linux') {
    for (const d of readdirSync('/proc')) {
      if (!/^\d+$/.test(d) || Number(d) === process.pid) continue;
      try { if (readFileSync(`/proc/${d}/environ`, 'utf8').split('\0').includes(mark)) found.push(Number(d)); } catch {}
    }
    return found;
  }
  // ps without the tag in its own environment, so it does not list itself.
  const out = execFileSync('ps', ['-wwE', '-A', '-o', 'pid=,command='], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '/bin:/usr/bin' }, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024 });
  for (const line of out.split('\n')) {
    const pid = Number(line.trim().split(/\s/, 1)[0]);
    if (pid && pid !== process.pid && ` ${line} `.includes(` ${mark} `)) found.push(pid);
  }
  return found;
}

export function sweepTag(tag) {
  if (!tag) return;
  try { for (const pid of tagged(tag)) { try { process.kill(pid, 'SIGKILL'); } catch {} } } catch {}
}

// The job's own watcher is a shell, never a second node process: a node process holds about 50 MB before it does anything, a shell
// about 1 MB. Each tracked group is one file (its number) in the watcher's folder; the watcher drops a group that is empty and, once
// the job's pid is gone, ends every group left, then hands the tag sweep to one short node process that takes the watcher's place.
// The text is one line, so `ps` lists it whole; its `$0` (WATCHER_MARK) names it for `outcome-factory memory`.
export const WATCHER_MARK = 'of-group-watcher';
const WATCHER = [
  'job=$1; mod=$2; d=$3; tag=$4; node=$5',
  'while kill -0 "$job" 2>/dev/null; do for p in "$d"/*; do [ -e "$p" ] || continue; kill -0 "-${p##*/}" 2>/dev/null || rm -f "$p"; done; sleep 0.3; done',
  'for p in "$d"/*; do [ -e "$p" ] && kill -9 "-${p##*/}" 2>/dev/null; done; rm -rf "$d"',
  '[ -n "$tag" ] && exec "$node" -e "import(process.argv[1]).then(m => m.sweepTag(process.argv[2]), () => {})" "$mod" "$tag"; exit 0'].join('; ');

// The shared watcher's link: null before the first message, false once it could not be reached or was lost.
let link = null;
const fallbacks = new Set(); // the remote steps' own guards, started if the link is lost
function shared() {
  if (link === false || !process.env.OF_WATCHER) return false;
  if (link) return link;
  const down = () => {
    if (link === false) return;
    link = false;
    tell(null);
    for (const f of fallbacks) { try { f(); } catch {} }
    fallbacks.clear();
  };
  try {
    link = createConnection(process.env.OF_WATCHER);
    link.on('error', down); link.on('close', down);
    link.unref();
    link.write(`${JSON.stringify({ op: 'job', job: process.pid, tag: made })}\n`);
  } catch { link = false; return false; }
  return link;
}
const send = msg => { const l = shared(); if (!l) return false; try { l.write(`${JSON.stringify({ job: process.pid, ...msg })}\n`); return true; } catch { return false; } };

let watcher, watchDir;
const tell = line => {
  if (line !== null && send({ op: line[0] === '+' ? 'group' : 'ungroup', pid: Number(line.slice(1)) })) return;
  if (line === null && !groups.size) return; // the link was lost with nothing to hand over
  if (!watcher || watcher.exitCode !== null) {
    watchDir = mkdtempSync(join(tmpdir(), 'of-groups-'));
    watcher = spawn('/bin/sh', ['-c', WATCHER, WATCHER_MARK, String(process.pid), import.meta.url, watchDir, made ?? '', process.execPath], { detached: true, stdio: 'ignore' });
    watcher.on('error', () => {});
    watcher.unref();
    for (const g of groups) { try { writeFileSync(join(watchDir, String(g)), ''); } catch {} }
  }
  if (line !== null && line[0] === '+') { try { writeFileSync(join(watchDir, String(Number(line.slice(1)))), ''); } catch {} }
};

// A remote step's command: the shared watcher cancels the job on the other machine first, then ends the command, once this job is
// gone. Returns a stop for the step's own end, or null when no shared watcher takes it (the caller starts its own guard).
// fallback: the step's own guard, started if the link is lost later.
export function watchRemote(client, idFile, cmd, fallback) {
  if (!send({ op: 'remote', pid: client, idFile, cmd })) return null;
  fallbacks.add(fallback);
  return () => { fallbacks.delete(fallback); send({ op: 'unremote', pid: client }); };
}

export function trackGroup(p) {
  if (!p.pid) return; // the spawn failed
  groups.add(p.pid);
  tell(`+${p.pid}\n`);
  p.on('exit', () => { groups.delete(p.pid); });
}
