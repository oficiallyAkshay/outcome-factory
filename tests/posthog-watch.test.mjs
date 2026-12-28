// The PostHog watcher (src/posthog-watch.mjs) on recorded PostHog answers: each fault kind of the triage plan becomes one finding
// with its fingerprint and measure, test events make findings but add nothing to installs and events, and the watcher runs on the
// engine every 4 hours under the outcome watch, so a look missed while the engine was down raises the missed-look question.
// All installs, keys and ids here are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { findingsOf, watcherOf, posthogLook, POSTHOG_RUNBOOK, JOB } from '../src/posthog-watch.mjs';

const HOUR = 3_600_000, MIN = 60_000, T0 = Date.UTC(2026, 11, 12, 12);
const at = ms => new Date(ms).toISOString().replace('T', ' ').replace('Z', '000');
const H = h => at(T0 - h * HOUR); // h hours before the look

// Recorded answers of the two queries, as PostHog's query API gives them: { columns, results }.
const FAULT_COLS = ['event', 'at', 'install', 'is_test', 'kind', 'file', 'function', 'connector', 'step', 'mac_version', 'app_version'];
const USAGE_COLS = ['event', 'at', 'install', 'is_test', 'step', 'engine_up', 'paused', 'ready', 'done', 'slots_used', 'run_median_ms', 'runs', 'done_24h', 'app_version'];
const fault = (event, h, install, kind, file = null, fn = null, more = {}) => ({ event, at: H(h), install, is_test: null, kind, file, function: fn, connector: null, step: null, mac_version: event === 'engine_fault' ? '0.26.10' : null, app_version: event === 'app_fault' ? '0.26.10' : '0.3.0', ...more });
const usage = (event, h, install, more = {}) => ({ event, at: H(h), install, is_test: null, step: null, engine_up: null, paused: null, ready: null, done: null, slots_used: null, run_median_ms: null, runs: null, done_24h: null, app_version: '0.26.10', ...more });
const summary = (h, install, more) => usage('daily_usage', h, install, { engine_up: true, paused: false, ready: 244, slots_used: 0, done: 1266, ...more });

const FAULTS = [
  // Engine: a cause place, or a place that only detects (src/faults.mjs).
  fault('engine_fault', 50, 'inst-a', 'crash', 'src/engine.mjs', 'tick'),
  fault('engine_fault', 49, 'inst-a', 'uncaught', 'src/router.mjs', 'schedule'),
  fault('engine_fault', 30, 'inst-a', 'loop', 'src/faults.mjs', 'Object.watch'),
  fault('engine_fault', 29, 'inst-a', 'loop', 'src/faults.mjs', 'Object.watch'), // the same open run, the same day: one sighting
  fault('engine_fault', 28, 'inst-a', 'loop', 'src/faults.mjs', 'Object.watch'),
  fault('engine_fault', 2, 'inst-a', 'loop', 'src/faults.mjs', 'Object.watch'), // the next day: a second sighting
  fault('engine_fault', 20, 'inst-b', 'stuck', 'src/faults.mjs', 'Object.watch'),
  fault('engine_fault', 19, 'inst-b', 'idle', 'src/faults.mjs', 'here'),
  fault('engine_fault', 18, 'inst-b', 'slow', 'src/faults.mjs', 'here'),
  fault('engine_fault', 17, 'inst-b', 'connect', 'adapters/tracker/linear.mjs', 'pull', { connector: 'linear' }),
  // Mac app.
  fault('app_fault', 40, 'inst-a', 'crash', 'mac/main.swift', 'AppDelegate.launch'),
  fault('app_fault', 39, 'inst-a', 'uncaught', 'web/app.js', 'render'),
  fault('app_fault', 38, 'inst-a', 'shown', 'web/views/status.js', 'pausedHtml'),
  fault('app_fault', 37, 'inst-b', 'onboarding', 'mac/onboarding.swift', 'Onboarding.stepOpened', { step: 'connect' }),
  fault('app_fault', 36, 'inst-a', 'slow', 'mac/faults.swift', 'AppFaults.start'),
  fault('app_fault', 12, 'inst-b', 'slow', 'mac/faults.swift', 'AppFaults.start'),
  // An engine death no engine report claims (the app opened again after it), and its showDown message: one finding.
  fault('app_fault', 10, 'inst-b', 'engine_crash', 'mac/main.swift', 'Engine.exited'),
  fault('app_fault', 10, 'inst-b', 'shown', 'mac/main.swift', 'AppDelegate.showDown'),
  // An engine death the engine's crash report at its next start claims: it joins that crash's finding.
  fault('app_fault', 52, 'inst-a', 'engine_crash', 'mac/main.swift', 'Engine.exited'),
];
const USAGE = [
  usage('app_opened', 9, 'inst-b'),
  // An onboarding loop: 3 welcome steps from one install on one day, finished in time.
  usage('onboarding_step', 47, 'inst-b', { step: 'welcome' }), usage('onboarding_step', 46.9, 'inst-b', { step: 'welcome' }),
  usage('onboarding_step', 46.8, 'inst-b', { step: 'welcome' }), usage('onboarding_finished', 46, 'inst-b'),
  // Setup left unfinished: steps and no onboarding_finished within 24 hours.
  usage('onboarding_step', 60, 'inst-c', { step: 'welcome' }), usage('onboarding_step', 59, 'inst-c', { step: 'connect' }),
  // Daily summaries that read as a stall: 3 over 16 hours, ready tickets, no slot used, 1 ticket done. No finding: see below.
  summary(40, 'inst-a', { done: 1266 }), summary(34, 'inst-a', { done: 1267 }), summary(23.5, 'inst-a', { done: 1267 }),
  // Slow runs: the middle run took 19 hours, 3 runs, none done.
  usage('daily_usage', 15, 'inst-b', { engine_up: true, paused: false, slots_used: 0, run_median_ms: 69_635_646, runs: 3, done_24h: 0 }),
];
const answer = (cols, rows) => ({ columns: cols, results: rows.map(r => cols.map(c => r[c])) });

