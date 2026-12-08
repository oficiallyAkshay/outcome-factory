// One engine per Mac. A running engine claims <home>/engine.json (home is OF_HOME, else ~/.outcome-factory) so a
// second `serve` stands down and anything that wants the engine reads its address from there instead of guessing a port.
import { readFileSync, writeFileSync, renameSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

export const engineHome = (env = process.env) => env.OF_HOME || join(homedir(), '.outcome-factory');
export const claimFile = (home = engineHome()) => join(home, 'engine.json');

export function readClaim(home = engineHome()) {
  try {
    const c = JSON.parse(readFileSync(claimFile(home), 'utf8'));
    return Number.isInteger(c?.pid) && Number.isInteger(c?.port) ? c : null;
  } catch { return null; }
}

export const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// The engine that holds the claim, or null when there is none, its process is gone, or it does not answer.
// `except` lists pids that may not count (the engine this one replaces during a planned restart).
export async function running({ home = engineHome(), fetchImpl = fetch, except = [], timeout = 1500 } = {}) {
  const c = readClaim(home);
  if (!c || except.includes(c.pid) || !alive(c.pid)) return null;
  try { await fetchImpl(`${c.url ?? `http://127.0.0.1:${c.port}`}/api/tickets`, { signal: AbortSignal.timeout(timeout) }); return c; } catch { return null; }
}

// Written after the port is bound, so the port in it is the real one; one rename, so a reader never sees half of it.
export function claim({ home = engineHome(), port, version, pid = process.pid, now = new Date() }) {
  const c = { pid, port, url: `http://127.0.0.1:${port}`, version, startedAt: now.toISOString() };
  mkdirSync(home, { recursive: true });
  const tmp = `${claimFile(home)}.${pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(c) + '\n');
  renameSync(tmp, claimFile(home));
  return c;
}

// Removes the claim only while it still names this process, so a newer engine's claim is never taken down.
export function release({ home = engineHome(), pid = process.pid } = {}) {
  if (readClaim(home)?.pid !== pid) return false;
  rmSync(claimFile(home), { force: true });
  return true;
}
