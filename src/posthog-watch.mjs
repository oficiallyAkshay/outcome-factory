// The PostHog watcher: a look on a timer (never an event) that reads Outcome Factory's fault reports and usage events from PostHog
// and gives each fault one finding, by the approved triage plan, for the outcome watch (src/watch.mjs) to keep and ask about.
// - Report kinds (engine_fault, app_fault): fingerprint = event + kind + place (file#function, + connector for connect, + step for
//   app onboarding, + the open step's kind and job function for an engine stuck run, even from a place that only detects); the line and the version are left out. A report from a place that only detects (posthog-watch.json), or with
//   no function, is an evidence finding: event + kind. `shown` is one finding per message (its function).
// - An engine death (app engine_crash, and the showDown message) is one evidence finding, unless an engine crash or uncaught report
//   of the same install after it claims it: then it joins that report's finding as impact. It counts once the install started again.
// - Derived kinds read usage events: an onboarding loop, setup left unfinished and slow runs.
// - Measure = real events; real install-days for loop, stuck and the derived kinds (a run that stays open reports at each launch).
//   Impact = real installs and events. A test event (is_test) makes a finding like a real one, but adds 0 to its measure and impact.
// The watcher ticket names what it reads and where it files, one line each in its text:
//   Vault item: <vault> / <item>    (its fields "read key" and "project id"; the vault must be one the config allows)
//   Fix outcome: <id>
//   Look every: <n> hours           (or minutes; 4 hours when not given)
import { readFileSync } from 'node:fs';
import { regroupOnce, groupContext } from './watch.mjs';
import { refusedProps } from './telemetry.mjs';

export const PLAN = JSON.parse(readFileSync(new URL('./posthog-watch.json', import.meta.url), 'utf8'));
export const JOB = 'posthog-watch';
// The runbook of a PostHog watcher, built into the engine: one look; when it found new reports, an agent groups them by root
// problem with the open finding questions and fix tickets (no new report, no agent run); then the outcome review's own apply step,
// which keeps the findings, names the fix outcome, asks one question per group and sets the next look.
export const GROUP_INDEX = 'index/group.md';
export const POSTHOG_RUNBOOK = { id: JOB, description: 'Look at PostHog on a timer and turn each fault into a finding of the watch.',
  steps: [
    { id: 'look', label: 'Reading the faults in PostHog', kind: 'code', run: 'posthog.look', retries: 2 },
    { id: 'group', label: 'Grouping the new reports by root problem', kind: 'agent', index: GROUP_INDEX, when: 'watch.fresh', retries: 1 },
    { id: 'apply', label: 'Keeping the findings', kind: 'code', run: 'outcome.apply' }] };

import { HOUR, DAY } from './time.mjs';
const fatal = m => Object.assign(new Error(m), { kind: 'fatal' });

// ---- The queries (HogQL). One row per event; all grouping is done here, so recorded answers test it whole. -----------------
// A read that returns exactly this many rows may have lost older rows; the look says so.
export const ROW_CAP = 50000;
export const queries = (days = PLAN.days) => ({
  faults: `SELECT event, toString(timestamp) AS at, distinct_id AS install, properties.is_test AS is_test, properties.kind AS kind,
  properties.file AS file, properties.function AS function, properties.connector AS connector, properties.step AS step,
  properties.step_kind AS step_kind, properties.idle_minutes AS idle_minutes, properties.error_name AS error_name, properties.cause AS cause, properties.origin AS origin, properties AS props, properties.error_code AS error_code, properties.mac_version AS mac_version, properties.app_version AS app_version, properties.engine_version AS engine_version
FROM events WHERE timestamp > now() - INTERVAL ${days} DAY AND event IN ('engine_fault', 'app_fault')
ORDER BY timestamp DESC LIMIT 50000`,
  usage: `SELECT event, toString(timestamp) AS at, distinct_id AS install, properties.is_test AS is_test, properties.step AS step,
  properties.timings_24h.run_median_ms AS run_median_ms,
  properties.timings_24h.runs_measured AS runs, properties.delivery.done_24h AS done_24h, properties.app_version AS app_version, properties.engine_version AS engine_version
FROM events WHERE timestamp > now() - INTERVAL ${days} DAY
  AND event IN ('onboarding_step', 'onboarding_finished', 'daily_usage', 'app_opened', 'engine_started')
ORDER BY timestamp DESC LIMIT 50000`,
});

