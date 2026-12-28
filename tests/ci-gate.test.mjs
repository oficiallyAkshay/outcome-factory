// Required-check hygiene: the branch rule requires one check, `gate`. These tests lock what keeps that one name honest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FILES_LEG_LIMIT, MAIN_MAC_LIMIT, MAC_SHARDS, SHARDS, changedTests, legs, macChanged, stages } from '../scripts/gate-legs.mjs';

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
  // test-mac is skipped when the pull request gets no macOS leg or a Linux leg failed (which the test result then reports).
  for (const j of others) assert.match(g, new RegExp(`needs\\.${j}\\.result \\}\\}" = (?:success|skipped)`), `gate must check ${j} succeeded`);
  assert.match(g, /needs\.test\.result \}\}" = success/, 'a Linux leg that did not pass fails the gate');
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

test('ci-gate: a description edit and a push do not cancel each other; on main one run goes to its end and only the newest commit waits; a rerun takes no place in that line', () => {
  assert.match(gate, /group: gate-\$\{\{ github\.event_name == 'push' && github\.run_attempt > 1 && github\.run_id \|\| github\.ref \}\}-\$\{\{ github\.event\.action == 'edited' && 'edit' \|\| 'code' \}\}/);
});

test('ci-gate: no other workflow names a job gate, so only gate.yml can report the required check', () => {
  for (const f of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f) && f !== 'gate.yml')) {
    assert.ok(!jobsOf(readFileSync(dir + f, 'utf8')).includes('gate'), `${f} has a job named gate`);
  }
});

test('ci-gate: every gate.yml job has a timeout and the token is read-only', () => {
  assert.match(gate, /^permissions:\s*\{\s*contents: read\s*\}/m);
  for (const j of jobsOf(gate)) assert.match(block(gate, j), /timeout-minutes: (?:\d+|\$\{\{ matrix\.limit \|\| \d+ \}\})/, `${j} has no timeout`);
});

// The test legs come from scripts/gate-legs.mjs: the scope job prints them and the test job's matrix reads them.
const names = (rows) => rows.map((l) => `${l.os} ${l.node} ${l.shard}`);
const linux = (...nodes) => nodes.flatMap((node) => [1, 2, 3, 4, 5].map((part) => `ubuntu-latest ${node} ${part}/5`));
const LINUX = linux(22), LINUX_MAIN = linux(22, 24);

test('ci-gate: a pull request runs Linux in five shards on Node 22 only, and macOS in three on Node 22 for a platform change; a push to main runs Linux on Node 22 and 24, and macOS on 24', () => {
  assert.deepEqual(names(legs('pull_request', false)), LINUX);
  assert.deepEqual(names(legs('pull_request', true)), [...LINUX, 'macos-latest 22 1/3', 'macos-latest 22 2/3', 'macos-latest 22 3/3']);
  assert.deepEqual(names(legs('push', false)), [...LINUX_MAIN, 'macos-latest 24 1/3', 'macos-latest 24 2/3', 'macos-latest 24 3/3']);
});

test('ci-gate: each of main\'s macOS legs gets 15 minutes, and the Linux legs keep the limit of the job', () => {
  const rows = legs('push', false);
  assert.deepEqual(rows.filter((r) => r.os === 'macos-latest').map((r) => r.limit), [MAIN_MAC_LIMIT, MAIN_MAC_LIMIT, MAIN_MAC_LIMIT]);
  assert.equal(MAIN_MAC_LIMIT, 15);
  assert.ok(rows.filter((r) => r.os !== 'macos-latest').every((r) => r.limit === undefined));
});

test('ci-gate: a pull request that changes tests gets one macOS leg with only those files and a 5 minute limit; a platform change gets today\'s legs and no extra one; no test change gets none', () => {
  const one = legs('pull_request', false, ['tests/a.test.mjs', 'tests/b.test.mjs']);
  assert.deepEqual(names(one), [...LINUX, 'macos-latest 22 1/1']);
  assert.equal(one.at(-1).files, 'tests/a.test.mjs tests/b.test.mjs');
  assert.equal(one.at(-1).limit, FILES_LEG_LIMIT);
  assert.equal(FILES_LEG_LIMIT, 5);
  assert.deepEqual(names(legs('pull_request', false, [])), LINUX);
  assert.deepEqual(names(legs('pull_request', true, ['tests/a.test.mjs'])), names(legs('pull_request', true)));
  assert.deepEqual(names(legs('push', false, ['tests/a.test.mjs'])), names(legs('push', false)));
});