// fingerprint: [measure, installs, events]
const EXPECTED = {
  'engine_fault:crash:src/engine.mjs#tick': [1, 1, 1],
  'engine_fault:uncaught:src/router.mjs#schedule': [1, 1, 1],
  'engine_fault:loop': [2, 1, 4],
  'engine_fault:stuck': [1, 1, 1],
  'engine_fault:idle': [1, 1, 1],
  'engine_fault:slow': [1, 1, 1],
  'engine_fault:connect:adapters/tracker/linear.mjs#pull:linear': [1, 1, 1],
  'app_fault:crash:mac/main.swift#AppDelegate.launch': [1, 1, 1],
  'app_fault:uncaught:web/app.js#render': [1, 1, 1],
  'app_fault:shown:pausedHtml': [1, 1, 1],
  'app_fault:onboarding:mac/onboarding.swift#Onboarding.stepOpened:connect': [1, 1, 1],
  'app_fault:slow': [2, 2, 2],
  'app_fault:engine-death': [1, 1, 2],
  'onboarding_step:onboarding-loop': [1, 1, 3],
  'onboarding_step:onboarding-left': [1, 1, 1],
  'daily_usage:slow-runs': [1, 1, 1],
};

test('recorded PostHog answers turn each fault kind into one finding with the plan\'s fingerprint and measure', () => {
  const seen = findingsOf(answer(FAULT_COLS, FAULTS).results.map(r => Object.fromEntries(FAULT_COLS.map((c, i) => [c, r[i]]))), USAGE, { now: T0 });
  assert.deepEqual(seen.map(f => f.fingerprint).sort(), Object.keys(EXPECTED).sort(), 'one finding per fault kind, none more');
  for (const f of seen) {
    const [measure, installs, events] = EXPECTED[f.fingerprint];
    assert.equal(f.measure, measure, `${f.fingerprint} measure`);
    assert.deepEqual([f.impact.installs, f.impact.events, f.impact.tests], [installs, events, 0], `${f.fingerprint} impact`);
    assert.match(f.detail, /^Fix: /m, `${f.fingerprint} says how a fix is proposed`);
  }
  const by = Object.fromEntries(seen.map(f => [f.fingerprint, f]));
  assert.equal(by['engine_fault:crash:src/engine.mjs#tick'].state, '0.26.10', 'an engine fault takes the Mac app version');
  assert.match(by['engine_fault:crash:src/engine.mjs#tick'].detail, /Fix: change tick in src\/engine\.mjs/);
  assert.match(by['engine_fault:crash:src/engine.mjs#tick'].detail, /explains 1 engine stop/, 'the claimed engine death joins the crash');
  assert.match(by['engine_fault:loop'].detail, /no cause place/, 'a place that only detects is an evidence finding');
});

