// A watch groups its reports by root problem before it asks: a look that finds new reports wakes one grouping agent with them and
// the open groups (no new report, no agent run); one question and one fix ticket cover a group; a finding of test events only asks
// nothing; a skip comes back when its group doubles; a grouped fix is not reverted for one finding; and the questions open from
// before grouping close and are grouped again at the first look. All installs, keys and ids here are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { answer } from '../src/questions.mjs';
import { FIX_IT, SKIP, nameFixOutcome, recordFindings, askFindings, setFinding } from '../src/watch.mjs';
import { POSTHOG_RUNBOOK, JOB } from '../src/posthog-watch.mjs';
import { loadConfig } from '../src/config.mjs';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const HOUR = 3_600_000, T0 = Date.UTC(2026, 11, 12, 12);
const FAULT_COLS = ['event', 'at', 'install', 'is_test', 'kind', 'file', 'function', 'connector', 'step', 'mac_version', 'app_version'];
const slowFp = fn => `app_fault:slow:mac/Board.swift#${fn}`;
// `events` reports of the Mac app being slow in `fn`, from `installs` installs, 1 hour before `now`.
// `on`: one install id for every report, else each function has installs of its own.
const slow = (now, fn, installs, events, test = false, on = null) => Array.from({ length: events }, (_, i) => ({
  event: 'app_fault', at: new Date(now - HOUR - i * 1000).toISOString().replace('T', ' ').replace('Z', ''), install: on ?? `inst-${fn}-${i % installs}`,
  is_test: test ? true : null, kind: 'slow', file: 'mac/Board.swift', function: fn, connector: null, step: null, mac_version: '0.27.0', app_version: '0.27.0' }));

function install({ group = () => [] } = {}) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  const world = { faults: [] };
  const fetch = async (url, opts) => {
    const q = JSON.parse(opts.body).query.query;
    const rows = q.includes("'engine_fault'") ? world.faults : [];
    return { ok: true, status: 200, json: async () => ({ columns: FAULT_COLS, results: rows.map(r => FAULT_COLS.map(c => r[c])) }) };
  };
  let n = 0;
  const comments = [];
  const tracker = { name: 'fake', comment: async (id, text) => { comments.push({ id, text }); },
    // A fix ticket stays open here: its job has no runbook, so it never runs.
    create: async t => ({ id: `N-${++n}`, title: t.title, body: t.body, parent: t.parent, blockers: [], job: 'held', ...(t.kind ? { kind: t.kind } : {}) }) };
  // The grouping agent: the recorded answer `group` gives for what the look handed it.
  const woke = [];
  const agent = { secrets: async () => ({ POSTHOG_READ_KEY: 'made-up-read-key', POSTHOG_PROJECT_ID: '424242' }),
    run: async ({ step, outputs }) => {
      if (step?.id !== 'group') return { status: 'done', result: 'fixed' };
      woke.push(outputs.look);
      return { status: 'done', result: 'grouped', groups: group(outputs.look) };
    } };
  const adapters = { agent, tracker, fetch };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 2 }], slots: 2, runbooks: { [JOB]: POSTHOG_RUNBOOK, build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/build.md' }] } }, code, waits, adapters });
  db.upsertTicket({ id: 'F', source: 's', job: 'review', intent: 'open', title: 'Fix what PostHog finds', body: 'Fix\n\n## Done when\n- Each picked finding is fixed' });
  db.upsertTicket({ id: 'W', source: 's', job: JOB, intent: 'open', title: 'Watch PostHog',
    body: 'Watch PostHog.\nVault item: Vault / Analytics item\nFix outcome: F\nLook every: 4 hours\n\n## Done when\n- No fault is seen for 30 days' });
  const pass = async (k = 4) => { for (let i = 0; i < k; i++) { await c.tick(); await c.settle(); } };
  const look = async faults => { world.faults = faults; clock.now += 4 * HOUR + 60_000; await pass(); };
  const asks = () => db.children('F').filter(t => t.kind === 'gate');
  const openAsks = () => asks().filter(t => db.openQuestion(t.id));
  const fixes = () => db.children('F').filter(t => t.kind !== 'gate');
  return { db, clock, world, woke, comments, pass, look, asks, openAsks, fixes };
}

// The recorded grouping answer: every Mac app slow report is one root problem.
const ROOT = { title: 'The app freezes for 5 seconds or more', felt: 'the menu bar app stops responding', cause: 'The board view redraws every card on each tick.',
  confidence: 'likely', fix: 'redraw only the cards that changed' };
