// An agent run that finds the work belongs in another repository ends with status moved: the ticket takes that repository's label,
// here and in the tracker, and the run is withdrawn, so the ticket starts again there. Nothing is asked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob, executeRun } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { parseResult } from '../adapters/agent/result.mjs';

const MAKE = { id: 'make', kind: 'agent', index: '/b.md' };
const REPOS = ['engine', 'app'];
const moves = (repo, reason = 'the routes it asks for live in the engine') => { throw Object.assign(new Error('agent moved'), { kind: 'fatal', moved: { repo, reason } }); };
function world(act, { source = 'linear' } = {}) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source, title: 'Serve the statuses route', job: 'build', intent: 'open', repo: 'app' });
  const told = [], labeled = [];
  const tracker = { ...local({ db }), setRepo: async (id, repo) => { labeled.push([id, repo]); } };
  const adapters = { tracker, agent: { run: async ({ instructions }) => { told.push(instructions.join('\n')); return act(told.length); } } };
  db.startRun({ id: 'r', ticket: 'T-1', job: 'build' });
  const go = () => runJob(db, { run: 'r', runbook: { id: 'build', steps: [MAKE] }, ticket: db.ticket('T-1'), code: {}, waits: {}, adapters, rules: { repos: REPOS } });
  return { db, go, told, labeled, adapters };
}

test('the RESULT line takes status moved with the repository it belongs in', () => {
  const r = parseResult('RESULT: {"status":"moved","result":"the routes live in the engine","repo":"engine"}');
  assert.equal(r.status, 'moved');
  assert.equal(r.repo, 'engine');
});

test('a run in the wrong repository relabels the ticket here and in the tracker, and asks nothing', async () => {
  const { db, go, labeled } = world(() => moves('Engine'));
  const res = await go();
  assert.equal(res.state, 'withdrawn');
  assert.equal(res.moved, 'engine', 'the name is matched to the configured one');
  assert.equal(db.ticket('T-1').repo, 'engine');
  assert.deepEqual(labeled, [['T-1', 'engine']]);
  assert.equal(db.openQuestion('T-1'), null, 'no question for the owner');
  assert.match(db.entries('T-1', 'note').map(e => e.body.text).join('\n'), /Moved from app to engine: the routes it asks for/);
});

test('the whole run ends withdrawn and the ticket is ready to start in its new repository', async () => {
  const { db, adapters } = world(() => moves('engine'));
  const engine = { adapters, runbooks: { build: { id: 'build', steps: [MAKE] } }, code: {}, waits: {}, rules: { repos: REPOS }, policy: {} };
  const res = await executeRun(db, 'r', engine);
  assert.equal(res.state, 'cancelled');
  assert.equal(db.run('r').end_reason, 'withdrawn');
  assert.equal(db.run('r').withdrawn_by, 'moved');
  assert.equal(db.ticket('T-1').stage, 'ready', 'a withdrawal is no stop');
  assert.equal(db.ticket('T-1').repo, 'engine');
});

test('a local ticket moves with no tracker write', async () => {
  const { db, go, labeled } = world(() => moves('engine'), { source: 'local' });
  assert.equal((await go()).state, 'withdrawn');
  assert.equal(db.ticket('T-1').repo, 'engine');
  assert.deepEqual(labeled, []);
});

test('an unknown repository or the same one goes back once, then fails the step; nothing is asked', async () => {
  for (const [first, second] of [['nowhere', 'nowhere'], ['app', 'app']]) {
    const { db, go, told, labeled } = world(n => moves(n === 1 ? first : second));
    const res = await go();
    assert.equal(res.state, 'failed', first);
    assert.match(told[1], /The repositories are: engine, app/);
    assert.equal(db.ticket('T-1').repo, 'app');
    assert.deepEqual(labeled, []);
  }
});

test('a move that names the repository by its GitHub name or folder takes the engine key for it', async () => {
  const info = { engine: { github: 'acme/engine-core', path: '/src/engine-core' }, app: { github: 'acme/web', path: '/src/web' } };
  for (const name of ['engine-core', 'acme/engine-core', 'https://github.com/acme/engine-core.git']) {
    const { db, adapters } = world(() => moves(name));
    db.startRun({ id: 'r2', ticket: 'T-1', job: 'build' });
    const res = await runJob(db, { run: 'r2', runbook: { id: 'build', steps: [MAKE] }, ticket: db.ticket('T-1'), code: {}, waits: {}, adapters, rules: { repos: REPOS, repoInfo: info } });
    assert.equal(res.moved, 'engine', name);
    assert.equal(db.openQuestion('T-1'), null);
  }
});

// A "which repository owns this work" question answered with Move it to <repo>, after the ticket's pull request merged:
// the move is kept and the ticket goes on in that repository; the agent of the old one never closes it done.
function answered(choice, { merged = true } = {}) {
  const w = world(() => { throw new Error('no agent round: the answer is a move'); });
  w.db.setStep('r', 'build/make', 'waiting', { asked: 1, question: 'Which repository owns this work: app or engine?', until: { kind: 'question', ticket: 'T-1', round: 1 } });
  w.db.setPr('r', 7);
  if (merged) w.db.meta('seenmerged:r', '1');
  w.db.addEntry({ ticket: 'T-1', kind: 'answer', round: 1, body: { choice } });
  return w;
}

test('a Move answer is kept when the pull request of the ticket has merged', async () => {
  const { db, go, labeled, told } = answered('Move it to engine');
  const res = await go();
  assert.equal(res.state, 'withdrawn');
  assert.equal(res.moved, 'engine');
  assert.equal(db.ticket('T-1').repo, 'engine');
  assert.deepEqual(labeled, [['T-1', 'engine']]);
  assert.deepEqual(told, []);
  assert.match(db.entries('T-1', 'note').map(n => n.body.text).join('\n'), /Moved from app to engine: .*answered Move/);
});

test('a Move answer naming the repository the ticket is in, or an unknown one, moves nothing', async () => {
  for (const choice of ['Move it to app', 'Move it to nowhere']) {
    const { db, go, labeled } = answered(choice);
    const res = await go();
    assert.equal(res.moved, undefined, choice);
    assert.equal(db.ticket('T-1').repo, 'app');
    assert.deepEqual(labeled, []);
  }
});