test('ci-gate: a changed test helper runs the test files that import it, at most 20; a deleted test file runs nothing', () => {
  const all = Array.from({ length: 25 }, (_, i) => `tests/t${String(i).padStart(2, '0')}.test.mjs`);
  const texts = { ...Object.fromEntries(all.map((t) => [t, "import { x } from './helper-x.mjs';"])), 'tests/other.test.mjs': 'nothing' };
  const io = { exists: (f) => f !== 'tests/gone.test.mjs', read: (f) => texts[f] ?? null, allTests: [...all, 'tests/other.test.mjs'] };
  assert.deepEqual(changedTests(['tests/helper-x.mjs'], io), all.slice(0, 20));
  assert.deepEqual(changedTests(['tests/other.test.mjs', 'tests/gone.test.mjs', 'docs/x.md', 'src/a.mjs'], io), ['tests/other.test.mjs']);
  assert.deepEqual(changedTests(['tests/helper-y.mjs'], io), []);
});

test('ci-gate: the macOS leg runs for a file that reads the platform, a deleted code file, the gate and the package, and for no other change', () => {
  const read = (f) => ({ 'src/a.mjs': 'const mac = process.platform === "darwin";', 'src/b.mjs': 'export const b = 1;', 'tests/c.test.mjs': 'launchctl list' })[f] ?? null;
  assert.equal(macChanged(['src/b.mjs', 'docs/guides/gate.md', 'site/index.html'], read), false);
  assert.equal(macChanged(['docs/platform.md'], () => 'darwin'), false, 'a file outside the code is not read');
  for (const f of ['src/a.mjs', 'tests/c.test.mjs', 'src/deleted.mjs', '.github/workflows/gate.yml', 'scripts/gate-legs.mjs', 'package.json']) assert.equal(macChanged(['src/b.mjs', f], read), true, f);
});

test('ci-gate: the test job runs the legs the scope job printed, each in its shard, with one core left free of test files', () => {
  assert.match(block(gate, 'scope'), /run: node scripts\/gate-legs\.mjs >> "\$GITHUB_OUTPUT"/);
  assert.match(block(gate, 'scope'), /fetch-depth: 2/, 'the diff needs the base commit');
  const t = block(gate, 'test');
  assert.match(t, /needs: \[scope\]/);
  assert.match(t, /include: \$\{\{ fromJSON\(needs\.scope\.outputs\.legs\) \}\}/);
  assert.match(t, /run: node scripts\/test\.mjs --shard=\$\{\{ matrix\.shard \}\}/, 'the shared-process runner, one shard a leg');
  assert.doesNotMatch(t, /--test-concurrency/, 'a test file on every core fails the tick budgets measured in wall time');
  assert.equal(SHARDS, 5);
  assert.equal(MAC_SHARDS, 3);
});

test('ci-gate: the gate has no browser lane; the browser scene tests were removed because they added about 2 minutes to each pull request', () => {
  assert.doesNotMatch(gate, /playwright|PLAYWRIGHT_MODULE/i);
  assert.equal(existsSync(new URL('./site-scenes-browser.test.mjs', import.meta.url)), false);
});