const SLOW = look => {
  const fps = look.fresh.filter(fp => fp.startsWith('app_fault:slow:'));
  return fps.length ? [{ group: 'mac-app-slow', ...ROOT, fingerprints: fps }] : [];
};
const FOUR = ['Report: ', 'You feel: ', 'Cause (', 'Fix: '];

test('a look with 3 reports of one cause raises one question that lists them with the cause and the total installs and events', async () => {
  const { db, world, woke, pass, asks, openAsks } = install({ group: SLOW });
  world.faults = [...slow(T0, 'render', 2, 4), ...slow(T0, 'layout', 1, 3), ...slow(T0, 'scroll', 3, 5)];
  await pass();
  assert.equal(woke.length, 1, 'the new reports wake the grouping agent once');
  assert.deepEqual([...woke[0].fresh].sort(), [slowFp('layout'), slowFp('render'), slowFp('scroll')]);
  assert.equal(asks().length, 1, 'one question for the one root problem, not three');
  const [q] = openAsks(), asked = db.openQuestion(q.id).body;
  assert.deepEqual(asked.choices.map(x => x.label), [FIX_IT, SKIP]);
  for (const fn of ['render', 'layout', 'scroll']) assert.ok(asked.reports.some(r => r.includes(`Finding: ${slowFp(fn)}`)), `it lists ${fn} in the raw reports`);
  assert.equal(asked.text, 'Fix "The app freezes for 5 seconds or more", or skip it?', 'the title says what the user feels');
  assert.equal(asked.class, 'owner', 'a pick of findings is his by its kind, so the settle step leaves it to him');
  assert.deepEqual(asked.body.split('\n'), ['Report: 3 slow reports, 12 events, 6 installs', 'You feel: the menu bar app stops responding',
    'Cause (likely): The board view redraws every card on each tick', 'Fix: redraw only the cards that changed'], 'four lines, the raw reports apart');
  assert.deepEqual(db.findings('W').map(f => [f.state, f.grp]), [['asked', 'mac-app-slow'], ['asked', 'mac-app-slow'], ['asked', 'mac-app-slow']]);
});

test('a new report of an open group updates its question; after Fix it one fix ticket covers all, and a later report joins that fix with no question', async () => {
  const { db, clock, world, woke, comments, pass, look, asks, openAsks, fixes } = install({ group: SLOW });
  world.faults = [...slow(T0, 'render', 2, 4), ...slow(T0, 'layout', 1, 3)];
  await pass();
  const [q] = asks();
  assert.equal(db.openQuestion(q.id).round, 1);
  await look([...slow(clock.now + 4 * HOUR, 'render', 2, 4), ...slow(clock.now + 4 * HOUR, 'layout', 1, 3), ...slow(clock.now + 4 * HOUR, 'scroll', 1, 2)]);
  assert.equal(woke.length, 2, 'the new scroll report wakes the agent');
  assert.equal(asks().length, 1, 'no second question ticket');
  const now = db.openQuestion(q.id);
  assert.equal(now.round, 2, 'its text is asked again in a new round');
  assert.ok(now.body.reports.some(r => r.includes(`Finding: ${slowFp('scroll')}`)), 'the joined report is listed');
  assert.ok(now.body.reports.some(r => r.includes(`Finding: ${slowFp('render')}`)));
  assert.match(now.body.body, /^Report: 3 slow reports, /m);
  answer(db, q.id, { round: now.round, choice: FIX_IT });
  await pass(2);
  assert.equal(fixes().length, 1, 'one fix ticket for the group');
  const [fix] = fixes();
  assert.deepEqual(db.findings('W').map(f => [f.state, f.fix]), [['fixing', fix.id], ['fixing', fix.id], ['fixing', fix.id]]);
  for (const fn of ['render', 'layout', 'scroll']) assert.ok(fix.body.includes(`Finding: ${slowFp(fn)}`));
  assert.equal(fix.title, 'Fix: The app freezes for 5 seconds or more [each-picked-finding]', 'the fix names the line of its outcome it serves');
  assert.match(fix.body, /^Cause \(likely\): The board view redraws every card on each tick$/m, 'the fix ticket carries the cause');
  assert.match(fix.body, /^Fix: redraw only the cards that changed$/m, 'and the fix');
  assert.equal(openAsks().length, 0);
  await look([...slow(clock.now + 4 * HOUR, 'render', 2, 4), ...slow(clock.now + 4 * HOUR, 'hover', 1, 1)]);
  assert.equal(openAsks().length, 0, 'a report that joins an open fix asks nothing');
  assert.equal(db.findings('W').find(f => f.fingerprint === slowFp('hover')).fix, fix.id, 'it joins the fix');
  assert.ok(comments.some(c => c.id === fix.id && c.text.includes(slowFp('hover'))), 'the fix ticket is told');
});

