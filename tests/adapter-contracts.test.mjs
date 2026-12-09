import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEngine } from '../src/engine.mjs';

test('buildEngine builds with the built-in adapters', async () => {
  const e = await buildEngine({ adapters: {}, db: '/nonexistent/x.db', runbooks: {} });
  assert.ok(e.adapters.agent.interpret);
});
