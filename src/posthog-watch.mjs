// The PostHog watcher: a look on a timer (never an event) that reads Outcome Factory's fault reports and usage events from PostHog
// and gives each fault one finding, by the approved triage plan, for the outcome watch (src/watch.mjs) to keep and ask about.
// - Report kinds (engine_fault, app_fault): fingerprint = event + kind + place (file#function, + connector for connect, + step for
//   app onboarding); the line and the version are left out. A report from a place that only detects (posthog-watch.json), or with
//   no function, is an evidence finding: event + kind. `shown` is one finding per message (its function).
// - An engine death (app engine_crash, and the showDown message) is one evidence finding, unless an engine crash or uncaught report
//   of the same install after it claims it: then it joins that report's finding as impact. It counts once the install started again.
// - Derived kinds read usage events: an onboarding loop, setup left unfinished, a stall and slow runs.
// - Measure = real events; real install-days for loop, stuck and the derived kinds (a run that stays open reports at each launch).
//   Impact = real installs and events. A test event (is_test) makes a finding like a real one, but adds 0 to its measure and impact.
//   The planted crash (a place in the plan's `planted`) is marked `planted` in its impact: its test events alone still ask.
// The watcher ticket names what it reads and where it files, one line each in its text:
//   Vault item: <vault> / <item>    (its fields "read key" and "project id"; the vault must be one the config allows)
//   Fix outcome: <id>
//   Look every: <n> hours           (or minutes; 4 hours when not given)
import { readFileSync } from 'node:fs';
import { regroupOnce, groupContext } from './watch.mjs';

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

const HOUR = 3_600_000, DAY = 24 * HOUR;
const fatal = m => Object.assign(new Error(m), { kind: 'fatal' });

// ---- The queries (HogQL). One row per event; all grouping is done here, so recorded answers test it whole. -----------------
export const queries = (days = PLAN.days) => ({
  faults: `SELECT event, toString(timestamp) AS at, distinct_id AS install, properties.is_test AS is_test, properties.kind AS kind,
  properties.file AS file, properties.function AS function, properties.connector AS connector, properties.step AS step,
  properties.mac_version AS mac_version, properties.app_version AS app_version
FROM events WHERE timestamp > now() - INTERVAL ${days} DAY AND event IN ('engine_fault', 'app_fault')
ORDER BY timestamp LIMIT 50000`,
  usage: `SELECT event, toString(timestamp) AS at, distinct_id AS install, properties.is_test AS is_test, properties.step AS step,
  properties.engine_up AS engine_up, properties.paused AS paused, properties.tickets.by_stage.ready AS ready,
  properties.tickets.by_stage.done AS done, properties.slots.used AS slots_used, properties.timings_24h.run_median_ms AS run_median_ms,
  properties.timings_24h.runs_measured AS runs, properties.delivery.done_24h AS done_24h, properties.app_version AS app_version
FROM events WHERE timestamp > now() - INTERVAL ${days} DAY
  AND event IN ('onboarding_step', 'onboarding_finished', 'daily_usage', 'app_opened', 'engine_started')
ORDER BY timestamp LIMIT 50000`,
});

// ---- Rows to findings ----------------------------------------------------------------------------------------------------
const isTest = v => v === true || v === 1 || String(v).toLowerCase() === 'true';
const yes = v => v === true || v === 1 || String(v).toLowerCase() === 'true';
const num = v => (v == null || v === '' ? null : Number(v));
const timeOf = s => { const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(String(s)) ? String(s) : `${String(s).replace(' ', 'T')}Z`); return Number.isFinite(t) ? t : 0; };
const dayOf = t => new Date(t).toISOString().slice(0, 10);
const vparts = v => String(v).split('.').map(Number);
const newer = (a, b) => { if (!b) return a; if (!a) return b; const x = vparts(a), y = vparts(b); for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0) ? a : b; return a; };
const versionOf = r => (r.event === 'engine_fault' ? r.mac_version : r.app_version) || null;
const rowsOf = list => list.map(r => ({ ...r, test: isTest(r.is_test), t: timeOf(r.at) })).sort((a, b) => a.t - b.t);