// ---- Rows to findings ----------------------------------------------------------------------------------------------------
const isTest = v => v === true || v === 1 || String(v).toLowerCase() === 'true';
const num = v => (v == null || v === '' ? null : Number(v));
const timeOf = s => { const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(String(s)) ? String(s) : `${String(s).replace(' ', 'T')}Z`); return Number.isFinite(t) ? t : 0; };
const dayOf = t => new Date(t).toISOString().slice(0, 10);
const vparts = v => String(v).split('.').map(Number);
const newer = (a, b) => { if (!b) return a; if (!a) return b; const x = vparts(a), y = vparts(b); for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0) ? a : b; return a; };
// The version of a row in the numbering of the engine's releases for an engine event (engine_version, else the old mac_version of its fault
// rows), and the app's own for an app event.
const versionOf = r => ((r.event === 'engine_fault' || r.event === 'engine_started') ? (r.engine_version || (r.event === 'engine_fault' ? r.mac_version : r.app_version)) : r.app_version) || null;
// The installs that ran something: the first non-test row of each event and version, { event, version, at }.
export function ranOf(usageRows) {
  const first = new Map();
  for (const r of rowsOf(usageRows)) {
    if (r.test || (r.event !== 'app_opened' && r.event !== 'engine_started') || !versionOf(r)) continue;
    const k = `${r.event}|${versionOf(r)}`;
    if (!first.has(k)) first.set(k, { event: r.event, version: versionOf(r), at: r.t });
  }
  return [...first.values()];
}
const rowsOf = list => list.map(r => ({ ...r, test: isTest(r.is_test), t: timeOf(r.at) })).sort((a, b) => a.t - b.t);

// A report's cause place, or null when it has none: no function, or a place that only detects, times or catches.
export function causePlace(r, detectOnly = PLAN.detectOnly) {
  if (!r.file || !r.function) return null;
  return detectOnly.some(d => d.file === r.file && (!d.function || d.function === r.function)) ? null : `${r.file}#${r.function}`;
}

const SENDER = { engine_fault: 'Engine', app_fault: 'Mac app' };

// ---- The class of a report ------------------------------------------------------------------------------------------------
// A report of a version that sends a cause or an origin is classed: its fingerprint takes the cause code (else the error class) with
// the place. A report from before keeps the old fingerprint, and joins the finding of the first classed report of its place, which
// names it in `was`, so the finding keeps its state, fix and skip (src/watch.mjs recordFindings).
const wordOf = v => String(v).toLowerCase().replace(/[^a-z0-9_-]/g, '');
const classOf = r => (r.cause ? wordOf(r.cause) : r.error_name ? wordOf(r.error_name) : null);
const isClassed = r => !!(r.origin || r.cause);
function baseOf(r, detectOnly) {
  const place = causePlace(r, detectOnly);
  const stuckOn = r.event === 'engine_fault' && r.kind === 'stuck' && r.step_kind ? `${r.step_kind}${r.step ? `.${r.step}` : ''}` : '';
  const extra = r.kind === 'connect' && r.connector ? `:${r.connector}` : r.event === 'app_fault' && r.kind === 'onboarding' && r.step ? `:${r.step}` : stuckOn ? `:${stuckOn}` : '';
  return { place, stuckOn, extra, fp: place ? `${r.event}:${r.kind}:${place}${extra}` : `${r.event}:${r.kind}${stuckOn ? extra : ''}` };
}
// The fingerprint of each report row of the kinds that have a place: { of(row) -> fingerprint, was(fingerprint) -> the old one or null }.
function fingerprints(faults, detectOnly) {
  const first = new Map();
  for (const r of faults) {
    if (!SENDER[r.event] || !r.kind || !isClassed(r)) continue;
    const b = baseOf(r, detectOnly).fp;
    if (!first.has(b)) first.set(b, `${b}~${classOf(r) ?? 'none'}`);
  }
  const of = r => { const b = baseOf(r, detectOnly).fp; return isClassed(r) ? `${b}~${classOf(r) ?? 'none'}` : first.get(b) ?? b; };
  const was = new Map([...first].map(([b, f]) => [f, b]));
  return { of, was: fp => was.get(fp) ?? null };
}
const PER_DAY = new Set(['loop', 'stuck']); // one open run reports at each launch: a sighting is an install-day

