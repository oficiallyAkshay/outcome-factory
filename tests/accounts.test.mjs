import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { accountPool, isLimitError } from '../adapters/accounts/index.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { createController } from '../src/controller.mjs';

const clock = (t = 1_000_000) => { const c = () => t; c.add = ms => (t += ms); return c; };
const ACCOUNTS = [
  { name: 'a', kind: 'subscription', configDir: '/cfg/a', limit: 10 },
  { name: 'b', kind: 'api-key', keyEnv: 'KEY_B', limit: 10 },
];

test('the pool refuses an account without a name, kind or limit', () => {
  assert.throws(() => accountPool({ accounts: [{ name: 'x', kind: 'other', limit: 1 }], db: open(':memory:') }), /kind/);
  assert.throws(() => accountPool({ accounts: [{ kind: 'api-key', keyEnv: 'K', limit: 1 }], db: open(':memory:') }), /name/);
  assert.throws(() => accountPool({ accounts: [{ name: 'x', kind: 'api-key', keyEnv: 'K' }], db: open(':memory:') }), /limit/);
});

test('the pool picks the account with the most headroom', () => {
  const now = clock();
  const pool = accountPool({ accounts: ACCOUNTS, now, db: open(':memory:', { now }) });
  assert.equal(pool.pick().name, 'a'); // equal headroom: by name
  pool.record('a', 3);
  assert.equal(pool.pick().name, 'b');
  pool.record('b', 5);
  assert.equal(pool.pick().name, 'a');
  // Usage older than the window no longer counts.
  now.add(25 * 3600_000);
  assert.deepEqual(pool.status().map(s => s.used), [0, 0]);
});

test('an account selects itself by config dir or by key env', () => {
  const pool = accountPool({ accounts: ACCOUNTS, db: open(':memory:'), environ: { KEY_B: 'secret-b' } });
  assert.deepEqual(pool.envFor('a'), { CLAUDE_CONFIG_DIR: '/cfg/a' });
  assert.deepEqual(pool.envFor('b'), { ANTHROPIC_API_KEY: 'secret-b' });
});

test('a run records usage from the proof entry, else one run', async () => {
  const pool = accountPool({ accounts: [{ name: 'a', kind: 'subscription', configDir: '/a', limit: 1000, unit: 'tokens' }, { name: 'r', kind: 'subscription', configDir: '/r', limit: 5 }], db: open(':memory:') });
  await pool.env(async env => { assert.equal(env.CLAUDE_CONFIG_DIR, '/a'); return { result: 'x', proof: { usage: { tokens: 400 } } }; });
  assert.equal(pool.status().find(s => s.name === 'a').used, 400);
  // a has 600 tokens left of 1000 (60%), r has 5 of 5 runs (100%): r goes next, and a run counts one.
  await pool.env(async () => 'plain text');
  assert.equal(pool.status().find(s => s.name === 'r').used, 1);
});

test('a limit error marks the account exhausted and the call retries on another', async () => {
  const pool = accountPool({ accounts: ACCOUNTS, db: open(':memory:'), environ: { KEY_B: 'k' } });
  const seen = [];
  const out = await pool.env(async env => {
    seen.push(env.CLAUDE_CONFIG_DIR ?? env.ANTHROPIC_API_KEY);
    if (seen.length === 1) throw new Error('claude exited 1: Claude usage limit reached');
    return { result: 'ok' };
  });
  assert.deepEqual(seen, ['/cfg/a', 'k']);
  assert.equal(out.result, 'ok');
  assert.equal(pool.status().find(s => s.name === 'a').exhausted, true);
  // Another error is no limit error: it is thrown, and the account stays usable.
  await assert.rejects(pool.env(async () => { throw new Error('syntax error'); }), /syntax/);
  assert.equal(pool.status().find(s => s.name === 'b').exhausted, false);
});

test('the limit error check knows the usual words', () => {
  for (const m of ['429 Too Many Requests', 'rate_limit_error', 'Your credit balance is too low', 'usage limit reached', 'quota exceeded']) assert.ok(isLimitError(new Error(m)), m);
  assert.ok(!isLimitError(new Error('file not found')));
});

test('every account exhausted: the pool writes the pause and the error carries its end, and the pause lifts after the reset', async () => {
  const now = clock();
  const db = open(':memory:', { now });
  const pool = accountPool({ accounts: ACCOUNTS, db, now, environ: { KEY_B: 'k' }, resetMs: 60_000 });
  await assert.rejects(pool.env(async () => { throw new Error('rate limit'); }), e => /capacity/.test(e.message) && e.retryAt === now() + 60_000);
  assert.equal(db.capacityUntil(), now() + 60_000);
  now.add(61_000);
  assert.equal(pool.pick().name, 'a');
  assert.equal(db.capacityUntil(), null, 'an account with room again lifts the pause');
});

test('the pool keeps usage in the work database across restarts', () => {
  const db = open();
  accountPool({ accounts: ACCOUNTS, db }).record('a', 4, { key: 'run-1' });
  accountPool({ accounts: ACCOUNTS, db }).record('a', 4, { key: 'run-1' }); // a retried write changes nothing
  assert.equal(accountPool({ accounts: ACCOUNTS, db }).status().find(s => s.name === 'a').used, 4);
});

