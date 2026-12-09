import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pickTests } from '../scripts/prepush.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tests = {
  'tests/core.test.mjs': "import { open } from '../src/db.mjs';",
  'tests/wiring.test.mjs': "import { open } from '../src/db.mjs';\nimport x from '../adapters/github.mjs';\njoin(root, 'bin/of.mjs')",
};
const read = f => tests[f];

test('prepush runs only the tests that import a changed module', () => {
  assert.deepEqual(pickTests(['adapters/github.mjs'], Object.keys(tests), read), ['tests/wiring.test.mjs']);
  assert.deepEqual(pickTests(['src/db.mjs'], Object.keys(tests), read), ['tests/core.test.mjs', 'tests/wiring.test.mjs']);
  assert.deepEqual(pickTests(['bin/of.mjs'], Object.keys(tests), read), ['tests/wiring.test.mjs']);
});

test('prepush runs a changed test file itself and skips docs-only changes', () => {
  assert.deepEqual(pickTests(['tests/core.test.mjs', 'README.md'], Object.keys(tests), read), ['tests/core.test.mjs']);
  assert.deepEqual(pickTests(['README.md', '.github/workflows/gate.yml'], Object.keys(tests), read), []);
});

test('prepush runs every test when a changed module has no test that names it', () => {
  assert.deepEqual(pickTests(['src/steps.mjs'], Object.keys(tests), read), Object.keys(tests));
  assert.deepEqual(pickTests(['package.json'], Object.keys(tests), read), Object.keys(tests));
});

test('the npm package ships the engine and leaves out tests and repo scripts', () => {
  const [pack] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  const paths = pack.files.map(f => f.path);
  for (const need of ['bin/of.mjs', 'src/db.mjs', 'adapters/github.mjs', 'template/runbooks/build.json', 'LICENSE', 'README.md', 'package.json'])
    assert.ok(paths.includes(need), `missing ${need}`);
  assert.ok(!paths.some(p => p.startsWith('tests/') || p.startsWith('scripts/') || p.startsWith('.github/')), 'ships repo-only files');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const home = mkdtempSync(join(tmpdir(), 'of-bin-')); // the package's bin runs: it answers its version
  assert.equal(execFileSync('node', [join(root, pkg.bin['outcome-factory']), 'version'], { encoding: 'utf8', env: { ...process.env, OF_HOME: home } }).trim(), pkg.version);
  rmSync(home, { recursive: true, force: true });
  assert.ok(pkg.engines.node && pkg.publishConfig?.access, 'engines and publishConfig are set');
});