/**
 * The findings of one look: [{ fingerprint, measure, title, detail, state, impact: { installs, events, tests } }], one per
 * fingerprint, from the fault rows and usage rows (objects keyed by column name). now: the time of the look (ms).
 */
export function findingsOf(faultRows, usageRows, { now = Date.now(), plan = PLAN } = {}) {
  const faults = rowsOf(faultRows), usage = rowsOf(usageRows);
  const found = new Map();
  // A sighting: `unit` keys what one sighting is (a row, or an install-day), `real` whether it counts toward measure and impact.
  const sight = (fp, make, row, unit = `row:${row.t}:${row.install}:${found.get(fp)?.n ?? 0}`) => {
    const f = found.get(fp) ?? found.set(fp, { fingerprint: fp, ...make(), n: 0, units: new Set(), installs: new Set(), events: 0, tests: 0, state: null, testState: null }).get(fp);
    f.n++;
    // The version a finding shows on is that of its real reports; a finding of test events only keeps theirs.
    if (row.test) { f.tests++; f.testState = newer(f.testState, versionOf(row)); return f; }
    f.state = newer(f.state, versionOf(row));
    f.events++; f.installs.add(row.install); f.units.add(unit);
    return f;
  };

  // Report kinds; the engine-death symptoms wait for their claim below.
  const symptoms = [], fps = fingerprints(faults, plan.detectOnly);
  for (const r of faults) {
    const sender = SENDER[r.event];
    if (!sender || !r.kind) continue;
    if (r.event === 'app_fault' && (r.kind === 'engine_crash' || (r.kind === 'shown' && /(^|\.)showDown$/.test(r.function ?? '')))) { symptoms.push(r); continue; }
    if (r.event === 'app_fault' && r.kind === 'shown') {
      const msg = r.function ?? 'unknown';
      sight(`app_fault:shown:${msg}`, () => ({ kind: 'shown', side: 'app', title: `Mac app shows an error: ${msg}`, cause: null, what: `The Mac app showed the error message of ${msg}${r.file ? ` (${r.file})` : ''}.` }), r);
      continue;
    }
    const { place, stuckOn, extra } = baseOf(r, plan.detectOnly);
    const fp = fps.of(r);
    sight(fp, () => ({ kind: r.kind, side: r.event === 'app_fault' ? 'app' : 'engine', title: `${sender} ${r.kind}${place ? ` in ${r.function}` : ''}${extra ? ` (${extra.slice(1)})` : ''}`,
      cause: place ? { file: r.file, function: r.function, connector: r.kind === 'connect' ? r.connector : undefined } : null,
      what: `${sender} reported the fault kind ${r.kind}${place ? ` at ${r.file}, function ${r.function}` : r.file ? ` from ${r.file}${r.function ? ` (${r.function})` : ''}, a place that only detects it` : ''}${stuckOn ? `, on ${r.step ? `the job step ${r.step}` : `a step of kind ${r.step_kind}`}${num(r.idle_minutes) != null ? ` with no progress for ${num(r.idle_minutes)} minutes` : ''}` : ''}${r.error_name ? `, error ${r.error_name}${r.error_code ? ` ${r.error_code}` : ''}` : ''}.` }),
    r, PER_DAY.has(r.kind) ? `day:${r.install}:${dayOf(r.t)}` : undefined);
  }

  // Engine deaths: claimed by the next engine crash or uncaught report of the same install, before its next death.
  const engineReports = faults.filter(r => r.event === 'engine_fault' && ['crash', 'uncaught'].includes(r.kind));
  const starts = usage.filter(r => r.event === 'app_opened' || r.event === 'engine_started');
  for (const s of symptoms) {
    const nextDeath = symptoms.find(x => x.install === s.install && x.t > s.t && x.kind === s.kind)?.t ?? Infinity;
    const claim = engineReports.find(r => r.install === s.install && r.t > s.t && r.t < nextDeath);
    if (claim) {
      const f = found.get(fps.of(claim));
      if (f && !s.test) { f.installs.add(s.install); f.claimed = (f.claimed ?? 0) + 1; }
      continue;
    }
    if (!starts.some(x => x.install === s.install && x.t > s.t) && !faults.some(x => x.install === s.install && x.t > s.t && x !== s)) continue; // not started again yet
    const f = sight('app_fault:engine-death', () => ({ kind: 'engine death', side: 'engine', title: 'The engine stopped on its own', cause: null,
      what: 'The Mac app saw the engine end on its own (engine_crash), or showed that the engine is down, and no engine report names a cause.' }), s);
    // showDown adds impact only: its event is not counted in the measure.
    if (s.kind === 'shown' && !s.test) { f.events--; f.shown = (f.shown ?? 0) + 1; }
  }

  // Derived kinds, from usage events.
  const byInstall = ev => { const m = new Map(); for (const r of usage.filter(x => x.event === ev)) (m.get(r.install) ?? m.set(r.install, []).get(r.install)).push(r); return m; };
  const derived = (fp, title, what) => () => ({ kind: fp.split(':')[1], side: fp.startsWith('onboarding') ? 'app' : 'engine', title, cause: null, what, daily: true });
  // A sighting of several rows is real when one of them is; it adds its real rows as events.
  const sightMany = (fp, make, rows, unit) => {
    const real = rows.filter(r => !r.test), lead = real[0] ?? rows[0];
    const f = sight(fp, make, lead, unit);
    if (real.length > 1) f.events += real.length - 1;
    for (const r of rows.slice(1)) if (r.test) f.testState = newer(f.testState, versionOf(r)); else f.state = newer(f.state, versionOf(r));
    if (!real.length) f.tests += rows.length - 1;
  };
  const steps = byInstall('onboarding_step'), finished = byInstall('onboarding_finished');
  for (const [install, rows] of steps) {
    const days = new Map();
    for (const r of rows.filter(x => x.step === 'welcome')) (days.get(dayOf(r.t)) ?? days.set(dayOf(r.t), []).get(dayOf(r.t))).push(r);
    for (const [day, w] of days) if (w.length >= plan.onboardingLoop.welcomes)
      sightMany('onboarding_step:onboarding-loop', derived('onboarding_step:onboarding-loop', 'Setup guide starts over and over',
        `One install reached the welcome step ${plan.onboardingLoop.welcomes} or more times on one day.`), w, `day:${install}:${day}`);
    const first = rows[0].t, by = first + plan.onboardingLeft.hours * HOUR;
    if (now >= by && !(finished.get(install) ?? []).some(x => x.t >= first && x.t <= by))
      sightMany('onboarding_step:onboarding-left', derived('onboarding_step:onboarding-left', 'Setup guide left unfinished',
        `An install took setup steps and did not finish the guide within ${plan.onboardingLeft.hours} hours.`), [rows.at(-1)], `install:${install}`);
  }
  // No stall is derived from daily summaries: their "ready" count holds blocked, held and off-lane tickets, so a board with nothing
  // it may start read as stalled (live, 2026-12-14). The engine's idle report runs the planner and is the stall finding.
  for (const [install, rows] of byInstall('daily_usage')) {
    const { medianMinutes, runs } = plan.slowRuns;
    for (const r of rows) if (num(r.run_median_ms) > medianMinutes * 60_000 && num(r.runs) >= runs && num(r.done_24h) === 0)
      sightMany('daily_usage:slow-runs', derived('daily_usage:slow-runs', 'Runs take hours and nothing is done',
        `The middle run of the last 24 hours took over ${medianMinutes} minutes, of ${runs} or more runs, and no ticket was done.`), [r], `day:${install}:${dayOf(r.t)}`);
  }

  return [...found.values()].map(f => {
    const measure = f.daily || PER_DAY.has(f.kind) ? f.units.size : f.events;
    // The install ids go with the counts, so a group of findings counts each install once (src/watch.mjs totalOf).
    const impact = { installs: f.installs.size, events: f.events + (f.shown ?? 0), tests: f.tests, ids: [...f.installs].map(String).sort() };
    const fix = f.cause
      ? `Fix: change ${f.cause.function} in ${f.cause.file}${f.cause.connector ? ` (the ${f.cause.connector} connector)` : ''} so this ${f.kind} no longer happens there.`
      : 'Fix: no cause place is reported. Reproduce it on the owner\'s factory first; its log and database name the place to change.';
    const { repos } = plan, app = f.cause ? repos.appPlaces.some(p => f.cause.file.startsWith(p)) : f.side === 'app';
    // The kind, the fix and the impact are what the owner's question gives; the Repository line sends a fix ticket to its code place.
    const detail = [`Fault kind: ${f.kind}.`, f.what, `Impact: ${impact.installs} install${impact.installs === 1 ? '' : 's'}, ${impact.events} event${impact.events === 1 ? '' : 's'} in ${plan.days} days${impact.tests ? ` (${impact.tests} test event${impact.tests === 1 ? '' : 's'} left out)` : ''}.`,
      f.claimed ? `It also explains ${f.claimed} engine stop${f.claimed === 1 ? '' : 's'} the Mac app saw.` : null, fix,
      `Repository: ${app ? repos.app : repos.engine}`].filter(Boolean).join('\n');
    return { fingerprint: f.fingerprint, ...(fps.was(f.fingerprint) ? { was: fps.was(f.fingerprint) } : {}), measure, title: f.title, detail, state: f.state ?? f.testState ?? null, impact };
  }).sort((a, b) => b.measure - a.measure || a.fingerprint.localeCompare(b.fingerprint));
}

