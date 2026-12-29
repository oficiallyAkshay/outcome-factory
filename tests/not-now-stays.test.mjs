// Not now is kept for the thing a question asks, not for the ticket or the words. The repositories, commands and tickets here are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { answer, ask } from '../src/questions.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { keyOf, isNotNow, isOff, listOff, startNotNow } from '../src/not-now.mjs';

const build = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }] };
const rules = { classes: ['owner', 'other'] };
const CMDS = ['git branch -d old-work', 'git push origin --delete old-work'];
const asked = (text, commands = CMDS) => Object.assign(new Error('agent blocked'), { kind: 'fatal', blocked: true, question: { text, choices: [{ label: 'Delete it', description: 'Removes the branch.' }, { label: 'Leave it archived', description: 'Keeps the branch.' }], suggestion: 'Delete it', evidence: ['the branch is merged'], files: [], lost: [], commands } });

function board(tickets = [['T-1', 'widgets']]) {
  const db = open(':memory:');
  for (const [id, repo] of tickets) {
    db.upsertTicket({ id, source: 'local', title: `Clean ${id}`, job: 'build', repo });
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', runbook: bundleOf({ build }, 'build') }));
  }
  return db;
}
const go = (db, id, error) => executeRun(db, `${id}#1`, { runbooks: { build }, rules, adapters: { tracker: local({ db }), agent: { run: async () => { throw error; } } } });
const told = (db, id, re) => db.entries(id, 'instruction').some(x => re.test(x.body.text));

test('a choice that declines counts as Not now, and the key ignores words, order and spaces', () => {
  for (const c of ['Not now', 'Leave it archived', 'Skip it', { label: 'Keep it as it is' }]) assert.ok(isNotNow(c), String(c.label ?? c));
  for (const c of ['Delete it', 'Set up npm', 'Yes, go on']) assert.equal(isNotNow(c), false, c);
  assert.equal(keyOf({ commands: CMDS }, 'widgets'), keyOf({ commands: [`  ${CMDS[1]}`, CMDS[0].replace(' ', '   ')] }, 'Widgets'));
  assert.equal(keyOf({ text: 'no commands' }, 'widgets'), null);
});

test('a second ticket asking the same thing in other words raises no question after Not now', async () => {
  const db = board([['T-1', 'widgets'], ['T-2', 'widgets']]);
  await go(db, 'T-1', asked('Remove the old branch?'));
  const q = db.openQuestion('T-1');
  assert.ok(q, 'the first ticket asks');
  assert.ok(answer(db, 'T-1', { round: q.round, choice: 'Leave it archived' }));
  assert.ok(isOff(db, keyOf({ commands: CMDS }, 'widgets')));
  const before = db.tickets().length;
  await go(db, 'T-2', asked('Is it fine to drop this finished work from the remote?', [...CMDS].reverse()));
  assert.equal(db.openQuestion('T-2'), null, 'no question');
  assert.ok(told(db, 'T-2', /put it off|Not now/), 'the build is told to take its way for no');
  assert.ok(db.entries('T-2', 'note').some(n => /put this off/.test(n.body.text)), 'written on the ticket');
  assert.equal(db.tickets().length, before, 'no ticket is filed');
});

test('a different repository or a different change is still asked', async () => {
  const db = board([['T-1', 'widgets'], ['T-2', 'gadgets'], ['T-3', 'widgets']]);
  await go(db, 'T-1', asked('Remove the old branch?'));
  answer(db, 'T-1', { round: db.openQuestion('T-1').round, choice: 'Not now' });
  await go(db, 'T-2', asked('Remove the old branch?'));
  assert.ok(db.openQuestion('T-2'), 'another repository is asked');
  await go(db, 'T-3', asked('Remove the old branch?', ['git branch -d other-work']));
  assert.ok(db.openQuestion('T-3'), 'another change is asked');
  await go(db, 'T-3', asked('Remove the old branch?', [...CMDS, 'git gc']));
});

test('the list gives the thing, the choice, the date, the ticket and the button; starting it asks again and opens the ticket', async () => {
  const db = board();
  await go(db, 'T-1', asked('Remove the old branch?'));
  const round = db.openQuestion('T-1').round;
  answer(db, 'T-1', { round, choice: 'Leave it archived' });
  db.setIntent('T-1', 'closed');
  const [row] = listOff(db), key = keyOf({ commands: CMDS }, 'widgets');
  assert.equal(listOff(db).length, 1);
  assert.equal(row.key, key);
  assert.match(row.thing, /widgets: git branch -d old-work/);
  assert.equal(row.choice, 'Leave it archived');
  assert.equal(row.ticket, 'T-1');
  assert.ok(row.at > 0);
  assert.deepEqual(row.start, { method: 'POST', path: '/api/not-now/start', body: { key } });
  const r = await startNotNow(db, key, { adapters: { tracker: local({ db }) } });
  assert.equal(isOff(db, key), false, 'the entry is cleared');
  assert.deepEqual(listOff(db), []);
  assert.equal(db.ticket('T-1').stage, 'done', 'a done ticket stays done');
  const [made] = r.opened;
  assert.ok(made && made !== 'T-1', 'the work is one new linked ticket');
  assert.equal(r.ticket, made);
  assert.match(db.ticket(made).body, /Follows T-1/);
  const again = ask(db, r.ticket, { classes: rules.classes, ...r.question });
  assert.ok(again >= 1 && db.openQuestion(made), 'the question is open on the new ticket');
  assert.equal(db.openQuestion(made).body.commands.length, 2);
  assert.equal(await startNotNow(db, key), null, 'a second start finds nothing');
});

test('work the owner puts off is parked, not done, and starting it lifts the park', async () => {
  const db = board();
  await go(db, 'T-1', asked('Remove the old branch?'));
  answer(db, 'T-1', { round: db.openQuestion('T-1').round, choice: 'Leave it archived' });
  db.moveRun('T-1#1', ['waiting'], 'running');
  const r = await executeRun(db, 'T-1#1', { runbooks: { build }, rules, adapters: { tracker: local({ db }), agent: { run: async () => ({ status: 'done', result: 'put off', leftOut: [] }) } } });
  assert.equal(r.state, 'done', JSON.stringify(r));
  assert.equal(db.ticket('T-1').intent, 'held');
  assert.notEqual(db.ticket('T-1').stage, 'done');
  const started = await startNotNow(db, keyOf({ commands: CMDS }, 'widgets'), { adapters: { tracker: local({ db }) } });
  assert.deepEqual(started.opened, ['T-1']);
  assert.equal(db.ticket('T-1').intent, 'open');
  assert.equal(db.ticket('T-1').stage, 'ready');
});
