// Picked fixes ship without the owner and the watcher confirms the fault stopped on the new version. A watch's fix ticket merges
// after the required checks with no second ask (owner, 2026-12-19), unless its own text asks him for a look.
// A merged fix that no release holds starts a release at the next look, so it is in a release within 24 hours; one still in no
// release 24 hours after its merge, or a fault still seen on the fixed version, comes back to the owner as one question that says
// what failed. A fault not seen on the fixed version for the stop window is confirmed stopped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { answer } from '../src/questions.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { FIX_IT, answerFindings } from '../src/watch.mjs';
import { findingsOf } from '../src/posthog-watch.mjs';
import { github } from '../adapters/github.mjs';

const HOUR = 3_600_000;
const BODY = line => `Goal\n\n## Done when\n- ${line}`;
const SHA = 'c0ffee1234';
const look = (state, seen = true, ran = []) => ({ ran, status: 'done', result: 'watching', verdict: 'wait', fixOutcome: 'F',
  lines: [{ line: 1, result: 'wait', next: 240, value: 'faults', method: 'PostHog fault events' }],
  seen: seen ? [{ fingerprint: 'engine_fault:crash:src/engine.mjs#tick', measure: 3, title: 'Engine crash in tick', detail: 'crash', state }] : [] });

// A watcher W whose fix outcome F is for the owner's look (so its children inherit owner-review), one look that asks the finding,
// the owner's Fix it, and the fix ticket's pull request 12 merged with no release holding it yet.
async function install({ files = ['src/engine.mjs'], releaseOf = async () => null, startRelease } = {}) {
  let t = Date.parse('2026-12-12T12:00:00Z');
  const db = open(':memory:', { now: () => t });
  const tracker = local({ db });
  const started = [];
  const github = {
    pr: async () => ({ state: 'merged', checks: { failing: [], pending: [], cancelled: [] } }),
    mergedIn: async () => ({ commit: SHA, version: null }), releaseOf, files: async () => { if (files instanceof Error) throw files; return files; },
    armMerge: async n => `armed ${n}`,
    startRelease: startRelease ?? (async () => { started.push(t); }),
  };
  const adapters = { tracker, github };
  const { code, waits } = builtins(adapters);
  db.upsertTicket({ id: 'W', source: 's', job: 'posthog-watch', intent: 'open', title: 'Watch PostHog', body: BODY('No fault shows') });
  db.upsertTicket({ id: 'F', source: 's', job: 'review', intent: 'open', title: 'Fix the PostHog faults', body: BODY('Each fault is fixed'), roles: ['owner-review'] });
  let k = 0;
  const apply = r => code['outcome.apply']({ db, run: `W#${++k}`, ticket: db.ticket('W'), step: {}, outputs: { review: r } });
  await apply(look('1.4.0'));
  const asks = () => db.children('F').filter(x => x.kind === 'gate');
  answer(db, asks()[0].id, { round: 1, choice: FIX_IT });
  await answerFindings(db, adapters);
  const finding = () => db.findings('W')[0];
  const fix = finding().fix;
  db.startRun({ id: `${fix}#1`, ticket: fix, job: 'build' });
  db.setPr(`${fix}#1`, 12);
  const arm = () => code['github.pr.arm']({ db, run: `${fix}#1`, ticket: db.ticket(fix), outputs: { make: { result: 'The pane shows a new header.', attachments: ['pane.png'] } } });
  const merge = () => waits['github.pr.merged']({ db, run: `${fix}#1`, ticket: db.ticket(fix), outputs: {}, step: {} });
  const later = h => { t += h * HOUR; };
  const open_ = () => asks().filter(x => db.openQuestion(x.id));
  return { db, apply, finding, fix, arm, merge, later, started, open: open_ };
}

test('a fix that changes no screen merges with no owner yes, also under an outcome for his look', async () => {
  const s = await install({ files: ['src/engine.mjs', 'tests/engine.test.mjs'] });
  assert.deepEqual(s.db.ticket(s.fix).roles, ['owner-review', 'engine'], 'the fix inherits the look role of its outcome and carries the engine mark');
  assert.equal(await s.arm(), 'armed 12');
  assert.equal(s.db.openQuestion(s.fix), null);
});

