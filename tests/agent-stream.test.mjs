import { test } from 'node:test';
import assert from 'node:assert/strict';

test('actWatcher gives the newest tool call in plain words, at most once in the gap', async () => {
  const { actWatcher, actOf } = await import('../adapters/agent/stream.mjs');
  const seen = []; let t = 0;
  const w = actWatcher(x => seen.push(x), { gap: 1500, now: () => t });
  const line = (name, input) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }, { type: 'tool_use', name, input }] } }) + '\n';
  w(line('Read', { file_path: '/a/b/c.mjs' }).slice(0, 20)); w(line('Read', { file_path: '/a/b/c.mjs' }).slice(20)); // a line split across chunks
  t = 500; w(line('Edit', { file_path: '/a/b/d.mjs' }));   // inside the gap: dropped
  t = 2000; w(line('Bash', { command: 'npm test', description: 'run the tests' }));
  assert.deepEqual(seen, ['Reading b/c.mjs', 'Run the tests']);
  assert.equal(actOf('mcp__linear__save_issue'), 'Save issue');
});
