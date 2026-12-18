// Each new finding of the PostHog watcher asks the owner one question: its fault kind, its proposed fix and its impact as real
// installs and events. Fix it files one fix ticket under the fix outcome, in the repository of its code place. Skip keeps the
// installs and events of that moment, and the finding is asked again only when either count reaches twice that value.
// All installs, keys and ids here are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { answer } from '../src/questions.mjs';
import { FIX_IT, SKIP, nameFixOutcome, recordFindings, askFindings } from '../src/watch.mjs';
import { POSTHOG_RUNBOOK, JOB } from '../src/posthog-watch.mjs';

const HOUR = 3_600_000, T0 = Date.UTC(2026, 11, 12, 12);
const FAULT_COLS = ['event', 'at', 'install', 'is_test', 'kind', 'file', 'function', 'connector', 'step', 'mac_version', 'app_version'];
const FP = 'engine_fault:crash:src/engine.mjs#tick', APP_FP = 'app_fault:crash:mac/main.swift#AppDelegate.launch';
// One engine crash at src/engine.mjs#tick from `installs` installs, `events` reports in all (spread over them), 1 hour before the look.
const crashes = (now, installs, events, event = 'engine_fault', file = 'src/engine.mjs', fn = 'tick') => Array.from({ length: events }, (_, i) => ({
  event, at: new Date(now - HOUR - i * 1000).toISOString().replace('T', ' ').replace('Z', ''), install: `inst-${i % installs}`, is_test: null,
  kind: 'crash', file, function: fn, connector: null, step: null, mac_version: '0.26.10', app_version: '0.26.10' }));

function install() {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  const world = { faults: [] };
  const fetch = async (url, opts) => {
    const q = JSON.parse(opts.body).query.query;
    const rows = q.includes("'engine_fault'") ? world.faults : [];
    return { ok: true, status: 200, json: async () => ({ columns: FAULT_COLS, results: rows.map(r => FAULT_COLS.map(c => r[c])) }) };
  };
  let n = 0;
  const made = [];
  const tracker = { name: 'fake', create: async t => { made.push(t); return { id: `N-${++n}`, title: t.title, body: t.body, parent: t.parent, blockers: [], job: t.job ?? 'build', ...(t.repo ? { repo: t.repo } : {}), ...(t.kind ? { kind: t.kind } : {}) }; } };
  const agent = { run: async () => ({ status: 'done', result: 'fixed' }),
    secrets: async () => ({ POSTHOG_READ_KEY: 'made-up-read-key', POSTHOG_PROJECT_ID: '424242' }) };
  const adapters = { agent, tracker, fetch };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 2 }], slots: 2, runbooks: { [JOB]: POSTHOG_RUNBOOK, build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/build.md' }] } }, code, waits, adapters });
  db.upsertTicket({ id: 'F', source: 's', job: 'review', intent: 'open', title: 'Fix what PostHog finds', body: 'Fix\n\n## Done when\n- Each picked finding is fixed' });
  db.upsertTicket({ id: 'W', source: 's', job: JOB, intent: 'open', title: 'Watch PostHog',
    body: 'Watch PostHog.\nVault item: Vault / Analytics item\nFix outcome: F\nLook every: 4 hours\n\n## Done when\n- No fault is seen for 30 days' });
  const pass = async (k = 4) => { for (let i = 0; i < k; i++) { await c.tick(); await c.settle(); } };
  // The next look: 4 hours later, PostHog holding these faults.
  const look = async faults => { world.faults = faults; clock.now += 4 * HOUR + 60_000; await pass(); };
  const asks = () => db.children('F').filter(t => t.kind === 'gate');
  const asksOf = fp => asks().filter(t => t.body.includes(`Finding: ${fp}`));
  const fixes = () => db.children('F').filter(t => t.kind !== 'gate');
  return { db, clock, world, made, adapters, pass, look, asks, asksOf, fixes };
}

test('a new PostHog finding gives exactly one question with its kind, fix, installs and events, and a second look gives no second question', async () => {
  const { db, world, pass, look, asks, asksOf } = install();
  world.faults = crashes(T0, 3, 5);
  await pass();
  assert.equal(asks().length, 1, 'one question for the one new finding');
  const [q] = asksOf(FP);
  const asked = db.openQuestion(q.id).body;
  assert.deepEqual(asked.choices.map(x => x.label), [FIX_IT, SKIP]);
  assert.match(q.body, /^Fault kind: crash\.$/m, 'the question names the fault kind');
  assert.match(q.body, /^Fix: change tick in src\/engine\.mjs so this crash no longer happens there\.$/m, 'the fix the plan\'s rule proposes');
  assert.match(q.body, /^Impact: 3 installs, 5 events in 7 days\.$/m, 'the impact as real installs and events');
  assert.match(asked.choices[1].description, /installs \(3\) or the events \(5\) double/);
  await look(crashes(T0 + 4 * HOUR, 3, 6));
  assert.equal(db.runsOf('W').filter(r => r.state === 'done').length, 2, 'the second look ran');
  assert.equal(asksOf(FP).length, 1, 'a second look of the same finding asks nothing more');
  assert.equal(db.findings('W')[0].state, 'asked');
});

