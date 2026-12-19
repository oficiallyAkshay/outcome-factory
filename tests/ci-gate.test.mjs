// Required-check hygiene: the branch rule requires one check, `gate`. These tests lock what keeps that one name honest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('../.github/workflows/', import.meta.url));
const gate = readFileSync(dir + 'gate.yml', 'utf8');

// The job names at two-space indent under `jobs:`.
const jobsOf = (text) => [...text.slice(text.indexOf('\njobs:')).matchAll(/^ {2}([\w-]+):/gm)].map((m) => m[1]);
const block = (text, job) => {
  const from = text.indexOf(`\n  ${job}:`);
  const rest = text.slice(from + 1);
  const next = rest.slice(1).search(/^ {2}[\w-]+:/m);
  return next < 0 ? rest : rest.slice(0, next + 1);
};

test('ci-gate: the gate job needs every other job of gate.yml and fails unless each one succeeded', () => {
  const others = jobsOf(gate).filter((j) => j !== 'gate');
  assert.ok(others.length > 0);
  const g = block(gate, 'gate');
  const needs = g.match(/needs:\s*\[([^\]]*)\]/)?.[1].split(',').map((s) => s.trim()) ?? [];
  assert.deepEqual([...needs].sort(), [...others].sort(), 'a job outside needs would not block a merge');
  for (const j of others) assert.match(g, new RegExp(`needs\\.${j}\\.result \\}\\}" = success`), `gate must check ${j} succeeded`);
});

test('ci-gate: the gate job always reports, so a failed or skipped job can never leave the required check missing', () => {
  assert.match(block(gate, 'gate'), /^\s+if: always\(\)/m);
});

test('ci-gate: gate.yml runs on every pull request and every push to main, with no path filter', () => {
  assert.match(gate, /^\s+pull_request:/m);
  assert.match(gate, /push:\s*\{\s*branches:\s*\[main\]\s*\}/);
  assert.doesNotMatch(gate, /paths(-ignore)?:/, 'a path filter leaves the required check pending on other changes');
});

test('ci-gate: a newer push cancels an older pull request run, never a run on main', () => {
  assert.match(gate, /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/);
});

test('ci-gate: no other workflow names a job gate, so only gate.yml can report the required check', () => {
  for (const f of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f) && f !== 'gate.yml')) {
    assert.ok(!jobsOf(readFileSync(dir + f, 'utf8')).includes('gate'), `${f} has a job named gate`);
  }
});

test('ci-gate: every gate.yml job has a timeout and the token is read-only', () => {
  assert.match(gate, /^permissions:\s*\{\s*contents: read\s*\}/m);
  for (const j of jobsOf(gate)) assert.match(block(gate, j), /timeout-minutes: \d+/, `${j} has no timeout`);
});

// The test matrix as GitHub expands it for one event: the os and node lists, less each exclude whose expression picks that event.
const legsOn = (event) => {
  const t = block(gate, 'test');
  const list = (key) => t.match(new RegExp(`^\\s+${key}: \\[([^\\]]*)\\]`, 'm'))[1].split(',').map((s) => s.trim());
  const excludes = [...t.matchAll(/- os: \$\{\{ github\.event_name == '(\w+)' && '([\w-]+)' \|\| 'none' \}\}\n\s+node: (\d+)/g)];
  const legs = [];
  for (const os of list('os')) for (const node of list('node')) {
    if (!excludes.some(([, ev, o, n]) => ev === event && o === os && n === node)) legs.push(`${os} ${node}`);
  }
  return legs;
};

test('ci-gate: a pull request starts 3 test legs, ubuntu on both Node versions and macOS on one; push to main starts all 4', () => {
  assert.deepEqual(legsOn('pull_request'), ['ubuntu-latest 22', 'ubuntu-latest 24', 'macos-latest 24']);
  assert.equal(legsOn('push').length, 4);
});

test('ci-gate: one ubuntu leg installs Playwright with Chromium and sets PLAYWRIGHT_MODULE, so the browser scene tests run', () => {
  const t = block(gate, 'test');
  const step = t.match(/- if: matrix\.os == 'ubuntu-latest' && matrix\.node == (\d+)\n\s+run: \|\n([\s\S]*?)\n\s+- run: npm test/);
  assert.ok(step, 'one ubuntu leg has a browser step before npm test');
  assert.match(step[2], /npm install --prefix "\$RUNNER_TEMP\/pw"[^\n]* playwright@\d+\.\d+\.\d+/, 'Playwright is pinned and kept out of the repository');
  assert.match(step[2], /playwright" install --with-deps --only-shell chromium/);
  assert.match(step[2], /PLAYWRIGHT_MODULE=\$RUNNER_TEMP\/pw\/node_modules\/playwright" >> "\$GITHUB_ENV"/);
  assert.ok(legsOn('pull_request').includes(`ubuntu-latest ${step[1]}`), 'the browser leg runs on pull requests too');
});
