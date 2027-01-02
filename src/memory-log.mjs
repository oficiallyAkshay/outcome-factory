// The memory log: every 5 minutes the engine writes one line of the memory of each part and the number of running jobs
// (<database folder>/memory-log.jsonl) and keeps 14 days. `memory --window` and `memory --overhead` read it. A line is about
// 300 bytes, so 14 days are about 1.2 MB. A "switch" line (`memory --mark`) records that a memory change went live.
import { appendFileSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const EVERY_MS = 5 * 60_000;
export const KEEP_MS = 14 * 24 * 3600_000;
export const WINDOW_MS = 24 * 3600_000;
export const OVERHEAD_MAX_MS = 7 * 24 * 3600_000;
export const MIN_SPAN_MS = 20 * 3600_000;
export const MIN_JOBS = 8;
const KIB = 1024;
// A tool server runs under its agent and only while the agent does, so it is the agent's, never factory overhead.
const AGENT = p => p === 'agent (claude)' || p === 'agent commands' || p.startsWith('tool server ');

export const logFile = db => join(dirname(db), 'memory-log.jsonl');

// One reading of groupMemory's result, in bytes: the engine's parts by name, the agents (and their commands) summed, the rest.
// `cpu` is the engine's own CPU use since the last reading, in percent of one core (a number, or left out).
export function reading(g, t = Date.now(), cpu) {
  const parts = {};
  let agents = 0;
  const add = (name, kib) => { if (AGENT(name)) agents += kib * KIB; else { const k = name.startsWith('wrapper helpers') ? 'wrapper helpers' : name; parts[k] = (parts[k] ?? 0) + kib * KIB; } };
  for (const p of g.parts) add(p.part, p.rss);
  for (const j of g.jobs) for (const p of j.parts) add(p.part, p.rss);
  return { t, jobs: g.jobs.length, agents, parts, ...(Number.isFinite(cpu) ? { cpu } : {}) };
}

export function readLog(file) {
  if (!existsSync(file)) return [];
  const out = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) { try { const v = JSON.parse(line); if (Number.isFinite(v?.t)) out.push(v); } catch {} }
  return out;
}

// Append one line; drop the lines older than 14 days when the oldest is, by writing the kept lines to a new file.
export function append(file, row, now = Date.now()) {
  appendFileSync(file, `${JSON.stringify(row)}\n`);
  const rows = readLog(file);
  if (rows.length && rows[0].t < now - KEEP_MS) {
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, rows.filter(r => r.t >= now - KEEP_MS).map(r => `${JSON.stringify(r)}\n`).join(''));
    renameSync(tmp, file);
  }
}

export const mark = (file, label = '', now = Date.now()) => append(file, { t: now, mark: String(label).slice(0, 80) }, now);

// Mark only when the label differs from the last mark: a restart of the same code is no switch, so restarts never keep the log under 20 hours.
export function markOnce(file, label = '', now = Date.now()) {
  const last = readLog(file).filter(r => r.mark !== undefined).pop();
  if (last && last.mark === String(label).slice(0, 80)) return false;
  mark(file, label, now);
  return true;
}

const fail = why => Object.assign(new Error(why), { plain: true });
const span = rows => (rows.length ? rows[rows.length - 1].t - rows[0].t : 0);
const hours = ms => (ms / 3600_000).toFixed(1);

// The highest memory of the web view in the last 24 hours, in bytes. Under 20 hours of readings it throws: never a low number.
export function windowMax(rows, now = Date.now()) {
  const r = rows.filter(x => x.parts && x.t >= now - WINDOW_MS && x.t <= now);
  if (span(r) < MIN_SPAN_MS) throw fail(`only ${hours(span(r))} hours of readings in the last 24; at least 20 are needed`);
  return Math.max(...r.map(x => x.parts['app web view'] ?? 0));
}

// The highest memory of everything but the agents and their commands, over the readings with 8 or more jobs, back to the last
// switch and at most 7 days.
export function overheadMax(rows, now = Date.now()) {
  let from = now - OVERHEAD_MAX_MS;
  for (const x of rows) if (x.mark !== undefined && x.t <= now) from = Math.max(from, x.t);
  const r = rows.filter(x => x.parts && x.t >= from && x.t <= now);
  if (span(r) < MIN_SPAN_MS) throw fail(`only ${hours(span(r))} hours of readings since the last switch; at least 20 are needed`);
  const busy = r.filter(x => x.jobs >= MIN_JOBS);
  if (!busy.length) throw fail(`no reading with ${MIN_JOBS} or more jobs in that time`);
  return Math.round(Math.max(...busy.map(atEightJobs)));
}

// What a reading holds with exactly eight jobs: the parts of a job (its wrapper and helpers) count for eight jobs, the rest as read.
// A reading with 26 jobs then no longer proves more than a reading with 8.
export function atEightJobs(x) {
  let sum = 0;
  for (const [k, v] of Object.entries(x.parts)) sum += x.jobs > MIN_JOBS && (k === 'wrapper' || k === 'wrapper helpers') ? v * MIN_JOBS / x.jobs : v;
  return sum;
}