test('the agent adapter runs the CLI with the env the hook gives', async () => {
  let seen;
  const run = async (cmd, args, opts) => { seen = opts.env; return 'RESULT: {"status":"done","result":"done"}'; };
  const env = go => go({ CLAUDE_CONFIG_DIR: '/x' });
  const out = await cliAgent({ run, env, output: 'text' }).run({ index: 'i.md', ticket: { id: 'T' }, outputs: {} });
  assert.equal(seen.CLAUDE_CONFIG_DIR, '/x');
  assert.equal(out.result, 'done');
});

test('a capacity pause starts no slot until the accounts reset', async () => {
  const now = clock();
  const db = open(':memory:', { now });
  const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'noop' }] } };
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 2 }], slots: 2, runbooks, code: { noop: () => 1 } });
  db.setCapacityUntil(now() + 60_000);
  db.addEvent({ key: 't1', source: 't', type: 'ticket.upsert', payload: { id: 'A', job: 'build' } });
  assert.equal(await ctl.tick(), 0);
  now.add(61_000);
  assert.equal(await ctl.tick(), 1);
  await ctl.settle();
  assert.equal(db.ticket('A').stage, 'done');
});

test('a step that finds no account left waits for the reset, and is not failed', async () => {
  const now = clock();
  const db = open(':memory:', { now });
  const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'agent', index: 'i.md' }] } };
  const agent = { run: async () => { throw Object.assign(new Error('capacity: every account is exhausted'), { retryAt: now() + 60_000 }); } };
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks, adapters: { agent } });
  db.addEvent({ key: 't1', source: 't', type: 'ticket.upsert', payload: { id: 'A', job: 'build' } });
  await ctl.tick(); await ctl.settle();
  assert.equal(db.runsOf('A')[0].state, 'waiting');
  assert.equal(db.runsOf('A').filter(r => r.state === 'failed').length, 0);
});

test('a capacity pause survives an engine restart', async () => {
  const now = clock();
  const dir = (await import('node:fs')).mkdtempSync((await import('node:os')).tmpdir() + '/cap-');
  const file = dir + '/w.db';
  const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'noop' }] } };
  const cfg = { lanes: [{ id: 'm', catchAll: true, slots: 2 }], slots: 2, runbooks, code: { noop: () => 1 } };
  const db1 = open(file, { now });
  createController(db1, cfg);
  db1.setCapacityUntil(now() + 60_000);
  const db2 = open(file, { now });
  const ctl2 = createController(db2, cfg);
  db2.addEvent({ key: 't1', source: 't', type: 'ticket.upsert', payload: { id: 'A', job: 'build' } });
  assert.equal(await ctl2.tick(), 0, 'the new engine still holds the pause');
  now.add(61_000);
  assert.equal(await ctl2.tick(), 1);
  await ctl2.settle();
});

test('accounts out by measured usage pause for one recheck, not for 1 ms', async () => {
  const now = clock();
  const db = open(':memory:', { now });
  const pool = accountPool({ accounts: ACCOUNTS, db, now, environ: { KEY_B: 'k' }, recheckMs: 60_000 });
  pool.record('a', 10); pool.record('b', 10);
  assert.equal(pool.pick(), null);
  assert.equal(db.capacityUntil(), now() + 60_000, 'no account has a reset time in the future');
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks: {} });
  await ctl.tick();
  assert.equal(ctl.nextDue(), 60_000);
});

test('a pause the pool writes tells the app once, and an unchanged write tells nothing', () => {
  const db = open(':memory:');
  let told = 0;
  createController(db, { lanes: [], slots: 0, onGate: () => told++ });
  db.setCapacityUntil(5_000); db.setCapacityUntil(5_000);
  db.setGuardReason('busy: cpu'); db.setGuardReason('busy: cpu');
  assert.equal(told, 2);
  assert.equal(db.capacityUntil(), 5_000);
  db.setCapacityUntil(null);
  assert.equal(db.capacityUntil(), null);
});

test("the pool's recheck wait is the policy's recheck, not a default of its own", async () => {
  const { buildEngine } = await import('../src/engine.mjs');
  const { resolvePolicy } = await import('../src/policy.mjs');
  const db = open(':memory:');
  const cfg = { adapters: { agent: {}, accounts: [{ name: 'a', kind: 'subscription', configDir: '/a', limit: 1, usedNow: 1 }] }, runbooks: {}, workflows: {}, base: process.cwd(), policy: resolvePolicy({ recheckMinutes: 1 }) };
  const { adapters } = await buildEngine(cfg, { db });
  await assert.rejects(adapters.agent.run({ db, run: 'r', step: {}, index: 'i.md', ticket: { id: 'T-1' }, outputs: {} }), e => /capacity/.test(e.message));
  assert.ok(db.capacityUntil() - db.now() <= 60_000, 'the pause lasts the policy recheck of one minute');
});

test('a limit is read from the status an error carries first; an error tagged fatal carries the agent\'s words and is never read', () => {
  assert.ok(isLimitError(Object.assign(new Error('agent stopped'), { status: 429 })));
  assert.ok(!isLimitError(Object.assign(new Error('rate limit'), { status: 503 })));
  assert.ok(!isLimitError(Object.assign(new Error('agent stopped: the quota service test fails with 429'), { kind: 'fatal' })));
});