test('Fix it files one ticket under the fix outcome, linked to the finding, in the repository of its code place', async () => {
  const { db, world, made, pass, asksOf, fixes } = install();
  world.faults = [...crashes(T0, 2, 2), ...crashes(T0, 1, 1, 'app_fault', 'mac/main.swift', 'AppDelegate.launch')];
  await pass();
  for (const fp of [FP, APP_FP]) answer(db, asksOf(fp)[0].id, { round: 1, choice: FIX_IT });
  await pass(2);
  await pass(2);
  const filed = fixes();
  assert.equal(filed.length, 2, 'one fix ticket for each Fix it, and no more on later ticks');
  const by = Object.fromEntries(db.findings('W').map(f => [f.fingerprint, f]));
  for (const [fp, repo] of [[FP, 'outcome-factory-engine'], [APP_FP, 'outcome-factory-app']]) {
    const t = filed.find(x => x.id === by[fp].fix);
    assert.ok(t, `${fp} names its fix ticket`);
    assert.equal(t.parent, 'F', 'filed under the fix outcome');
    assert.match(t.body, new RegExp(`Finding: ${fp.replace(/[.#]/g, '\\$&')}`), 'linked to its finding');
    assert.equal(by[fp].state, 'fixing');
    assert.equal(made.find(x => x.title === t.title).repo, repo, `${fp} goes to ${repo}`);
  }
});

test('a skipped finding stays quiet at 1.9 times its installs and events, and is asked again at 2 times its installs', async () => {
  const { db, clock, world, pass, look, asksOf } = install();
  world.faults = crashes(T0, 10, 20); // skipped at 10 installs, 20 events
  await pass();
  answer(db, asksOf(FP)[0].id, { round: 1, choice: SKIP });
  await pass(2);
  const f = db.findings('W')[0];
  assert.equal(f.state, 'skipped');
  assert.deepEqual(f.skipImpact, { installs: 10, events: 20 }, 'the skip keeps the installs and events of its moment');
  await look(crashes(clock.now + 4 * HOUR, 19, 38)); // 1.9 times both
  assert.equal(db.findings('W')[0].state, 'skipped', 'quiet at 1.9 times');
  assert.equal(asksOf(FP).length, 1, 'no new question at 1.9 times');
  await look(crashes(clock.now + 4 * HOUR, 20, 38)); // 2 times the installs; the events still under 2 times
  assert.equal(db.findings('W')[0].state, 'asked', 'asked again at 2 times the installs');
  assert.equal(asksOf(FP).length, 2, 'one new question');
});

test('the same finding from 2 looks, the first withdrawn after it filed its question, gets exactly 1 question ticket', async () => {
  const { db, made, asksOf } = install();
  let n = 100;
  const tracker = { name: 'fake', create: async t => { made.push(t); return { id: `N-${++n}`, title: t.title, body: t.body, parent: t.parent, blockers: [], kind: t.kind }; } };
  nameFixOutcome(db, 'W', 'F');
  const seen = [{ fingerprint: 'app_fault:slow', title: 'Mac app slow', detail: 'Fault kind: slow.', measure: 4 }];
  // The first look files its question ticket and is withdrawn before it records the ask.
  const withdrawn = { tracker, chat: { post: () => { throw new Error('the look was withdrawn'); } } };
  await assert.rejects(askFindings(db, 'W', recordFindings(db, 'W', seen), withdrawn, {}), /withdrawn/);
  assert.equal(asksOf('app_fault:slow').length, 1, 'the withdrawn look filed its question ticket');
  assert.equal(db.findings('W')[0].state, 'new', 'and left its finding new');
  // The next look sees the same finding.
  assert.deepEqual(await askFindings(db, 'W', recordFindings(db, 'W', seen), { tracker }, {}), ['app_fault:slow']);
  const [q] = asksOf('app_fault:slow');
  assert.equal(asksOf('app_fault:slow').length, 1, 'the open question ticket is reused, not filed again');
  assert.equal(db.findings('W')[0].state, 'asked');
  assert.equal(db.openQuestion(q.id).round, 1, 'its one open question stands');
  assert.equal(db.keyed('findingq:W:').filter(e => e.body.fingerprint === 'app_fault:slow').at(-1).body.ask, q.id, 'the answer to that ticket is read');
});