test('an approved fix merges with no second ask, screen or not; only its own words asking for a look hold it', async () => {
  const s = await install({ files: ['src/engine.mjs', 'mac/Pane.swift', 'web/card.js'] });
  assert.equal(await s.arm(), 'armed 12');
  assert.equal(s.db.openQuestion(s.fix), null);
  const u = await install({ files: ['mac/Pane.swift'] });
  const was = u.db.ticket(u.fix);
  u.db.upsertTicket({ id: was.id, source: was.source, job: was.job, intent: was.intent, title: was.title, body: `${was.body}\nOwner review: yes`, parent: was.parent, roles: was.roles });
  await assert.rejects(u.arm, e => e.blocked && e.question.approval === `merge:${u.fix}:12` && e.question.suggestion === 'Merge it');
});

test('a merged fix that no release holds starts a release at the next look, within 24 hours of its merge, once', async () => {
  const s = await install();
  assert.equal(await s.merge(), true);
  assert.deepEqual([s.finding().state, s.finding().fixedIn], ['fixed', SHA]);
  s.later(4);
  await s.apply(look('1.4.0'));
  assert.equal(s.started.length, 1, 'the look starts a release');
  assert.ok(s.started[0] - Date.parse('2026-12-12T12:00:00Z') < 24 * HOUR);
  s.later(4);
  await s.apply(look('1.4.0'));
  assert.equal(s.started.length, 1, 'a started release is not started again');
  assert.equal(s.open().length, 0);
});

test('a merged fix still in no release 24 hours after its merge comes back to the owner as one question that says what failed', async () => {
  const s = await install();
  await s.merge();
  s.later(4);
  await s.apply(look('1.4.0'));
  s.later(21);
  await s.apply(look('1.4.0'));
  const open = s.open();
  assert.equal(open.length, 1, 'one question');
  assert.match(s.db.openQuestion(open[0].id).body.body, new RegExp(`The fix ${s.fix} merged \\(${SHA}\\), but no release holds it 24 hours later: the release started at .+ did not finish\\.`));
  assert.equal(s.finding().state, 'asked');
  s.later(4);
  await s.apply(look('1.4.0'));
  assert.equal(s.open().length, 1, 'a later look asks nothing more');
});

test('a fault seen on the fixed version after the stop window makes one question that names the version; unseen, the stop is confirmed', async () => {
  const s = await install({ releaseOf: async sha => (sha === SHA ? '1.5.0' : null) });
  await s.merge();
  s.later(4);
  await s.apply(look('1.4.0'));
  assert.equal(s.finding().fixedIn, '1.5.0');
  assert.equal(s.started.length, 0, 'a release holds it: none is started');
  s.later(80);
  await s.apply(look('1.5.0'));
  // A placed finding that returns on a holding version: the fix is reverted and the same ticket goes back to its build, with no question.
  assert.equal(s.open().length, 0, 'no question: the fix goes back to its build');
  assert.equal(s.finding().state, 'fixing');
  assert.equal(s.db.keyed(`faultback:${s.fix}:`).length, 1, 'the same ticket is sent back');
  assert.ok(s.db.entries(s.db.ticket(s.fix).parent, 'made').some(e => e.key === `revert:${s.fix}:12`), 'the revert is filed once, keyed with the pull request number');

  const c = await install({ releaseOf: async sha => (sha === SHA ? '1.5.0' : null) });
  await c.merge();
  c.later(4);
  await c.apply(look('1.4.0'));
  // the merge and the test the build named, as the watch of the fix writes them
  c.db.addEntry({ ticket: c.fix, kind: 'note', key: `faultmerged:${c.fix}`, body: { text: 'm', read: { commit: SHA, files: ['tests/x.test.mjs'], foreign: false, at: c.db.now() } } });
  c.db.addEntry({ ticket: c.fix, kind: 'note', key: `faulttest:${c.fix}`, body: { text: 't', read: { file: 'tests/x.test.mjs', name: 'the cause' } } });
  c.later(24);
  await c.apply(look(null, false));
  assert.equal(c.db.keyed('fixheld:').length, 0, 'inside the stop window nothing is confirmed');
  c.later(60);
  await c.apply(look('1.4.0'));
  assert.equal(c.db.keyed('fixheld:').length, 0, 'no install ran the fix: quiet alone confirms nothing');
  const ran = [{ event: 'engine_started', version: '1.5.0', at: c.db.now() }];
  await c.apply(look('1.4.0', true, ran));
  c.later(73);
  await c.apply(look('1.4.0', true, ran));
  const held = c.db.keyed('fixheld:');
  assert.equal(held.length, 1);
  assert.match(held[0].body.text, /has not shown on 1\.5\.0 or later for 72 hours/);
  assert.equal(c.open().length, 0);
});

