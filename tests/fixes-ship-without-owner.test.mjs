// Picked fixes ship without the owner and the watcher confirms the fault stopped on the new version. A watch's fix ticket merges
// after the required checks with no owner yes, unless its pull request changes a screen the user sees (the standing look ruling).
// A merged fix that no release holds starts a release at the next look, so it is in a release within 24 hours; one still in no
// release 24 hours after its merge, or a fault still seen on the fixed version, comes back to the owner as one question that says
// what failed. A fault not seen on the fixed version for the stop window is confirmed stopped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { answer } from '../src/questions.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { FIX_IT, SCREEN, answerFindings } from '../src/watch.mjs';
import { findingsOf } from '../src/posthog-watch.mjs';

const HOUR = 3_600_000;
const BODY = line => `Goal\n\n## Done when\n- ${line}`;
const SHA = 'c0ffee1234';
const look = (state, seen = true) => ({ status: 'done', result: 'watching', verdict: 'wait', fixOutcome: 'F',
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
  const arm = () => code['github.pr.arm']({ db, run: `${fix}#1`, ticket: db.ticket(fix), outputs: {} });
  const merge = () => waits['github.pr.merged']({ db, run: `${fix}#1`, ticket: db.ticket(fix), outputs: {}, step: {} });
  const later = h => { t += h * HOUR; };
  const open_ = () => asks().filter(x => db.openQuestion(x.id));
  return { db, apply, finding, fix, arm, merge, later, started, open: open_ };
}

test('a fix that changes no screen merges with no owner yes, also under an outcome for his look', async () => {
  const s = await install({ files: ['src/engine.mjs', 'tests/engine.test.mjs'] });
  assert.deepEqual(s.db.ticket(s.fix).roles, ['owner-review'], 'the fix inherits the look role of its outcome');
  assert.equal(await s.arm(), 'armed 12');
  assert.equal(s.db.openQuestion(s.fix), null);
});

test('a fix that changes a screen the user sees waits for the owner\'s yes', async () => {
  const s = await install({ files: ['src/engine.mjs', 'mac/Pane.swift'] });
  await assert.rejects(s.arm, e => e.blocked && e.question.approval === `merge:${s.fix}:12` && e.question.text === 'This change is for your look. Merge it?');
  // A file list that cannot be read is asked about: a screen change never merges unseen.
  const u = await install({ files: new Error('HTTP 502') });
  await assert.rejects(u.arm, e => e.blocked);
  for (const f of ['site/index.html', 'web/src/App.tsx', 'mac/Sources/Pane.swift', 'app/styles.css']) assert.ok(SCREEN.test(f), f);
  for (const f of ['src/watch.mjs', 'adapters/github.mjs', 'docs/changelog.md', 'tests/x.test.mjs']) assert.ok(!SCREEN.test(f), f);
});

test('a fix to app logic that draws nothing merges with no owner yes; a view, a page or a style in the app still asks', async () => {
  // The app faults the watcher asks about sit mostly in logic files: a fix there changes no screen the user sees.
  const logic = ['mac/core.swift', 'mac/updater.swift', 'mac/runtime.swift', 'web/model/tickets.js', 'web/logic.js', 'web/tests/logic.test.js', 'mac/docs/notes.md'];
  for (const f of logic) assert.ok(!SCREEN.test(f), f);
  const s = await install({ files: ['mac/core.swift', 'web/model/tickets.js', 'web/tests/logic.test.js'] });
  assert.equal(await s.arm(), 'armed 12');
  assert.equal(s.db.openQuestion(s.fix), null);
  // A view, a page or a style is a screen, also under a logic folder or with a logic word in its name.
  for (const f of ['mac/statusitem.swift', 'mac/page.swift', 'mac/onboarding.swift', 'web/card.js', 'web/app.js', 'web/model/badge.css', 'mac/onboarding/index.html', 'mac/coreview.swift']) assert.ok(SCREEN.test(f), f);
  const v = await install({ files: ['mac/core.swift', 'mac/statusitem.swift'] });
  await assert.rejects(v.arm, e => e.blocked);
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
  const open = s.open();
  assert.equal(open.length, 1, 'one question');
  assert.match(s.db.openQuestion(open[0].id).body.body, new RegExp(`The fix ${s.fix} did not hold: .+ reverts it, with no merge question\\. It still shows on 1\\.5\\.0, a version that holds the fix\\.`));

  const c = await install({ releaseOf: async sha => (sha === SHA ? '1.5.0' : null) });
  await c.merge();
  c.later(4);
  await c.apply(look('1.4.0'));
  c.later(24);
  await c.apply(look(null, false));
  assert.equal(c.db.keyed('fixheld:').length, 0, 'inside the stop window nothing is confirmed');
  c.later(60);
  await c.apply(look('1.4.0'));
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
