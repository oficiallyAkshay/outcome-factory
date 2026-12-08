import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertAdapter, assertAdapters, CONTRACTS } from '../adapters/contracts.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { github } from '../adapters/github.mjs';
import { chat } from '../adapters/chat.mjs';
import { buildEngine } from '../src/engine.mjs';

test('an adapter that lacks a required member fails at boot, naming the member', () => {
  const agent = { run() {}, dir() {}, reply() {}, complete() {} };
  assert.throws(() => assertAdapter('agent', agent), /agent lacks: finish, interpret/);
  assert.throws(() => assertAdapters({ agent, tracker: null }), /agent lacks: finish, interpret/);
});

test('the built-in adapters meet their contracts, and a null tracker is skipped', () => {
  assert.doesNotThrow(() => assertAdapters({ tracker: null, agent: cliAgent({}), github: github({}), chat: chat({}) }));
  assert.deepEqual(Object.keys(CONTRACTS).sort(), ['agent', 'chat', 'github', 'tracker']);
});

test('buildEngine builds with the built-in adapters', async () => {
  const e = await buildEngine({ adapters: {}, db: '/nonexistent/x.db', runbooks: {} });
  assert.ok(e.adapters.agent.interpret);
});
