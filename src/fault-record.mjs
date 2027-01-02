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
// The kinds of error the engine raises itself and names on the thrown error (`faultCause`): each has its own code in src/fault-codes.json.
// A rule reads that flag, never the words of the error.
export const RAISED = {
  'agent-killed': 'The agent process was killed by a signal and the runner exited with no code',
  'behind-base': 'The pull request fell behind its base again and again, however often it was brought up to date',
  'branch-parted': 'The branch on the remote and the worktree parted and their work conflicted',
  'base-moved': 'The base branch moved during an agent step with a commit that no merged pull request made',
  'head-moved': 'The pull request head is not the commit the engine pushed',
  'diff-unreadable': 'The diff of a push could not be read for the outbound screen',
  'audit-no-findings': 'An audit ended with no findings list the engine can read',
  'no-filing-door': 'The build gave a filing plan and this engine has no ticket door',
  'remote-main-unread': 'The remote main could not be read, so nothing was pushed',
  'worktree-branch': 'The run worktree is on a branch other than its own',
  'note-refused': 'The release note still broke the writing rules after every send-back',
  'not-a-work-tree': 'Git refused a command because the run folder is not a work tree',
  'branch-unread': 'The branch of a run is in neither the local branches nor the remote ones, so its changes cannot be read',
  'unknown-repo': 'A ticket names a repository that adapters.repos does not list, so no agent can start in it',
  'pr-closed': 'The pull request of the run was closed without merging, and opening it again did not hold',
  'pr-empty': 'The pull request changes no files, so there is nothing to merge',
  'unknown-revision': 'Git refused a revision or branch name that this checkout does not hold',
  'engine-file-missing': 'A file the engine reads from its own install is missing, so the step cannot run until the install holds it',
  'push-key-refused': 'The push guard refused the branch because its new commits hold a key, and a key is never pushed',
  'push-screen-unset': 'The push hook found no settings file, so the private patterns were not checked and the push failed',
  'saved-commit-missing': 'The saved commit of a run is on neither the local branch nor the remote one, so the run does not start',
  'filing-owed': 'A build ended done with tickets owed and none filed, again after its send-back',
  'gate-no-findings': 'A build said its gate failed and named no finding to ask or file',
  'stuck': 'The ticket looked again and again at the same open part of its own and made no progress',
  'landing-unfinished': 'The work was sent back to its agent to finish the landing again and again, and its pull request is still not merged (open with no failed check, closed, or missing)',
  'landing-conflict': 'The pull request of the work conflicts with main again and again, because other pull requests merge while the agent resolves it, so it is still not merged',
  'landing-checks-running': 'The checks of the pull request of the work were still running each time the work was sent back to land it, so it is still not merged',
  'job-raw-database': 'A step reached for the raw database through the handle of its job, which holds only the fenced methods, so its write or read could not be made',
  'intake-shape': 'A step stored a value under an intake name whose declared family needs another shape (for example text under a name that holds JSON), so the write was refused',
  'old-history': 'The branch of the run starts at a commit the remote main does not hold (old history), so nothing was pushed and the run starts again from the remote main',
  'replaced-repo': 'The branch of the run shares no history with main because the repository was replaced by a new one of the same name, and no pull request of the run is recorded as merged, so the landing cannot be read',
  'push-screen-refused': 'The push hook refused the branch because its screen found text the owner marked private',
  'push-screen-main-text': 'The push screen refused the branch twice for text that main already holds, none of it in the lines of the branch, so the agent could not change it',
  'push-tip-behind': 'The job on the other machine could not push because the tip of its branch was behind the remote branch, which moved while the job ran',
  'live-step-handed': 'A build handed over a step to do as a live check, and again after its send-back; a live check only looks, so nothing would run the step',
  'today-not-saved': 'The brief of a change to a screen did not save today\'s running page and picture of each screen to change, again after its send-back, so nothing can be drawn on it',
  'engine-away': 'The front process answered a job\'s call that the engine was away, for the whole wait of the job, so the call never reached the engine',
  'filing-refused': 'The engine refused the build\'s filing plan, and again after its send-back, so no ticket was filed',
  'made-up-drawing': 'The drawing held pictures or backgrounds with no source, again after its send-backs, so no review could judge it',
  'ticket-gone': 'The tracker answered that a ticket or other entity the step reads or writes does not exist (deleted or moved), so the call can never succeed',
  'step-cut-off': 'The step was cut off again and again before it ended, by the engine\'s own count of its tries, and no run record shows why',
};
const LOG_LINES = 50, TEXT = 2000, NONE = 'none';
// Places that only report a fault: a record placed there says nothing of the cause, so a place is the first frame past them.
export const REPORTERS = new Set(['src/faults.mjs', 'src/diagnose.mjs']);
const SKIP = [...REPORTERS].map(f => ROOT + f);
// The names of the failed checks in the words of a checks-failed error, for an error that carries no `failing` list.
const checkNames = m => (/^checks failed on pull request \d+: (.+)$/i.exec(String(m ?? ''))?.[1] ?? '').split(',').map(x => x.trim()).filter(Boolean);