test('a test event on a newer version does not make a real fault show on that version', () => {
  const row = (app_version, is_test) => ({ event: 'app_fault', at: '2026-12-12 10:00:00', install: 'i', is_test, kind: 'onboarding', file: 'mac/Setup.swift', function: 'next', app_version });
  assert.equal(findingsOf([row('1.4.0', false), row('1.5.0', true)], [])[0].state, '1.4.0');
  assert.equal(findingsOf([row('1.5.0', true)], [])[0].state, '1.5.0', 'a finding of test events only keeps their version');
});

// The Mac app's fixes merge in a repository with no tags (repos.<name>.releaseWorkflow app.yml): each change on main becomes an
// app build, and its run log prints the app version its fault reports carry. Builds 54 and 55 share 0.44.8.
function appHub(holds) {
  const runs = { 3: ['d3', '0.44.8', '55'], 2: ['d2', '0.44.8', '54'], 1: ['d1', '0.42.2', '53'] };
  const calls = [];
  const run = async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    calls.push(line);
    if (line.includes('/actions/workflows/app.yml/runs?')) return JSON.stringify({ workflow_runs: Object.entries(runs).reverse().map(([id, [head_sha]]) => ({ id: Number(id), head_sha })) });
    if (line.includes('/compare/')) return JSON.stringify({ status: holds.includes(line.split('...').at(-1)) ? 'ahead' : 'behind' });
    if (line.includes('/logs')) { const [, v, b] = runs[Number(/jobs\/1(\d+)\/logs/.exec(line)[1])]; return `{"version": "${v}", "build": "${b}"}`; }
    if (line.includes('/jobs')) return JSON.stringify({ jobs: [{ id: 100 + Number(/runs\/(\d+)\/jobs/.exec(line)[1]) }] });
    return '';
  };
  const hub = github({ repo: 'o/web', releaseWorkflow: 'app.yml', base: 'main', run, guard: { before: async () => {}, exhausted() {} } });
  return { releaseOf: hub.releaseOf, startRelease: hub.startRelease, calls };
}

test('a merged app fix that an app build holds names that app version and stays fixed after 24 hours', async () => {
  const s = await install(appHub(['d3', 'd2']));
  await s.merge();
  assert.equal(s.finding().fixedIn, SHA);
  s.later(4);
  await s.apply(look('0.42.2'));
  assert.deepEqual([s.finding().state, s.finding().fixedIn], ['fixed', '0.44.8']);
  s.later(25);
  await s.apply(look(null, false));
  assert.deepEqual([s.finding().state, s.finding().fixedIn], ['fixed', '0.44.8'], 'not handed back as unreleased');
  assert.equal(s.db.keyed('fixunreleased:').length, 0);
  assert.equal(s.open().length, 0);
});

test('a merged app fix that no app build holds yet starts the app workflow, not release.yml', async () => {
  const hub = appHub([]);
  const s = await install(hub);
  await s.merge();
  s.later(4);
  await s.apply(look('0.42.2'));
  assert.equal(s.finding().fixedIn, SHA);
  assert.deepEqual(hub.calls.filter(c => c.startsWith('gh workflow run')), ['gh workflow run app.yml --ref main --repo o/web']);
});
