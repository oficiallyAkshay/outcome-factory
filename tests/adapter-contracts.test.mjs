import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEngine } from '../src/engine.mjs';

test('buildEngine builds with the built-in adapters', async () => {
  const e = await buildEngine({ adapters: {}, db: '/nonexistent/x.db', runbooks: {} });
  assert.ok(e.adapters.agent.interpret);
});

test('the adapters object holds only doors; what a run follows is the engine\'s rules', async () => {
  const e = await buildEngine({ adapters: {}, db: '/nonexistent/x.db', runbooks: {} });
  assert.deepEqual(Object.keys(e.adapters).filter(k => !['tracker', 'github', 'githubs', 'githubFor', 'agent', 'chat', 'npm', 'npmMachines'].includes(k)), []);
  assert.deepEqual(Object.keys(e.rules).sort(), ['agentBase', 'agentRemote', 'base', 'screen']);
});

test('the served page folder reaches the rules, where the close step of page work reads it', async () => {
  const e = await buildEngine({ adapters: {}, web: '/nonexistent/web', db: '/nonexistent/x.db', runbooks: {} });
  assert.equal(e.rules.web, '/nonexistent/web');
});

test('a companions.agent that is no preset id is ignored, even a name every object has', async () => {
  const build = agent => buildEngine({ adapters: {}, companions: { agent }, db: '/nonexistent/x.db', runbooks: {} });
  for (const bad of ['constructor', '__proto__', 'toString']) assert.equal((await build(bad)).adapters.agent.name, 'claude-code', bad);
});