test('a stuck report that names its open step is a finding of that step, which says the step and its minutes without progress', () => {
  const rows = [fault('engine_fault', 5, 'inst-a', 'stuck', 'src/faults.mjs', 'Object.watch', { step_kind: 'code', step: 'github.push', idle_minutes: 95 }),
    fault('engine_fault', 4, 'inst-b', 'stuck', 'src/faults.mjs', 'Object.watch', { step_kind: 'agent', idle_minutes: 70 })];
  const by = Object.fromEntries(findingsOf(rows, [], { now: T0 }).map(f => [f.fingerprint, f]));
  assert.deepEqual(Object.keys(by).sort(), ['engine_fault:stuck:agent', 'engine_fault:stuck:code.github.push']);
  assert.match(by['engine_fault:stuck:code.github.push'].detail, /on the job step github\.push with no progress for 95 minutes/);
  assert.match(by['engine_fault:stuck:agent'].detail, /on a step of kind agent with no progress for 70 minutes/);
});

// The stage count "ready" holds blocked, held, unplaced and off-lane tickets too, so daily summaries cannot tell a stall from a
// board with nothing it may start (live, 2026-12-14: 353 ready, 0 slots used for 2 days, and the planner picked nothing). Only the
// engine's own idle report, which runs the planner, is a stall.
test('daily summaries with ready tickets and no slot used make no stall finding: the engine idle report is the stall', () => {
  const rows = [0, 6, 12, 18, 24, 30, 36, 42, 48].map(h => summary(60 - h, 'inst-a', { ready: 353, done: 1517 }));
  assert.deepEqual(findingsOf([], rows, { now: T0 }).map(f => f.fingerprint), []);
});

test('test events make the same findings but add 0 to installs and events', () => {
  const tests = FAULTS.map(r => ({ ...r, is_test: true })), testUsage = USAGE.map(r => ({ ...r, is_test: 'true' }));
  const seen = findingsOf(tests, testUsage, { now: T0 });
  assert.deepEqual(seen.map(f => f.fingerprint).sort(), Object.keys(EXPECTED).sort(), 'every kind is still found');
  for (const f of seen) {
    assert.equal(f.impact.installs, 0, `${f.fingerprint} installs`);
    assert.equal(f.impact.events, 0, `${f.fingerprint} events`);
    assert.equal(f.measure, 0, `${f.fingerprint} measure`);
    assert.ok(f.impact.tests > 0, `${f.fingerprint} counts its test events apart`);
  }
  // Mixed: one real and one test report of the same fault count the real one only.
  const mixed = findingsOf([FAULTS[0], { ...FAULTS[0], install: 'inst-t', is_test: true }], [], { now: T0 });
  assert.deepEqual(mixed.map(f => [f.measure, f.impact.installs, f.impact.events, f.impact.tests]), [[1, 1, 1, 1]]);
});

test('the watcher ticket names its vault item, its fix outcome and its 4-hour looks', () => {
  assert.deepEqual(watcherOf('Goal\nVault item: Vault / Some item (US)\nFix outcome: F-12\nLook every: 4 hours\n'),
    { vault: 'Vault', item: 'Some item (US)', fixOutcome: 'F-12', lookMinutes: 240 });
  assert.equal(watcherOf('Vault item: V / I').lookMinutes, 240, '4 hours when not given');
  assert.equal(watcherOf('Vault item: V / I\nFix outcome: [F-12](https://tracker.example/team/issue/F-12/fix-it)').fixOutcome, 'F-12', 'a fix outcome the tracker wrote as a link');
  assert.equal(watcherOf('Vault item: V / I\nFix outcome: https://tracker.example/issue/F-12/fix').fixOutcome, 'F-12');
  assert.equal(watcherOf('Vault item: V / I\nLook every: 90 minutes').lookMinutes, 90);
  assert.throws(() => watcherOf('no item'), /Vault item/);
});

