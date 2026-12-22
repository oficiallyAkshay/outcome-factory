// Taking out every line of a change never closes its ticket as done: the replay of a ticket whose whole change was lines in a
// protected file, where "Take them out" was suggested, picked, and the empty branch closed the ticket with "main already held the work".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { screened } from '../src/engine.mjs';
import { runJob } from '../src/runner.mjs';
import { answer } from '../src/questions.mjs';
import { local } from '../adapters/tracker/local.mjs';

const MAKE = { id: 'make', kind: 'agent', index: '/b.md' };
const STEPS = [MAKE, { id: 'push', kind: 'code', run: 'github.push', with: { branch: 'of/T-1' } }];
const diffOf = (path, lines) => [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, '@@ -1 +1 @@', ...lines].join('\n');

// One ticket, a build step and a push. The agent "takes the lines out" when told to: the branch then holds no change.
function world({ title, body = '', diff, protect = ['.github/**'], saysNoChange = false }) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 's', title, body, job: 'build', intent: 'open' });
  let emptied = false;
  const pushed = [];
  const hub = { diff: async () => (emptied ? '' : diff), changed: async () => !emptied, named: async () => true, push: async a => { pushed.push(a.branch); return a.branch; } };
  const agent = { run: async ({ instructions }) => { if (/Take the stopped lines out/.test(instructions.join('\n'))) emptied = true; return { status: 'done', result: 'x', ...(emptied && saysNoChange ? { noChange: true } : {}) }; } };
  const adapters = screened({ tracker: local({ db }), github: hub, agent }, { screen: { tracker: false, protected: protect }, db });
  const { code, waits } = builtins(adapters, { screen: { protected: protect } });
  db.startRun({ id: 'r', ticket: 'T-1', job: 'build' });
  const go = () => runJob(db, { run: 'r', runbook: { id: 'build', steps: STEPS }, ticket: db.ticket('T-1'), code, waits, adapters });
  return { db, go, pushed };
}

test('a change that is all lines in a protected file the ticket names is never suggested out, and taking them out leaves it not done', async () => {
  const path = '.github/workflows/ci.yml';
  const { db, go, pushed } = world({ title: 'Run the tests on every pull request', body: `Add the test job to ${path}.`, diff: diffOf(path, ['+  test: npm test']) });
  assert.equal((await go()).state, 'waiting');
  const q = db.openQuestion('T-1').body;
  assert.notEqual(q.suggestion, 'Take them out', 'the stopped lines are the whole change');
  assert.equal(q.suggestion, 'Send them', 'the ticket asks for a change to that path');
  assert.match(q.body, /asks for a change to \.github\/workflows\/ci\.yml/);
  assert.match(q.choices.find(c => c.label === 'Take them out').description, /not done/);
  // He picks it anyway: the agent takes the lines out, the branch is empty, and the ticket does not close as done.
  answer(db, 'T-1', { round: db.openQuestion('T-1').round, choice: 'Take them out' });
  assert.equal((await go()).redo, 'make');
  const end = await go();
  assert.equal(end.state, 'failed');
  assert.match(end.error, /the change was taken out/);
  assert.doesNotMatch(end.error, /main already held/);
  assert.deepEqual(pushed, []);
  assert.notEqual(db.ticket('T-1').stage, 'done');
});

test('taking the lines out stops the ticket, not done, also when the agent then says it changed nothing', async () => {
  const path = '.github/workflows/ci.yml';
  const { db, go, pushed } = world({ title: 'Tidy the build', diff: [diffOf(path, ['+on: push']), diffOf('src/a.js', ['+x'])].join('\n'), saysNoChange: true });
  assert.equal((await go()).state, 'waiting');
  answer(db, 'T-1', { round: db.openQuestion('T-1').round, choice: 'Take them out' });
  assert.equal((await go()).redo, 'make');
  const end = await go();
  assert.equal(end.state, 'failed');
  assert.match(end.error, /the change was taken out/);
  assert.deepEqual(pushed, []);
  assert.notEqual(db.ticket('T-1').stage, 'done');
});

test('a change that is all lines in a protected file the ticket does not name suggests Stop, never taking them out', async () => {
  const { db, go } = world({ title: 'Tidy the build', diff: diffOf('.github/ci.yml', ['+on: push']) });
  assert.equal((await go()).state, 'waiting');
  const q = db.openQuestion('T-1').body;
  assert.equal(q.suggestion, 'Stop');
  assert.match(q.body, /the whole change/);
});

test('a change with a protected line beside other work keeps its Take them out suggestion', async () => {
  const diff = [diffOf('.github/ci.yml', ['+on: push']), diffOf('src/a.js', ['+x'])].join('\n');
  const { db, go } = world({ title: 'Tidy the build', diff });
  assert.equal((await go()).state, 'waiting');
  const q = db.openQuestion('T-1').body;
  assert.equal(q.suggestion, 'Take them out');
  assert.doesNotMatch(q.body, /whole change/);
});

test('a change with a key-shaped line still suggests taking it out or rewriting it', async () => {
  const key = ['gh', 'p_', 'A'.repeat(36)].join('');
  const { db, go } = world({ title: 'Read the token', diff: [diffOf('src/a.js', [`+const t = '${key}';`]), diffOf('tests/a.test.js', [`+const t = '${key}';`])].join('\n'), protect: [] });
  // The builder gets a key-shaped line back once; the owner is asked when the same files stop again.
  assert.equal((await go()).redo, 'make');
  assert.equal((await go()).state, 'waiting');
  const q = db.openQuestion('T-1').body;
  assert.ok(['Take them out', 'Rewrite the sample'].includes(q.suggestion), q.suggestion);
});
