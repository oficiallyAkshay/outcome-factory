// An outbound-screen question stored before 2026-12-13 holds the old labels (Approve, Remove the lines, Refuse). At start the engine
// withdraws one that only removed lines stopped (they stop nothing now) and runs its ticket again, and shows every other one with
// the current labels, keeping its suggestion and what each choice does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { ask, answer, cleared, settleScreenAsks, SCREEN_CHOICES, APPROVE, REMOVE, OLD_LABELS } from '../src/questions.mjs';
import { approvalKey } from '../src/screen.mjs';
import { buildEngine } from '../src/engine.mjs';
import { loadConfig } from '../src/config.mjs';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const OLD = [{ label: 'Approve', description: 'Let these lines go out.' }, { label: 'Remove the lines', description: 'Take the stopped lines out and send the change again.' }, { label: 'Refuse', description: 'Keep them in. This run stops.' }];
const stopsOf = rule => [{ rule, lines: [{ path: 'src/a.mjs', sign: '+', text: 'line' }] }];
// As the engine stored it on 2026-12-12: the run waits on the question.
function stored(db, id, rule, n) {
  db.upsertTicket({ id, source: 'linear', job: 'build', outcome: id });
  assert.ok(db.startRun({ id: `r-${id}`, ticket: id, job: 'build', lane: 'main' }));
  const round = ask(db, id, { need: { kind: 'ticket' }, text: 'Let this change go out?', body: `The outbound screen stopped it: ${rule} (${n} lines).`, choices: OLD, screen: approvalKey(stopsOf(rule)),
    class: 'security', suggestion: 'Remove the lines', evidence: `the screen's rules that stopped it: ${rule} (${n} lines)` });
  db.setStep(`r-${id}`, 'build/push', 'waiting', { asked: round, until: { kind: 'question', ticket: id, round } });
  assert.ok(db.moveRun(`r-${id}`, ['running'], 'waiting'));
  return round;
}
const board = () => { let t = 1000; return open(':memory:', { now: () => ++t }); };
const labels = q => q.body.choices.map(c => c.label);
const OLD_WORDS = Object.values(OLD_LABELS);

test('a stored question stopped only by removed lines is withdrawn and its ticket runs again', () => {
  const db = board();
  const round = stored(db, 'A-1', 'deletions', 989);
  settleScreenAsks(db);
  assert.equal(db.openQuestion('A-1'), null);
  assert.match(db.entries('A-1', 'note').find(e => e.key === `settled:A-1:${round}`).body.text, /removed lines no longer stop/);
  const run = db.runsOf('A-1').at(-1);
  assert.deepEqual([run.state, run.end_reason], ['cancelled', 'withdrawn']); // a withdrawal is no stop: the ticket is ready again
  assert.equal(run.withdrawn_by, 'settled');
  assert.notEqual(db.ticket('A-1').stage, 'stopped');
});

for (const [rule, n] of [['secret', 2], ['protected', 3]]) {
  test(`a stored ${rule} stop shows the current labels, with its suggestion and what each does`, () => {
    const db = board();
    stored(db, 'B-1', rule, n);
    settleScreenAsks(db);
    const q = db.openQuestion('B-1');
    assert.deepEqual(labels(q), SCREEN_CHOICES.map(c => c.label));
    assert.ok(!labels(q).some(l => OLD_WORDS.includes(l)));
    assert.deepEqual(q.body.choices.map(c => c.description), SCREEN_CHOICES.map(c => c.description));
    assert.equal(q.body.suggestion, REMOVE);
    assert.equal(db.runsOf('B-1').at(-1).state, 'waiting');
    // His answer by a new label passes the same stop.
    assert.ok(answer(db, 'B-1', { round: q.round, choice: APPROVE }));
    assert.doesNotThrow(() => cleared(db, 'B-1', stopsOf(rule)));
  });
}

// A private word goes back to the build now, never to the owner: an open question only private words raised, with any labels, is
// withdrawn at start and its ticket runs again. One with another rule beside the words stays open.
test('a stored question only private words raised is withdrawn and its ticket runs again, with old or current labels', () => {
  const db = board();
  const old = stored(db, 'P-1', 'private-words', 1);
  db.upsertTicket({ id: 'P-2', source: 'linear', job: 'build', outcome: 'P-2' });
  assert.ok(db.startRun({ id: 'r-P-2', ticket: 'P-2', job: 'build', lane: 'main' }));
  const now = ask(db, 'P-2', { need: { kind: 'ticket' }, text: 'Let this change go out?', choices: SCREEN_CHOICES, screen: 'k', class: 'security', suggestion: REMOVE, evidence: "the screen's rules that stopped it: private-words (2 lines)" });
  assert.ok(db.moveRun('r-P-2', ['running'], 'waiting'));
  db.upsertTicket({ id: 'P-3', source: 'linear', job: 'build', outcome: 'P-3' });
  ask(db, 'P-3', { need: { kind: 'ticket' }, text: 'Let this change go out?', choices: SCREEN_CHOICES, screen: 'k2', class: 'security', suggestion: REMOVE, evidence: "the screen's rules that stopped it: private-words (1 line), protected (1 line)" });
  assert.equal(settleScreenAsks(db), 2);
  for (const [id, round] of [['P-1', old], ['P-2', now]]) {
    assert.equal(db.openQuestion(id), null, id);
    assert.match(db.entries(id, 'note').find(e => e.key === `settled:${id}:${round}`).body.text, /a private word now goes back to the build/);
    assert.deepEqual([db.runsOf(id).at(-1).state, db.runsOf(id).at(-1).end_reason], ['cancelled', 'withdrawn'], id);
  }
  assert.notEqual(db.openQuestion('P-3'), null, 'a protected path beside the words still waits for him');
});

test('the start check runs again with no change, and leaves a current question alone', () => {
  const db = board();
  stored(db, 'C-1', 'secret', 2);
  settleScreenAsks(db);
  const once = JSON.stringify(db.openQuestion('C-1'));
  assert.equal(settleScreenAsks(db), 0);
  assert.equal(JSON.stringify(db.openQuestion('C-1')), once);
  db.upsertTicket({ id: 'D-1', source: 'linear', job: 'build', outcome: 'D-1' });
  ask(db, 'D-1', { need: { kind: 'ticket' }, text: 'Let this change go out?', choices: SCREEN_CHOICES, screen: 'k', class: 'security', suggestion: REMOVE, evidence: "the screen's rules that stopped it: secret (1 line)" });
  assert.equal(settleScreenAsks(db), 0);
  assert.equal(db.questionView('D-1', 1), null);
});

test('the engine start runs the check', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-oldq-'));
  try {
    writeFileSync(join(dir, 'c.json'), JSON.stringify({ version: 1 }));
    const db = board();
    stored(db, 'E-1', 'deletions', 93777);
    stored(db, 'E-2', 'protected', 1);
    await buildEngine(loadConfig(join(dir, 'c.json')), { db });
    assert.equal(db.openQuestion('E-1'), null);
    assert.deepEqual(labels(db.openQuestion('E-2')), SCREEN_CHOICES.map(c => c.label));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