// ---- Bad reports -----------------------------------------------------------------------------------------------------------
// A message never leaves the engine: this count is the check that one did not. It reads the reports of the last 24 hours, of every
// version at or after the first one that sent a class or an origin, per sender.
const cmpVersion = (a, b) => (a === b ? 0 : newer(a, b) === a ? 1 : -1);
const propsOf = r => { try { const p = typeof r.props === 'string' ? JSON.parse(r.props) : r.props; return p && typeof p === 'object' ? p : null; } catch { return { '?': 1 }; } };
const NEEDS_CLASS = new Set(['crash', 'uncaught', 'connect']);
// Why one report is bad, or null.
export function badReport(r, plan = PLAN) {
  const props = propsOf(r);
  if (props && refusedProps(r.event, props, plan.posthogKeys ?? [])) return 'property';
  const noClass = !r.cause && (!r.error_name || r.error_name === 'other');
  if (NEEDS_CLASS.has(r.kind) && noClass) return 'class';
  if (r.kind === 'loop' && r.origin === 'none' && !r.cause) return 'loop-cause';
  if ((r.kind === 'loop' || r.kind === 'stuck') && r.origin !== 'none' && noClass) return 'class';
  if (!r.origin || r.origin === 'unplaced') return 'origin';
  if (r.origin === 'ours' && !r.file) return 'origin';
  if (r.origin === 'none' && (r.kind === 'crash' || r.kind === 'uncaught')) return 'origin';
  if (r.file && plan.detectOnly.some(d => d.file === r.file && (!d.function || d.function === r.function))) return 'detect-only';
  return null;
}
const SENDERS = { engine_fault: 'engine', app_fault: 'app' };
/**
 * The bad-report count of one look: { count, senders: { engine: { first }, app: { first } } }. `first` is the first version that sent
 * a class or an origin (null: none has arrived). A report counts once; each finding whose reports hold two class and place pairs adds 1.
 */
