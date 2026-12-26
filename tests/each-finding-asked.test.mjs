// Each finding asked: every state change of a watch finding happens on the live path. A look asks a new finding once (also across an
// engine restart), the owner's Skip or Fix it sets skipped or fixing, and the merge of the fix ticket's pull request sets fixed, in
// the state that holds the merge, so a look on that state or a later one asks again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { FIX_IT, SKIP, answerFindings } from '../src/watch.mjs';
import { answer } from '../src/questions.mjs';

const BODY = line => `Goal\n\n## Done when\n- ${line}`;
const look = (measure, state = '1.4.0', fp = 'crash-a') => ({ status: 'done', result: 'watching', verdict: 'wait', fixOutcome: 'F',
  lines: [{ line: 1, result: 'wait', next: 240, value: `${measure} errors a day`, method: 'error events per day' }],
  seen: [{ fingerprint: fp, measure, title: `Finding ${fp}`, detail: `seen ${measure} times`, state }] });

function install(file = ':memory:', hub = {}) {
  let n = 0;
  const tracker = { name: 'fake', create: async ({ title, body, parent, job, kind }) => ({ id: `N-${++n}-${Math.random().toString(36).slice(2, 6)}`, title, body, parent, blockers: [], job: job ?? 'build', ...(kind ? { kind } : {}) }) };
  const adapters = { tracker, github: { slug: 'o/r', pr: async () => ({ state: 'merged', checks: { failing: [], pending: [], cancelled: [] } }), ...hub } };
  const { code, waits } = builtins(adapters);
  const mk = db => {
    if (!db.ticket('W')) {
      db.upsertTicket({ id: 'W', source: 's', job: 'review', intent: 'open', title: 'Watch the errors', body: BODY('No crash is seen for 30 days') });
      db.upsertTicket({ id: 'F', source: 's', job: 'review', intent: 'open', title: 'Fix the watched crashes', body: BODY('Each crash the owner picks is fixed') });
    }
    let k = 0;
    return {
      db,
      apply: review => code['outcome.apply']({ db, run: `W#${db.now()}-${++k}`, ticket: db.ticket('W'), step: {}, outputs: { review } }),
      asks: () => db.children('F').filter(t => t.kind === 'gate'),
      open: () => db.children('F').filter(t => t.kind === 'gate' && db.openQuestion(t.id)),
      finding: (fp = 'crash-a') => db.findings('W').find(f => f.fingerprint === fp),
      answered: async () => { const p = answerFindings(db, adapters); if (p) await p; },
      merge: async (fix, pr = 12) => { db.setPr(`${fix}#1`, pr); return waits['github.pr.merged']({ db, run: `${fix}#1`, ticket: db.ticket(fix), outputs: {}, step: {} }); },
    };
  };
  return { mk, open: () => mk(open(file)) };
}

test('a new finding raises one question and is asked; 2 more looks, also after the database is closed and opened again, raise none', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-finding-'));
  try {
    const e = install(join(dir, 'of.db'));
    let s = e.open();
    await s.apply(look(3));
    assert.equal(s.asks().length, 1, 'one question for the new finding');
    assert.equal(s.finding().state, 'asked');
    await s.apply(look(4));
    assert.equal(s.asks().length, 1, 'the second look asks nothing');
    s.db.close();
    s = e.open();
    await s.apply(look(4));
    assert.equal(s.asks().length, 1, 'the third look, after the restart, asks nothing');
    assert.equal(s.finding().state, 'asked');
    assert.equal(s.finding().looks, 3);
    s.db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Skip sets skipped and keeps the measure of that moment; Fix it sets fixing with the fix ticket', async () => {
  const s = install().open();
  await s.apply(look(3, '1.4.0', 'crash-a'));
  await s.apply(look(2, '1.4.0', 'crash-b'));
  await s.apply(look(5, '1.4.0', 'crash-a')); // the measure grows before the answer
  const of = fp => s.asks().find(q => q.body.includes(`Finding: ${fp}`)).id;
  answer(s.db, of('crash-a'), { round: 1, choice: SKIP });
  answer(s.db, of('crash-b'), { round: 1, choice: FIX_IT });
  await s.answered();
  assert.equal(s.finding('crash-a').state, 'skipped');
  assert.equal(s.finding('crash-a').skipMeasure, 5, 'the skip keeps the measure of the moment it was answered');
  const b = s.finding('crash-b');
  assert.equal(b.state, 'fixing');
  const fix = s.db.ticket(b.fix);
  assert.ok(fix, 'the finding names its fix ticket');
  assert.match(fix.body, /Finding: crash-b/);
});

test('the merge of the fix ticket sets fixed in the released version; a look asks again only on that version or a later one', async () => {
  const merged = [];
  const s = install(':memory:', { mergedIn: async n => { merged.push(n); return { commit: 'c0ffee', version: '1.5.0' }; } }).open();
  await s.apply(look(3));
  answer(s.db, s.asks()[0].id, { round: 1, choice: FIX_IT });
  await s.answered();
  const fix = s.finding().fix;
  assert.match(await s.merge(fix), /\/pull\/12$/);
  assert.deepEqual(merged, [12]);
  assert.equal(s.finding().state, 'fixed');
  assert.equal(s.finding().fixedIn, '1.5.0');
  await s.apply(look(3, '1.4.0'));
  assert.equal(s.open().length, 0, 'a look on the state before the fix asks nothing');
  assert.equal(s.finding().state, 'fixed');
  await s.apply(look(3, '1.6.0'));
  assert.equal(s.open().length, 0, 'a look on a later state asks nothing: the same fix goes back to its build');
  assert.equal(s.finding().state, 'fixing');
  assert.equal(s.finding().fix, fix, 'no second fix ticket');
});

test('a fix merged before its release names the merge commit, and the version once a release holds it', async () => {
  const s = install(':memory:', { mergedIn: async () => ({ commit: 'c0ffee', version: null }), releaseOf: async sha => (sha === 'c0ffee' ? '1.6.0' : null) }).open();
  await s.apply(look(3));
  answer(s.db, s.asks()[0].id, { round: 1, choice: FIX_IT });
  await s.answered();
  await s.merge(s.finding().fix);
  assert.equal(s.finding().fixedIn, 'c0ffee', 'no release holds the merge yet: the merge commit');
  await s.apply(look(3, '1.5.0'));
  assert.equal(s.finding().fixedIn, '1.6.0', 'the look reads the release that now holds it');
  assert.equal(s.open().length, 0, 'a look on 1.5.0 does not hold the fix of 1.6.0');
  await s.apply(look(3, 'c0ffee'));
  assert.equal(s.open().length, 0);
  await s.apply(look(3, '1.6.0'));
  assert.equal(s.open().length, 0, 'a look on 1.6.0 sends the same fix back to its build');
  assert.equal(s.finding().state, 'fixing');
});

test('a merge of a ticket that fixes no finding reads nothing more', async () => {
  const s = install(':memory:', { mergedIn: async () => { throw new Error('not read'); } }).open();
  s.db.upsertTicket({ id: 'T-1', source: 's', job: 'build', intent: 'open', title: 'Other work' });
  assert.match(await s.merge('T-1'), /\/pull\/12$/);
});
