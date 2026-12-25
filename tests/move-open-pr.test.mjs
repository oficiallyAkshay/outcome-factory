// A step that ends moved while its run has an open pull request: the pull request is armed and followed to its merge, the move
// comes after it, and a ticket is not done while a pull request of an earlier repository of it is open (OSS-5410).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';

const MAKE = { id: 'make', kind: 'agent', index: '/b.md' };
const ARM = { id: 'arm', kind: 'code', run: 'arm' };
const MERGED = { id: 'merged', kind: 'wait', until: 'github.pr.merged' };
const REPOS = ['engine', 'app'];
const moves = extra => { throw Object.assign(new Error('agent moved'), { kind: 'fatal', moved: { repo: 'engine', reason: 'the rest is there', ...extra } }); };

function world(extra, state = 'open') {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'local', title: 'x', job: 'build', intent: 'open', repo: 'app' });
  db.startRun({ id: 'r', ticket: 'T-1', job: 'build' });
  db.setPr('r', 7);
  const log = { armed: [], closed: [], state };
  const github = { pr: async () => ({ state: log.state }), closePr: async (n, c) => { log.closed.push([n, c]); log.state = 'closed'; } };
  const adapters = { tracker: local({ db }), github, agent: { run: async () => moves(extra) } };
  const code = { arm: async () => { log.armed.push(7); return 'armed'; } };
  const waits = { 'github.pr.merged': async () => log.state === 'merged' };
  const go = (steps = [MAKE, ARM, MERGED]) => runJob(db, { run: 'r', runbook: { id: 'build', steps }, ticket: db.ticket('T-1'), code, waits, adapters, rules: { repos: REPOS } });
  return { db, go, log };
}

test('a move with an open pull request arms it and applies the move only once it has merged', async () => {
  const { db, go, log } = world();
  const first = await go();
  assert.notEqual(first.by, 'moved', 'the run is not withdrawn while the pull request is open');
  assert.deepEqual(log.armed, [7]);
  assert.equal(db.ticket('T-1').repo, 'app', 'the ticket stays in its repository until the merge');
});

test('the move is applied after the merge', async () => {
  const { db, go, log } = world();
  await go();
  log.state = 'merged';
  const res = await go();
  assert.equal(res.by, 'moved');
  assert.equal(res.moved, 'engine');
  assert.equal(db.ticket('T-1').repo, 'engine');
});

test('a move whose work is not wanted closes the pull request with the reason and moves at once', async () => {
  const { db, go, log } = world({ notWanted: 'the engine holds this already' });
  const res = await go();
  assert.equal(res.by, 'moved');
  assert.equal(log.closed.length, 1);
  assert.match(log.closed[0][1], /the engine holds this already/);
  assert.equal(db.ticket('T-1').repo, 'engine');
});

test('a ticket does not finish done while a pull request of an earlier repository is open', async () => {
  const { db, go, log } = world();
  db.meta('movedfrom:r', 'app');
  db.startRun({ id: 'r2', ticket: 'T-1', job: 'build' });
  const github = { pr: async () => ({ state: 'open' }) };
  const STEPS = [{ id: 'report', kind: 'code', run: 'noop' }];
  const done = steps => runJob(db, { run: 'r2', runbook: { id: 'build', steps }, ticket: db.ticket('T-1'), code: { noop: async () => 'ok' }, waits: {}, adapters: { tracker: local({ db }), github }, rules: { repos: REPOS } });
  const held = await done(STEPS);
  assert.equal(held.state, 'waiting');
  assert.ok(db.alarms('T-1').some(a => a.key === 'earlier-pr:T-1'));
  github.pr = async () => ({ state: 'merged' });
  assert.equal((await done(STEPS)).state, 'done');
  assert.ok(log);
});