export function reportCount(faultRows, { now = Date.now(), plan = PLAN } = {}) {
  const rows = rowsOf(faultRows).filter(r => SENDERS[r.event] && r.kind), senders = {};
  for (const [ev, name] of Object.entries(SENDERS)) {
    let first = null;
    for (const r of rows) if (r.event === ev && isClassed(r) && r.app_version && (!first || cmpVersion(r.app_version, first) < 0)) first = r.app_version;
    senders[name] = { first };
  }
  const from = now - (plan.reports?.hours ?? 24) * HOUR, fps = fingerprints(rows, plan.detectOnly), pairs = new Map();
  let count = 0;
  const groups = new Map(); // fingerprint + reason -> the bad group, so a person can see which watcher groups fail
  for (const r of rows) {
    const first = senders[SENDERS[r.event]].first;
    if (!first || r.t < from || r.t > now || !r.app_version || cmpVersion(r.app_version, first) < 0) continue;
    const why = badReport(r, plan);
    if (why) {
      count++;
      const fingerprint = r.event === 'app_fault' && r.kind === 'shown' ? `app_fault:shown:${r.function ?? 'unknown'}` : baseOf(r, plan.detectOnly).fp;
      groups.set(`${fingerprint} ${why}`, { fingerprint, why });
    }
    if (r.event === 'app_fault' && (r.kind === 'shown' || r.kind === 'engine_crash')) continue;
    if (!isClassed(r)) continue;
    const fp = baseOf(r, plan.detectOnly).fp; // the finding the reports had before they took a class
    (pairs.get(fp) ?? pairs.set(fp, new Set()).get(fp)).add(`${classOf(r) ?? ''}|${r.file ?? ''}#${r.function ?? ''}`);
  }
  for (const [fingerprint, set] of pairs) if (set.size > 1) { count++; groups.set(`${fingerprint} two-places`, { fingerprint, why: 'two-places' }); }
  return { count, senders, groups: [...groups.values()].slice(0, 200) };
}
export const REPORTS_KEY = 'reports:last';
// What each reason of a bad group says is missing.
const WHY = { class: 'no cause class', 'loop-cause': 'no cause', origin: 'no place and no stated reason for none', property: 'a property its event does not list', 'detect-only': 'a place that only detects', 'two-places': 'two different class and place pairs' };
/** What faults --reports prints: the count alone on the first line, then one line per bad group: its fingerprint and what is missing. */
export function reportsLines(db, { plan = PLAN } = {}) {
  let last = null;
  try { last = db.kvJson(REPORTS_KEY); } catch {}
  const lines = (last?.groups ?? []).map(g => `${g.fingerprint} ${WHY[g.why] ?? g.why}`);
  if (!last) lines.push('no look has read PostHog yet');
  else {
    if (last.count > 0 && !(Array.isArray(last.groups) && last.groups.length)) lines.push('groups not listed: the stored look holds a count but no list of groups; the next look that reads PostHog lists them');
    for (const [name, s] of Object.entries(last.senders ?? {})) if (!s?.first) lines.push(`sender:${name} no report with a cause class or a place has arrived yet`);
    if (db.now() - last.at > (plan.reports?.lookStaleHours ?? 8) * HOUR) lines.push('look: the last look that read PostHog is older than 8 hours');
  }
  return [String(reportsNow(db, { plan })), ...lines];
}
/** What faults --reports prints: the stored number, plus 1 for each sender with no classed report yet, plus 1 for a look older than 8 hours. */
export function reportsNow(db, { plan = PLAN } = {}) {
  let last = null;
  try { last = db.kvJson(REPORTS_KEY); } catch {}
  if (!last) return 1 + Object.keys(SENDERS).length;
  const stale = db.now() - last.at > (plan.reports?.lookStaleHours ?? 8) * HOUR;
  return (last.count ?? 0) + Object.values(last.senders ?? {}).filter(s => !s?.first).length + (stale ? 1 : 0);
}