// A report's cause place, or null when it has none: no function, or a place that only detects, times or catches.
export function causePlace(r, detectOnly = PLAN.detectOnly) {
  if (!r.file || !r.function) return null;
  return detectOnly.some(d => d.file === r.file && (!d.function || d.function === r.function)) ? null : `${r.file}#${r.function}`;
}

const SENDER = { engine_fault: 'Engine', app_fault: 'Mac app' };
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
  const symptoms = [];
  for (const r of faults) {
    const sender = SENDER[r.event];
    if (!sender || !r.kind) continue;
    if (r.event === 'app_fault' && (r.kind === 'engine_crash' || (r.kind === 'shown' && /(^|\.)showDown$/.test(r.function ?? '')))) { symptoms.push(r); continue; }
    if (r.event === 'app_fault' && r.kind === 'shown') {
      const msg = r.function ?? 'unknown';
      sight(`app_fault:shown:${msg}`, () => ({ kind: 'shown', side: 'app', title: `Mac app shows an error: ${msg}`, cause: null, what: `The Mac app showed the error message of ${msg}${r.file ? ` (${r.file})` : ''}.` }), r);
      continue;
    }
    const place = causePlace(r, plan.detectOnly);
    const extra = r.kind === 'connect' && r.connector ? `:${r.connector}` : r.event === 'app_fault' && r.kind === 'onboarding' && r.step ? `:${r.step}` : '';
    const fp = place ? `${r.event}:${r.kind}:${place}${extra}` : `${r.event}:${r.kind}`;
    sight(fp, () => ({ kind: r.kind, side: r.event === 'app_fault' ? 'app' : 'engine', title: `${sender} ${r.kind}${place ? ` in ${r.function}` : ''}${extra ? ` (${extra.slice(1)})` : ''}`,
      cause: place ? { file: r.file, function: r.function, connector: r.kind === 'connect' ? r.connector : undefined } : null,
      what: `${sender} reported the fault kind ${r.kind}${place ? ` at ${r.file}, function ${r.function}` : r.file ? ` from ${r.file}${r.function ? ` (${r.function})` : ''}, a place that only detects it` : ''}.` }),
    r, PER_DAY.has(r.kind) ? `day:${r.install}:${dayOf(r.t)}` : undefined);
  }

  // Engine deaths: claimed by the next engine crash or uncaught report of the same install, before its next death.
  const engineReports = faults.filter(r => r.event === 'engine_fault' && ['crash', 'uncaught'].includes(r.kind));
  const starts = usage.filter(r => r.event === 'app_opened' || r.event === 'engine_started');
  for (const s of symptoms) {
    const nextDeath = symptoms.find(x => x.install === s.install && x.t > s.t && x.kind === s.kind)?.t ?? Infinity;
    const claim = engineReports.find(r => r.install === s.install && r.t > s.t && r.t < nextDeath);
    if (claim) {
      const place = causePlace(claim, plan.detectOnly);
      const f = found.get(place ? `engine_fault:${claim.kind}:${place}` : `engine_fault:${claim.kind}`);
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
  const idle = faults.filter(r => r.event === 'engine_fault' && r.kind === 'idle');
  for (const [install, rows] of byInstall('daily_usage')) {
    const { summaries, hours, doneUpBy } = plan.stall, stallDays = new Set();
    for (let i = 0; i + summaries <= rows.length; i++) {
      const w = rows.slice(i, i + summaries), a = w[0], z = w.at(-1);
      const stalled = w.every(r => yes(r.engine_up) && !yes(r.paused) && num(r.ready) > 0 && num(r.slots_used) === 0)
        && z.t - a.t >= hours * HOUR && num(z.done) != null && num(a.done) != null && num(z.done) - num(a.done) <= doneUpBy;
      if (!stalled || stallDays.has(dayOf(z.t))) continue;
      stallDays.add(dayOf(z.t));
      if (idle.some(r => r.install === install && r.t >= a.t && r.t <= z.t)) continue; // an idle report in its span: it joins idle
      sightMany('daily_usage:stall', derived('daily_usage:stall', 'Engine stalls with ready work',
        `${summaries} daily summaries in a row over ${hours} hours or more: the engine up and not paused, ready work, no slot used, and at most ${doneUpBy} ticket done.`), w, `day:${install}:${dayOf(z.t)}`);
    }
    const { medianMinutes, runs } = plan.slowRuns;
    for (const r of rows) if (num(r.run_median_ms) > medianMinutes * 60_000 && num(r.runs) >= runs && num(r.done_24h) === 0)
      sightMany('daily_usage:slow-runs', derived('daily_usage:slow-runs', 'Runs take hours and nothing is done',
        `The middle run of the last 24 hours took over ${medianMinutes} minutes, of ${runs} or more runs, and no ticket was done.`), [r], `day:${install}:${dayOf(r.t)}`);
  }

  return [...found.values()].map(f => {
    const measure = f.daily || PER_DAY.has(f.kind) ? f.units.size : f.events;
    const planted = !!f.cause && (plan.planted ?? []).some(p => p.file === f.cause.file && p.function === f.cause.function);
    const impact = { installs: f.installs.size, events: f.events + (f.shown ?? 0), tests: f.tests, ...(planted ? { planted: true } : {}) };
    const fix = f.cause
      ? `Fix: change ${f.cause.function} in ${f.cause.file}${f.cause.connector ? ` (the ${f.cause.connector} connector)` : ''} so this ${f.kind} no longer happens there.`
      : 'Fix: no cause place is reported. Reproduce it on the owner\'s factory first; its log and database name the place to change.';
    const { repos } = plan, app = f.cause ? repos.appPlaces.some(p => f.cause.file.startsWith(p)) : f.side === 'app';
    // The kind, the fix and the impact are what the owner's question gives; the Repository line sends a fix ticket to its code place.
    const detail = [`Fault kind: ${f.kind}.`, f.what, `Impact: ${impact.installs} install${impact.installs === 1 ? '' : 's'}, ${impact.events} event${impact.events === 1 ? '' : 's'} in ${plan.days} days${impact.tests ? ` (${impact.tests} test event${impact.tests === 1 ? '' : 's'} left out)` : ''}.`,
      f.claimed ? `It also explains ${f.claimed} engine stop${f.claimed === 1 ? '' : 's'} the Mac app saw.` : null, fix,
      `Repository: ${app ? repos.app : repos.engine}`].filter(Boolean).join('\n');
    return { fingerprint: f.fingerprint, measure, title: f.title, detail, state: f.state ?? f.testState ?? null, impact };
  }).sort((a, b) => b.measure - a.measure || a.fingerprint.localeCompare(b.fingerprint));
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
  if (!res.ok) throw Object.assign(new Error(`PostHog answered ${res.status} to the watcher's query`), { kind: res.status === 401 || res.status === 403 ? 'fatal' : 'transient' });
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
  const lines = db.lines(ticket.id);
  if (!lines.length) throw fatal('the watcher has no Done-when line to wait on');
  // The questions open from before grouping close first, so their findings count as new reports to group.
  regroupOnce(db, ticket.id, adapters.tracker?.name);
  const real = faults.filter(r => !isTest(r.is_test)).length;
  const value = `${seen.length} finding${seen.length === 1 ? '' : 's'}; ${real} real fault report${real === 1 ? '' : 's'} in ${days} days`;
  return { status: 'done', verdict: 'wait', result: `Looked at PostHog: ${value}.`, ...(w.fixOutcome ? { fixOutcome: w.fixOutcome } : {}),
    lines: lines.map(l => ({ line: l.line, result: 'wait', next: w.lookMinutes, value, method: `PostHog engine_fault, app_fault and usage events of the last ${days} days, grouped by the triage plan; test events add no impact` })),
    seen, ...groupContext(db, ticket.id, seen) };
}