// Whether one record is untyped: a code outside the list, no step or last run, no place and no reason for none, a place where there can
// be none, a place in a reporter, or a failed check without its check name or log lines. The idle engine has no step by its nature.
export function untypedRecord(b) {
  const row = CODES[b?.code];
  if (!row) return true;
  if (b.code !== 'idle' && (!b.step || b.step === NONE || !b.lastRun || b.lastRun === NONE)) return true;
  if (!b.place?.file && !b.noPlace) return true;
  if (b.place?.file && (row.place === 'none' || b.thrown === false || REPORTERS.has(b.place.file))) return true;
  if (row.checks && (!b.checks?.names?.length || !String(b.checks?.log ?? '').trim())) return true;
  return false;
}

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

// A write that meets a lock held by another writer waits and tries again, a few times: the record is the evidence of a fault, and a
// lock that clears in a moment must not cost it (and raise an alarm of its own).
const BUSY = /database is locked|SQLITE_BUSY/i;
export function writeWaiting(write, { tries = 6, waitMs = 250 } = {}) {
  for (let n = 1; ; n++) {
    try { return write(); } catch (err) {
      if (n >= tries || !BUSY.test(`${err?.code ?? ''} ${err?.message ?? err}`)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs * n);
    }
  }
}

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
    // An error built to carry a verdict and never thrown (`notThrown`) has no place: its stack names only the detector that built it.
    const thrown = !!spec.from?.thrown || (spec.from === undefined && e instanceof Error && typeof e.stack === 'string' && !e.notThrown);
    const place = spec.place ?? (row.place === 'code' && thrown ? codePlace(e.stack, { skip: SKIP }) : {});
    const noPlace = place.file ? null : spec.from?.noPlace ?? (row.place === 'none' ? 'verdict' : thrown ? 'no-frame' : 'not-thrown');
    let tried = run && sid ? db.failCount?.(run, sid) ?? 0 : 0;
    // A step that fails from waiting adds no failure event, so its count stays put: a later failure must not meet the key of an earlier
    // one (the write ignores a taken key, and the first cause would stand for every later fault of the step).
    // The same failure written twice still adds none: only a record of another cause or error moves the key on.
    const words = String(spec.error ?? e?.message ?? e ?? '').slice(0, TEXT);
    const taken = n => db.keyed?.(`fault:${run}:${sid}:${n}`).find(x => x.key === `fault:${run}:${sid}:${n}`);
    if (!spec.key && run && sid) for (let was = taken(tried); was && (was.body?.code !== spec.code || was.body?.error !== words); was = taken(++tried));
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
      ...(row.checks ? { checks: spec.checks ?? checksOf(e, spec.error) } : {}),
      ...(spec.code === 'unknown' ? { retriesSpent: spec.retriesSpent ?? 0 } : {}),
      ...(spec.extra ?? {}),
    };
    return writeWaiting(() => db.addEntry({ ticket: body.ticket, kind: 'fault', key, body })) ? key : null;
  } catch (err) {
    try { db.alarm({ key: 'fault-record', text: `a fault record was not written: ${String(err?.message ?? err).slice(0, 200)}` }); } catch { /* the failure path goes on */ }
    return null;
  }
}

// The check evidence of a failed check: its names (from the error, else from its words), the failing tests, and the last log lines; with
// no log read, the error's own words, marked, so the record still holds what the engine knew.
function checksOf(e, error) {
  const text = String(e?.message ?? error ?? e ?? '');
  const log = tail(e?.failedLog, LOG_LINES);
  return { names: e?.failing?.length ? e.failing : checkNames(text), tests: (e?.failedTests ?? []).map(t => t?.name ?? t).filter(Boolean), log: log || (text.trim() ? `log not read: ${text.slice(0, 300)}` : '') };
}

/** A step that failed: the record of its cause. `found` is what diagnose gave (null: none). */
export function recordFailedStep(db, { ticket, run, sid, e, found }) {
  const { code, suffix } = codeOf(found, { failed: e?.failed, error: e?.message });
  const retriesSpent = code === 'unknown' ? db.keyed?.(`unknown:${run}:${sid}:`).length : undefined;
  return recordFault(db, { code, suffix, ticket, run, sid, e, retriesSpent });
}

// A loop whose last fault record is unknown takes the code of the repeat itself (its send-back, retry or redo word): a fault that
// matches no code is a defect of the table, and a report never ends on unknown.
const LOOP_WORDS = ['send-back', 'retry', 'redo'];
export const loopCode = (code, why) => (code && code !== UNKNOWN ? code : LOOP_WORDS.includes(why) ? why : 'send-back');