// ---- The count on its own clock ----------------------------------------------------------------------------------------------
// The bad-report count must not depend on the watcher ticket: a person may stop it, and `faults --reports` would then never leave
// "no look has read PostHog yet". This read runs on the engine's clock with no agent. It reads the faults the way the look does,
// stores REPORTS_KEY with reportCount, and makes no finding, ticket or question. It reads the vault item the watcher ticket names,
// whatever the ticket's state: stopping the watcher stops its filing, not this check.
export const COUNT_EVERY = HOUR;
export async function readReportCount({ db, adapters = {}, fetchFn = globalThis.fetch, now = db.now(), every = COUNT_EVERY }) {
  let last = null;
  try { last = db.kvJson(REPORTS_KEY); } catch {}
  if (last?.at != null && now - last.at < every) return null;
  const ticket = db.tickets().find(t => t.job === JOB && /^\s*[-*]?\s*Vault item:/im.test(t.body ?? ''));
  if (!ticket || ticket.intent === 'open') return null; // an open watcher stores the count with each look
  const w = watcherOf(ticket.body), read = adapters.agent?.secrets;
  if (typeof read !== 'function') throw fatal('the agent adapter cannot read vault items, so the report count cannot read PostHog');
  const { POSTHOG_READ_KEY: key, POSTHOG_PROJECT_ID: project } = await read([
    { env: 'POSTHOG_READ_KEY', vault: w.vault, item: w.item, field: PLAN.fields.key },
    { env: 'POSTHOG_PROJECT_ID', vault: w.vault, item: w.item, field: PLAN.fields.project }]);
  const faults = await hogql(fetchFn, { host: PLAN.host, project, key }, queries().faults);
  const stored = { ...reportCount(faults, { now }), at: db.now() };
  db.kvJson(REPORTS_KEY, stored);
  return stored;
}

