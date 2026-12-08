import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig } from '../src/config.mjs';

test('adapter paths resolve against the config folder, not the working folder', () => {
  const d = mkdtempSync(join(tmpdir(), 'of-paths-'));
  const f = join(d, 'outcome-factory.json');
  writeFileSync(f, JSON.stringify({ adapters: {
    agent: { repo: '../app', cwd: 'work', worktrees: 'work/trees' },
    github: { cwd: 'gh' },
    repos: { app: { path: '../app', github: 'a/b' }, abs: { path: '/abs/x', github: 'a/c' } } } }));
  const a = loadConfig(f).adapters;
  assert.equal(a.agent.worktrees, resolve(d, 'work/trees'));
  assert.equal(a.agent.repo, resolve(d, '../app'));
  assert.equal(a.agent.cwd, resolve(d, 'work'));
  assert.equal(a.agent.home, resolve(d));
  assert.equal(a.github.cwd, resolve(d, 'gh'));
  assert.equal(a.repos.app.path, resolve(d, '../app'));
  assert.equal(a.repos.abs.path, '/abs/x');
});
