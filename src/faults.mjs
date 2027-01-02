// Engine faults to PostHog, as the allowlisted engine_fault event: a hard crash (from a marker written before exit and sent on
// the next start), an uncaught error, a loop, a stuck run, an idle engine, a slowdown and a failed connect. A report holds the
// kind, the versions, the cause code, listed error words and code places only (a file relative to our source root, a line, a
// function of our own code), never a message, a stack, a path, a title or a name. A detector's own place is never sent. Each kind reads its limit from fault-thresholds.json. One report per kind and code place
// per class per hour; nothing is sent with usage sharing off (the sender reads the consent file).
import { readFileSync, writeFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { engineHome } from './claim.mjs';
import { send as sendEvent, ALLOWLIST } from './telemetry.mjs';
import { codePlace, errorKind, originOf, ROOT, SOURCE, SYMBOL } from './code-place.mjs';
import { recordWatched, openStep } from './fault-record.mjs';
import { schedule, workingRuns } from './router.mjs';
import { layoutOf } from './lanes.mjs';
import { isTrackerLimit } from './error-kind.mjs';
import { TRACKERS } from '../adapters/tracker/index.mjs';
import { HOUR } from './time.mjs';

export const THRESHOLDS = JSON.parse(readFileSync(new URL('./fault-thresholds.json', import.meta.url), 'utf8'));
export { codePlace, errorKind, ROOT };
const SELF = fileURLToPath(import.meta.url);
export const crashMarker = (home = engineHome()) => join(home, 'crash-marker.json');

const CONNECTORS = { github: 'github', local: 'local', slack: 'slack', claude: 'claude', ...Object.fromEntries(TRACKERS.map(d => [d.kind, d.connector])) };
export const connectorOf = name => CONNECTORS[name] ?? 'other';
const STEP_KINDS = ['code', 'agent', 'wait', 'workflow'];
const LOOP_WHY = ['send-back', 'retry', 'redo'];
const FIELDS = ALLOWLIST.events.engine_fault.fields;
const CAUSES = FIELDS.cause.values, ORIGINS = FIELDS.origin.values;
const listed = (v, list) => (list.includes(v) ? v : undefined);

/** The engine_fault fields of one fault: kind, code place, connector, the stuck step and the Mac app's version. Nothing else. */
export function faultProps(kind, place = {}, { connector, appVersion, step, error, cause, origin } = {}) {
  if (!Object.hasOwn(THRESHOLDS, kind) || kind === 'about') throw new Error(`no fault kind ${kind}`);
  const out = { kind };
  // A file is sent only for an error thrown in our own code: origin ours, and a file is then required.
  const org = listed(origin, ORIGINS) ?? (place.file ? 'ours' : 'none');
  if (org === 'ours' && place.file) Object.assign(out, { file: place.file, line: place.line, place: `${place.file}:${kind}` }, place.function ? { function: place.function } : {});
  out.origin = org === 'ours' && !place.file ? 'unplaced' : org;
  // A loop report never sends unknown or no cause: it falls back to why its step started again, else to the loop code.
  const named = listed(cause, CAUSES);
  if (kind === 'loop' && (!named || named === 'unknown')) out.cause = listed(step?.why, LOOP_WHY) ?? 'loop';
  else if (named) out.cause = cause;
  if (kind === 'connect') out.connector = connectorOf(connector);
  if (kind === 'stuck' && step) Object.assign(out, STEP_KINDS.includes(step.kind) ? { step_kind: step.kind } : {}, step.kind === 'code' && SYMBOL.test(step.run ?? '') && step.run.length <= 80 ? { step: step.run } : {},
    Number.isFinite(step.idleMinutes) ? { idle_minutes: Math.max(0, Math.floor(step.idleMinutes)) } : {});
  if (kind === 'loop' && step) Object.assign(out, STEP_KINDS.includes(step.kind) ? { step_kind: step.kind } : {}, LOOP_WHY.includes(step.why) ? { step_why: step.why } : {});
  if (error) Object.assign(out, { ...(listed(error.error_name, FIELDS.error_name.values) ? { error_name: error.error_name } : {}), ...(listed(error.error_code, FIELDS.error_code.values) ? { error_code: error.error_code } : {}) });
  if (typeof appVersion === 'string' && /^\d+(\.\d+){0,3}$/.test(appVersion)) out.mac_version = appVersion;
  return out;
}

export function createFaults({ send = sendEvent, sendOpts = {}, home = engineHome(), thresholds = THRESHOLDS, now = Date.now, appVersion = process.env.OF_APP_VERSION, log = () => {} } = {}) {
  const seen = new Map(); // class key -> when it was last sent: a class is sent at most once an hour
  const report = (kind, place = {}, { connector, step, error, cause, origin } = {}) => {
    const props = faultProps(kind, place, { connector, appVersion, step, error, cause, origin });
    const key = [kind, props.file, props.line, props.function, props.cause, props.origin, props.connector, props.step_kind, props.step_why, props.step, props.error_name, props.error_code].join('|');
    if (now() - (seen.get(key) ?? -Infinity) < HOUR) return Promise.resolve({ sent: 0, repeat: true });
    seen.set(key, now());
    return Promise.resolve().then(() => send('engine_fault', props, sendOpts)).catch(e => { log(`fault report not sent: ${e.message}`); return { sent: 0 }; });
  };
  // The place of a thrown error, its listed words and its origin: nothing of the error's message or stack leaves.
  const fromError = e => { const place = codePlace(e?.stack, { skip: [SELF] }); return [place, { error: errorKind(e), origin: originOf(e, place) }]; };
  // What a step's last fault record says: the cause code, the place of the thrown error and its words. A loop of send-backs has no
  // thrown error: its cause is the send-back word. With no record at all, the cause is the kind itself.
  const causeOf = (db, kind, run, sid, why) => {
    const last = run && sid ? (db.keyed?.(`fault:${run.id}:${sid}:`) ?? []).filter(x => x.kind === 'fault').at(-1)?.body : null;
    if (!last) return [{}, { cause: kind === 'loop' ? listed(why, LOOP_WHY) ?? 'send-back' : kind, origin: 'none' }];
    const place = last.place?.file && SOURCE.test(last.place.file) ? { file: last.place.file, line: last.place.line, ...(SYMBOL.test(last.place.function ?? '') ? { function: last.place.function } : {}) } : {};
    const origin = place.file ? 'ours' : last.thrown === false ? 'none' : 'outside';
    return [place, { cause: last.code, origin, error: { error_name: last.error_name, error_code: last.error_code } }];
  };
  return {
    report,
    seen,
    /** An uncaught error or an unhandled rejection. */
    uncaught: e => { if (thresholds.uncaught.count > 1) return null; const [place, extra] = fromError(e); return report('uncaught', place, extra); },
    /** A connector call that failed `failures` times in a row. A tracker's rate-limit wait is expected, never a fault. */
    connect: (name, failures, e) => (failures >= thresholds.connect.failures && !isTrackerLimit(e) ? report('connect', ...(([place, extra]) => [place, { ...extra, connector: name }])(fromError(e))) : null),
    /** One action that took `ms`. */
    slow: ms => (ms > thresholds.slow.seconds * 1000 ? report('slow', {}, { origin: 'none' }) : null),
    /** Write the crash marker, at once and synchronously, before a hard exit. It holds the code place only. */
    crashed(e) {
      try {
        mkdirSync(home, { recursive: true });
        writeFileSync(crashMarker(home), JSON.stringify((place => ({ kind: 'crash', ...place, ...errorKind(e), origin: originOf(e, place) }))(codePlace(e?.stack, { skip: [SELF] }))));
      } catch (x) { log(`crash marker not written: ${x.message}`); }
    },
    /** At start: a crash marker left by the last launch becomes one crash report, and the marker is removed. */
    async lastCrash() {
      let m;
      try { m = JSON.parse(readFileSync(crashMarker(home), 'utf8')); } catch { return null; }
      try { unlinkSync(crashMarker(home)); } catch {}
      if (thresholds.crash.count > 1) return null;
      const place = typeof m?.file === 'string' && SOURCE.test(m.file) && Number.isInteger(m.line) ? { file: m.file, line: m.line, ...(SYMBOL.test(m.function ?? '') ? { function: m.function } : {}) } : {};
      return report('crash', place, { error: { error_name: m?.error_name, error_code: m?.error_code }, origin: listed(m?.origin, ORIGINS) ?? (place.file ? 'ours' : 'unplaced') });
    },
    /** The board checks: a step started too often (loop), a running run with no progress (stuck: with the kind of its open step,
     *  a code step's function and the minutes since its last progress, one report per step in a launch), ready work with nothing running (idle). */
    watch(db, cfg = {}) {
      const out = [];
      const t = now();
      for (const r of db.runsIn('running', 'waiting')) {
        const steps = db.runSteps(r.id);
        // A loop is a step whose agent was started anew `repeats` times with no progress between the starts (src/db.mjs setStep). A run that waits
        // (for an answer, a time, a check or a merge) and a step taken up again after an engine restart are never one.
        const looped = r.state === 'running' && steps.find(s => s.state === 'running' && (s.fresh ?? 0) >= thresholds.loop.repeats);
        // The record and its event are written first, whatever the consent or the once-per-launch dedupe of the report says.
        if (looped) { recordWatched(db, 'loop', { run: r, step: looped, why: looped.why }); const [place, extra] = causeOf(db, 'loop', r, looped.id, looped.why); out.push(report('loop', place, { ...extra, step: { ...openStep(db, r, [looped]), why: looped.why } })); }
        const last = Math.max(r.started ?? 0, r.act_at ?? 0, ...steps.map(s => s.at ?? 0));
        if (r.state === 'running' && t - last > thresholds.stuck.minutes * 60_000) {
          // A run with no open step is stuck on the step it last touched: the record names a step, never none.
          const open = openStep(db, r, steps), at = open.id ? open : { id: [...steps].sort((a, b) => (a.at ?? 0) - (b.at ?? 0)).at(-1)?.id };
          recordWatched(db, 'stuck', { run: r, step: { ...at, attempts: steps.find(s => s.id === at.id)?.attempts } });
          const [place, extra] = causeOf(db, 'stuck', r, at.id); out.push(report('stuck', place, { ...extra, step: { ...open, idleMinutes: (t - last) / 60_000 } }));
        }
      }
      const ready = !cfg.paused && workingRuns(db).length === 0 && schedule(db, layoutOf(cfg.lanes ?? [], cfg.slots ?? 1, cfg.pools ?? [])).length > 0;
      // The start of the stretch is kept in the database, so an engine restart does not begin the count again.
      const idleSince = ready ? Number(db.meta('idle_since')) || t : null;
      if (ready && db.meta('idle_since') == null) db.meta('idle_since', idleSince);
      if (!ready && db.meta('idle_since') != null) db.meta('idle_since', null);
      if (ready && t - idleSince >= thresholds.idle.minutes * 60_000) { recordWatched(db, 'idle', { idleSince }); out.push(report('idle', {}, { cause: 'idle', origin: 'none' })); }
      return Promise.all(out);
    },
  };
}
