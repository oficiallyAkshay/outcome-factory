#!/usr/bin/env node
// One job in its own process: node src/job-process.mjs --db <file> --run <id> --engine <module> [--config <file>] [--ttl <ms>]
// The engine module's default export takes { config, db } and gives { runbooks, code, waits, adapters }.
// SIGTERM lets the running step finish, then records the run for resume. A kill leaves the step 'running';
// the claim then runs out and the controller resumes the run at that step.
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { open } from './db.mjs';
import { executeRun, CLAIM_TTL } from './runner.mjs';

const { values: o } = parseArgs({ options: {
  db: { type: 'string' }, run: { type: 'string' }, engine: { type: 'string' }, config: { type: 'string' }, ttl: { type: 'string' } } });

let stopping = false;
process.on('SIGTERM', () => { stopping = true; });
process.on('SIGINT', () => { stopping = true; });

// A job can outlive the engine that started it (an update restart hands it over). Then nothing reads its output:
// a closed pipe must not end the job.
for (const s of [process.stdout, process.stderr]) s.on('error', () => {});

const db = open(o.db);
// A cancel asked for while no engine holds this job: stop the whole process group (the agent, the shell) at once.
// Every job does this itself, so it can stop its agents first; the controller kills a job that does not stop.
const watch = setInterval(() => {
  try {
    if (db.run(o.run)?.state !== 'cancelling') return;
    // The agents first: each runs in a process group of its own, which a kill of this group does not reach.
    for (const pid of globalThis[Symbol.for('outcome-factory.agent-groups')] ?? []) { try { process.kill(-pid, 'SIGKILL'); } catch {} }
    process.kill(-process.pid, 'SIGKILL');
  } catch {}
}, 1000);
watch.unref();
try {
  const mod = await import(pathToFileURL(resolve(o.engine)).href);
  const engine = await (mod.default ?? mod.engine)({ config: o.config, db });
  const res = await executeRun(db, o.run, engine, { ttl: Number(o.ttl ?? CLAIM_TTL), stopping: () => stopping });
  process.exitCode = res.state === 'failed' ? 1 : 0;
} catch (e) {
  // The job could not even load: resuming would fail the same way, so the run fails now.
  const error = `job ${o.run}: ${e.message ?? e}`;
  console.error(error);
  const run = db.run(o.run);
  if (run && db.raw.prepare(`UPDATE runs SET state='failed', ended=?, claim_until=NULL WHERE id=? AND state IN ('running','cancelling')`).run(db.now(), o.run).changes) {
    db.setStage(run.ticket, 'stopped');
    db.addEntry({ ticket: run.ticket, kind: 'finding', body: { state: 'failed', error } });
  }
  process.exitCode = 2;
} finally {
  db.close();
}
process.exit();
