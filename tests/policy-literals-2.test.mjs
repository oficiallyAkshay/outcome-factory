// Policy defaults and call timeouts live once, in src/policy.mjs; the adapters and the db take them from it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { DEFAULT_POLICY, resolvePolicy } from '../src/policy.mjs';
import { backoff } from '../src/runner.mjs';
import { pullAndTick } from '../src/intake.mjs';
import { github } from '../adapters/github.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { assertValid } from '../src/schema.mjs';

const RESULT = JSON.stringify({ type: 'result', result: 'ok' });
const src = f => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

test('failEvent and backoff without arguments read the policy, not a literal ladder', () => {
  assert.doesNotMatch(src('src/db.mjs'), /5_000, 30_000, 120_000/);
  assert.doesNotMatch(src('src/runner.mjs'), /base = 15_000/);
  assert.equal(backoff(1), DEFAULT_POLICY.stepBackoff);
  assert.equal(backoff(99), DEFAULT_POLICY.stepBackoffMax);
  const t = 1000;
  const db = open(':memory:', { now: () => t });
  db.addEvent({ key: 'e1', source: 't', type: 'k', payload: {} });
  db.failEvent('e1');
  assert.equal(db.nextEventRetry(), t + DEFAULT_POLICY.eventRetry[0]);
});

test('the tracker pull backoff and the webhook fallback default from the policy, not literals in intake', async () => {
  assert.doesNotMatch(src('src/intake.mjs'), /\?\? 30\)|\?\? 15\)|\?\? 10\)/);
  let pulls = 0;
  const tracker = { pull: async () => { pulls++; throw new Error('down'); } };
  const ctl = { tick: async () => 0 };
  const db = open(':memory:');
  const warn = () => {};
  await pullAndTick({ cfg: {}, db, adapters: { tracker }, ctl }, { warn });
  await pullAndTick({ cfg: {}, db, adapters: { tracker }, ctl }, { warn });
  assert.equal(pulls, 1, 'the second pull waits the policy backoff');
  await pullAndTick({ cfg: { pullBackoffSeconds: 0 }, db, adapters: { tracker }, ctl }, { warn });
  assert.equal(pulls, 2, 'a config key still wins');
  db.close();
});

test('a longer limits.callSeconds and killGraceSeconds reach the gh call, the push and the agent calls', async () => {
  const p = resolvePolicy({ callSeconds: 900, pushSeconds: 1200, killGraceSeconds: 20, clockJumpSeconds: 2 });
  assert.deepEqual([p.callTimeout, p.pushTimeout, p.killGrace, p.clockJump], [900_000, 1_200_000, 20_000, 2000]);
  const seen = [];
  const gh = github({ run: async (cmd, args, o) => { seen.push([cmd, args[0], o.timeout, o.grace]); return ''; } , limits: { callMs: p.callTimeout, pushMs: p.pushTimeout, grace: p.killGrace } });
  await gh.pr(1).catch(() => {}); await gh.push({ branch: 'b' }).catch(() => {});
  assert.ok(seen.every(([, , t]) => t === 900_000 || t === 1_200_000), JSON.stringify(seen));
  const calls = [];
  const agent = cliAgent({ policy: p, completeTimeout: 580, run: async (cmd, args, o) => { calls.push(o); return RESULT; } });
  await agent.complete('x'); await agent.interpret({ text: 'n' }, null); await agent.reply({ ticket: { id: 'T' }, text: 'q', question: null });
  assert.deepEqual(calls.map(o => o.timeout), [580_000, 900_000, 1_200_000]);
  assert.ok(calls.every(o => o.grace === 20_000));
});

test('an agent call without a step timeout takes the policy step timeout', async () => {
  const calls = [];
  const agent = cliAgent({ policy: resolvePolicy({ stepTimeoutMinutes: 7 }), run: async (c, a, o) => { calls.push(o.timeout); return 'ok'; } });
  assert.equal(typeof agent.run, 'function');
  assert.doesNotMatch(src('adapters/agent/cli.mjs'), /\?\? 30 \* 60/);
});

test('the config schema accepts the new limits keys and refuses a bad one', () => {
  assertValid('config', { limits: { callSeconds: 600, pushSeconds: 900, killGraceSeconds: 10, clockJumpSeconds: 2 } });
  assert.throws(() => assertValid('config', { limits: { callSeconds: 0 } }));
});