// ---- The look ------------------------------------------------------------------------------------------------------------
// A ticket id in a line, also when the tracker wrote it as a link; else the line's first word.
const idOf = v => (v == null ? null : /\b[A-Za-z][A-Za-z0-9]*-\d+\b/.exec(v)?.[0] ?? v.split(/\s+/)[0]);

/** What the watcher ticket names: { vault, item, fixOutcome, lookMinutes }, from its lines; throws when the vault item is missing. */
export function watcherOf(body = '') {
  const line = k => new RegExp(`^\\s*[-*]?\\s*${k}:\\s*(.+?)\\s*$`, 'im').exec(body)?.[1] ?? null;
  const vi = line('Vault item'), at = vi?.indexOf(' / ') ?? -1;
  if (at < 1) throw fatal('the watcher names no "Vault item: <vault> / <item>" line, so it cannot read PostHog');
  const every = /^(\d+(?:\.\d+)?)\s*(hours?|h|minutes?|min|m)$/i.exec(line('Look every') ?? '');
  const lookMinutes = every ? Math.round(Number(every[1]) * (/^h/i.test(every[2]) ? 60 : 1)) : PLAN.lookMinutes;
  return { vault: vi.slice(0, at).trim(), item: vi.slice(at + 3).trim(), fixOutcome: idOf(line('Fix outcome')), lookMinutes };
}

