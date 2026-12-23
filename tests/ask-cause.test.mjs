// A question for what the owner's last answer already granted, with the named thing unchanged, never goes to him again, whatever its
// words; the ticket holds with the missing thing named and one fix is filed per cause (replay of a ticket asked three times for a
// signed-in browser that "Set up the browser, then retry" never set up). A choice that names an action names what performs it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { answer } from '../src/questions.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { NO_BROWSER } from '../src/signed-in-browser.mjs';
import { unperformed, causeOf } from '../src/ask-cause.mjs';

const build = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }] };
const rules = { filing: { alarms: { under: 'FIXES', repo: 'engine' } } };
const SET_UP = { label: 'Set up the browser, then retry', description: 'The engine files a fix ticket that sets the signed-in browser up, then runs this ticket again.' };
const ask = (text, evidence, choices = [SET_UP, { label: 'Stop', description: 'The ticket stops here.' }]) =>
  Object.assign(new Error('agent blocked'), { kind: 'fatal', blocked: true, question: { text, choices, suggestion: 'Set up the browser, then retry', evidence, files: [], lost: [] } });

function board() {
  const db = open(':memory:');
  db.upsertTicket({ id: 'FIXES', source: 'local', title: 'Engine fixes', job: 'review' });
  db.upsertTicket({ id: 'O-1', source: 'local', title: 'An outcome', job: 'review' });
  db.upsertTicket({ id: 'T-1', source: 'local', title: 'Check the private app', job: 'build', parent: 'O-1', outcome: 'O-1' });
  assert.ok(db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  return db;
}
const go = (db, error) => executeRun(db, 'T-1#1', { runbooks: { build }, rules, adapters: { tracker: local({ db }), agent: { run: async () => { throw error; } } } });
const again = db => assert.ok(db.moveRun('T-1#1', ['waiting'], 'running', { claimUntil: db.now() + 60_000 }));
const fixes = db => db.tickets().filter(t => /^Fix the engine fault/.test(t.title ?? ''));
const QUESTIONS = [
  ['Can I check the private app without a signed-in browser?', [`OF_BROWSER_ERROR: ${NO_BROWSER}`]],
  ['The app asks for a Google sign-in and no browser is attached. How do we go on?', [`The run read OF_BROWSER_ERROR: ${NO_BROWSER}`]],
  ['Is it all right to end the check without a signed-in browser?', [`OF_BROWSER_ERROR: ${NO_BROWSER}`]],
];

test('the same missing browser asked three times in other words reaches the owner once, and files one fix', async () => {
  const db = board();
  const first = await go(db, ask(...QUESTIONS[0]));
  assert.equal(first.state, 'waiting', JSON.stringify(first));
  assert.ok(answer(db, 'T-1', { round: 1, choice: SET_UP.label }));
  again(db);
  const second = await go(db, ask(...QUESTIONS[1]));
  assert.equal(second.state, 'cancelled', JSON.stringify(second));
  assert.equal(db.run('T-1#1').withdrawn_by, 'fix');
  assert.equal(db.entries('T-1', 'question').length, 1, 'no second question');
  assert.equal(fixes(db).length, 1, 'one fix ticket');
  assert.ok(db.entries('T-1', 'note').some(n => /Held\. The owner already answered question 1/.test(n.body.text) && /no signed-in browser is set up/.test(n.body.text)), 'the reason names the missing thing');
  assert.deepEqual(db.ticket('T-1').blockers, [fixes(db)[0].id], 'the ticket waits on the fix');
  // A third ask, in a third wording, files no second fix and asks nothing.
  assert.ok(db.startRun({ id: 'T-1#2', ticket: 'T-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  await executeRun(db, 'T-1#2', { runbooks: { build }, rules, adapters: { tracker: local({ db }), agent: { run: async () => { throw ask(...QUESTIONS[2]); } } } });
  assert.equal(db.entries('T-1', 'question').length, 1, 'no third question');
  assert.equal(fixes(db).length, 1, 'still one fix');
});

test('a question about another cause on the same ticket still reaches the owner', async () => {
  const db = board();
  await go(db, ask(...QUESTIONS[0]));
  assert.ok(answer(db, 'T-1', { round: 1, choice: SET_UP.label }));
  again(db);
  const other = await go(db, ask('Chrome is set but down. Start it?', ['no Chrome answers on port 9333'], [{ label: 'Stop', description: 'The ticket stops.' }, { label: 'Wait', description: 'It waits.' }]));
  assert.equal(other.state, 'waiting', JSON.stringify(other));
  assert.equal(db.entries('T-1', 'question').length, 2, 'asked');
  assert.equal(fixes(db).length, 0);
});

test('words of his own with the answer are new information: the same cause is asked again', async () => {
  const db = board();
  await go(db, ask(...QUESTIONS[0]));
  assert.ok(answer(db, 'T-1', { round: 1, choice: SET_UP.label, text: 'I attached it just now, look again' }));
  again(db);
  await go(db, ask(...QUESTIONS[1]));
  assert.equal(db.entries('T-1', 'question').length, 2);
});

test('a choice that names an action nothing performs is refused with the reason, and one that names its doer is not', async () => {
  assert.deepEqual(unperformed({ choices: [{ label: 'Set up the browser, then retry' }, { label: 'Stop' }] }), ['Set up the browser, then retry']);
  assert.deepEqual(unperformed({ choices: ['Turn on the flag', 'Attach the folder'] }), ['Turn on the flag', 'Attach the folder']);
  assert.deepEqual(unperformed({ choices: [SET_UP] }), []);
  assert.deepEqual(unperformed({ choices: [{ label: 'Start Chrome', description: 'You open a terminal and run the command below.' }] }), []);
  assert.deepEqual(unperformed({ choices: [{ label: 'Start Chrome' }], commands: ['chrome --remote-debugging-port=9222'] }), []);
  assert.equal(causeOf({ text: 'x', evidence: ['OF_DISK_ERROR: no space left'] }), 'disk: no space left');
  const db = board();
  const told = [];
  const bare = ask('Can I go on?', ['e'], [{ label: 'Set up the browser, then retry', description: 'It tries again.' }, { label: 'Stop', description: 'It stops.' }]);
  const res = await executeRun(db, 'T-1#1', { runbooks: { build }, rules, adapters: { tracker: local({ db }), agent: { run: async ({ instructions }) => { told.push(instructions.join('\n')); throw bare; } } } });
  assert.equal(told.length, 2, 'the agent was sent back once, then the step failed');
  assert.ok(db.entries('T-1', 'question').every(q => !q.body.choices?.some(c => c.label === 'Set up the browser, then retry')), 'never shown to the owner as asked');
  assert.match(told.at(-1), /names an action, and nothing performs it/);
});
