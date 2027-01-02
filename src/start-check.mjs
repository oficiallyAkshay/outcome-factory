// The start check: an optional command that must pass on a machine before a job starts there (docs/reference/start-check.md).
// A leaf: it imports no engine file, so the engine's own steps and the job receiver of a Mac or a Railway cell share it.
// Each ask appends one record to a file (time, machine, scanner version, passed or refused, and whether a kept result answered it);
// nothing is ever removed. A passing result is kept for TTL_MS on the same machine, so jobs that start together cost one run of the
// command. A failing result is never kept: the next job asks again.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const TTL_MS = 10 * 60_000;
export const LIMIT_MS = 60_000;
const kept = new Map(); // `${machine}\n${command}` -> time of the last pass

// Runs `sh -c command`: { code, text } with the last words it said. A command that cannot start or runs past the limit fails.
export function shell(command, { env = process.env, limitMs = LIMIT_MS } = {}) {
  return new Promise(resolve => {
    let out = '', done = false;
    const end = r => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    const child = spawn('sh', ['-c', command], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} end({ code: null, text: `it did not finish in ${Math.round(limitMs / 1000)} seconds` }); }, limitMs);
    const take = d => { out = (out + d).slice(-2000); };
    child.stdout.on('data', take); child.stderr.on('data', take);
    child.on('error', e => end({ code: null, text: e.message }));
    child.on('close', code => end({ code, text: out.trim().split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 300) }));
  });
}

// Asks the check for one job start. command empty: { ok: true, off: true } and nothing is recorded (the setting is off).
// Returns { ok, reason?, cached }. `file` gets one JSON line for the ask; a file that cannot be written fails the ask, because a start
// with no record is the thing the check exists to prevent.
export async function startCheck({ command, machine, version = null, file, now = Date.now, run = shell, ttlMs = TTL_MS } = {}) {
  if (!String(command ?? '').trim()) return { ok: true, off: true };
  const key = `${machine}\n${command}`, at = now();
  let got;
  if (kept.has(key) && at - kept.get(key) < ttlMs && at >= kept.get(key)) got = { ok: true, cached: true };
  else {
    kept.delete(key);
    const r = await run(command).catch(e => ({ code: null, text: e?.message ?? String(e) }));
    got = r.code === 0 ? { ok: true, cached: false } : { ok: false, cached: false, reason: `the start check failed on ${machine}: ${r.code === null ? '' : `exit ${r.code}`}${r.text ? `${r.code === null ? '' : ', '}${r.text}` : r.code === null ? 'it did not run' : ''}` };
    if (got.ok) kept.set(key, at);
  }
  if (file) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${JSON.stringify({ at, machine, version, passed: got.ok, cached: got.cached, ...(got.reason && { reason: got.reason }) })}\n`);
    } catch (e) { return { ok: false, cached: false, reason: `the start check failed on ${machine}: its record could not be written (${e.message})` }; }
  }
  return got;
}

// One record for a job start on another machine (the other Mac or a Railway cell), whose own start check the machine ran: same file and
// same shape as an ask made here, under that machine's name. A file that cannot be written is left out: the job has already started or
// been refused there.
export function recordRemote({ machine, passed, reason, version = null, file, now = Date.now } = {}) {
  if (!file || !machine) return false;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ at: now(), machine, version, passed: !!passed, cached: false, remote: true, ...(reason && { reason }) })}\n`);
    return true;
  } catch { return false; }
}

// The records of a file, oldest first. Throws when the file cannot be read or a line is not a record.
export function readRecords(file) {
  const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l, i) => {
    let r; try { r = JSON.parse(l); } catch { throw new Error(`line ${i + 1} of ${file} is not a record`); }
    if (typeof r?.passed !== 'boolean' || !Number.isFinite(r.at)) throw new Error(`line ${i + 1} of ${file} is not a record`);
    return r;
  });
  return rows;
}

// How many of the newest job starts in a row had a passing check.
export function passingStreak(rows) {
  let n = 0;
  for (let i = rows.length - 1; i >= 0 && rows[i].passed; i--) n++;
  return n;
}

export const REFUSED = /the start check failed on ([^:]+): /;
export const forgetKept = () => kept.clear();
