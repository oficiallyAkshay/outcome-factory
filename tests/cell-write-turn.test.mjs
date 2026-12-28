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
import { limiterEnv, limiterOff } from '../cell/receiver/index.mjs';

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
  assert.match(readFileSync(new URL('../cell/receiver/out-guard.mjs', import.meta.url), 'utf8'), /limit: cellLimit\(process\.env/);
  assert.match(readFileSync(new URL('../cell/client.mjs', import.meta.url), 'utf8'), /url: env\.OF_LIMITER_URL, token: env\.OF_LIMITER_TOKEN/);
});

// limiter.enabled false: the engine tells the cell with the job (OF_LIMITER_OFF -> limiter.off), the receiver writes it to the guard's
// own settings (limiterOn), and the guard's limit lets a write go on.
const offSession = (db, env, enabled, fetch = engine(db)) => {
  const ran = [], errors = [];
  const run = (cmd, list) => { ran.push([cmd, ...list]); return list.includes('--git-common-dir') ? { status: 0, stdout: COMMON } : { status: 0, stdout: '', stderr: '' }; };
  const limit = cellLimit(env, { fetch, sleep: async () => {}, say: () => {}, enabled });
  return { ran, errors, call: (tool, args) => guard(tool, args, { limit, env, run, say: t => errors.push(t), err: () => {}, bin: '/nowhere', hooks: '/hooks', common: COMMON, slug: 'acme/app', branches: ['of/a-1'], screenTexts: () => null, screenCommit: () => null }) };
};
const PR = ['pr', 'create', '--title', 'x', '--body', 'y'];
const sent = s => s.ran.filter(([c, a]) => c === 'gh' && a === 'pr').length;

test('limiter off: a cell write with no limiter address goes on; limiter on still refuses it', async () => {
  const off = offSession(open(':memory:'), { PATH: '/usr/bin' }, false);
  assert.equal(await off.call('gh', PR), 0, off.errors.join());
  assert.equal(sent(off), 1);
  const on = offSession(open(':memory:'), { PATH: '/usr/bin' }, true);
  assert.equal(await on.call('gh', PR), 1);
});

test('limiter off: an unreachable limiter and a refused token let the write go on at once', async () => {
  for (const fetch of [async () => { throw new Error('connect refused'); }, async () => ({ ok: false, status: 401, json: async () => ({}) })]) {
    const s = offSession(open(':memory:'), ENV, false, fetch);
    assert.equal(await s.call('gh', PR), 0, s.errors.join());
    assert.equal(sent(s), 1);
  }
});

test('limiter off: a wait the reachable limiter asks for still holds', async () => {
  const asks = [];
  const fetch = async url => { const turn = new URL(url).pathname.endsWith('/turn'); asks.push(turn); const wait = turn && asks.filter(Boolean).length === 1; return { ok: true, status: 200, json: async () => (wait ? { go: false, at: Date.now() + 1000, error: 'GitHub asked for a wait' } : { go: true }) }; };
  const s = offSession(open(':memory:'), ENV, false, fetch);
  assert.equal(await s.call('gh', PR), 0, s.errors.join());
  assert.equal(asks.filter(Boolean).length, 2, 'asked again after the wait');
});

test('limiter off goes from the engine settings to the guard decision', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const { setEnabled, isEnabled } = await import('../src/limiter.mjs');
  const db = open(':memory:'); setEnabled(db, false);
  assert.equal(isEnabled(db), false);
  // client: the engine's switch, as the job command's environment carries it (cli.mjs farVars), is sent as limiter.off with no address.
  const src = readFileSync(new URL('../cell/client.mjs', import.meta.url), 'utf8');
  assert.match(src, /OF_LIMITER_OFF === '1'/);
  assert.match(readFileSync(new URL('../adapters/agent/cli.mjs', import.meta.url), 'utf8'), /!isEnabled\(db\) && \{ OF_LIMITER_OFF: '1' \}/);
  // receiver: the body's limiter.off, with no url, gives no address and turns the guard's setting off; an older engine's body leaves it on.
  assert.deepEqual(limiterEnv({ limiter: { off: true } }), {});
  assert.equal(limiterOff({ limiter: { off: true } }), true);
  assert.equal(limiterOff({ limiter: { url: 'http://x', token: 't' } }), false);
  assert.equal(limiterOff({}), false);
  // guard: the settings file the receiver wrote (checkout.mjs) is what out-guard.mjs reads, not a variable of the session.
  const dir = mkdtempSync(join(tmpdir(), 'of-off-')), file = join(dir, 'settings.json');
  try {
    writeFileSync(file, JSON.stringify({ limiterOn: false }));
    const s = JSON.parse(readFileSync(file, 'utf8')), limit = cellLimit({ OF_LIMITER_OFF: '0', PATH: '/usr/bin' }, { enabled: s.limiterOn !== false });
    assert.equal(await limit.take('pr.new', 'k'), null);
    assert.match(readFileSync(new URL('../cell/receiver/out-guard.mjs', import.meta.url), 'utf8'), /enabled: s\.limiterOn !== false/);
    assert.match(readFileSync(new URL('../cell/receiver/checkout.mjs', import.meta.url), 'utf8'), /limiterOff && \{ limiterOn: false \}/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