/** A loop, a stuck run or an idle engine that `watch` found: the event first, then one record for the run, step and try. */
export function recordWatched(db, kind, { run, step, idleSince, why } = {}) {
  try {
    const sid = step?.id, tag = kind === 'idle' ? `idle:${idleSince}` : `${kind}:${run?.id}:${sid ?? NONE}:${step?.attempts ?? 0}`;
    db.addEvent({ key: `engine:fault.seen:${tag}`, source: 'engine', type: 'fault.seen', ticket: run?.ticket ?? null, payload: { kind, ...(run ? { run: run.id } : {}), ...(sid ? { step: sid } : {}) } }, { handled: true });
    const base = { code: kind, ticket: run?.ticket ?? NONE, run: run?.id, sid, source: kind, key: kind === 'idle' ? `fault:idle:${idleSince}` : `fault:${tag}`, extra: why ? { why } : undefined };
    if (kind === 'loop' && sid) {
      const last = db.keyed(`fault:${run.id}:${sid}:`).at(-1)?.body;
      if (last) return recordFault(db, { ...base, code: loopCode(last.code, why), suffix: last.suffix, from: { thrown: last.thrown, noPlace: last.noPlace }, error: last.error, place: last.place ?? {}, checks: last.checks, extra: why ? { why } : undefined });
      return recordFault(db, { ...base, from: { thrown: false, noPlace: 'send-back' } });
    }
    if (kind === 'idle') return recordFault(db, { ...base, run: undefined, sid: undefined });
    return recordFault(db, base);
  } catch (err) {
    try { db.alarm({ key: 'fault-record', text: `a fault record was not written: ${String(err?.message ?? err).slice(0, 200)}` }); } catch { /* ignore */ }
    return null;
  }
}

// ---- Same fault, and the evidence a fix ticket carries ----------------------------------------------------------------------
const canon = c => Object.keys(CODES).find(k => k === c || CODES[k].was?.includes(c)) ?? c;
const ALONE_NEVER = new Set(['unknown', 'checks-failed']); // a code that names no one cause: never a match by itself
const sameList = (x = [], y = []) => x.length === y.length && [...x].sort().every((v, i) => v === [...y].sort()[i]);

/**
 * Whether two records are one fault. Identity: the cause code, the step, the file and function of the place; for a failed check the
 * check and test names; with neither, the code, the step and the error class. Never a line number, a version or a message.
 * Same fault: the step matches, and the place matches or the code matches. Unknown and checks-failed never match by code alone;
 * a failed check matches by its check and test names only. A code may list `was` (old names) in src/fault-codes.json.
 */
export function sameFault(a, b) {
  if (!a || !b || !a.step || a.step === NONE || a.step !== b.step) return false;
  if (a.checks || b.checks) return !!(a.checks && b.checks && a.checks.names?.length && sameList(a.checks.names, b.checks.names) && sameList(a.checks.tests, b.checks.tests));
  const code = canon(a.code) === canon(b.code);
  if (a.place?.file && b.place?.file) return (a.place.file === b.place.file && a.place.function === b.place.function) || (code && !ALONE_NEVER.has(canon(a.code)));
  if (!code) return false;
  return !ALONE_NEVER.has(canon(a.code)) || (!!a.error_name && a.error_name === b.error_name);
}

/** The newest record of a run's step (any try, any source): { key, at, body } or null. */
export function recordOf(db, run, sid) {
  if (!run || !sid) return null;
  return db.keyed(`fault:${run}:${sid}:`).filter(e => e.kind === 'fault').at(-1) ?? null;
}

/** The labeled lines of a record, for a fix ticket and for a comment. A field the record lacks reads "none"; no line is left out. */
export function evidenceLines(rec = {}) {
  const none = v => (v == null || v === '' ? NONE : v);
  const lr = rec.lastRun && typeof rec.lastRun === 'object' ? `${rec.lastRun.run} (try ${rec.lastRun.try})` : NONE;
  const pl = rec.place?.file ? `${rec.place.file}:${rec.place.line}${rec.place.function ? ` in ${rec.place.function}` : ''}` : `no place: ${none(rec.noPlace)}`;
  const lines = [`Cause code: ${none(rec.code)}${rec.suffix ? ` (${rec.suffix})` : ''}`, `Step: ${none(rec.step)}`, `Last run: ${lr}`,
    `Engine version: ${none(rec.version)}${rec.commit ? ` (${String(rec.commit).slice(0, 12)})` : ''}`, `Place: ${pl}`];
  if (rec.checks) {
    const c = rec.checks, log = String(c.log ?? '').split('\n').filter(l => l.trim());
    lines.push(`Check: ${c.names?.length ? c.names.join(', ') : NONE}; tests: ${c.tests?.length ? c.tests.join(', ') : NONE}`);
    lines.push(`Log:${log.length ? `\n${log.map(l => `    ${l}`).join('\n')}` : ` ${NONE}`}`);
  }
  return lines;
}
