// One engine per Mac. A running engine claims <home>/engine.json (home is OF_HOME, else ~/.outcome-factory) so a
// second `serve` stands down and anything that wants the engine reads its address from there instead of guessing a port.
import { readFileSync, writeFileSync, renameSync, rmSync, mkdirSync, openSync, closeSync, writeSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, createHmac } from 'node:crypto';
import { homedir } from 'node:os';
import { startOf } from './proc-start.mjs';

export const engineHome = (env = process.env) => env.OF_HOME || join(homedir(), '.outcome-factory');
export const claimFile = (home = engineHome()) => join(home, 'engine.json');
export const lockFile = (home = engineHome()) => join(home, 'engine.lock');

export function readClaim(home = engineHome()) {
  try {
    const c = JSON.parse(readFileSync(claimFile(home), 'utf8'));
    return Number.isInteger(c?.pid) && Number.isInteger(c?.port) ? c : null;
  } catch { return null; }
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// The pid is the process that was recorded, not a later one that reused the number: alive, and (when a start time was
// recorded) the same start time. A record without a start time is judged by the pid alone: claim() and lock() below still write
// one when `ps` cannot read the start time (startOf gives null).
const same = (pid, started) => alive(pid) && (!started || startOf(pid) === started);

// The engine that holds the claim, or null when there is none, its process is gone, or it does not answer.
// `except` lists pids that may not count (the engine this one replaces during a planned restart).
export async function running({ home = engineHome(), fetchImpl = fetch, except = [], timeout = 1500 } = {}) {
  const c = readClaim(home);
  if (!c || except.includes(c.pid) || !same(c.pid, c.procStart)) return null;
  // Only the engine answers /api/version with a version: another local service on the old port does not count.
  try {
    const r = await fetchImpl(`${c.url ?? `http://127.0.0.1:${c.port}`}/api/version`, { signal: AbortSignal.timeout(timeout) });
    const body = r.ok ? await r.json() : null;
    return typeof body?.version === 'string' ? c : null;
  } catch { return null; }
}

// The process that holds the claim or the lock, whether it answers or not (one that hangs or still boots does not); null when none lives.
export function holder(home = engineHome()) {
  const c = readClaim(home);
  if (c && same(c.pid, c.procStart)) return c.pid;
  try { const [pid, started] = readFileSync(lockFile(home), 'utf8').split('\n'); return Number(pid) > 0 && same(Number(pid), started?.trim()) ? Number(pid) : null; } catch { return null; }
}

// Written after the port is bound, so the port in it is the real one; one rename, so a reader never sees half of it.
// It also holds the API token (the file is readable by its owner only): a local tool reads it from here.
// The file holds only the file token, derived from the owner credential: it opens every route but the owner-only ones (src/api.mjs ownerOnly).
export const newToken = () => randomBytes(24).toString('hex');
export const fileToken = owner => createHmac('sha256', String(owner)).update('file').digest('hex');
// The owner credential for the owner's app and command line: OF_TOKEN in their environment, else <home>/owner.token (0600, written by serve
// when OF_TOKEN is unset). Never in engine.json, which a job's tools read.
export const ownerFile = (home = engineHome()) => join(home, 'owner.token');
export function ownerToken({ home = engineHome(), env = process.env } = {}) {
  if (env.OF_TOKEN) return env.OF_TOKEN;
  try { return readFileSync(ownerFile(home), 'utf8').trim() || null; } catch { return null; }
}
export function keepOwnerToken({ home = engineHome(), token, env = process.env }) {
  if (env.OF_TOKEN) return;
  mkdirSync(home, { recursive: true });
  writeFileSync(ownerFile(home), token + '\n', { mode: 0o600 });
}
export function claim({ home = engineHome(), port, version, pid = process.pid, now = new Date(), token }) {
  const c = { pid, port, url: `http://127.0.0.1:${port}`, version, startedAt: now.toISOString(), ...(startOf(pid) && { procStart: startOf(pid) }), ...(token && { token: fileToken(token) }) };
  mkdirSync(home, { recursive: true });
  const tmp = `${claimFile(home)}.${pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(c) + '\n', { mode: 0o600 });
  renameSync(tmp, claimFile(home));
  return c;
}

// The exclusive lock: one file made with O_EXCL before the engine boots, so two starts in the boot window cannot both pass. It holds the
// pid; it is stale when that pid is dead, runs a process with another start time (a reused pid), or is in `except`.
// A stale lock is removed under a second exclusive file, and only if it still reads as the stale one: two starters that both judged it
// stale cannot each remove the other's fresh lock. The new lock is made with O_EXCL again. Returns true when this process holds it.
export function lock({ home = engineHome(), pid = process.pid, except = [] } = {}) {
  mkdirSync(home, { recursive: true });
  const stamp = `${pid}\n${startOf(pid) ?? ''}\n`;
  const guardFile = `${lockFile(home)}.takeover`;
  const heldBy = text => { const [h, st] = text.split('\n'); return [Number(h.trim()), st?.trim()]; };
  const create = (file, text) => { const fd = openSync(file, 'wx', 0o600); writeSync(fd, text); closeSync(fd); };
  for (let i = 0; i < 5; i++) {
    try { create(lockFile(home), stamp); return true; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let text; try { text = readFileSync(lockFile(home), 'utf8'); } catch { continue; } // gone meanwhile: try again
      const [held, started] = heldBy(text);
      if (held === pid) return true;
      // A file with no pid yet is a starter between its create and its write: it holds the lock. One that stays so is a dead starter's.
      if (!held && Date.now() - statSync(lockFile(home), { throwIfNoEntry: false })?.mtimeMs < 2000) return false;
      if (Number.isInteger(held) && held > 0 && same(held, started) && !except.includes(held)) return false;
      try { create(guardFile, stamp); }
      catch (g) {
        if (g.code !== 'EEXIST') throw g;
        let other; try { other = heldBy(readFileSync(guardFile, 'utf8')); } catch { continue; }
        if (other[0] !== pid && same(other[0], other[1])) return false; // another starter is taking it over now
        rmSync(guardFile, { force: true }); // its starter died
        continue;
      }
      try { if (readFileSync(lockFile(home), 'utf8') === text) rmSync(lockFile(home), { force: true }); } catch {}
      finally { rmSync(guardFile, { force: true }); }
    }
  }
  return false;
}

// A stopping engine closes its API at once and holds the lock until its work is put down (60 s at most, src/restart.mjs). It marks
// the lock, so a start in that window waits for it instead of standing down: quitting and reopening the app showed an error screen.
export function markStopping({ home = engineHome(), pid = process.pid } = {}) {
  try {
    const [held, started] = readFileSync(lockFile(home), 'utf8').split('\n');
    if (Number(held) === pid) writeFileSync(lockFile(home), `${held}\n${started ?? ''}\nstopping\n`);
  } catch {}
}
export function isStopping(home = engineHome()) {
  try { return readFileSync(lockFile(home), 'utf8').split('\n')[2] === 'stopping'; } catch { return false; }
}

export function release({ home = engineHome(), pid = process.pid } = {}) {
  let done = false;
  if (readClaim(home)?.pid === pid) { rmSync(claimFile(home), { force: true }); done = true; }
  try { if (Number(readFileSync(lockFile(home), 'utf8').split('\n')[0].trim()) === pid) { rmSync(lockFile(home), { force: true }); done = true; } } catch {}
  return done;
}
