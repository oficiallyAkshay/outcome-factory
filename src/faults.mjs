// Engine faults to PostHog, as the allowlisted engine_fault event: a hard crash (from a marker written before exit and sent on
// the next start), an uncaught error, a loop, a stuck run, an idle engine, a slowdown and a failed connect. A report holds the
// kind, the versions and code places only (a file relative to our source root, a line, a function of our own code), never a
// message, a path, a title or a name. Each kind reads its limit from fault-thresholds.json. One report per kind and code place
// per launch; nothing is sent with usage sharing off (the sender reads the consent file).
import { readFileSync, writeFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { engineHome } from './claim.mjs';
import { send as sendEvent, ALLOWLIST } from './telemetry.mjs';
import { schedule, workingRuns } from './router.mjs';
import { layoutOf } from './lanes.mjs';
import { isTrackerLimit } from './error-kind.mjs';

export const THRESHOLDS = JSON.parse(readFileSync(new URL('./fault-thresholds.json', import.meta.url), 'utf8'));
export const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SELF = fileURLToPath(import.meta.url);
export const crashMarker = (home = engineHome()) => join(home, 'crash-marker.json');

const SOURCE = /^(?:src|bin|adapters)(?:\/[a-z0-9][a-z0-9_-]*)+\.m?js$/;
const SYMBOL = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
const FRAME = /^\s*at (?:async )?(?:(.+?) \()?(.+?):(\d+):\d+\)?\s*$/;
const CONNECTORS = { linear: 'linear', 'github-issues': 'github', github: 'github', jira: 'jira', local: 'local', slack: 'slack', claude: 'claude' };
export const connectorOf = name => CONNECTORS[name] ?? 'other';
const ERROR_NAMES = ALLOWLIST.events.engine_fault.fields.error_name.values;
const ERROR_CODES = ALLOWLIST.events.engine_fault.fields.error_code.values;
const STEP_KINDS = ['code', 'agent', 'wait', 'workflow'];
const LOOP_WHY = ['send-back', 'retry', 'redo'];

// The open step of a run (the last one running or waiting) and its runbook entry: a step id is `<runbook>/<step>`, a child
// workflow's `<parent>><child>/<step>`. An agent step's id is the user's own word, so only a code step is named, by its `run`.
function openStep(db, run, steps) {
  const s = steps.filter(x => x.state === 'running' || x.state === 'waiting').sort((a, b) => (a.at ?? 0) - (b.at ?? 0)).at(-1);
  if (!s) return {};
  const rb = db.runbookOf?.(run.id);
  const [b, id] = String(s.id).split('>').at(-1).split('/');
  const def = (b === rb?.id ? rb : rb?.children?.[b])?.steps?.find(x => x.id === id);
  return def ? { kind: def.kind, run: def.run } : {};
}

/** The first frame of a stack that lies in our own source: { file, line, function? }, or {} when none does. */
export function codePlace(stack, { root = ROOT, skip = [] } = {}) {
  for (const l of String(stack ?? '').split('\n')) {
    const m = FRAME.exec(l);
    if (!m) continue;
    let p = m[2];
    if (p.startsWith('file://')) try { p = fileURLToPath(p); } catch { continue; }
    if (skip.includes(p)) continue;
    const file = relative(root, p).split(sep).join('/');
    if (!SOURCE.test(file)) continue;
    const fn = m[1]?.replace(/^(?:new |async )/, '').replace(/ \[as [^\]]*\]$/, '');
    return { file, line: Number(m[3]), ...(fn && fn.length <= 80 && SYMBOL.test(fn) ? { function: fn } : {}) };
  }
  return {};
}

/** The class and the Node code of an error, each as a listed word ("other" when not listed): never its message. */
export function errorKind(e) {
  if (!e || typeof e !== 'object') return {};
  const word = (v, list) => (list.includes(String(v).toLowerCase()) ? String(v).toLowerCase() : 'other');
  const name = word(e.name, ERROR_NAMES);
  return { error_name: name, ...(typeof e.code === 'string' ? { error_code: word(e.code, ERROR_CODES) } : {}) };
}

/** The engine_fault fields of one fault: kind, code place, connector, the stuck step and the Mac app's version. Nothing else. */
export function faultProps(kind, place = {}, { connector, appVersion, step, error } = {}) {
  if (!Object.hasOwn(THRESHOLDS, kind) || kind === 'about') throw new Error(`no fault kind ${kind}`);
  const out = { kind };
  if (place.file) Object.assign(out, { file: place.file, line: place.line }, place.function ? { function: place.function } : {});
  if (kind === 'connect') out.connector = connectorOf(connector);
  if (kind === 'stuck' && step) Object.assign(out, STEP_KINDS.includes(step.kind) ? { step_kind: step.kind } : {}, step.kind === 'code' && SYMBOL.test(step.run ?? '') && step.run.length <= 80 ? { step: step.run } : {},
    Number.isFinite(step.idleMinutes) ? { idle_minutes: Math.max(0, Math.floor(step.idleMinutes)) } : {});
  if (kind === 'loop' && step) Object.assign(out, STEP_KINDS.includes(step.kind) ? { step_kind: step.kind } : {}, LOOP_WHY.includes(step.why) ? { step_why: step.why } : {});
  if (kind === 'uncaught' && error) Object.assign(out, error);
  if (typeof appVersion === 'string' && /^\d+(\.\d+){0,3}$/.test(appVersion)) out.mac_version = appVersion;
  return out;
}

