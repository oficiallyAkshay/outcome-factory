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

const db = open(o.db);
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
