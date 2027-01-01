import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { httpError } from './http-error.mjs';

// The times the window measures (POST /api/window-times). The engine cannot time a wait alone: while its one thread is busy, a request
// waits before the engine knows of it. The window or the menu bar sends batches; one JSON object a line lands in state/window-times.jsonl.
export const KINDS = ['read', 'poll', 'save', 'held', 'draw', 'restart', 'slow'];
export const KEEP = { read: 20_000, other: 5_000, failed: 200 }; // the newest reads, the newest rows of each other kind, and the newest failed reads or polls (a failed or offline read never pushes a real row out)
export const MAX_BATCH = 1000;
const FIELDS = ['at', 'kind', 'ms', 'jobs', 'ok', 'what', 'by', 'why', 'answer', 'front'];
// `why` (a slow row only): what the front's read waited on, so a read over 100 ms names its cause. `front-loop` is a row of its own (what `front-loop`, ms the time the front's one thread gave no turn): while it runs no read of the front is answered or timed.
export const WAITED_ON = ['reader-busy', 'reader-building', 'reader-fell-back', 'reader-off', 'reader-down', 'not-owner', 'reader-never-up', 'reader-no-thread', 'not-routed', 'engine', 'front-loop', 'other'];
// `by` (a read row only, never required): the process that answered it, as the front names it in the x-read-by header of the answer.
// `answer` and `front` (a slow row only): ms the reader thread took to answer, and ms the rest took (the wait for a free reader and the front's own loop), so a slow read shows where its time went.
export const ANSWERED_BY = ['reader', 'kept', 'engine'];
// `what` is a route pattern (a method, one space and the route, such as `GET tickets/{id}`) or a page name: no other space, no ticket id, no long number, no uuid. A row never carries a title or a text.
const WHAT = /^(?:(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) )?[\w/:.{}*-]{1,80}$/, ID = /[A-Za-z]{2,6}-\d+|\d{6,}|[0-9a-f]{8}-[0-9a-f]{4}-/i;
const count = n => Number.isInteger(n) && n >= 0;

export function check(row, jobs) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) throw httpError(400, 'a row must be an object');
  const extra = Object.keys(row).filter(k => !FIELDS.includes(k));
  if (extra.length) throw httpError(400, `a row takes only ${FIELDS.join(', ')}: refused ${extra.join(', ')}`);
  if (!KINDS.includes(row.kind)) throw httpError(400, `kind is one of ${KINDS.join(', ')}`);
  if (!Number.isFinite(row.at) || row.at < 0) throw httpError(400, 'at is a time in milliseconds');
  if (!Number.isFinite(row.ms) || row.ms < 0) throw httpError(400, 'ms is a number of milliseconds');
  if (typeof row.ok !== 'boolean') throw httpError(400, 'ok is true or false');
  if (typeof row.what !== 'string' || !WHAT.test(row.what) || ID.test(row.what)) throw httpError(400, 'what is a route pattern or a page name, never an id, a title or a text');
  if (row.jobs !== undefined && !count(row.jobs)) throw httpError(400, 'jobs is a whole number of 0 or more');
  if (row.by !== undefined && !ANSWERED_BY.includes(row.by)) throw httpError(400, `by is one of ${ANSWERED_BY.join(', ')}`);
  if (row.why !== undefined && !WAITED_ON.includes(row.why)) throw httpError(400, `why is one of ${WAITED_ON.join(', ')}`);
  for (const k of ['answer', 'front']) if (row[k] !== undefined && !(Number.isFinite(row[k]) && row[k] >= 0)) throw httpError(400, `${k} is a number of milliseconds`);
  return { at: row.at, kind: row.kind, ms: row.ms, jobs: row.jobs ?? jobs, ok: row.ok, what: row.what, ...(row.by !== undefined && { by: row.by }), ...(row.why !== undefined && { why: row.why }), ...(row.answer !== undefined && { answer: row.answer }), ...(row.front !== undefined && { front: row.front }) };
}

