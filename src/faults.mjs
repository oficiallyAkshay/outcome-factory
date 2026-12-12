// Engine faults to PostHog, as the allowlisted engine_fault event: a hard crash (from a marker written before exit and sent on
// the next start), an uncaught error, a loop, a stuck run, an idle engine, a slowdown and a failed connect. A report holds the
// kind, the versions and code places only (a file relative to our source root, a line, a function of our own code), never a
// message, a path, a title or a name. Each kind reads its limit from fault-thresholds.json. One report per kind and code place
// per launch; nothing is sent with usage sharing off (the sender reads the consent file).
import { readFileSync, writeFileSync, unlinkSync, mkdirSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { engineHome } from './claim.mjs';
import { send as sendEvent } from './telemetry.mjs';
import { schedule, workingRuns } from './router.mjs';
import { layoutOf } from './lanes.mjs';

export const THRESHOLDS = JSON.parse(readFileSync(new URL('./fault-thresholds.json', import.meta.url), 'utf8'));
export const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SELF = fileURLToPath(import.meta.url);
export const crashMarker = (home = engineHome()) => join(home, 'crash-marker.json');

const SOURCE = /^(?:src|bin|adapters)(?:\/[a-z0-9][a-z0-9_-]*)+\.m?js$/;
const SYMBOL = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
const FRAME = /^\s*at (?:async )?(?:(.+?) \()?(.+?):(\d+):\d+\)?\s*$/;
const CONNECTORS = { linear: 'linear', 'github-issues': 'github', github: 'github', jira: 'jira', local: 'local', slack: 'slack', claude: 'claude' };
export const connectorOf = name => CONNECTORS[name] ?? 'other';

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

/** The engine_fault fields of one fault: kind, code place, connector and the Mac app's version. Nothing else. */
export function faultProps(kind, place = {}, { connector, appVersion } = {}) {
  if (!Object.hasOwn(THRESHOLDS, kind) || kind === 'about') throw new Error(`no fault kind ${kind}`);
  const out = { kind };
  if (place.file) Object.assign(out, { file: place.file, line: place.line }, place.function ? { function: place.function } : {});
  if (kind === 'connect') out.connector = connectorOf(connector);
  if (typeof appVersion === 'string' && /^\d+(\.\d+){0,3}$/.test(appVersion)) out.mac_version = appVersion;
  return out;
}

export function createFaults({ send = sendEvent, sendOpts = {}, home = engineHome(), thresholds = THRESHOLDS, now = Date.now, appVersion = process.env.OF_APP_VERSION, log = () => {} } = {}) {
  const seen = new Set();
  // The caller's place in our code; with none (a caller outside the source root), the detector's own place.
  const here = (stack = new Error().stack) => { const p = codePlace(stack, { skip: [SELF] }); return p.file ? p : codePlace(stack); };
  const report = (kind, place = here(), { connector } = {}) => {
    const props = faultProps(kind, place, { connector, appVersion });
    const key = [kind, props.file, props.line, props.function, props.connector].join('|');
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
    uncaught: e => (thresholds.uncaught.count <= 1 ? report('uncaught', fromError(e)) : null),
    /** A connector call that failed `failures` times in a row. */
    connect: (name, failures, e) => (failures >= thresholds.connect.failures ? report('connect', fromError(e), { connector: name }) : null),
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
    /** The board checks: a step started too often (loop), a running run with no progress (stuck), ready work with nothing running (idle). */
    watch(db, cfg = {}) {
      const out = [];
      const t = now();
      for (const r of db.runsIn('running', 'waiting')) {
        const steps = db.runSteps(r.id);
        if (steps.some(s => s.attempts >= thresholds.loop.repeats)) out.push(report('loop', codePlace(new Error().stack)));
        const last = Math.max(r.started ?? 0, r.act_at ?? 0, ...steps.map(s => s.at ?? 0));
        if (r.state === 'running' && t - last > thresholds.stuck.minutes * 60_000) out.push(report('stuck', codePlace(new Error().stack)));
      }
      const ready = !cfg.paused && workingRuns(db).length === 0 && schedule(db, layoutOf(cfg.lanes ?? [], cfg.slots ?? 1, cfg.pools ?? [])).length > 0;
      idleSince = ready ? idleSince ?? t : null;
      if (ready && t - idleSince >= thresholds.idle.minutes * 60_000) out.push(report('idle', codePlace(new Error().stack)));
      return Promise.all(out);
    },
  };
}

// The test-only fault plant. OF_PLANT_FAULTS=<kind,...> (or "all") fires each named kind once at serve start, through its own
// detector where one can be driven without a real board, as a test report: is_test is true, so the watcher and the counts skip it.
// A release build (its package holds release.json, which only the release workflow writes) never reads the setting.
export const KINDS = Object.keys(THRESHOLDS).filter(k => k !== 'about');
export const isRelease = (root = ROOT) => existsSync(join(root, 'release.json'));

/** The kinds the setting names, in thresholds order; none in a release build, whatever the setting says. */
export function plantedKinds({ env = process.env, root = ROOT } = {}) {
  if (isRelease(root)) return [];
  const raw = String(env.OF_PLANT_FAULTS ?? '').trim();
  if (!raw) return [];
  const want = raw === 'all' ? KINDS : raw.split(',').map(s => s.trim());
  return KINDS.filter(k => want.includes(k));
}

/** Fire each kind once as a test report, on its own report set (a planted fault never hides a real one). { kind: result }. */
export async function plantFaults(kinds, { sendOpts = {}, thresholds = THRESHOLDS, now = Date.now, ...opts } = {}) {
  const f = createFaults({ ...opts, thresholds, now, sendOpts: { ...sendOpts, isTest: true } });
  const e = new Error('planted fault');
  const out = {};
  for (const kind of kinds) {
    if (kind === 'crash') { f.crashed(e); out.crash = await f.lastCrash(); }
    else if (kind === 'uncaught') out.uncaught = await f.uncaught(e);
    else if (kind === 'connect') out.connect = await f.connect('local', thresholds.connect.failures, e);
    else if (kind === 'slow') out.slow = await f.slow(thresholds.slow.seconds * 1000 + 1);
    else if (kind === 'loop' || kind === 'stuck') {
      // One planted run: started the loop limit's times (loop) and with no progress past the stuck limit (stuck).
      const t = now(), last = kind === 'stuck' ? t - thresholds.stuck.minutes * 60_000 - 1 : t;
      const db = { runsIn: () => [{ id: 'planted', state: 'running', started: last }], runSteps: () => [{ attempts: kind === 'loop' ? thresholds.loop.repeats : 0, at: last }] };
      [out[kind]] = await f.watch(db, { paused: true });
    } else if (kind === 'idle') out.idle = await f.report('idle'); // idle needs ready work on a real board for its limit: reported directly
  }
  return out;
}
