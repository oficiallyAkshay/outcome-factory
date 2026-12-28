// A cell job's GitHub writes take a turn from the engine's limiter: the pull requests of/b- 2024, 2026 and 2028 went out of a cell
// whose guard (cell/receiver/out-guard.mjs) asked for none, and whose job never got the limiter's address. The client sends the address
// and token, the receiver puts them in the job's environment, and the guard asks as pr.new.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { writeLimiter } from '../src/pr-limit.mjs';
import { guard } from '../cell/receiver/outgoing.mjs';
import { cellLimit } from '../cell/receiver/limit.mjs';
import { limiterEnv } from '../cell/receiver/index.mjs';

const ENV = { OF_LIMITER_URL: 'http://engine.invalid', OF_LIMITER_TOKEN: 'tok', OF_RUN: 'r1', PATH: '/usr/bin' };
const engine = db => async (url, { body }) => {
  const { kind, key, error } = JSON.parse(body), l = writeLimiter(db), turn = new URL(url).pathname.endsWith('/turn');
  const held = turn ? l.hold(kind, key, { paced: true }) : l.settle(kind, key, error ? new Error(error) : null);
  const data = turn ? (held ? { go: false, at: held.retryAt, error: held.message } : { go: true }) : { ok: true };
  return { ok: true, status: 200, json: async () => data };
};
const COMMON = '/tmp/of-cell-common';
const session = (db, env) => {
  const ran = [], errors = [];
  const run = (cmd, list) => { ran.push([cmd, ...list]); return list.includes('--git-common-dir') ? { status: 0, stdout: COMMON } : { status: 0, stdout: '', stderr: '' }; };
  const limit = cellLimit(env, { fetch: engine(db), sleep: async () => {}, say: () => {} });
  return { ran, errors, call: (tool, args) => guard(tool, args, { limit, env, run, say: t => errors.push(t), err: () => {}, bin: '/nowhere', hooks: '/hooks', common: COMMON, slug: 'acme/app', branches: ['of/a-1'], screenTexts: () => null, screenCommit: () => null }) };
};

test('a cell job gh pr create takes one pr.new turn and leaves asked and opened', async () => {
  const db = open(':memory:'), s = session(db, ENV);
  assert.equal(await s.call('gh', ['pr', 'create', '--title', 'Add a thing', '--body', 'Plain words']), 0, s.errors.join());
  const asks = db.limitAsks('github', 'pr.new');
  assert.equal(asks.length, 1);
  assert.ok(asks[0].asked > 0 && asks[0].opened > 0);
  const log = db.limitLogs({ service: 'github' }).filter(r => r.kind === 'pr.new').map(r => r.event);
  assert.deepEqual([log.includes('turn'), log.includes('pass')], [true, true], log.join());
});

test('a cell job with no limiter address is refused, and the error names the limiter', async () => {
  const db = open(':memory:'), s = session(db, { PATH: '/usr/bin' });
  assert.equal(await s.call('gh', ['pr', 'create', '--title', 'x', '--body', 'y']), 1);
  assert.match(s.errors.join(' '), /limiter/);
  assert.equal(s.ran.filter(([c, a]) => c === 'gh' && a === 'pr').length, 0);
});

test('the receiver gives the job the limiter address and token, and only a well formed pair', () => {
  assert.deepEqual(limiterEnv({ limiter: { url: 'http://engine.invalid', token: 't' } }), { OF_LIMITER_URL: 'http://engine.invalid', OF_LIMITER_TOKEN: 't' });
  assert.deepEqual(limiterEnv({ limiter: { url: 'file:///x', token: 't' } }), {});
  assert.deepEqual(limiterEnv({}), {});
});

test('the cell guard script hands the guard a limit, and the client sends the address', () => {
  assert.match(readFileSync(new URL('../cell/receiver/out-guard.mjs', import.meta.url), 'utf8'), /limit: cellLimit\(\)/);
  assert.match(readFileSync(new URL('../cell/client.mjs', import.meta.url), 'utf8'), /limiter: \{ url: env\.OF_LIMITER_URL/);
});