// A watcher W on the engine, its fix outcome F, PostHog answering from the recordings.
function install() {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  const calls = [], reads = [];
  const fetch = async (url, opts) => {
    calls.push({ url, auth: opts.headers.authorization, query: JSON.parse(opts.body).query.query });
    if (clock.down) throw new Error('offline');
    const q = JSON.parse(opts.body).query.query;
    return { ok: true, status: 200, json: async () => (q.includes("'engine_fault'") ? answer(FAULT_COLS, clock.faultRows ?? FAULTS) : answer(USAGE_COLS, USAGE)) };
  };
  let n = 0;
  const tracker = { name: 'fake', create: async t => ({ id: `N-${++n}`, title: t.title, body: t.body, parent: t.parent, blockers: [], job: t.job ?? 'build', ...(t.kind ? { kind: t.kind } : {}) }) };
  const agent = { run: async () => ({ status: 'done', result: 'met', verdict: 'met', lines: [{ line: 1, result: 'met' }] }),
    secrets: async list => { reads.push(list); return { POSTHOG_READ_KEY: 'made-up-read-key', POSTHOG_PROJECT_ID: '424242' }; } };
  const adapters = { agent, tracker, fetch };
  const engine = () => { const { code, waits } = builtins(adapters); return createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 2 }], slots: 2, runbooks: { [JOB]: POSTHOG_RUNBOOK }, code, waits, adapters }); };
  db.upsertTicket({ id: 'F', source: 's', job: 'review', intent: 'open', title: 'Fix what PostHog finds', body: 'Fix\n\n## Done when\n- Each picked finding is fixed' });
  db.upsertTicket({ id: 'W', source: 's', job: JOB, intent: 'open', title: 'Watch PostHog',
    body: 'Watch PostHog.\nVault item: Vault / Analytics item\nFix outcome: F\nLook every: 4 hours\n\n## Done when\n- No fault is seen for 30 days' });
  const pass = async (c, k = 4) => { for (let i = 0; i < k; i++) { await c.tick(); await c.settle(); } };
  return { db, clock, calls, reads, engine, pass };
}

test('the watcher looks on the engine, keeps one finding per kind, names its fix outcome and looks again in 4 hours', async () => {
  const { db, calls, reads, engine, pass } = install();
  await pass(engine());
  assert.deepEqual(reads[0].map(s => [s.vault, s.item, s.field]), [['Vault', 'Analytics item', 'read key'], ['Vault', 'Analytics item', 'project id']], 'it reads only the item it names');
  assert.equal(calls.length, 2, 'two queries a look');
  assert.equal(calls[0].url, 'https://us.posthog.com/api/projects/424242/query/');
  assert.equal(calls[0].auth, ['Bearer', 'made-up-read-key'].join(' '));
  assert.equal(db.runsOf('W').at(-1).state, 'done');
  assert.deepEqual(db.findings('W').map(f => f.fingerprint).sort(), Object.keys(EXPECTED).sort());
  assert.equal(db.lines('W')[0].state, 'wait');
  assert.equal(db.lines('W')[0].next, T0 + 240 * MIN, 'the next look is 4 hours out');
  assert.equal(db.children('F').filter(t => t.kind === 'gate').length, Object.keys(EXPECTED).length, 'each new finding is asked under the fix outcome');
});

test('both queries read newest first, and a read that fills the cap says so in the look', async () => {
  for (const q of Object.values(queries())) assert.match(q, /ORDER BY timestamp DESC LIMIT 50000$/, 'the cap cuts the oldest rows, not the newest');
  const { db } = install();
  const rows = Array.from({ length: 50000 }, (_, i) => fault('engine_fault', 3 + (i % 5) / 10, 'i1', 'crash', 'src/engine.mjs', 'tick'));
  const fetchFn = async (url, opts) => ({ ok: true, status: 200, json: async () => (JSON.parse(opts.body).query.query.includes("'engine_fault'") ? answer(FAULT_COLS, rows) : answer(USAGE_COLS, USAGE)) });
  const adapters = { agent: { secrets: async () => ({ POSTHOG_READ_KEY: 'made-up-read-key', POSTHOG_PROJECT_ID: '424242' }) } };
  const out = await posthogLook({ db, ticket: db.ticket('W'), adapters, fetchFn, now: T0 });
  assert.match(out.lines[0].value, /capped read: a query returned 50000 rows/, 'the look names a capped read');
  const small = await posthogLook({ db, ticket: db.ticket('W'), adapters, fetchFn: async (u, o) => fetchFn(u, o).then(r => ({ ...r, json: async () => answer(FAULT_COLS, FAULTS) })), now: T0 });
  assert.doesNotMatch(small.lines[0].value, /capped/, 'a read under the cap says nothing');
});