// A line that does not parse (a file torn by a crash of an older writer) is left out, and so is a row of another writer: one without a numeric `at` (such as the `ts` rows) or with a kind or `ms` the proofs cannot read.
const proper = r => Number.isFinite(r.at) && KINDS.includes(r.kind) && Number.isFinite(r.ms) && typeof r.ok === 'boolean';
export function load(file) {
  if (!existsSync(file)) return [];
  const rows = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) { try { const r = JSON.parse(line); if (r && typeof r === 'object' && proper(r)) rows.push(r); } catch {} }
  return rows;
}

export function trim(rows) {
  const seen = {}; const out = [];
  for (let i = rows.length - 1; i >= 0; i--) { // from the newest
    const r = rows[i], k = !r.ok && (r.kind === 'read' || r.kind === 'poll') ? 'failed' : r.kind, cap = k === 'read' ? KEEP.read : k === 'failed' ? KEEP.failed : KEEP.other;
    if ((seen[k] = (seen[k] ?? 0) + 1) <= cap) out.push(rows[i]);
  }
  return out.reverse();
}

// The whole file is written beside itself and renamed over it: a restart in the middle of a write leaves the old file or the new one, never a torn line.
export function record(file, batch, { jobs = 0, rename = renameSync } = {}) {
  if (!Array.isArray(batch) || !batch.length || batch.length > MAX_BATCH) throw httpError(400, `rows is a list of 1 to ${MAX_BATCH} rows`);
  const rows = [], why = {}; // a bad row is left out and counted by its reason; the good rows of the batch are kept
  for (const r of batch) { try { rows.push(check(r, jobs)); } catch (e) { why[e.message] = (why[e.message] ?? 0) + 1; } }
  const leftOut = batch.length - rows.length;
  if (!rows.length) return { saved: 0, leftOut, why };
  // One save or restart is one row (other kinds may repeat): a row of those kinds the file already holds, or one that repeats in the batch (several listeners saw the same save), is written once.
  const key = r => r.kind === 'restart' ? `${r.at}|restart` : `${r.at}|${r.kind}|${r.what}|${r.ms}|${r.ok}`; // a restart is one moment: rows with its time are one entry, whatever else they say
  const have = new Set(load(file).map(key)), fresh = [];
  for (const r of rows) { if ((r.kind === 'save' || r.kind === 'restart') && have.has(key(r))) continue; have.add(key(r)); fresh.push(r); }
  if (!fresh.length) return { saved: 0, leftOut, why, repeated: rows.length };
  const all = trim([...load(file), ...fresh]);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try { writeFileSync(tmp, all.map(r => JSON.stringify(r)).join('\n') + '\n'); rename(tmp, file); } catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
  return { saved: fresh.length, leftOut, why, ...(fresh.length < rows.length ? { repeated: rows.length - fresh.length } : {}) };
}

// The window reads the engine must never answer (the reader does, src/read-routes.mjs): a row that names one of them answered `by: engine` at 4 or more jobs is a fallback.
export const READER_ROUTES = ['stats', 'runs', 'cells', 'questions', 'meters', 'config', 'next', 'lanes', 'tickets', 'tickets/{id}'];
export const FALLBACK_JOBS = 4;
export const fallbackRoute = r => r && r.by === 'engine' && (r.kind === 'read' || r.kind === 'slow') && typeof r.what === 'string' ? READER_ROUTES.find(x => r.what === `GET ${x}`) ?? null : null;

// The process that answered each read route at 4 or more jobs: { route: { reader, kept, engine, unnamed } }, counted from the kept rows, so the proof reads which process answered.
export function answeredBy(rows, minJobs = FALLBACK_JOBS) {
  const out = {};
  for (const r of rows) {
    if (r.kind !== 'read' || !r.ok || (r.jobs ?? 0) < minJobs || typeof r.what !== 'string' || !r.what.startsWith('GET ')) continue;
    const t = out[r.what.slice(4)] ??= { reader: 0, kept: 0, engine: 0, unnamed: 0 };
    t[ANSWERED_BY.includes(r.by) ? r.by : 'unnamed']++;
  }
  return out;
}
