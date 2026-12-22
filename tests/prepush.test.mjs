// The push check refuses, before the push, what the gate would refuse, in the gate's own words.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pickTests } from '../scripts/prepush.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// A clone of this commit with no remote, so the push check sees only the change the test makes.
function clone() {
  const dir = mkdtempSync(join(tmpdir(), 'of-prepush-'));
  execFileSync('git', ['clone', '-q', '--no-hardlinks', root, dir]);
  execFileSync('git', ['-C', dir, 'remote', 'remove', 'origin']);
  return dir;
}
// The push check's own test run reports to itself, not to this runner (NODE_TEST_CONTEXT would send it here).
const env = body => { const e = { ...process.env, PR_BODY: body }; delete e.NODE_TEST_CONTEXT; return e; };
const prepush = (cwd, body) => spawnSync(process.execPath, ['scripts/prepush.mjs'], { cwd, encoding: 'utf8', env: env(body) });

test('the push check refuses a pull request body with no Kind line, with the message the gate check gives', () => {
  const dir = clone();
  try {
    const body = 'Closes nothing\n\nBuilt by hand.';
    const gate = spawnSync(process.execPath, ['scripts/pr-kind.mjs'], { cwd: dir, encoding: 'utf8', env: env(body) });
    assert.equal(gate.status, 1);
    const r = prepush(dir, body);
    assert.equal(r.status, 1);
    assert.ok(r.stderr.includes(gate.stderr.trim()), r.stderr);
    assert.equal(prepush(dir, 'Kind: fix').status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the push check refuses a README size line the gate test refuses, on a change to the README alone', () => {
  const dir = clone();
  try {
    const readme = join(dir, 'README.md');
    writeFileSync(readme, readFileSync(readme, 'utf8').replace(/About [\d,]+ lines in \d+ files/, 'About 1 lines in 1 files'));
    const r = prepush(dir, 'Kind: fix');
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /README says 1 lines, node site\/facts\.mjs counts/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the push check runs the tests that read the whole tree on any change, and none with no change', () => {
  const files = ['tests/core.test.mjs', 'tests/doc-facts.test.mjs'];
  const read = f => (f === 'tests/core.test.mjs' ? "import { open } from '../src/db.mjs';" : '');
  assert.deepEqual(pickTests(['src/db.mjs'], files, read), files);
  assert.deepEqual(pickTests(['docs/reference/serve.md'], files, read), ['tests/doc-facts.test.mjs']);
  assert.deepEqual(pickTests(['src/unnamed.mjs'], files, read), ['tests/doc-facts.test.mjs']); // never the whole suite
  assert.deepEqual(pickTests([], files, read), []);
});
