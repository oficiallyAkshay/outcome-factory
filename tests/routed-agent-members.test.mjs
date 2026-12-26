// OSS-4418: the agent of a board with several repositories (routedAgent) hands on every member the controller reads from
// the single agent, so a check on the agent is never skipped without a word.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { routedAgent } from '../src/engine.mjs';

const repos = { alpha: { path: '/nowhere', github: 'o/alpha' }, beta: { path: '/nowhere2', github: 'o/beta' } };
// Set by the engine itself after the routed agent is made (src/engine.mjs: Object.assign), so they are not routedAgent's own.
const ASSIGNED = new Set(['burst', 'cells']);

test('a board with two repositories reads the list of the job service', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-routed-'));
  const cmd = join(dir, 'runner.sh');
  writeFileSync(cmd, '#!/bin/sh\n[ "$1" = repos ] && echo "alpha web-app"\n');
  chmodSync(cmd, 0o755);
  const agent = routedAgent(repos, { remoteSlots: { cmd: [cmd], slots: 2, repos: ['alpha'] } });
  assert.equal(typeof agent.repoList, 'function');
  assert.deepEqual([...await agent.repoList()], ['alpha', 'web-app']);
});

test('routedAgent has each member of the agent that the controller and the steps use', () => {
  const agent = routedAgent(repos, { remoteSlots: { cmd: ['runner'], slots: 1, repos: ['alpha'] } });
  const used = new Set();
  for (const f of ['../src/controller.mjs', '../src/steps.mjs']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    for (const m of src.matchAll(/adapters\.agent\??\.([A-Za-z_]+)/g)) used.add(m[1]);
  }
  assert.ok(used.has('repoList') && used.has('handOff'), 'the scan finds the members');
  const missing = [...used].filter(k => !ASSIGNED.has(k) && !(k in agent));
  assert.deepEqual(missing, [], `routedAgent lacks: ${missing.join(', ')}`);
});
