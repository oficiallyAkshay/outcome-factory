// The one way a timed pass makes an HTTP call or runs `gh`, `git` or another command (a leaf: it reads the error kinds and the
// command runner only). Each call goes out as it always did; the answer is read on the way back. A refused answer (isStopFault)
// writes one row to the board database: the call's name, its target, the sign-in's name (never its value), the answer and the time.
// The first good answer of that call and target after a refusal writes one more. A 404 the caller reads as an answer, a 401 (a lost
// sign-in), a rate limit, a 5xx and a timeout are no refusal and write nothing. `src/refused-call.mjs` writes the 'allowed' rows.
// A row that cannot be written never stops the call: one line goes to the engine log.
import { AsyncLocalStorage } from 'node:async_hooks';

export const KEEP_MS = 7 * 24 * 3600_000;
let sink = null; // the board database of this engine process; none in a command line process, which writes no rows
// The two things this leaf needs from the engine, given by adapters/outbound.mjs (a leaf imports no engine file): the test of a
// refused answer (isStopFault) and the command runner (adapters/exec.mjs).
const kit = { isStopFault: () => false, exec: null };
export const use = k => Object.assign(kit, k);
export const attach = db => { sink = db ?? null; };
// A call made inside the guard (src/refused-call.mjs) is logged under the guard's name and target, so its rows and its alarm
// name the same thing.
const inside = new AsyncLocalStorage();
export const within = (ctx, fn) => inside.run(ctx, fn);
const dbOf = meta => meta?.db ?? sink;
// The tick in flight (src/intake.mjs, pullAndTick): a call made inside it that ends, answered or failed, moves the stalled-tick clock, so a tick
// of many slow calls is no hung tick. The mark ends with the tick, so a call a job makes later, on a chain the tick started, moves nothing.
const ticking = new AsyncLocalStorage();
export async function inTick(db, fn) {
  const mark = { db, live: true };
  try { return await ticking.run(mark, fn); } finally { mark.live = false; }
}
const progress = () => {
  const m = ticking.getStore();
  if (!m?.live) return;
  try { const at = Number(m.db.meta('tick') ?? 0); if (!at || m.db.now() - at > 30_000) m.db.meta('tick', m.db.now()); } catch { /* the clock is a courtesy */ }
};

// The row, written once; a log that cannot be written leaves one line and nothing else.
export function record(meta, row, log = m => console.error(m)) {
  const db = dbOf(meta);
  if (!db?.outboundLog) return false;
  try { const g = inside.getStore(); db.outboundLog({ call: g?.name ?? row.call ?? meta.call, target: g?.target ?? row.target ?? meta.target, signIn: row.signIn ?? meta.signIn ?? 'login', ...row }); return true; }
  catch (e) { try { log(`outbound log not written (${row.call ?? meta.call}): ${e?.message ?? e}`); } catch {} return false; }
}
const lastState = (db, call, target) => {
  try { return db.outboundLogs({ call }).filter(r => r.target === String(target) && ['refused', 'good'].includes(r.event)).at(-1)?.event ?? null; } catch { return null; }
};

// An answer read: `status` is the HTTP status; `limited` marks a rate or write limit; `named` says the caller reads a thing the settings name.
export function answered(meta, { status, limited = false, named = meta?.named ?? false, error = null } = {}) {
  const db = dbOf(meta);
  if (!db?.outboundLog) return;
  const s = Number(status);
  if (!Number.isFinite(s) || s <= 0) return;
  if (s < 400 || s === 304) {
    if (lastState(db, inside.getStore()?.name ?? meta.call, inside.getStore()?.target ?? meta.target) === 'refused') record(meta, { event: 'good', answer: String(s) });
    return;
  }
  if (s === 401 || s === 429) return;
  const e = Object.assign(error instanceof Error ? error : new Error(`HTTP ${s}`), { status: s, limited, named });
  if (kit.isStopFault(e, { named })) {
    record(meta, { event: 'refused', answer: String(s) });
    raiseRefused(db, meta, s);
  }
}

// A refused answer raises one alarm that names the call and the answer, as soon as it is logged, for every call kind. A call made inside
// the guard (src/refused-call.mjs) gets the guard's own alarm, with the same key. A standing alarm is left as it is.
function raiseRefused(db, meta, status) {
  if (inside.getStore() || !db.alarm || !db.alarmed) return;
  const call = meta.call, target = meta.target;
  if (!call || target == null) return;
  const key = `engine:refused:${call}:${target}`;
  try {
    if (db.alarmed(key).count) return;
    db.alarm({ key, text: `${call} of ${target} was refused: answered ${status}. Give the permission or fix the setting. The engine asks again after a settings change, its next start or Try again.`, refused: { call, status } });
  } catch { /* the alarm is a courtesy: the call goes on */ }
}

// fetch, with the call's timeout, and its answer read. `meta`: { call, target, signIn, named, fetch, timeout, db }.
export async function http(meta, url, init = {}) {
  const f = meta.fetch ?? globalThis.fetch;
  let res;
  try { res = await f(url, { ...init, signal: init.signal ?? AbortSignal.timeout(meta.timeout ?? 20_000) }); } finally { progress(); }
  const h = res?.headers?.get?.bind(res.headers);
  answered(meta, { status: res?.status, limited: !!h && (h('x-ratelimit-remaining') === '0' || !!h('retry-after')) });
  return res;
}

// The HTTP status a command's words name ("HTTP 403", "returned error: 403"), or undefined.
export const statusIn = text => Number(/\bHTTP[ /]*(?:\d\.\d )?([1-5]\d\d)\b|returned error: ([1-5]\d\d)\b/i.exec(String(text ?? ''))?.slice(1).find(Boolean)) || undefined;

// A command, through the process-group runner (adapters/exec.mjs), its answer read. Resolves with its output as the runner does.
export async function run(meta, cmd, args, opts) {
  const signIn = meta.signIn ?? (opts?.env && ('GH_TOKEN' in opts.env || 'GITHUB_TOKEN' in opts.env) ? 'lent' : 'login');
  const m = { ...meta, signIn };
  try {
    let out;
    try { out = await (meta.runner ?? kit.exec ?? (() => Promise.reject(new Error('no command runner: import adapters/outbound.mjs'))))(cmd, args, opts); } finally { progress(); }
    answered(m, { status: 200 });
    return out;
  } catch (e) {
    const status = Number(e?.status) || statusIn(`${e?.err ?? ''}\n${e?.out ?? ''}\n${e?.message ?? ''}`);
    if (status) answered(m, { status, limited: !!e?.limited || /rate limit|retry-after/i.test(String(e?.message ?? '')), error: e });
    throw e;
  }
}

// The guard allowed a call again: a row with what allowed it ('engine start', 'settings', 'sign-in', 'forgotten', 'lent sign-in').
export const allowed = (meta, why) => record(meta, { event: 'allowed', why: String(why).slice(0, 80) });
// The planted check's own row: how its second try ended ('stopped' or 'tried again').
export const planted = (meta, answer) => record({ call: 'planted-refusal', target: 'self-check', ...meta }, { event: 'planted', answer });
export const prune = (db, now = Date.now()) => { try { return db.outboundPrune(now - KEEP_MS); } catch (e) { console.error(`outbound log not pruned: ${e?.message ?? e}`); return 0; } };
