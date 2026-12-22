import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../scripts/test.mjs', import.meta.url));

test('a local run deletes its temp folder and is not repeated on the same code', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-runner-'));
  try {
    mkdirSync(join(dir, 'repo', 'tests'), { recursive: true });
    const seen = join(dir, 'seen');
    writeFileSync(join(dir, 'repo', 'tests', 'a.test.mjs'),
      `import { writeFileSync, mkdtempSync } from 'node:fs';\nimport { tmpdir } from 'node:os';\nwriteFileSync(${JSON.stringify(seen)}, mkdtempSync(tmpdir() + '/left-'));\n`);
    execFileSync('git', ['init', '-q', join(dir, 'repo')]);
    const env = { ...process.env, HOME: dir, USERPROFILE: dir };
    delete env.OF_TEST_AGAIN;
    const run = () => spawnSync(process.execPath, [runner], { cwd: join(dir, 'repo'), encoding: 'utf8', env });
    assert.equal(run().status, 0);
    assert.equal(existsSync(readFileSync(seen, 'utf8')), false);
    assert.match(run().stdout, /already passed/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
