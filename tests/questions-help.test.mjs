// The help of `questions` lists every `questions check` the command takes (bin/of.mjs, docs/reference/questions.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));

test('the help of questions names each check the command takes', () => {
  const r = spawnSync(process.execPath, [bin, 'help', 'questions'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  for (const word of ['check chat-opens', 'check pages', 'check presses']) assert.ok(r.stdout.includes(word), `help lacks ${word}`);
});