// One HogQL query: the rows as objects keyed by column. A refused or failed read is transient: the look tries again, and the
// missed-look alarm asks the owner when the looks keep failing.
async function hogql(fetchFn, { host, project, key }, query) {
  let res;
  try {
    res = await fetchFn(`${host.replace(/\/+$/, '')}/api/projects/${encodeURIComponent(project)}/query/`, {
      method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query: { kind: 'HogQLQuery', query } }), signal: AbortSignal.timeout(60_000) });
  } catch (e) { throw Object.assign(new Error(`PostHog could not be reached: ${e.message}`), { kind: 'transient' }); }
  if (!res.ok) {
    const body = await res.text?.().then(t => String(t ?? '').slice(0, 200), () => '') ?? '';
    throw Object.assign(new Error(`PostHog answered ${res.status} to the watcher's query${body ? `: ${body}` : ''}`), { kind: res.status === 401 || res.status === 403 ? 'fatal' : 'transient' });
  }
  const j = await res.json();
  const cols = j.columns ?? [];
  return (j.results ?? []).map(r => (Array.isArray(r) ? Object.fromEntries(cols.map((c, i) => [c, r[i]])) : r));
}

/**
 * The code step `posthog.look`: read the watcher's vault item, query PostHog, and answer as an outcome review that waits: every
 * Done-when line waits for the next look, the findings go in `seen`, and the fix outcome is named.
 */
export async function posthogLook({ db, ticket, step = {}, adapters = {}, fetchFn = globalThis.fetch, now = db.now() }) {
  const w = watcherOf(ticket.body);
  const read = adapters.agent?.secrets;
  if (typeof read !== 'function') throw fatal('the agent adapter cannot read vault items, so the watcher cannot read PostHog');
  const { POSTHOG_READ_KEY: key, POSTHOG_PROJECT_ID: project } = await read([
    { env: 'POSTHOG_READ_KEY', vault: w.vault, item: w.item, field: PLAN.fields.key },
    { env: 'POSTHOG_PROJECT_ID', vault: w.vault, item: w.item, field: PLAN.fields.project }]);
  const days = step.with?.days ?? PLAN.days, q = queries(days), at = { host: step.with?.host ?? PLAN.host, project, key };
  const [faults, usage] = [await hogql(fetchFn, at, q.faults), await hogql(fetchFn, at, q.usage)];
  const seen = findingsOf(faults, usage, { now, plan: { ...PLAN, days } });
  // Stored only after both reads answered: a failed look keeps the old number and the old time.
  db.kvJson(REPORTS_KEY, { ...reportCount(faults, { now }), at: db.now() });
  const lines = db.lines(ticket.id);
  if (!lines.length) throw fatal('the watcher has no Done-when line to wait on');
  // The questions open from before grouping close first, so their findings count as new reports to group.
  regroupOnce(db, ticket.id, adapters.tracker?.name);
  const real = faults.filter(r => !isTest(r.is_test)).length;
  const capped = [faults, usage].some(rows => rows.length >= ROW_CAP);
  const value = `${seen.length} finding${seen.length === 1 ? '' : 's'}; ${real} real fault report${real === 1 ? '' : 's'} in ${days} days${capped ? `; capped read: a query returned ${ROW_CAP} rows, so the oldest events may be missing` : ''}`;
  return { status: 'done', verdict: 'wait', result: `Looked at PostHog: ${value}.`, ...(w.fixOutcome ? { fixOutcome: w.fixOutcome } : {}),
    lines: lines.map(l => ({ line: l.line, result: 'wait', next: w.lookMinutes, value, method: `PostHog engine_fault, app_fault and usage events of the last ${days} days, grouped by the triage plan; test events add no impact` })),
    seen, ran: ranOf(usage), ...groupContext(db, ticket.id, seen) };
}
