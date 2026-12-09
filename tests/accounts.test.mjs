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
  assert.throws(() => accountPool({ accounts: [{ name: 'x', kind: 'other', limit: 1 }] }), /kind/);
  assert.throws(() => accountPool({ accounts: [{ kind: 'api-key', keyEnv: 'K', limit: 1 }] }), /name/);
  assert.throws(() => accountPool({ accounts: [{ name: 'x', kind: 'api-key', keyEnv: 'K' }] }), /limit/);
});

test('the pool picks the account with the most headroom', () => {
  const now = clock();
  const pool = accountPool({ accounts: ACCOUNTS, now });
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
  const pool = accountPool({ accounts: ACCOUNTS, environ: { KEY_B: 'secret-b' } });
  assert.deepEqual(pool.envFor('a'), { CLAUDE_CONFIG_DIR: '/cfg/a' });
  assert.deepEqual(pool.envFor('b'), { ANTHROPIC_API_KEY: 'secret-b' });
});

test('a run records usage from the proof entry, else one run', async () => {
  const pool = accountPool({ accounts: [{ name: 'a', kind: 'subscription', configDir: '/a', limit: 1000, unit: 'tokens' }, { name: 'r', kind: 'subscription', configDir: '/r', limit: 5 }] });
  await pool.env(async env => { assert.equal(env.CLAUDE_CONFIG_DIR, '/a'); return { result: 'x', proof: { usage: { tokens: 400 } } }; });
  assert.equal(pool.status().find(s => s.name === 'a').used, 400);
  // a has 600 tokens left of 1000 (60%), r has 5 of 5 runs (100%): r goes next, and a run counts one.
  await pool.env(async () => 'plain text');
  assert.equal(pool.status().find(s => s.name === 'r').used, 1);
});

test('a limit error marks the account exhausted and the call retries on another', async () => {
  const pool = accountPool({ accounts: ACCOUNTS, environ: { KEY_B: 'k' } });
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

test('every account exhausted: a capacity event, and back to ok after the reset', async () => {
  const now = clock();
  const db = open(':memory:', { now });
  const pool = accountPool({ accounts: ACCOUNTS, db, now, environ: { KEY_B: 'k' }, resetMs: 60_000 });
  await assert.rejects(pool.env(async () => { throw new Error('rate limit'); }), /capacity/);
  const ev = db.pendingEvents().find(e => e.type === 'capacity');
  assert.equal(ev.payload.state, 'exhausted');
  assert.equal(ev.payload.until, now() + 60_000);
  db.markHandled(ev.key);
  now.add(61_000);
  assert.equal(pool.pick().name, 'a');
  assert.equal(db.pendingEvents().find(e => e.type === 'capacity').payload.state, 'ok');
});

test('the pool keeps usage in the work database across restarts', () => {
  const db = open();
  accountPool({ accounts: ACCOUNTS, db }).record('a', 4, { key: 'run-1' });
  accountPool({ accounts: ACCOUNTS, db }).record('a', 4, { key: 'run-1' }); // a retried write changes nothing
  assert.equal(accountPool({ accounts: ACCOUNTS, db }).status().find(s => s.name === 'a').used, 4);
});

test('the agent adapter runs the CLI with the env the hook gives', async () => {
  let seen;
  const run = async (cmd, args, opts) => { seen = opts.env; return 'RESULT: done'; };
  const env = go => go({ CLAUDE_CONFIG_DIR: '/x' });
  const out = await cliAgent({ run, env, output: 'text' }).run({ index: 'i.md', ticket: { id: 'T' }, outputs: {} });
  assert.equal(seen.CLAUDE_CONFIG_DIR, '/x');
  assert.equal(out.result, 'done');
});

test('a capacity event pauses every slot until the accounts reset', async () => {
  const now = clock();
  const db = open(':memory:', { now });
  const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'noop' }] } };
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 2 }], slots: 2, runbooks, code: { noop: () => 1 } });
  db.addEvent({ key: 'cap1', source: 'accounts', type: 'capacity', payload: { state: 'exhausted', until: now() + 60_000 } });
  db.addEvent({ key: 't1', source: 't', type: 'ticket.upsert', payload: { id: 'A', job: 'build' } });
  assert.equal(await ctl.tick(), 0);
  now.add(61_000);
  assert.equal(await ctl.tick(), 1);
  await ctl.settle();
  assert.equal(db.ticket('A').stage, 'done');
});

test('a step that finds no account left goes back to ready, not stopped', async () => {
  const db = open();
  const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'agent', index: 'i.md' }] } };
  const agent = { run: async () => { throw new Error('capacity: every account is exhausted'); } };
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks, adapters: { agent } });
  db.addEvent({ key: 't1', source: 't', type: 'ticket.upsert', payload: { id: 'A', job: 'build' } });
  await ctl.tick(); await ctl.settle();
  assert.equal(db.ticket('A').stage, 'ready');
});

test('a capacity pause survives an engine restart, and an event with no time does not pause for ever', async () => {
  const now = clock();
  const dir = (await import('node:fs')).mkdtempSync((await import('node:os')).tmpdir() + '/cap-');
  const file = dir + '/w.db';
  const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'noop' }] } };
  const cfg = { lanes: [{ id: 'm', catchAll: true, slots: 2 }], slots: 2, runbooks, code: { noop: () => 1 }, recheck: 5_000 };
  const db1 = open(file, { now });
  const ctl1 = createController(db1, cfg);
  db1.addEvent({ key: 'cap1', source: 'accounts', type: 'capacity', payload: { state: 'exhausted', until: now() + 60_000 } });
  await ctl1.tick();
  const db2 = open(file, { now });
  const ctl2 = createController(db2, cfg);
  db2.addEvent({ key: 't1', source: 't', type: 'ticket.upsert', payload: { id: 'A', job: 'build' } });
  assert.equal(await ctl2.tick(), 0, 'the new engine still holds the pause');
  now.add(61_000);
  assert.equal(await ctl2.tick(), 1);
  await ctl2.settle();
  db2.addEvent({ key: 'cap2', source: 'accounts', type: 'capacity', payload: { state: 'exhausted', until: null } });
  db2.addEvent({ key: 't2', source: 't', type: 'ticket.upsert', payload: { id: 'B', job: 'build' } });
  assert.equal(await ctl2.tick(), 0);
  now.add(5_001);
  assert.equal(await ctl2.tick(), 1, 'a pause with no time ends after one recheck');
  await ctl2.settle();
});

test('accounts out by measured usage give a pause with no time, and the controller floors it at one recheck', async () => {
  const now = clock();
  const db = open(':memory:', { now });
  const pool = accountPool({ accounts: ACCOUNTS, db, now, environ: { KEY_B: 'k' } });
  pool.record('a', 10); pool.record('b', 10);
  assert.equal(pool.pick(), null);
  const ev = db.pendingEvents().find(e => e.type === 'capacity');
  assert.equal(ev.payload.until, null, 'no account has a reset time in the future');
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks: {}, recheck: 60_000 });
  await ctl.tick();
  assert.equal(ctl.nextDue(), 60_000, 'the pause lasts one recheck, not 1 ms');
});
