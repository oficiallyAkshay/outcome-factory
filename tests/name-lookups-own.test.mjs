import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildEngine } from '../src/engine.mjs';
import { loadConfig } from '../src/config.mjs';

test('a ticket repo named like an object property is no repository: no agent, no GitHub adapter', async () => {
  const e = await buildEngine({ adapters: { repos: { web: { path: '/nonexistent/web', github: 'o/web' } } }, db: '/nonexistent/x.db', runbooks: {} });
  for (const repo of ['constructor', '__proto__', 'toString']) {
    assert.throws(() => e.adapters.githubFor({ id: 'T-1', repo }), /no known repo/);
    await assert.rejects(e.adapters.agent.run({ ticket: { id: 'T-1', repo }, outputs: {} }), /no repo/);
    assert.throws(() => e.adapters.agent.dir({ ticket: { id: 'T-1', repo } }), /no repo/);
  }
});

test('a job named like an object property is no runbook', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-own-'));
  mkdirSync(join(dir, 'runbooks'));
  writeFileSync(join(dir, 'runbooks', 'build.json'), JSON.stringify({ id: 'build', steps: [{ id: 's', kind: 'code', run: 'x' }] }));
  writeFileSync(join(dir, 'c.json'), '{}');
  const { runbooks } = loadConfig(join(dir, 'c.json'));
  assert.ok('build' in runbooks);
  for (const job of ['constructor', '__proto__', 'toString']) assert.equal(job in runbooks, false);
});