test('a refused PostHog read keeps the first 200 characters of the answer body in its error', async () => {
  const { db } = install();
  const body = 'Cannot filter the whole properties column. ' + 'x'.repeat(300);
  const fetchFn = async () => ({ ok: false, status: 400, text: async () => body, json: async () => ({}) });
  const adapters = { agent: { secrets: async () => ({ POSTHOG_READ_KEY: 'made-up-read-key', POSTHOG_PROJECT_ID: '424242' }) } };
  await assert.rejects(posthogLook({ db, ticket: db.ticket('W'), adapters, fetchFn, now: T0 }), e => {
    assert.match(e.message, /answered 400/);
    assert.ok(e.message.includes(body.slice(0, 200)) && !e.message.includes(body.slice(0, 201)));
    assert.equal(e.kind, 'transient');
    return true; });
});

test('a look missed while the engine was down raises one board question naming the watcher, 4 hours past the missed look', async () => {
  const { db, clock, engine, pass } = install();
  await pass(engine());
  clock.down = true; // PostHog cannot be reached from here on, and the engine stops
  clock.now = T0 + 240 * MIN + 240 * MIN; // the look due at +4 h was missed; 4 hours past it
  const c = engine();
  await c.tick();
  assert.equal(db.entries('W', 'question').length, 0, 'not yet: exactly one interval late');
  clock.now += MIN;
  await c.tick();
  const q = db.entries('W', 'question');
  assert.equal(q.length, 1, 'one question');
  assert.match(q[0].body.text, /Watcher W has had no good look since 2026-12-12 12:00 UTC/);
});

test('the routed agent of a factory with repositories reads the watcher\'s vault item, under the same vault guard', async () => {
  const { routedAgent } = await import('../src/engine.mjs');
  const agent = routedAgent({ site: { path: '/nowhere', github: 'o/site' } }, { secretVaults: ['Allowed'], env: go => go({}) });
  assert.equal(typeof agent.secrets, 'function', 'a code step such as posthog.look reads its vault item through the routed agent');
  const item = vault => [{ env: 'POSTHOG_READ_KEY', vault, item: 'PostHog', field: 'read key' }];
  await assert.rejects(agent.secrets(item('Other')), /which the config does not allow/);
  const was = process.env.OP_SERVICE_ACCOUNT_TOKEN;
  delete process.env.OP_SERVICE_ACCOUNT_TOKEN;
  try { await assert.rejects(agent.secrets(item('Allowed')), /no 1Password service account token is set/); }
  finally { if (was !== undefined) process.env.OP_SERVICE_ACCOUNT_TOKEN = was; }
});

// ---- Fault reports by class and place, and the count of bad ones (faults --reports) -----------------------------------------------
import { reportsLines, reportCount, reportsNow, badReport, REPORTS_KEY, queries } from '../src/posthog-watch.mjs';
import { recordFindings } from '../src/watch.mjs';

const classed = (h, install, kind, file, fn, more = {}) => fault('engine_fault', h, install, kind, file, fn, { origin: 'ours', cause: 'unknown', app_version: '0.30.0', ...more });
const OLD = (h, install, kind, file, fn) => fault('engine_fault', h, install, kind, file, fn, { app_version: '0.29.0' });

test('the faults query reads the cause, the origin and the whole properties', () => {
  assert.match(queries().faults, /properties\.cause AS cause/);
  assert.match(queries().faults, /properties\.origin AS origin/);
  assert.match(queries().faults, /(?<![\w.])properties AS props/);
  assert.doesNotMatch(queries().faults, /\w+\(\s*properties\s*\)/, 'no function on the whole properties column: PostHog refuses it');
});

