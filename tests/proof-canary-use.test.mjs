import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadConfig, canaryTarget, setCanary } from '../src/config.mjs';

const bin = join(import.meta.dirname, '../bin/of.mjs');
const repos = { main: { path: '/tmp/a', github: 'acme/main-repo', canary: true }, scratch: { path: '/tmp/b', github: 'acme/scratch-repo' } };
const make = extra => {
  const f = join(mkdtempSync(join(tmpdir(), 'of-')), 'c.json');
  writeFileSync(f, JSON.stringify({ adapters: { repos: structuredClone(repos) }, ...extra }, null, 2));
  return f;
};

test('setCanary marks one repository by name or github name and clears every other mark', () => {
  const f = make();
  assert.equal(setCanary(f, 'acme/scratch-repo'), 'scratch');
  let c = loadConfig(f);
  assert.equal(c.adapters.repos.scratch.canary, true);
  assert.equal(c.adapters.repos.main.canary, undefined);
  assert.equal(canaryTarget(c).name, 'scratch');
  assert.equal(setCanary(f, 'main'), 'main');
  c = loadConfig(f);
  assert.deepEqual(Object.values(c.adapters.repos).map(r => !!r.canary), [true, false]);
});

test('setCanary removes a proofCanary key, which would outrank the mark, and refuses a repository that is not listed', () => {
  const f = make({ proofCanary: { repo: 'acme/main-repo', stream: 'OF-System' } });
  setCanary(f, 'scratch');
  assert.equal(JSON.parse(readFileSync(f, 'utf8')).proofCanary, undefined);
  assert.equal(canaryTarget(loadConfig(f)).canary.repo, 'acme/scratch-repo');
  assert.throws(() => setCanary(f, 'acme/nope'), /not in adapters\.repos/);
  assert.equal(canaryTarget(loadConfig(f)).name, 'scratch');
});

test('proof canary --use writes the setting from the command line', () => {
  const f = make();
  const r = spawnSync(process.execPath, [bin, 'proof', 'canary', '--use', 'acme/scratch-repo', '--config', f], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /canary set to scratch \(acme\/scratch-repo\)/);
  assert.equal(canaryTarget(loadConfig(f)).name, 'scratch');
});
