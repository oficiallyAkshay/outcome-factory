// A key-shaped line in a change (the screen's secret rule) goes back to the builder once, with words that say how to fix it; the
// owner is asked only when the same files stop again, in plain words, with "Rewrite the sample" for a test or fixture.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { screened } from '../src/engine.mjs';
import { runJob } from '../src/runner.mjs';
import { answer, ask, cleared, REWRITE, APPROVE, REMOVE, OLD_LABELS } from '../src/questions.mjs';
import { approvalKey } from '../src/screen.mjs';
import { local } from '../adapters/tracker/local.mjs';

const key = () => `ghp_${'a'.repeat(36)}`; // made at run time, so no line here has the shape
const diffOf = (path, lines) => [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, '@@ -1 +1 @@', ...lines].join('\n');
// A build whose agent changes the branch's diff each time it runs (diffs[n] after its nth run).
const world = (diffs, screen = {}, extra = {}) => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 's', title: 'Guard the logs', job: 'build', intent: 'open' });
  const told = [], pushed = [];
  const hub = { diff: async () => diffs[Math.min(told.length, diffs.length) - 1], named: async () => true, push: async a => { pushed.push(a.branch); return a.branch; }, ...extra };
  const adapters = screened({ tracker: local({ db }), github: hub, agent: { run: async ({ instructions }) => { told.push(instructions.join('\n')); return { status: 'done', result: 'x' }; } } }, { screen: { tracker: false, ...screen }, db });
  const { code, waits } = builtins(adapters, { screen });
  db.startRun({ id: 'r', ticket: 'T-1', job: 'build' });
  const steps = [{ id: 'make', kind: 'agent', index: '/b.md' }, { id: 'push', kind: 'code', run: 'github.push', with: { branch: 'of/T-1' } }];
  const go = () => runJob(db, { run: 'r', runbook: { id: 'build', steps }, ticket: db.ticket('T-1'), code, waits, adapters });
  return { db, go, told, pushed };
};
const sample = () => diffOf('tests/redact.test.mjs', [`+const leak = "${key()}";`]);

test('a first key-shaped stop goes back to the builder with no question', async () => {
  const { db, go, told, pushed } = world([sample(), diffOf('tests/redact.test.mjs', ['+const leak = make();'])]);
  assert.equal((await go()).redo, 'make');
  assert.equal(db.openQuestion('T-1'), null);
  assert.equal(db.entries('T-1', 'question').length, 0);
  assert.equal((await go()).state, 'done');
  assert.match(told.at(-1), /A line in tests\/redact\.test\.mjs has the shape of a credential\. If it is a made-up sample, build it at run time so that no line has that shape\. If it is real, remove it\./);
  assert.doesNotMatch(told.at(-1), /ghp_/);
  assert.deepEqual(pushed, ['of/T-1']);
});

test('a real key the builder removes never asks', async () => {
  const { db, go, pushed } = world([diffOf('src/client.mjs', [`+const token = "${key()}";`]), diffOf('src/client.mjs', ['+const token = process.env.TOKEN;'])]);
  assert.equal((await go()).redo, 'make');
  assert.equal((await go()).state, 'done');
  assert.equal(db.entries('T-1', 'question').length, 0);
  assert.deepEqual(pushed, ['of/T-1']);
});

test('a second key-shaped stop in the same file asks, in plain words, with Rewrite the sample for a test', async () => {
  const { db, go, told, pushed } = world([sample(), diffOf('tests/redact.test.mjs', [`+const leak = "${key()}"; // still`]), diffOf('tests/redact.test.mjs', ['+const leak = make();'])]);
  await go();
  assert.equal((await go()).state, 'waiting');
  const q = db.openQuestion('T-1').body;
  assert.ok(q.text.length <= 120 && q.text.endsWith('?'), q.text);
  assert.match(q.text, /1 line shaped like a key in redact\.test\.mjs/);
  assert.match(q.body, /tests\/redact\.test\.mjs adds 1 line/);
  assert.match(q.body, /builder was told once/);
  assert.deepEqual(q.choices.map(c => c.label), [APPROVE, REMOVE, REWRITE, 'Stop']);
  assert.ok(q.choices.every(c => c.description));
  assert.equal(q.suggestion, REWRITE);
  for (const t of [q.text, q.body, q.evidence]) assert.doesNotMatch(t, /ghp_/);
  assert.deepEqual(pushed, []);
  // Rewrite the sample sends the same words back to the builder; its fix then goes out.
  answer(db, 'T-1', { round: db.openQuestion('T-1').round, choice: REWRITE });
  assert.equal((await go()).redo, 'make');
  await go();
  assert.match(told.at(-1), /build it at run time so that no line has that shape/);
  assert.deepEqual(pushed, ['of/T-1']);
});