export function createFaults({ send = sendEvent, sendOpts = {}, home = engineHome(), thresholds = THRESHOLDS, now = Date.now, appVersion = process.env.OF_APP_VERSION, log = () => {} } = {}) {
  const seen = new Set();
  // The caller's place in our code; with none (a caller outside the source root), the detector's own place.
  const here = (stack = new Error().stack) => { const p = codePlace(stack, { skip: [SELF] }); return p.file ? p : codePlace(stack); };
  const report = (kind, place = here(), { connector, step, error } = {}) => {
    const props = faultProps(kind, place, { connector, appVersion, step, error });
    const key = [kind, props.file, props.line, props.function, props.connector, props.step_kind, props.step_why, props.step, props.error_name, props.error_code].join('|');
    if (seen.has(key)) return Promise.resolve({ sent: 0, repeat: true });
    seen.add(key);
    return Promise.resolve().then(() => send('engine_fault', props, sendOpts)).catch(e => { log(`fault report not sent: ${e.message}`); return { sent: 0 }; });
  };
  const fromError = e => { const p = codePlace(e?.stack, { skip: [SELF] }); return p.file ? p : here(); };
  let idleSince = null;
  return {
    report,
    seen,
    /** An uncaught error or an unhandled rejection. */
    uncaught: e => (thresholds.uncaught.count <= 1 ? report('uncaught', fromError(e), { error: errorKind(e) }) : null),
    /** A connector call that failed `failures` times in a row. A tracker's rate-limit wait is expected, never a fault. */
    connect: (name, failures, e) => (failures >= thresholds.connect.failures && !isTrackerLimit(e) ? report('connect', fromError(e), { connector: name }) : null),
    /** One action that took `ms`. */
    slow: ms => (ms > thresholds.slow.seconds * 1000 ? report('slow', here()) : null),
    /** Write the crash marker, at once and synchronously, before a hard exit. It holds the code place only. */
    crashed(e) {
      try {
        mkdirSync(home, { recursive: true });
        writeFileSync(crashMarker(home), JSON.stringify({ kind: 'crash', ...codePlace(e?.stack, { skip: [SELF] }) }));
      } catch (x) { log(`crash marker not written: ${x.message}`); }
    },
    /** At start: a crash marker left by the last launch becomes one crash report, and the marker is removed. */
    async lastCrash() {
      let m;
      try { m = JSON.parse(readFileSync(crashMarker(home), 'utf8')); } catch { return null; }
      try { unlinkSync(crashMarker(home)); } catch {}
      if (thresholds.crash.count > 1) return null;
      const place = typeof m?.file === 'string' && SOURCE.test(m.file) && Number.isInteger(m.line) ? { file: m.file, line: m.line, ...(SYMBOL.test(m.function ?? '') ? { function: m.function } : {}) } : {};
      return report('crash', place);
    },
    /** The board checks: a step started too often and still not done (loop: a done step moved on), a running run with no progress (stuck: with the kind of its open step,
     *  a code step's function and the minutes since its last progress, one report per step in a launch), ready work with nothing running (idle). */
    watch(db, cfg = {}) {
      const out = [];
      const t = now();
      for (const r of db.runsIn('running', 'waiting')) {
        const steps = db.runSteps(r.id);
        // A loop is a step whose agent was started anew `repeats` times with no progress between the starts (src/db.mjs setStep). A run that waits
        // (for an answer, a time, a check or a merge) and a step taken up again after an engine restart are never one.
        const looped = r.state === 'running' && steps.find(s => s.state === 'running' && (s.fresh ?? 0) >= thresholds.loop.repeats);
        if (looped) out.push(report('loop', codePlace(new Error().stack), { step: { ...openStep(db, r, [looped]), why: looped.why } }));
        const last = Math.max(r.started ?? 0, r.act_at ?? 0, ...steps.map(s => s.at ?? 0));
        if (r.state === 'running' && t - last > thresholds.stuck.minutes * 60_000) out.push(report('stuck', codePlace(new Error().stack), { step: { ...openStep(db, r, steps), idleMinutes: (t - last) / 60_000 } }));
      }
      const ready = !cfg.paused && workingRuns(db).length === 0 && schedule(db, layoutOf(cfg.lanes ?? [], cfg.slots ?? 1, cfg.pools ?? [])).length > 0;
      idleSince = ready ? idleSince ?? t : null;
      if (ready && t - idleSince >= thresholds.idle.minutes * 60_000) out.push(report('idle', codePlace(new Error().stack)));
      return Promise.all(out);
    },
  };
}