test('old and classed reports of one place are one finding that keeps its state, fix and skip', () => {
  const rows = [OLD(60, 'i1', 'crash', 'src/engine.mjs', 'tick'), classed(5, 'i1', 'crash', 'src/engine.mjs', 'tick')];
  const [one, ...rest] = findingsOf(rows, [], { now: T0 });
  assert.equal(rest.length, 0);
  assert.equal(one.fingerprint, 'engine_fault:crash:src/engine.mjs#tick~unknown');
  assert.equal(one.was, 'engine_fault:crash:src/engine.mjs#tick');
  assert.equal(one.measure, 2);
  // Before any classed row, the fingerprint is the old one.
  assert.equal(findingsOf([rows[0]], [], { now: T0 })[0].fingerprint, 'engine_fault:crash:src/engine.mjs#tick');
  // Two classes at one place are two findings.
  const two = findingsOf([...rows, classed(4, 'i1', 'crash', 'src/engine.mjs', 'tick', { cause: 'loop' })], [], { now: T0 });
  assert.equal(two.length, 2);

  const db = open(':memory:');
  const put = (fingerprint, extra) => db.putFinding('W', { fingerprint, title: 't', detail: 'd', measure: 1, seen: '0.29.0', state: 'fixing', looks: 1, ...extra });
  put(one.was, { fix: 'OSS-1', fixedIn: 'abc', skipMeasure: 4 });
  recordFindings(db, 'W', [one]);
  const kept = db.findings('W');
  assert.equal(kept.length, 1);
  assert.equal(kept[0].fingerprint, one.fingerprint);
  assert.equal(kept[0].state, 'fixing');
  assert.equal(kept[0].fix, 'OSS-1');
  assert.equal(kept[0].skipMeasure, 4);
  db.close();
});

const good = (h = 3, more = {}) => classed(h, 'i1', 'crash', 'src/engine.mjs', 'tick', { error_name: 'typeerror', ...more });
const count = rows => reportCount(rows, { now: T0 }).count;

test('a good report reads 0 and each kind of bad report reads 1', () => {
  assert.equal(count([good()]), 0);
  const bad = {
    'a property no list holds': good(3, { props: JSON.stringify({ kind: 'crash', message: 'x' }) }),
    'a value its type refuses': good(3, { props: JSON.stringify({ kind: 'crash', file: '/home/x/y.mjs' }) }),
    'a crash with no cause and no class': good(3, { cause: null, error_name: null }),
    'a crash with the class other': good(3, { cause: null, error_name: 'other' }),
    'a loop with origin ours and no class': classed(3, 'i1', 'loop', 'src/router.mjs', 'schedule', { cause: null }),
    'a loop with origin none and no cause': classed(3, 'i1', 'loop', null, null, { origin: 'none', cause: null }),
    'no origin': good(3, { origin: null }),
    'origin unplaced': good(3, { origin: 'unplaced' }),
    'origin ours with no file': good(3, { file: null, function: null }),
    'origin none on a crash': good(3, { origin: 'none' }),
    'a detect-only place': good(3, { file: 'src/faults.mjs', function: 'x' }),
    'a diagnose place': good(3, { file: 'src/diagnose.mjs', function: 'diagnose' }),
  };
  for (const [name, row] of Object.entries(bad)) assert.equal(count([good(40), row]), 1, name);
  // PostHog's own keys and an idle report with no class pass.
  assert.equal(count([good(3, { props: JSON.stringify({ kind: 'crash', file: 'src/engine.mjs', $lib: 'x', $ip: null, origin: 'ours' }) })]), 0);
  assert.equal(count([good(40), classed(3, 'i1', 'idle', null, null, { origin: 'none', cause: 'idle' })]), 0);
  assert.equal(badReport(good()), null);
});

test('one finding with two class and place pairs adds 1; rows older than a day or before the first classed version add nothing', () => {
  assert.equal(count([good(3), good(4, { cause: 'loop', error_name: null })]), 1);
  assert.equal(count([OLD(3, 'i1', 'crash', null, null), good(30)]), 0); // an older version
  assert.equal(count([good(40), good(30, { origin: null })]), 0); // a day old
  assert.equal(count([good(40), good(3, { origin: null, app_version: '0.31.0' })]), 1); // a newer version that stops sending still counts
});

test('the reports number adds a sender with no classed report and a look older than 8 hours', () => {
  const db = open(':memory:');
  assert.ok(reportsNow(db) >= 1); // no look at all
  const store = (rows, ago) => db.kv(REPORTS_KEY, JSON.stringify({ ...reportCount(rows, { now: T0 }), at: db.now() - ago * HOUR }));
  const both = [good(40), fault('app_fault', 40, 'i2', 'crash', 'mac/main.swift', 'x', { origin: 'ours', cause: 'unknown', app_version: '0.31.0' })];
  store(both, 1);
  assert.equal(reportsNow(db), 0); // no rows after the first classed one, fresh look
  store([good(40)], 1);
  assert.equal(reportsNow(db), 1); // the Mac app has sent no classed report
  store(both, 9);
  assert.equal(reportsNow(db), 1); // a look 9 hours old
  db.close();
});

