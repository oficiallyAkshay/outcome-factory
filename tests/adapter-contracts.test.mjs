import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEngine } from '../src/engine.mjs';

test('buildEngine builds with the built-in adapters', async () => {
  const e = await buildEngine({ adapters: {}, db: '/nonexistent/x.db', runbooks: {} });
  assert.ok(e.adapters.agent.interpret);
});

test('the adapters object holds only doors; what a run follows is the engine\'s rules', async () => {
  const e = await buildEngine({ adapters: {}, db: '/nonexistent/x.db', runbooks: {} });
  assert.deepEqual(Object.keys(e.adapters).filter(k => !['tracker', 'github', 'githubs', 'githubFor', 'agent', 'chat'].includes(k)), []);
  assert.deepEqual(Object.keys(e.rules).sort(), ['agentBase', 'agentRemote', 'base', 'generated', 'screen']);
});
