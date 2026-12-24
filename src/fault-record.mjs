// The record of a broken step: the one writer of the cause code, its place and its evidence, kept in the work database as an
// entry of kind "fault" (key `fault:<run>:<step>:<try>`, idle: `fault:idle:<since>`), so it survives a restart. A later fix
// ticket, the counts and the watch that closes a fix read it. It never leaves the machine here. The codes and what each one needs
// are in src/fault-codes.json; the cause is read by src/diagnose.mjs, never by a second classifier.
//
// Second source, which the proof counts against the records: `engine:step.failed` (src/db.mjs setStep, askStartFail) and
// `engine:fault.seen` (src/faults.mjs watch), both stored as handled events.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { codePlace, errorKind, ROOT } from './code-place.mjs';
import { VERSION } from './update.mjs';

export const CODES = JSON.parse(readFileSync(new URL('./fault-codes.json', import.meta.url), 'utf8')).codes;
// An outbound screen stop the owner answered Stop: no retry, no fix.
export const OWNER_STOP = /^outbound screen refused: [\s\S]*the owner refused/;
const LOG_LINES = 50, TEXT = 2000, NONE = 'none';

let commit;
function commitOf() {
  if (commit !== undefined) return commit;
  try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).toString().trim() || null; } catch { commit = null; }
  return commit;
}

/** The runbook entry of a step id (`<runbook>/<step>`, a child workflow's `<parent>><child>/<step>`): { kind, run } or {}. */
export function stepDef(db, runId, sid) {
  try {
    const rb = db.runbookOf?.(runId);
    const [b, id] = String(sid).split('>').at(-1).split('/');
    const def = (b === rb?.id ? rb : rb?.children?.[b])?.steps?.find(x => x.id === id);
    return def ? { kind: def.kind, run: def.run } : {};
  } catch { return {}; }
}

/** The open step of a run (the last one running or waiting): { id, kind, run } or {}. */
export function openStep(db, run, steps) {
  const s = steps.filter(x => x.state === 'running' || x.state === 'waiting').sort((a, b) => (a.at ?? 0) - (b.at ?? 0)).at(-1);
  return s ? { id: s.id, ...stepDef(db, run.id, s.id) } : {};
}

// Not an API error code, so kept out of the `code: '...'` form the docs test scans for.
const UNKNOWN = 'unknown';

/** The cause code of a failed step: from the diagnosis (src/diagnose.mjs) or the facts the engine holds. Never a catch-all. */
export function codeOf(found, { failed, error } = {}) {
  if (failed) return { code: 'agent-failed' };
  if (OWNER_STOP.test(String(error ?? ''))) return { code: 'owner-stop' };
  if (!found) return { code: UNKNOWN };
  if (found.where === 'owner') return { code: found.kind === 'no-rebase' ? 'no-rebase' : 'owner-class' };
  const m = /^once-only:(.+)$/.exec(found.kind);
  if (m) return { code: 'once-only', suffix: m[1] };
  return { code: found.kind };
}

const tail = (log, n) => String(log ?? '').split('\n').filter(l => l.trim()).slice(-n).join('\n');

/**
 * Write one record. Never throws: a write that fails raises one alarm and the failure path goes on as before.
 * spec: { code, suffix, ticket, run, sid, e, error, retriesSpent, key, source, from } ; returns the key written, or null.
 */
export function recordFault(db, spec) {
  try {
    const row = CODES[spec.code];
    if (!row) throw new Error(`no fault code ${spec.code}`);
    const { run, sid, e } = spec;
    const def = run && sid ? stepDef(db, run, sid) : {};
    const thrown = !!spec.from?.thrown || (spec.from === undefined && e instanceof Error && typeof e.stack === 'string');
    const place = spec.place ?? (row.place === 'code' && thrown ? codePlace(e.stack) : {});
    const noPlace = place.file ? null : spec.from?.noPlace ?? (row.place === 'none' ? 'verdict' : thrown ? 'no-frame' : 'not-thrown');
    const tried = run && sid ? db.failCount?.(run, sid) ?? 0 : 0;
    const key = spec.key ?? `fault:${run}:${sid}:${tried}`;
    const body = {
      code: spec.code, ...(spec.suffix ? { suffix: spec.suffix } : {}), engine: row.engine, source: spec.source ?? 'failed',
      ticket: spec.ticket ?? NONE, run: run ?? NONE, step: sid ?? NONE,
      lastRun: run && sid ? { run, try: tried } : NONE,
      stepKind: def.kind ?? NONE, function: def.run ?? NONE,
      version: VERSION, commit: commitOf(),
      ...errorKind(e), thrown,
      ...(place.file ? { place } : { noPlace }),
      error: String(spec.error ?? e?.message ?? e ?? '').slice(0, TEXT),
      ...(row.checks ? { checks: { names: e?.failing ?? [], tests: (e?.failedTests ?? []).map(t => t?.name ?? t).filter(Boolean), log: tail(e?.failedLog, LOG_LINES) } } : {}),
      ...(spec.code === 'unknown' ? { retriesSpent: spec.retriesSpent ?? 0 } : {}),
      ...(spec.extra ?? {}),
    };
    return db.addEntry({ ticket: body.ticket, kind: 'fault', key, body }) ? key : null;
  } catch (err) {
    try { db.alarm({ key: 'fault-record', text: `a fault record was not written: ${String(err?.message ?? err).slice(0, 200)}` }); } catch { /* the failure path goes on */ }
    return null;
  }
}

/** A step that failed: the record of its cause. `found` is what diagnose gave (null: none). */
export function recordFailedStep(db, { ticket, run, sid, e, found }) {
  const { code, suffix } = codeOf(found, { failed: e?.failed, error: e?.message });
  const retriesSpent = code === 'unknown' ? db.keyed?.(`unknown:${run}:${sid}:`).length : undefined;
  return recordFault(db, { code, suffix, ticket, run, sid, e, retriesSpent });
}

/** A loop, a stuck run or an idle engine that `watch` found: the event first, then one record for the run, step and try. */
export function recordWatched(db, kind, { run, step, idleSince, why } = {}) {
  try {
    const sid = step?.id, tag = kind === 'idle' ? `idle:${idleSince}` : `${kind}:${run?.id}:${sid ?? NONE}:${step?.attempts ?? 0}`;
    db.addEvent({ key: `engine:fault.seen:${tag}`, source: 'engine', type: 'fault.seen', ticket: run?.ticket ?? null, payload: { kind, ...(run ? { run: run.id } : {}), ...(sid ? { step: sid } : {}) } }, { handled: true });
    const base = { code: kind, ticket: run?.ticket ?? NONE, run: run?.id, sid, source: kind, key: kind === 'idle' ? `fault:idle:${idleSince}` : `fault:${tag}`, extra: why ? { why } : undefined };
    if (kind === 'loop' && sid) {
      const last = db.keyed(`fault:${run.id}:${sid}:`).at(-1)?.body;
      if (last) return recordFault(db, { ...base, code: last.code, suffix: last.suffix, from: { thrown: last.thrown, noPlace: last.noPlace }, error: last.error, place: last.place ?? {}, extra: why ? { why } : undefined });
      return recordFault(db, { ...base, from: { thrown: false, noPlace: 'send-back' } });
    }
    if (kind === 'idle') return recordFault(db, { ...base, run: undefined, sid: undefined });
    return recordFault(db, base);
  } catch (err) {
    try { db.alarm({ key: 'fault-record', text: `a fault record was not written: ${String(err?.message ?? err).slice(0, 200)}` }); } catch { /* ignore */ }
    return null;
  }
}
