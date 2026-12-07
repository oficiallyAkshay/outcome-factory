// Defects a real run found (a live board ticket through the engine): the agent never got the ticket's text,
// and a relative index path pointed nowhere once the agent ran in a worktree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { open } from '../src/db.mjs';
import { loadConfig } from '../src/config.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { linear } from '../adapters/tracker/linear.mjs';

test('a ticket keeps its body through the database, also across a stage change', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 's', title: 'Fix it', body: 'Current: x. Expected: y.' });
  db.setStage('T-1', 'ready');
  assert.equal(db.ticket('T-1').body, 'Current: x. Expected: y.');
});

test('the agent prompt carries the ticket body', async () => {
  let prompt;
  const agent = cliAgent({ run: async (cmd, args) => { prompt = args[1]; return '{"type":"result","subtype":"success","result":"RESULT: done"}\n'; } });
  await agent.run({ run: 'r', step: { id: 's' }, index: '/abs/build.md', ticket: { id: 'T-1', title: 'Fix it', body: 'Current: x. Expected: y.' }, outputs: {} });
  assert.match(prompt, /Current: x\. Expected: y\./);
});

test('the Linear pull maps the description to the ticket body', () => {
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: async () => ({}), cursorFile: join(mkdtempSync(join(tmpdir(), 'of-')), 'c.json') });
  const i = { identifier: 'T-1', title: 'Fix it', description: 'Do the thing.', sortOrder: 1, state: { name: 'Todo', type: 'unstarted' },
    parent: null, project: null, labels: { nodes: [] }, inverseRelations: { nodes: [] } };
  assert.equal(t.toTicket(i).body, 'Do the thing.');
});

test('an agent step index path is made absolute against the config folder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-'));
  mkdirSync(join(dir, 'runbooks'));
  writeFileSync(join(dir, 'outcome-factory.json'), '{}');
  writeFileSync(join(dir, 'runbooks', 'build.json'), JSON.stringify({ id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'index/build.md' }] }));
  const idx = loadConfig(join(dir, 'outcome-factory.json')).runbooks.build.steps[0].index;
  assert.ok(isAbsolute(idx));
  assert.equal(idx, join(dir, 'index/build.md'));
});
