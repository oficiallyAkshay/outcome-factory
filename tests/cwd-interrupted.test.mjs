// A git call died with "fatal: Unable to read current working directory: Interrupted system call" (EINTR): the step broke 4 times
// with cause unknown. runTree now runs such a git call again, and a lasting fault carries the cause code cwd-interrupted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exec } from '../adapters/exec.mjs';
import { CODES } from '../src/fault-record.mjs';

const MSG = 'fatal: Unable to read current working directory: Interrupted system call';

// A fake git that fails with the fault for its first `fails` calls, then prints ok.
function fakeGit(fails) {
  const dir = mkdtempSync(join(tmpdir(), 'of-eintr-'));
  const count = join(dir, 'count');
  writeFileSync(count, '0');
  writeFileSync(join(dir, 'git'), `#!/bin/sh\nn=$(( $(cat ${count}) + 1 ))\necho $n > ${count}\nif [ $n -le ${fails} ]; then echo '${MSG}' >&2; exit 128; fi\necho ok\n`);
  chmodSync(join(dir, 'git'), 0o755);
  return { env: { PATH: `${dir}:${process.env.PATH}` }, calls: () => Number(readFileSync(count, 'utf8')) };
}

test('a git call that meets the interrupted-system-call fault runs again and the step goes on', async () => {
  const g = fakeGit(2);
  assert.equal((await exec('git', ['status'], { env: g.env })).trim(), 'ok');
  assert.equal(g.calls(), 3);
});

test('a lasting interrupted-system-call fault has its own cause code, not unknown', async () => {
  const g = fakeGit(99);
  const e = await exec('git', ['status'], { env: g.env }).then(() => null, x => x);
  assert.equal(e.code, 128);
  assert.equal(e.faultCause, 'cwd-interrupted');
  assert.equal(g.calls(), 3);
  assert.equal(CODES['cwd-interrupted'].engine, true);
});