test('a key-shaped line outside a test suggests taking it out, and a yes covers only its exact lines', async () => {
  const real = diffOf('src/client.mjs', [`+const token = "${key()}";`]);
  const { db, go, pushed } = world([real, real]);
  await go(); await go();
  const q = db.openQuestion('T-1').body;
  assert.deepEqual(q.choices.map(c => c.label), [APPROVE, REMOVE, 'Stop']);
  assert.equal(q.suggestion, REMOVE);
  answer(db, 'T-1', { round: db.openQuestion('T-1').round, choice: APPROVE });
  assert.equal((await go()).state, 'done');
  assert.deepEqual(pushed, ['of/T-1']);
  // Another line in the same file is a new change: no yes covers it, and the builder already tried, so it asks.
  const other = [{ rule: 'secret', lines: [{ path: 'src/client.mjs', sign: '+', text: `x = "${key()}b"` }] }];
  assert.throws(() => cleared(db, 'T-1', other), e => e.blocked && e.question.suggestion === REMOVE);
});

test('a private repository is screened for key-shaped lines the same way', async () => {
  const { go, pushed } = world([sample(), sample()], {}, { visibility: async () => 'private' });
  assert.equal((await go()).redo, 'make');
  assert.equal((await go()).state, 'waiting');
  assert.deepEqual(pushed, []);
});

test('protected paths and private words still ask at once, with the old three choices', () => {
  const db = open(':memory:');
  const stops = [{ rule: 'protected', lines: [{ path: 'deploy/a.conf', sign: '+', text: 'a = 1' }] }];
  assert.throws(() => cleared(db, 'T-1', stops), e => e.blocked && e.question.text === 'Let this change go out?' && e.question.choices.length === 3);
  const mixed = [...stops, { rule: 'secret', lines: [{ path: 'deploy/a.conf', sign: '+', text: key() }] }];
  assert.throws(() => cleared(db, 'T-1', mixed), e => e.blocked && !e.sendBack);
});

test('an answered key-shaped question with the old labels still reads', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 's', title: 't', job: 'build', intent: 'open' });
  const stops = [{ rule: 'secret', lines: [{ path: 'src/a.mjs', sign: '+', text: 'masked' }] }];
  const round = ask(db, 'T-1', { need: { kind: 'ticket' }, text: 'Let this change go out?', choices: [OLD_LABELS.approve, OLD_LABELS.remove, OLD_LABELS.refuse], screen: approvalKey(stops), class: 'security', suggestion: OLD_LABELS.remove, evidence: 'secret (1 line)' });
  answer(db, 'T-1', { round, choice: OLD_LABELS.approve });
  assert.doesNotThrow(() => cleared(db, 'T-1', stops));
  const db2 = open(':memory:');
  db2.upsertTicket({ id: 'T-1', source: 's', title: 't', job: 'build', intent: 'open' });
  const r2 = ask(db2, 'T-1', { need: { kind: 'ticket' }, text: 'Let this change go out?', choices: [OLD_LABELS.approve, OLD_LABELS.remove, OLD_LABELS.refuse], screen: approvalKey(stops), class: 'security', suggestion: OLD_LABELS.remove, evidence: 'secret (1 line)' });
  answer(db2, 'T-1', { round: r2, choice: OLD_LABELS.remove });
  assert.throws(() => cleared(db2, 'T-1', stops), e => /Take the stopped lines out/.test(e.sendBack));
});