test('a finding of test events only raises no question and wakes no agent; a look with no new report runs no agent', async () => {
  const { db, clock, world, woke, pass, look, asks } = install({ group: SLOW });
  world.faults = slow(T0, 'render', 1, 5, true);
  await pass();
  assert.equal(db.findings('W').length, 1, 'the test-only finding is kept');
  assert.equal(asks().length, 0, 'it asks nothing');
  assert.equal(woke.length, 0, 'test reports wake no agent');
  await look([...slow(clock.now + 4 * HOUR, 'render', 1, 5, true), ...slow(clock.now + 4 * HOUR, 'layout', 1, 2)]);
  assert.equal(woke.length, 1);
  assert.deepEqual(woke[0].fresh, [slowFp('layout')], 'only the real report is handed over');
  assert.equal(asks().length, 1);
  assert.doesNotMatch(JSON.stringify(db.openQuestion(asks()[0].id).body), /#render/, 'the test-only finding is in no question');
  await look([...slow(clock.now + 4 * HOUR, 'layout', 1, 2)]);
  assert.equal(woke.length, 1, 'no new report, no agent run');
  assert.equal(db.runsOf('W').at(-1).state, 'done');
});

test('test events alone ask nothing at any code place, also a web page crash: only real faults prove the loop', async () => {
  const { db, world, woke, pass, asks } = install({ group: SLOW });
  // 7 test events of an uncaught error in the web page, beside 5 test-only slow reports.
  const crash = Array.from({ length: 7 }, (_, i) => ({ event: 'app_fault', at: new Date(T0 - HOUR - i * 1000).toISOString().replace('T', ' ').replace('Z', ''),
    install: 'inst-test', is_test: true, kind: 'uncaught', file: 'web/app.js', function: 'plantedError', connector: null, step: null, mac_version: '0.27.0', app_version: '0.27.0' }));
  world.faults = [...crash, ...slow(T0, 'render', 1, 5, true)];
  await pass();
  const fp = 'app_fault:uncaught:web/app.js#plantedError';
  assert.equal(woke.length, 0, 'test reports wake no agent');
  assert.equal(asks().length, 0, 'no question');
  assert.equal(db.findings('W').find(f => f.fingerprint === fp).state, 'new', 'the test-only crash finding is kept and stays quiet');
  assert.equal(db.findings('W').find(f => f.fingerprint === fp).impact.planted, undefined, 'no finding is marked planted');
});

// The engine's own parts, with no PostHog: any watcher's look may give its findings a group.
function bare() {
  const db = open(':memory:', { now: () => T0 });
  let n = 0;
  const tracker = { name: 'fake', create: async t => ({ id: `N-${++n}`, title: t.title, body: t.body, parent: t.parent, blockers: [], kind: t.kind }) };
  db.upsertTicket({ id: 'F', source: 's', job: 'review', intent: 'open', title: 'Fix', body: 'Fix\n\n## Done when\n- Fixed' });
  nameFixOutcome(db, 'W', 'F');
  const asks = () => db.children('F').filter(t => t.kind === 'gate');
  return { db, adapters: { tracker }, asks };
}
const f = (fingerprint, installs, events, group = 'g') => ({ fingerprint, title: fingerprint, detail: `Fault kind: ${fingerprint}.`, measure: events, state: '1.0.0', impact: { installs, events }, group, cause: 'one cause' });

test('a skip is kept per finding and asks again only when its group doubles', async () => {
  const { db, adapters, asks } = bare();
  await askFindings(db, 'W', recordFindings(db, 'W', [f('a', 2, 4), f('b', 2, 4)]), adapters, {});
  const [q] = asks();
  answer(db, q.id, { round: 1, choice: SKIP });
  const { answerFindings } = await import('../src/watch.mjs');
  await answerFindings(db, adapters);
  assert.deepEqual(db.findings('W').map(x => [x.state, x.skipImpact]), [['skipped', { installs: 4, events: 8 }], ['skipped', { installs: 4, events: 8 }]], 'each keeps the group\'s size at the skip');
  // a alone doubles (4 to 8 events), but the group is at 12 of 8: quiet.
  assert.deepEqual(recordFindings(db, 'W', [f('a', 2, 8), f('b', 2, 4)]), []);
  // The group reaches 16 events, twice its 8 at the skip.
  const due = recordFindings(db, 'W', [f('a', 2, 12), f('b', 2, 4)]);
  assert.deepEqual(due.sort(), ['a', 'b']);
  await askFindings(db, 'W', due, adapters, {});
  assert.equal(asks().length, 2, 'one new question for the group');
});

test('a grouped fix is not reverted when one of its findings still shows: that finding is grouped again; a fix of one finding still reverts', async () => {
  const { db } = bare();
  recordFindings(db, 'W', [f('a', 1, 1), f('b', 1, 1), f('c', 1, 1, 'other')]);
  for (const fp of ['a', 'b']) setFinding(db, 'W', fp, { state: 'fixing', fix: 'N-9' });
  for (const fp of ['a', 'b']) setFinding(db, 'W', fp, { state: 'fixed', fixedIn: '1.1.0' });
  setFinding(db, 'W', 'c', { state: 'fixing', fix: 'N-8' });
  setFinding(db, 'W', 'c', { state: 'fixed', fixedIn: '1.1.0' });
  const reverts = [];
  const due = recordFindings(db, 'W', [{ ...f('a', 1, 1, undefined), state: '1.2.0', group: undefined }, { ...f('c', 1, 1, undefined), state: '1.2.0', group: undefined }], { reverts });
  assert.deepEqual(reverts.map(r => [r.fingerprint, r.fix]), [['c', 'N-8']], 'only the fix of one finding is reverted');
  const a = db.findings('W').find(x => x.fingerprint === 'a');
  assert.deepEqual([a.state, a.grp, a.fix], ['new', null, null], 'the finding goes back with no group, to be grouped again');
  assert.ok(due.includes('a'));
  assert.equal(db.findings('W').find(x => x.fingerprint === 'b').state, 'fixed', 'the rest of the group stays fixed');
});

test('the questions open from before grouping close at the first look, and their findings, seen or not, are grouped into one question', async () => {
  const { db, clock, look, asks, openAsks } = install({ group: SLOW });
  // Two questions asked one finding at a time, as before this release.
  const old = [slowFp('render'), slowFp('layout')];
  recordFindings(db, 'W', old.map(fp => ({ fingerprint: fp, title: fp, detail: 'Fault kind: slow.', measure: 3, state: '0.27.0', impact: { installs: 1, events: 3 } })));
  nameFixOutcome(db, 'W', 'F');
  for (const [i, fp] of old.entries()) {
    db.upsertTicket({ id: `Q-${i}`, source: 's', parent: 'F', kind: 'gate', intent: 'open', title: `Fix or skip: ${fp}`, body: `Finding: ${fp}` });
    db.addEntry({ ticket: 'Q-' + i, kind: 'question', round: 1, key: `q:Q-${i}:1`, body: { text: 'Fix it, or skip it?', choices: [{ label: FIX_IT }, { label: SKIP }], suggestion: FIX_IT, evidence: ['seen'] } });
    db.addEntry({ ticket: 'W', kind: 'watchfix', key: `findingq:W:Q-${i}`, body: { text: 'asked', fingerprint: fp, ask: `Q-${i}`, outcome: 'F' } });
    setFinding(db, 'W', fp, { state: 'asked' });
  }
  assert.equal(openAsks().length, 2);
  // The look sees only render: layout, set new again, is handed to the agent from what was kept.
  await look(slow(clock.now, 'render', 1, 3));
  assert.equal(db.openQuestion('Q-0'), null, 'the old questions close');
  assert.equal(db.openQuestion('Q-1'), null);
  const now = openAsks();
  assert.equal(now.length, 1, 'one question for the root problem');
  assert.ok(old.every(fp => db.openQuestion(now[0].id).body.reports.some(r => r.includes(`Finding: ${fp}`))));
  assert.equal(asks().length, 3);
});

test('a look with one report raises a question with all four parts', async () => {
  const { db, world, woke, pass, openAsks } = install({ group: look => look.fresh.map(fp => ({ group: 'board-redraw', ...ROOT, confidence: 'known', fingerprints: [fp] })) });
  world.faults = slow(T0, 'render', 2, 4);
  await pass();
  assert.equal(woke.length, 1, 'a lone report is read by the grouping look too');
  const q = db.openQuestion(openAsks()[0].id).body;
  assert.deepEqual(q.body.split('\n').map(l => FOUR.find(p => l.startsWith(p))), FOUR, 'one line for each part, in order');
  assert.match(q.body, /^Report: 1 slow report, 4 events, 2 installs$/m);
  assert.match(q.body, /^Cause \(known\): The board view redraws every card on each tick$/m);
  assert.doesNotMatch(q.body, /no cause place|Finding:|Board\.swift/, 'no raw report and no code name in the body');
  assert.equal(q.reports.length, 1, 'the raw report is kept apart');
});

test('a group of several reports from one install reads 1 install', async () => {
  const { db, world, pass, openAsks } = install({ group: SLOW });
  world.faults = [...slow(T0, 'render', 1, 4, false, 'inst-one'), ...slow(T0, 'layout', 1, 3, false, 'inst-one'), ...slow(T0, 'scroll', 1, 3, false, 'inst-one')];
  await pass();
  assert.match(db.openQuestion(openAsks()[0].id).body.body, /^Report: 3 slow reports, 10 events, 1 install$/m, 'each install counted once across the group');
});

test('a report with an unknown cause says what to record, never a repair, also when no group reaches it', async () => {
  const unknown = install({ group: look => [{ group: 'odd', title: 'The app freezes', felt: 'nothing responds', cause: 'not clear', confidence: 'unknown', fix: 'Rewrite the board view', fingerprints: look.fresh }] });
  unknown.world.faults = slow(T0, 'render', 1, 2);
  await unknown.pass();
  const a = unknown.db.openQuestion(unknown.openAsks()[0].id).body.body;
  assert.match(a, /^Cause \(unknown\): no report names it$/m);
  assert.match(a, /^Fix: record the file and function where it happens, so the next report names the cause$/m, 'a repair under an unknown cause is replaced');
  const none = install();
  none.world.faults = slow(T0, 'render', 1, 2);
  await none.pass();
  const b = none.db.openQuestion(none.openAsks()[0].id).body.body;
  assert.deepEqual(b.split('\n').map(l => FOUR.find(p => l.startsWith(p))), FOUR);
  assert.match(b, /^Cause \(unknown\): /m);
  assert.match(b, /^Fix: record /m);
});

test('a question open in the old words closes once at the next look and is asked again in the four lines', async () => {
  const { db, clock, look, asks, openAsks } = install({ group: SLOW });
  const fp = slowFp('render');
  recordFindings(db, 'W', [{ fingerprint: fp, title: fp, detail: 'Fault kind: slow.', measure: 3, state: '0.27.0', impact: { installs: 1, events: 3 }, group: 'mac-app-slow', cause: 'old cause' }]);
  nameFixOutcome(db, 'W', 'F');
  db.upsertTicket({ id: 'Q-0', source: 's', parent: 'F', kind: 'gate', intent: 'open', title: `Fix or skip: ${fp}`, body: `Finding: ${fp}` });
  db.addEntry({ ticket: 'Q-0', kind: 'question', round: 1, key: 'q:Q-0:1', body: { text: 'Fix it, or skip it?', body: 'Likely cause: old cause\nFirst report: no cause place is reported', choices: [{ label: FIX_IT }, { label: SKIP }], suggestion: FIX_IT, evidence: ['seen'] } });
  db.addEntry({ ticket: 'W', kind: 'watchfix', key: 'findingq:W:Q-0', body: { text: 'asked', fingerprint: fp, ask: 'Q-0', outcome: 'F', group: 'mac-app-slow' } });
  db.addEntry({ ticket: 'W', kind: 'note', key: 'regrouped:W', body: { text: 'grouped already' } });
  setFinding(db, 'W', fp, { state: 'asked' });
  await look(slow(clock.now, 'render', 1, 3));
  assert.equal(db.openQuestion('Q-0'), null, 'the question in the old words closes');
  const [q] = openAsks();
  assert.match(db.openQuestion(q.id).body.body, /^You feel: the menu bar app stops responding$/m, 'it is asked again in the four lines');
  await look(slow(clock.now, 'render', 1, 3));
  assert.equal(asks().length, 2, 'once only: the new question stays open');
  assert.ok(db.openQuestion(q.id));
});

test('the config carries the PostHog watcher\'s group step, reading the config\'s index path, with the engine\'s shipped file beside it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-group-cfg-'));
  try {
    const config = join(dir, 'outcome-factory.json');
    writeFileSync(config, JSON.stringify({ db: 'work.db', lanes: [{ id: 'main', catchAll: true, slots: 1 }], adapters: { tracker: { kind: 'local' } } }));
    const step = loadConfig(config).runbooks[JOB].steps.find(s => s.kind === 'agent');
    assert.equal(step.when, 'watch.fresh');
    assert.equal(step.index, join(dir, 'index', 'group.md'));
    assert.ok(existsSync(join(import.meta.dirname, '..', 'template', 'index', 'group.md')), 'the shipped group index is committed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
