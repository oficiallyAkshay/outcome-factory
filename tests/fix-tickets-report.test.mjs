// Fix tickets report back to the watcher. On each look the watcher reads the stage of the fix tickets it filed: a fix that stopped
// (its run failed and was dropped) raises one question with the reason, and its finding can be asked again. A finding seen again on
// a state that holds the merged fix gets a revert of that fix, which merges without the owner's yes, and the finding is asked again.
// A finding seen on a state from before the fix causes no revert.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { answer } from '../src/questions.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { FIX_IT, REVERT, answerFindings } from '../src/watch.mjs';

const BODY = line => `Goal\n\n## Done when\n- ${line}`;
const SHA = 'abc1234def';
const wait = { line: 1, result: 'wait', next: 240, value: '3 errors a day', method: 'error events per day' };
const look = (seen, extra = {}) => ({ status: 'done', result: 'watching', verdict: 'wait', fixOutcome: 'F', lines: [wait],
  seen: [{ fingerprint: 'crash-a', measure: 3, title: 'The app crashes', detail: 'on save', state: '1.4.0', ...seen }], ...extra });

// A watcher W with its fix outcome F (for the owner's look, so a child would merge only after his yes), one look that asks
// crash-a, and the owner's Fix it: the fix ticket is filed and the finding is at fixing.
async function install() {
  const db = open(':memory:');
  const tracker = local({ db });
  const merged = [];
  const github = { mergedIn: async n => (merged.push(n), { commit: SHA, version: null }), armMerge: async n => `armed ${n}` };
  const adapters = { tracker, github };
  const { code } = builtins(adapters);
  db.upsertTicket({ id: 'W', source: 's', job: 'review', intent: 'open', title: 'Watch the errors', body: BODY('No crash is seen for 30 days') });
  db.upsertTicket({ id: 'F', source: 's', job: 'review', intent: 'open', title: 'Fix the watched crashes', body: BODY('Each crash is fixed'), roles: ['owner-review'] });
  let n = 0;
  const apply = r => code['outcome.apply']({ db, run: `W#${++n}`, ticket: db.ticket('W'), step: {}, outputs: { review: r } });
  await apply(look({}));
  const asks = () => db.children('F').filter(t => t.kind === 'gate');
  answer(db, asks()[0].id, { round: 1, choice: FIX_IT });
  await answerFindings(db, adapters);
  const finding = () => db.findings('W')[0];
  assert.equal(finding().state, 'fixing');
  return { db, code, apply, asks, finding, fix: finding().fix, merged };
}
const openAsks = (db, asks) => asks().filter(q => db.openQuestion(q.id));

test('a fix ticket whose run failed raises one question with the failure reason, and its finding is askable again', async () => {
  const { db, apply, asks, finding, fix } = await install();
  db.startRun({ id: `${fix}#1`, ticket: fix, job: 'build' });
  db.setStep(`${fix}#1`, 'build/make', 'failed', { error: 'the tests of the save path fail on main', dropped: true });
  db.moveRun(`${fix}#1`, ['running'], 'failed');
  assert.equal(db.ticket(fix).stage, 'stopped');
  await apply(look({ measure: 4 }));
  const open = openAsks(db, asks);
  assert.equal(open.length, 1, 'one question');
  const q = db.openQuestion(open[0].id);
  assert.match(q.body.body, new RegExp(`The fix ticket ${fix} stopped: the tests of the save path fail on main`));
  assert.deepEqual(q.body.choices.map(c => c.label), [FIX_IT, 'Skip']);
  assert.equal(finding().state, 'asked', 'the finding was set back to askable and asked again');
  assert.equal(finding().fix, null);
  await apply(look({ measure: 5 }));
  assert.equal(openAsks(db, asks).length, 1, 'a later look asks nothing more');
});

test('a finding seen on a state that holds the merged fix files a revert that merges without the owner\'s yes, and asks the finding again', async () => {
  const { db, code, apply, asks, finding, fix, merged } = await install();
  db.startRun({ id: `${fix}#1`, ticket: fix, job: 'build' });
  db.setPr(`${fix}#1`, 41);
  db.moveRun(`${fix}#1`, ['running'], 'done');
  // The next look reads the fix as done and keeps its merge commit; the look after it gets the fix to judge against.
  await apply(look({ measure: 3, state: '1.4.0' }));
  assert.deepEqual(merged, [41]);
  assert.deepEqual([finding().state, finding().fixedIn], ['fixed', SHA]);
  const lines = await code['outcome.children']({ db, ticket: db.ticket('W') });
  assert.deepEqual(lines.find(x => x.kind === 'lines').fixes, [{ fingerprint: 'crash-a', ticket: fix, fixedIn: SHA }]);
  await apply(look({ measure: 3, state: '1.5.0', holdsFix: true }));
  const revert = db.children('F').find(t => t.title.startsWith('Revert:'));
  assert.ok(revert, 'a revert ticket is filed under the fix outcome');
  assert.deepEqual(db.ticket(revert.id).roles, [REVERT, 'engine'], 'a revert is the engine\'s own ticket');
  assert.match(revert.body, /Revert pull request 41 \(merge commit abc1234def\)/);
  assert.equal(revert.job, 'build');
  // Its pull request is armed with no merge question.
  db.startRun({ id: `${revert.id}#1`, ticket: revert.id, job: 'build' });
  db.setPr(`${revert.id}#1`, 42);
  assert.equal(await code['github.pr.arm']({ db, run: `${revert.id}#1`, ticket: db.ticket(revert.id), outputs: {} }), 'armed 42');
  assert.equal(db.openQuestion(revert.id), null);
  const open = openAsks(db, asks);
  assert.equal(open.length, 1, 'the finding is asked again');
  assert.match(db.openQuestion(open[0].id).body.body, new RegExp(`The fix ${fix} did not hold: ${revert.id} reverts it`));
  assert.equal(finding().state, 'asked');
});

test('a revert takes the repository of the fix pull request it reverts, and asks no repository question', async () => {
  const { db, apply, fix } = await install();
  // The fix outcome F has no repository and its children are in two; the fix and its merged pull request are in outcome-factory-engine.
  db.upsertTicket({ id: fix, source: 's', repo: 'outcome-factory-engine' });
  db.upsertTicket({ id: 'F-web', parent: 'F', source: 's', job: 'build', intent: 'open', title: 'Fix the site crash', repo: 'outcome-factory-web' });
  db.startRun({ id: `${fix}#1`, ticket: fix, job: 'build' });
  db.setPr(`${fix}#1`, 41);
  db.moveRun(`${fix}#1`, ['running'], 'done');
  await apply(look({ state: '1.4.0' }));
  await apply(look({ state: '1.5.0', holdsFix: true }));
  const revert = db.children('F').find(t => t.title.startsWith('Revert:'));
  assert.equal(db.ticket(revert.id).repo, 'outcome-factory-engine');
  assert.equal(db.openQuestion(revert.id), null);
});

test('a finding seen on a state from before the fix causes no revert', async () => {
  const { db, apply, asks, finding, fix } = await install();
  db.startRun({ id: `${fix}#1`, ticket: fix, job: 'build' });
  db.setPr(`${fix}#1`, 41);
  db.moveRun(`${fix}#1`, ['running'], 'done');
  await apply(look({ state: '1.4.0', holdsFix: false }));
  await apply(look({ state: '1.4.0' }));
  assert.equal(db.children('F').filter(t => t.title.startsWith('Revert:')).length, 0);
  assert.equal(openAsks(db, asks).length, 0, 'nothing is asked');
  assert.equal(finding().state, 'fixed');
});