test('ci-gate: Spillproof runs once, as the spillproof step of the repo-checks job, pinned to a full commit id, with no input and no job of its own', () => {
  const checks = readFileSync(dir + 'repo-checks.yml', 'utf8');
  const step = checks.match(/- name: spillproof\n(?:\s+if:.*\n)?\s+uses: oficiallyAkshay\/spillproof@([0-9a-f]{40})\b.*\n(\s+with:.*)?/);
  assert.ok(step, 'repo-checks has no pinned spillproof step');
  assert.equal(step[2], undefined, 'the action takes no private list, hash or settings file');
  assert.equal(checks.match(/spillproof@/g).length, 1);
  assert.doesNotMatch(gate, /spillproof@/, 'a tool runs once on a pull request: gate.yml no longer runs it');
  assert.match(checks, /actions\/checkout@[0-9a-f]{40}.*\n\s+with: \{ fetch-depth: 0,/, 'a shallow checkout makes Spillproof screen the whole tree');
  assert.ok(!jobsOf(checks).some((j) => /spill/i.test(j)), 'no job of its own');
  assert.doesNotMatch(checks, /secrets\./, 'no secret, so no private word list in CI');
  assert.doesNotMatch(checks, /LEAK_WORDS/);
});

test('ci-gate: a pull request starts its macOS shards only after the Linux legs passed, and its one leg of changed test files with them; a push to main starts both together', () => {
  const mac = block(gate, 'test-mac');
  assert.match(mac, /needs: \[scope, test\]/, 'macOS waits for the Linux job');
  assert.match(mac, /if: needs\.test\.result == 'success'/, 'a failed or skipped Linux job leaves macOS unstarted');
  assert.match(mac, /fromJSON\(needs\.scope\.outputs\.mac\)/);
  assert.match(block(gate, 'test'), /fromJSON\(needs\.scope\.outputs\.legs\)/);
  assert.match(block(gate, 'scope'), /mac: \$\{\{ steps\.legs\.outputs\.mac \}\}/);
  assert.ok(!jobsOf(gate).some((j) => /^test-mac-/.test(j)), 'one job holds the macOS legs');
  const pr = stages('pull_request', true), tests = stages('pull_request', false, ['tests/a.test.mjs']);
  assert.deepEqual(names(pr.first), LINUX);
  assert.deepEqual(names(pr.after), ['macos-latest 22 1/3', 'macos-latest 22 2/3', 'macos-latest 22 3/3']);
  assert.deepEqual(names(tests.first), [...LINUX, 'macos-latest 22 1/1']);
  assert.deepEqual(tests.after, []);
  assert.deepEqual(stages('pull_request', false), { first: legs('pull_request', false), after: [] });
  const push = stages('push', false);
  assert.deepEqual(names(push.first), LINUX_MAIN);
  assert.deepEqual(names(push.after), ['macos-latest 24 1/3', 'macos-latest 24 2/3', 'macos-latest 24 3/3']);
});

test('ci-gate: each run that starts tests its commit, on main too: no step skips the tests, and a skipped Linux test never passes the gate', () => {
  assert.doesNotMatch(gate, /cancel-in-progress: true/);
  assert.doesNotMatch(block(gate, 'test'), /^ {4}if:/m);
  assert.doesNotMatch(block(gate, 'test-mac'), /concurrency:/, 'the whole run waits in one line, not its macOS legs');
  assert.doesNotMatch(block(gate, 'gate'), /needs\.test\.result \}\}" = skipped/);
});

test('ci-gate: the four short checks are the steps of one job, each with its own id, run when not cancelled, and each fails the gate by itself', () => {
  const jobs = jobsOf(gate);
  for (const gone of ['kind', 'note', 'cell-version']) assert.ok(!jobs.includes(gone), `${gone} is a step, not a job`);
  const p = block(gate, 'pack');
  const steps = p.split('\n      - ').slice(1);
  for (const [id, cmd] of [['npm-pack', /npm pack --dry-run/], ['kind', /scripts\/pr-kind\.mjs/], ['cell-version', /cell-version\.mjs/], ['note', /scripts\/note-check\.mjs/]]) {
    const st = steps.find((x) => x.startsWith(`id: ${id}\n`));
    assert.ok(st, `step ${id}`);
    assert.match(st, cmd, id);
    assert.match(st, /if: \$\{\{ !cancelled\(\)/, `${id} runs after a red step`);
    assert.doesNotMatch(st, /continue-on-error/, id);
  }
  for (const id of ['kind', 'cell-version', 'note']) assert.match(steps.find((x) => x.startsWith(`id: ${id}\n`)), /github\.event_name == 'pull_request'/, id);
  for (const path of ['pack', 'base', 'head', 'cell']) assert.match(p, new RegExp(`path: ${path},`), `checkout path ${path}`);
  assert.match(block(gate, 'gate'), /needs\.pack\.result }}" = success/, 'the gate reads the one job, and a red step fails it');
});
