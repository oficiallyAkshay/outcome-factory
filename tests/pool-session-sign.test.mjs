// A job runner that is Pool Shark picks a login first: remoteCall says when the agent's session began (the job line "running", or the
// first step line), once, and the cli marks the run while it picks (a run's `pool`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPoolShark, remoteCall } from '../adapters/agent/remote.mjs';

const runner = (name, body) => {
  const file = join(mkdtempSync(join(tmpdir(), 'of-pool-')), name);
  writeFileSync(file, `#!/bin/sh\ncat >/dev/null\n${body}\nprintf 'RESULT: {"status":"done","result":"ok","leftOut":[],"commit":null}\\n'\n`);
  chmodSync(file, 0o755);
  return [file];
};
const call = (cmd, extra = {}) => {
  const seen = [];
  return remoteCall({ cmd, repo: 'app', branch: 'of/T-1', prompt: 'build it', timeoutMin: 1, onNote: t => seen.push(`note:${t}`), onSession: () => seen.push('session'), ...extra }).then(() => seen);
};

test('only a job runner named poolshark is Pool Shark', () => {
  assert.equal(isPoolShark(['/usr/local/bin/poolshark']), true);
  assert.equal(isPoolShark(['/x/poolshark/src/cli.mjs'.replace('/src/cli.mjs', '.mjs')]), true);
  assert.equal(isPoolShark(['/usr/local/bin/other-runner']), false);
});

test('the session sign comes at the job line "running", not at "queued", and only once', async () => {
  const seen = await call(runner('poolshark', "echo '[poolshark] job abc12345 is queued' >&2\necho '[poolshark] job abc12345 is running' >&2\necho '[poolshark] job abc12345 is running' >&2"), { steps: false });
  assert.deepEqual(seen, ['note:Queued on the other machine (job abc12345)', 'session', 'note:Running on the other machine (job abc12345)', 'note:Running on the other machine (job abc12345)']);
});

test('with step lines on, the first step line is a sign too, and a job that says nothing gives none', async () => {
  const stepped = await call(runner('runner', "echo '[runner] step Reading a file' >&2\necho '[runner] step Running the tests' >&2"), { steps: true });
  assert.deepEqual(stepped, ['session', 'note:Reading a file', 'note:Running the tests']);
  assert.deepEqual(await call(runner('runner', 'true'), { steps: true }), []);
});
