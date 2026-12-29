// An agent's own GitHub writes take a turn from the engine's limiter (adapters/agent/out-guard.mjs, cell/receiver/outgoing.mjs):
// a new pull request is asked as pr.new and recorded as asked and opened, a merge and a push leave a turn in the log, and a write
// with no way to take a turn is refused with words that name the limiter.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { writeLimiter } from '../src/pr-limit.mjs';
import { guard } from '../cell/receiver/outgoing.mjs';
import { agentLimit } from '../adapters/agent/write-turn.mjs';

const ENV = { OF_LIMITER_URL: 'http://engine.invalid', OF_LIMITER_TOKEN: 'tok', OF_RUN: 'r1', PATH: '/usr/bin' };
// The engine's two routes of the limiter, answered from the database.
const engine = db => async (url, { body }) => {
  const { kind, key, error } = JSON.parse(body), l = writeLimiter(db), route = new URL(url).pathname;
  const held = route.endsWith('/turn') ? l.hold(kind, key, { paced: true }) : l.settle(kind, key, error ? new Error(error) : null);
  const data = route.endsWith('/turn') ? (held ? { go: false, at: held.retryAt, error: held.message } : { go: true }) : { ok: true };
  return { ok: true, status: 200, json: async () => data };
};
const COMMON = '/tmp/of-common';
// A runner that stands for git and gh: it records what it ran, and answers the rev-parse of the guard.
const session = (db, env = ENV) => {
  const ran = [], errors = [];
  const run = (cmd, list) => {
    ran.push([cmd, ...list]);
    if (cmd === 'git' && list.includes('--git-common-dir')) return { status: 0, stdout: COMMON };
    return { status: 0, stdout: cmd === 'git' ? 'c0ffee' : '', stderr: '' };
  };
  const limit = agentLimit(env, { fetch: engine(db), sleep: async () => {}, say: () => {} });
  const call = (tool, args) => guard(tool, args, { limit, env, run, say: t => errors.push(t), err: () => {}, bin: '/nowhere', hooks: '/hooks', common: COMMON, slug: 'acme/app', branches: ['of/a-1'], screenTexts: () => null, screenCommit: () => null });
  return { call, ran, errors };
};

test('an agent gh pr create asks as pr.new and the limiter records it asked and opened', async () => {
  const db = open(':memory:');
  const s = session(db);
  assert.equal(await s.call('gh', ['pr', 'create', '--title', 'Add a thing', '--body', 'Plain words']), 0);
  const asks = db.limitAsks('github', 'pr.new');
  assert.equal(asks.length, 1);
  assert.ok(asks[0].asked > 0 && asks[0].opened > 0, 'asked and opened are both written');
  assert.match(asks[0].run, /^job:r1:/);
});

test('an agent gh pr merge and git push leave a turn in the limiter log', async () => {
  const db = open(':memory:');
  const s = session(db);
  assert.equal(await s.call('gh', ['pr', 'merge', '7', '--squash', '--match-head-commit', 'abc']), 0);
  assert.equal(await s.call('git', ['push', 'origin', 'HEAD:of/a-1']), 0, s.errors.join());
  const log = db.limitLogs({ service: 'github' }).map(r => `${r.kind}:${r.event}`);
  assert.ok(log.includes('pr.merge:turn') && log.includes('pr.merge:pass'), log.join());
  assert.ok(log.includes('git.push:turn') && log.includes('git.push:pass'), log.join());
});

test('an agent write with no way to take a turn is refused, and the error names the limiter', async () => {
  const db = open(':memory:');
  const s = session(db, { PATH: '/usr/bin' });
  assert.equal(await s.call('gh', ['pr', 'create', '--title', 'x', '--body', 'y']), 1);
  assert.match(s.errors.join(' '), /limiter/);
  assert.equal(s.ran.filter(([c, ...a]) => c === 'gh' && a[0] === 'pr').length, 0, 'the write never ran');
  assert.equal(db.limitAsks('github', 'pr.new').length, 0);
});

test('a read takes no turn', async () => {
  const db = open(':memory:');
  const s = session(db);
  assert.equal(await s.call('gh', ['pr', 'view', '7']), 0);
  assert.equal(db.limitLogs({ service: 'github' }).length, 0);
});
