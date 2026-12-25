#!/usr/bin/env node
// One job in its own process: node src/job-process.mjs --db <file> --run <id> --engine <module> [--config <file>] [--ttl <ms>]
// SIGTERM lets the running step finish, then records the run for resume. A kill leaves the step 'running'; the claim then runs out
// and the controller resumes the run at that step.
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { watch as watchFile } from 'node:fs';
import { open } from './db.mjs';
import { executeRun } from './runner.mjs';
import { startOf } from './proc-start.mjs';
import { tagJob } from '../adapters/group-track.mjs';

const { values: o } = parseArgs({ options: {
  db: { type: 'string' }, run: { type: 'string' }, engine: { type: 'string' }, config: { type: 'string' }, ttl: { type: 'string' }, 'kill-grace': { type: 'string' } } });

// Every process this job starts carries its tag: when the job ends, by success, failure or kill, its watcher ends them all.
tagJob();
let stopping = false;
// A SIGTERM from the engine is either a shutdown (the step finishes) or a cancel: the job looks at its run at once, since the engine's
// own write of the cancel does not touch the wake file (live 2026-12-15: a withdraw took 16 s, waiting on the late kill).
process.on('SIGTERM', () => { stopping = true; check(); });
process.on('SIGINT', () => { stopping = true; });

// A job can outlive the engine that started it (an update restart hands it over). Then nothing reads its output:
// a closed pipe must not end the job.
for (const s of [process.stdout, process.stderr]) s.on('error', () => {});

const db = open(o.db, { job: true });
// A cancel asked for while no engine holds this job (a job handed over by an update restart). On the first sight of it
// the job stops the way a SIGTERM does (the runner ends the run as cancelled and records its steps), and its agents go
// at once; the whole group is killed only after a grace. The controller that owns the job signals it directly.
const GRACE = Number(o['kill-grace'] ?? process.env.OF_CANCEL_GRACE_MS ?? 5000);
const killAgents = () => {
  // Each agent runs in a process group of its own, which a kill of this group does not reach.
  for (const pid of globalThis[Symbol.for('outcome-factory.agent-groups')] ?? []) { try { process.kill(-pid, 'SIGKILL'); } catch {} }
};
// The cancel check runs when the wake file beside the database changes (every committed write of another process
// touches it), so a cancel is seen at once. A slow poll stays as a safety net for a lost notification. The job does
// not listen through db.on: a listening handle stops touching the wake file, and the engine must see this job's writes.
let watch, fileWatch, cancelSeen = false;
function check() {
  if (cancelSeen) return;
  try {
    if (db.run(o.run)?.state === 'cancelling') {
      cancelSeen = true;
      stopping = true;
      killAgents();
      clearTimeout(watch); fileWatch?.close();
      const hard = setTimeout(() => { killAgents(); try { process.kill(-process.pid, 'SIGKILL'); } catch {} }, GRACE);
      hard.unref();
    }
  } catch {}
}
const poll = () => { check(); if (!cancelSeen) { watch = setTimeout(poll, 30_000); watch.unref(); } };
try { fileWatch = watchFile(`${o.db}.wake`, check); fileWatch.unref(); } catch {}
watch = setTimeout(poll, 1000);
watch.unref();
let engine;
try {
  const mod = await import(pathToFileURL(resolve(o.engine)).href);
  engine = await (mod.default ?? mod.engine)({ config: o.config, db });
} catch (e) {
  // The job could not load (a runbook half written by an edit or a pull, a transient read fault): a fault of the
  // environment, not of the run. The run stays as it is and the job exits 3; the controller waits and tries again.
  console.error(`job ${o.run}: ${e.message ?? e}`);
  process.exitCode = 3;
}
if (engine) {
  try {
    db.setJob(o.run, process.pid, startOf(process.pid)); // a later takeover stops this group if this job outlives its claim
    const res = await executeRun(db, o.run, engine, { ...(o.ttl != null ? { ttl: Number(o.ttl) } : {}), stopping: () => stopping,
      // The run was taken over: this job must not go on. Its agents and then its group end at once, so the step in
      // flight stops editing the worktree; the job that took the run starts the step again.
      onLost: () => { killAgents(); try { process.kill(-process.pid, 'SIGKILL'); } catch { process.exit(0); } } });
    process.exitCode = res.state === 'failed' ? 1 : 0;
  } catch (e) {
    // A fault in the run itself (a locked or full database or disk) is no reason to fail it: the job exits non-zero,
    // the claim lapses and the controller starts the run again, with its backoff and its limit of start failures.
    console.error(`job ${o.run}: ${e.message ?? e}`);
    process.exitCode = 2;
  }
}
engine?.kernel?.close(); // its counts of GitHub calls, when it made them itself
db.close();
process.exit();