test('faults --reports lists each bad group by fingerprint and what is missing, after the bare count', () => {
  const db = open(':memory:');
  const app = fault('app_fault', 40, 'i2', 'crash', 'mac/main.swift', 'x', { origin: 'ours', cause: 'unknown', app_version: '0.31.0' });
  const noPlace = good(3, { origin: 'unplaced', file: null, function: null });
  const noClass = good(3, { cause: null, error_name: null });
  const fine = good(4, { file: 'src/other.mjs', function: 'run' });
  const rows = [good(40), app, noPlace, noClass, fine];
  db.kv(REPORTS_KEY, JSON.stringify({ ...reportCount(rows, { now: T0 }), at: db.now() }));
  const out = reportsLines(db);
  assert.equal(out[0], '2'); // the first line is the bare count
  assert.equal(out.length, 3);
  assert.ok(out.some(l => /no place and no stated reason for none/.test(l)));
  assert.ok(out.some(l => /^engine_fault:crash:src\/engine\.mjs#tick no cause class$/.test(l)));
  assert.ok(!out.some(l => l.includes('src/other.mjs'))); // a report with a class and a place is neither counted nor listed
  db.kv(REPORTS_KEY, JSON.stringify({ ...reportCount([good(40), app, fine], { now: T0 }), at: db.now() }));
  assert.deepEqual(reportsLines(db), ['0']);
  // A look stored by an engine that kept no list: the count stands and a line says why no group is named.
  db.kv(REPORTS_KEY, JSON.stringify({ count: 3, senders: {}, at: db.now() }));
  const old = reportsLines(db);
  assert.equal(old[0], '3');
  assert.ok(old.some(l => /^groups not listed:/.test(l)));
  // Replay of the stopped run: a stored count of 3 with an empty list must never print the bare count alone.
  db.kv(REPORTS_KEY, JSON.stringify({ count: 3, senders: {}, groups: [], at: db.now() }));
  const empty = reportsLines(db);
  assert.equal(empty[0], '3');
  assert.ok(empty.length > 1 && empty.some(l => /^groups not listed:/.test(l)));
  db.close();
});

test('faults --reports prints one number a proof can read; --list adds the groups', async () => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'reports-'));
  const cfg = join(dir, 'of.json');
  writeFileSync(cfg, JSON.stringify({ db: 'r.db' }));
  const db = open(join(dir, 'r.db'));
  db.kv(REPORTS_KEY, JSON.stringify({ count: 3, senders: {}, at: db.now() }));
  db.close();
  const run = (...a) => spawnSync(process.execPath, ['--no-warnings', 'bin/of.mjs', 'faults', '--reports', '--config', cfg, ...a], { encoding: 'utf8' });
  assert.equal(run().stdout, '3\n');
  const listed = run('--list').stdout.trim().split('\n');
  assert.equal(listed[0], '3');
  assert.ok(listed.length > 1 && /^groups not listed:/.test(listed[1]));
});

test('the report count is read on the engine clock with the watcher ticket stopped, and files nothing', async () => {
  const { db, calls, reads, engine, pass } = install();
  db.upsertTicket({ id: 'W', source: 's', job: JOB, intent: 'cancelled', title: 'Watch PostHog',
    body: 'Watch PostHog.\nVault item: Vault / Analytics item\nFix outcome: F\nLook every: 4 hours\n\n## Done when\n- No fault is seen for 30 days' });
  const tickets = db.tickets().length;
  assert.equal(db.kvJson(REPORTS_KEY), null, 'no look has read PostHog yet');
  await pass(engine());
  const stored = db.kvJson(REPORTS_KEY);
  assert.ok(stored && Number.isInteger(stored.count) && stored.senders && stored.at, 'reports:last is stored');
  assert.deepEqual(stored.count, reportCount(FAULTS, { now: T0 }).count, 'the count is the one reportCount gives');
  assert.deepEqual(reads[0].map(s => [s.vault, s.item]), [['Vault', 'Analytics item'], ['Vault', 'Analytics item']], 'it reads the watcher item');
  assert.equal(calls.length, 1, 'one query: the faults');
  assert.equal(db.findings('W').length, 0, 'no finding');
  assert.equal(db.entries('W', 'question').length, 0, 'no question');
  assert.equal(db.tickets().length, tickets, 'no ticket');
  assert.equal(db.runsOf('W').length, 0, 'the stopped watcher does not run');
  assert.equal(reportsLines(db).includes('no look has read PostHog yet'), false);
});
