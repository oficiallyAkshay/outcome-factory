// An answered audit pick is filed without waiting for the outcome that holds the audit to finish its review: the controller starts a
// filing-only run (job `filing`) on the holding outcome, even while a sibling audit still waits for its answer. The run files the
// shape the review agent decides and never judges lines or closes the outcome.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { answer } from '../src/questions.mjs';
import { FILING_RUNBOOK } from '../src/filing.mjs';
import { loadConfig } from '../src/config.mjs';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withKey } from '../src/stage.mjs';
const bare = t => withKey(t); // a filed title carries its line's key; these asserts read the words

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' }, { id: 'filing', kind: 'code', run: 'outcome.filing' },
  { id: 'review', kind: 'agent', index: '/review.md' }, { id: 'apply', kind: 'code', run: 'outcome.apply' }] };
const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/build.md' }, { id: 'report', kind: 'code', run: 'report' }] };
const LANES = [{ id: 'l', key: 'repo', values: ['ensemble'], slots: 4 }];
const until = async (f, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await new Promise(r => setTimeout(r, 15)); } return f(); };
const FINDINGS = [{ key: 'a-leak', title: 'A key leaked', problem: 'It sits in history.', evidence: 'git log', repo: 'ensemble' }, { key: 'b-port', title: 'A port is open', problem: 'Port 22.', evidence: 'ufw', repo: 'ensemble' }];

function world() {
  const db = open(':memory:');
  const seen = [];
  const adapters = { tracker: local({ db }), agent: { run: async ({ ticket, step, outputs }) => {
    if (step.id === 'make') return /^A\d/.test(ticket.id) ? { status: 'done', result: 'x', findings: FINDINGS } : { status: 'done', result: 'built' };
    if (ticket.id !== 'TOP') return { status: 'done', result: 'x', verdict: 'ask', question: { text: 'q', choices: ['a'], suggestion: 'a', evidence: ['e'] } }; // a fixing outcome that reviews itself has nothing to file
    seen.push({ ticket: ticket.id, only: outputs.filing?.only === true, picks: outputs.filing?.picks?.length });
    return { status: 'done', result: 'x', verdict: 'files', files: [{ title: 'Fix what the audit found: Audit one', goal: 'g', answer: 'a-leak; b-port', covers: ['a-leak', 'b-port'], children: [
      { title: 'Close the key leak and the open port', body: 'Both.', covers: ['a-leak', 'b-port'], repo: 'ensemble' }] }] };
  } } };
  const { code, waits } = builtins(adapters);
  code.report = () => 'ok';
  const c = createController(db, { lanes: LANES, slots: 4, runbooks: { review: REVIEW, build: BUILD, filing: FILING_RUNBOOK }, code, waits, adapters });
  db.on('event', () => c.tick());
  db.upsertTicket({ id: 'TOP', source: 's', title: 'Keep it safe', repo: 'ensemble', job: 'review', intent: 'open', body: 'Goal.\n\n## Done when\n- every audit is picked and fixed' });
  db.upsertTicket({ id: 'A1', source: 's', title: 'Audit one', parent: 'TOP', job: 'build', intent: 'open', line: 1, repo: 'ensemble', labels: ['role:audit-pick'] });
  db.upsertTicket({ id: 'A2', source: 's', title: 'Audit two', parent: 'TOP', job: 'build', intent: 'open', line: 1, repo: 'ensemble', labels: ['role:audit-pick'] });
  return { db, c, seen };
}

test('an outcome with one answered audit and one audit still waiting files the answered audit\'s picks without closing the outcome', async () => {
  const { db, c, seen } = world();
  await c.tick();
  await until(() => db.openQuestion('A1') && db.openQuestion('A2'));
  answer(db, 'A1', { round: db.openQuestion('A1').round, text: 'a-leak; b-port' });
  assert.ok(await until(() => db.entries('A1', 'need').length === 1), 'the picks are filed while A2 still waits');
  await c.settle();
  assert.ok(db.openQuestion('A2'), 'the sibling audit still waits for its answer');
  const head = db.tickets().find(t => /^Fix the findings of /.test(t.title ?? ''));
  assert.ok(head, 'filed as the fixing outcome');
  assert.equal(head.parent ?? null, null, 'beside the holding outcome, never under it');
  assert.ok(!db.children('TOP').some(t => t.id === head.id));
  assert.deepEqual(db.children(head.id).map(t => bare(t.title)), ['Close the key leak and the open port']);
  assert.deepEqual(db.entries(db.children(head.id)[0].id, 'covers')[0].body.keys, ['a-leak', 'b-port'], 'the ticket records the picks it covers');
  assert.equal(db.entries('A1', 'need').length, 1, 'the pick is marked filed');
  assert.notEqual(db.ticket('TOP').stage, 'done', 'the outcome is not closed');
  assert.deepEqual(seen, [{ ticket: 'TOP', only: true, picks: 1 }], 'one filing-only run, no line judging');
  const runs = db.runsOf('TOP');
  assert.deepEqual(runs.map(r => [r.job, r.state]), [['filing', 'done']]);
  assert.equal(db.lines('TOP').every(l => l.state !== 'met'), true, 'no line judged');
  // Nothing waits any more: another tick starts no second run.
  await c.tick(); await c.settle();
  assert.equal(db.runsOf('TOP').length, 1);
});

test('a pick answered while the filing run is open waits for the next run, and no outcome gets two runs at once', async () => {
  const { db, c, seen } = world();
  await c.tick();
  await until(() => db.openQuestion('A1') && db.openQuestion('A2'));
  answer(db, 'A1', { round: db.openQuestion('A1').round, text: 'a-leak' });
  await until(() => db.runsOf('TOP').length === 1);
  answer(db, 'A2', { round: db.openQuestion('A2').round, text: 'b-port' });
  assert.ok(await until(() => db.entries('A1', 'need').length === 1 && db.entries('A2', 'need').length === 1));
  await c.settle();
  assert.deepEqual(db.runsOf('TOP').map(r => r.job).filter(j => j === 'filing'), ['filing', 'filing'], 'two filing runs (the outcome\'s own review may follow once every audit is answered)');
  assert.deepEqual(seen.filter(s => s.only).map(s => s.picks), [1, 1], 'each run took the batch waiting when it read its context');
});

test('the config carries the filing-only runbook, its agent index read against the config folder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-frun-'));
  const p = join(dir, 'c.json');
  writeFileSync(p, JSON.stringify({ adapters: { tracker: { kind: 'local' } } }));
  const cfg = loadConfig(p);
  assert.deepEqual(cfg.runbooks.filing.steps.map(s => s.id), ['filing', 'review', 'apply']);
  assert.ok(cfg.runbooks.filing.steps[1].index.startsWith(dir), 'the agent index is read against the config folder');
});
