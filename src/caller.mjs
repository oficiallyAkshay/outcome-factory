// Who sent a write to the live limits: a build session or not. The engine gives each agent session it starts OF_RUN=<run id>
// (adapters/agent/cli.mjs), and every process the session starts keeps it. A request names it in the x-of-run header, or the
// engine reads it from the environment of the local process at the other end of the request's connection. A build that trials
// an outage on the live engine stops every run that waits (2026-12-22: the other machine took no job for 9 minutes), so the
// cell limits, the lane slots, the machine total and the job runner setting refuse such a caller.
import { readFileSync } from 'node:fs';
import { exec } from '../adapters/exec.mjs';
import { RUN_VAR } from './run-var.mjs';

export { RUN_VAR };
export const RUNNER_CHANGES = 'runner-changes'; // kv: the last changes of the job runner setting and the cell limits, newest first
const KEEP = 20;

export const SESSION_REFUSAL = 'a build session may not change the live cell limits, lane slots, machine total or job runner setting: '
  + 'try an outage on a copy, a second engine with its own database, port and settings (outcome-factory init <folder>, then serve --port <n> there)';

const varIn = text => String(text ?? '').match(new RegExp(`(?:^|[\\s\\0])${RUN_VAR}=([^\\s\\0]+)`))?.[1] ?? null;

// The run id in the environment of the local process that holds the other end of a connection to this server, or null when no
// such process holds one or this machine cannot tell (no lsof, a process of another user).
export async function peerRun(port, { run = exec, pid = process.pid, os = process.platform } = {}) {
  if (!Number.isInteger(port) || port <= 0) return null;
  const out = await run('lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:ESTABLISHED'], { timeout: 5000 }).catch(() => '');
  for (const p of String(out).split(/\s+/).map(Number).filter(n => Number.isInteger(n) && n > 0 && n !== pid)) {
    const env = os === 'linux' ? (() => { try { return readFileSync(`/proc/${p}/environ`, 'utf8'); } catch { return ''; } })()
      : await run('ps', ['-E', '-ww', '-o', 'command=', '-p', String(p)], { timeout: 5000 }).catch(() => '');
    const id = varIn(env);
    if (id) return id;
  }
  return null;
}

// { run, by } for a request from a build session, else null.
export async function callerOf(req, { peer = peerRun } = {}) {
  const sent = req.headers?.['x-of-run'];
  if (sent) return { run: String(sent), by: 'header' };
  const run = await peer(req.socket?.remotePort).catch(() => null);
  return run ? { run, by: 'process' } : null;
}

// One change of the job runner setting or a cell limit, kept for the Settings page and logged. `by` says who: `the API`, `the
// settings file` or `build session <run>`; a refused change keeps `refused: true`.
export function noteRunnerChange(db, change, log = () => {}) {
  const entry = { at: db.now(), ...change };
  db.kv(RUNNER_CHANGES, JSON.stringify([entry, ...runnerChanges(db)].slice(0, KEEP)));
  log(`job runner setting: ${entry.what} ${entry.refused ? 'refused' : 'changed'} by ${entry.by}: ${JSON.stringify(entry.from ?? null)} -> ${JSON.stringify(entry.to ?? null)}`);
  return entry;
}

export function runnerChanges(db) {
  try { const l = JSON.parse(db.kv(RUNNER_CHANGES) ?? '[]'); return Array.isArray(l) ? l : []; } catch { return []; }
}

// A config reload: a job runner setting (adapters.agent.remoteSlots) the API did not write is a change by the settings file.
export function noteRunnerFile(db, before, after, log) {
  const was = JSON.stringify(before ?? null), now = JSON.stringify(after ?? null);
  if (was === now) return null;
  const last = runnerChanges(db).find(c => c.what === 'remoteSlots' && !c.refused);
  if (last && JSON.stringify(last.to ?? null) === now) return null; // the API's own write, read back
  return noteRunnerChange(db, { what: 'remoteSlots', by: 'the settings file', from: before ?? null, to: after ?? null }, log);
}
