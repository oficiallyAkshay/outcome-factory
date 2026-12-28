// Required-check hygiene: the branch rule requires one check, `gate`. These tests lock what keeps that one name honest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FILES_LEG_LIMIT, FILES_MAX, MAIN_MAC_LIMIT, MAC_SHARDS, SHARDS, legs, macOf, readsPlatform, stages, testsOf } from '../scripts/gate-legs.mjs';
import { SPEED, TIMED, parseIsolated } from '../scripts/test.mjs';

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

test('ci-gate: a description edit and a push do not cancel each other, and each push to main has its own group', () => {
  assert.match(gate, /group: gate-\$\{\{ github\.event_name == 'push' && github\.sha \|\| github\.ref \}\}-\$\{\{ github\.event\.action == 'edited' && 'edit' \|\| 'code' \}\}/);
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
const LINUX = [22, 24].flatMap((node) => [1, 2, 3, 4, 5].map((part) => `ubuntu-latest ${node} ${part}/5`));

test('ci-gate: a pull request runs Linux in five shards on both Node versions, and macOS in three on one only for a change to the gate or the package; push to main runs macOS in the same three on the other', () => {
  assert.deepEqual(names(legs('pull_request', false)), LINUX);
  assert.deepEqual(names(legs('pull_request', true)), [...LINUX, 'macos-latest 24 1/3', 'macos-latest 24 2/3', 'macos-latest 24 3/3']);
  assert.deepEqual(names(legs('push', false)), [...LINUX, 'macos-latest 22 1/3', 'macos-latest 22 2/3', 'macos-latest 22 3/3']);
});

test('ci-gate: each of main\'s macOS legs gets 15 minutes, and the Linux legs keep the limit of the job', () => {
  const rows = legs('push', false);
  assert.deepEqual(rows.filter((r) => r.os === 'macos-latest').map((r) => r.limit), [MAIN_MAC_LIMIT, MAIN_MAC_LIMIT, MAIN_MAC_LIMIT]);
  assert.equal(MAIN_MAC_LIMIT, 15);
  assert.ok(rows.filter((r) => r.os !== 'macos-latest').every((r) => r.limit === undefined));
});

test('ci-gate: a pull request with a list of Mac test files gets one macOS leg with only those files and a 5 minute limit; the whole suite takes no extra leg; an empty list gets none', () => {
  const one = legs('pull_request', false, ['tests/a.test.mjs', 'tests/b.test.mjs']);
  assert.deepEqual(names(one), [...LINUX, 'macos-latest 24 1/1']);
  assert.equal(one.at(-1).files, 'tests/a.test.mjs tests/b.test.mjs');
  assert.equal(one.at(-1).limit, FILES_LEG_LIMIT);
  assert.equal(FILES_LEG_LIMIT, 5);
  assert.deepEqual(names(legs('pull_request', false, [])), LINUX);
  assert.deepEqual(names(legs('pull_request', true, ['tests/a.test.mjs'])), names(legs('pull_request', true)));
  assert.deepEqual(names(legs('push', false, ['tests/a.test.mjs'])), names(legs('push', false)));
});

test('ci-gate: a file acts differently on a Mac when its code names the platform, not in a comment and not for Windows alone', () => {
  for (const t of ["if (process.platform === 'darwin') a();", "if (process.platform === 'linux') a();", 'run("launchctl", [])', 'const os = process.platform;', "x(process.platform === 'win32' || process.platform === 'darwin')"]) assert.equal(readsPlatform(t), true, t);
  for (const t of ['export const b = 1;', '// on darwin this waits', "spawn(process.platform === 'win32' ? cmd : 'nice', process.platform === 'win32' ? args : [])", "if (process.platform !== 'win32') throw e;"]) assert.equal(readsPlatform(t), false, t);
  assert.equal(readsPlatform(readFileSync(new URL('../src/db.mjs', import.meta.url), 'utf8')), false, 'src/db.mjs asks for Windows only');
  assert.equal(readsPlatform(readFileSync(new URL('../adapters/platform/index.mjs', import.meta.url), 'utf8')), true);
});

const MAC = "process.platform === 'darwin'";
const world = (texts, base = texts) => ({ read: (f) => texts[f] ?? null, readBase: (f) => base[f] ?? null, under: Object.keys(texts).filter((f) => f.startsWith('tests/')) });

test('ci-gate: a pull request runs on macOS only the tests of the platform files it changes, and nothing for any other change', () => {
  const io = world({
    'src/mac.mjs': MAC, 'src/plain.mjs': 'export const b = 1;', 'src/other-mac.mjs': MAC,
    'tests/a.test.mjs': "import { x } from '../src/mac.mjs';", 'tests/b.test.mjs': "import './fixtures/world.mjs';", 'tests/fixtures/world.mjs': "import '../../src/mac.mjs';",
    'tests/c.test.mjs': "import '../src/plain.mjs';", 'tests/d.test.mjs': MAC, 'tests/e.test.mjs': "import '../src/other-mac.mjs';",
  });
  assert.deepEqual(macOf(['src/plain.mjs', 'tests/c.test.mjs', 'docs/x.md', 'site/index.html'], io), { whole: false, tests: [] }, 'a changed test that is the same everywhere takes no Mac');
  assert.deepEqual(macOf(['src/mac.mjs', 'src/plain.mjs'], io), { whole: false, tests: ['tests/a.test.mjs', 'tests/b.test.mjs'] }, 'also a test that reaches it through a helper');
  assert.deepEqual(macOf(['tests/d.test.mjs'], io), { whole: false, tests: ['tests/d.test.mjs'] });
  assert.deepEqual(testsOf('src/other-mac.mjs', io), ['tests/e.test.mjs'], 'src/mac.mjs is another file');
  assert.deepEqual(macOf(['docs/platform.md'], { ...io, read: () => MAC }), { whole: false, tests: [] }, 'a file outside the code is not read');
});

test('ci-gate: a change that takes the platform line out still counts, and a deleted test runs nothing', () => {
  const now = { 'src/was-mac.mjs': 'plain', 'tests/a.test.mjs': "import '../src/was-mac.mjs';" };
  assert.deepEqual(macOf(['src/was-mac.mjs'], world(now, { 'src/was-mac.mjs': MAC })), { whole: false, tests: ['tests/a.test.mjs'] });
  assert.deepEqual(macOf(['tests/gone.test.mjs'], world(now, { 'tests/gone.test.mjs': MAC })), { whole: false, tests: [] });
});

test('ci-gate: the gate, the package, a platform file no test names and more than 20 test files run the whole suite on macOS', () => {
  const io = world({ 'src/untested.mjs': MAC, 'src/wide.mjs': MAC, ...Object.fromEntries(Array.from({ length: FILES_MAX + 1 }, (_, i) => [`tests/t${i}.test.mjs`, "import '../src/wide.mjs';"])) });
  for (const f of ['.github/workflows/gate.yml', 'scripts/gate-legs.mjs', 'package.json', 'src/untested.mjs', 'src/wide.mjs']) assert.equal(macOf(['docs/x.md', f], io).whole, true, f);
  assert.equal(macOf(['src/deleted.mjs'], world({}, { 'src/deleted.mjs': MAC })).whole, true, 'a deleted platform file');
});

test('ci-gate: a pull request leaves the speed tests out of its macOS shards only; Linux and main run them', () => {
  assert.match(block(gate, 'test-mac'), /OF_SKIP_SPEED: "\$\{\{ github\.event_name == 'pull_request' && '1' \|\| '' \}\}"/);
  assert.doesNotMatch(block(gate, 'test'), /OF_SKIP_SPEED/);
  const timed = parseIsolated(readFileSync(new URL('../' + TIMED, import.meta.url), 'utf8'));
  for (const f of SPEED) assert.ok(timed.has(f) && existsSync(new URL('../' + f, import.meta.url)), `${f} is a file of ${TIMED}`);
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

test('ci-gate: a pull request starts its macOS shards only after the Linux legs passed, and its one leg of listed test files with them; a push to main starts both together', () => {
  const mac = block(gate, 'test-mac');
  assert.match(mac, /needs: \[scope, test\]/, 'macOS waits for the Linux job');
  assert.match(mac, /if: needs\.test\.result == 'success'/, 'a failed or skipped Linux job leaves macOS unstarted');
  assert.match(mac, /fromJSON\(needs\.scope\.outputs\.mac\)/);
  assert.match(block(gate, 'test'), /fromJSON\(needs\.scope\.outputs\.legs\)/);
  assert.match(block(gate, 'scope'), /mac: \$\{\{ steps\.legs\.outputs\.mac \}\}/);
  assert.ok(!jobsOf(gate).some((j) => /^test-mac-/.test(j)), 'one job holds the macOS legs');
  const pr = stages('pull_request', true), tests = stages('pull_request', false, ['tests/a.test.mjs']);
  assert.deepEqual(names(pr.first), LINUX);
  assert.deepEqual(names(pr.after), ['macos-latest 24 1/3', 'macos-latest 24 2/3', 'macos-latest 24 3/3']);
  assert.deepEqual(names(tests.first), [...LINUX, 'macos-latest 24 1/1']);
  assert.deepEqual(tests.after, []);
  assert.deepEqual(stages('pull_request', false), { first: legs('pull_request', false), after: [] });
  const push = stages('push', false);
  assert.deepEqual(names(push.first), LINUX);
  assert.deepEqual(names(push.after), ['macos-latest 22 1/3', 'macos-latest 22 2/3', 'macos-latest 22 3/3']);
});

test('ci-gate: an older main commit skips its tests and the gate reads that as passed, never cancelled; a pull request always runs it', () => {
  const n = block(gate, 'scope');
  assert.ok(!jobsOf(gate).includes('newest'), 'no job of its own: it would wait for a runner again');
  assert.match(n, /run: \$\{\{ steps\.newest\.outputs\.run \}\}/);
  assert.match(n, /commits\/main/);
  assert.match(n, /\$head" = "\$GITHUB_SHA"/, 'compares main\'s head with this run\'s commit');
  assert.match(n, /\$EVENT" != push \]; then run true/, 'a pull request always runs it');
  assert.match(n, /main unreadable: the tests run/, 'an unreadable main runs it');
  assert.doesNotMatch(n, /cancel/i);
  assert.match(gate, /concurrency:\n  group: gate-\$\{\{ github\.event_name == 'push' && github\.sha/, 'each main push keeps its own group');
  const g = block(gate, 'gate');
  assert.match(g, /needs: \[scope, test, test-mac, pack\]/);
  assert.match(g, /test-mac\.result }}" = skipped/, 'a skipped macOS test passes the gate');
});

test('ci-gate: an older main commit skips its Linux tests too, never cancels them; the gate reads the skip as passed', () => {
  const t = block(gate, 'test');
  assert.match(t, /needs: \[scope\]/);
  assert.match(t, /if: needs\.scope\.outputs\.run == 'true'/, 'a skipped main commit runs no Linux test');
  assert.doesNotMatch(gate, /cancel-in-progress: true/);
  assert.match(block(gate, 'gate'), /needs\.test\.result }}" = skipped/, 'a skipped Linux test passes the gate');
});

// The step's own script, with a stand-in for gh: the newest main commit, an older one, every fourth one, and answers that cannot be read.
test('ci-gate: on main the newest commit and every fourth one run the tests, so a busy main is still tested and released', () => {
  const lines = block(gate, 'scope').split('\n'), at = lines.findIndex(l => l.trim() === '- id: newest');
  const from = lines.findIndex((l, i) => i > at && l.trim() === 'run: |') + 1, to = lines.findIndex((l, i) => i > from && l.trim() === 'env:');
  const script = lines.slice(from, to).map(l => l.slice(10)).join('\n');
  const dir = mkdtempSync(join(tmpdir(), 'newest-'));
  try {
    writeFileSync(join(dir, 'gh'), `#!/bin/sh
case "$*" in
  *commits/main*) [ -n "$HEAD_IS" ] || exit 1; echo "$HEAD_IS";;
  *) [ -n "$COUNT" ] && printf 'Link: <https://x/commits?sha=a&per_page=1&page=2>; rel="next", <https://x/commits?sha=a&per_page=1&page=%s>; rel="last"\\r\\n' "$COUNT";;
esac
exit 0
`, { mode: 0o755 });
    const run = env => {
      const out = join(dir, 'out');
      writeFileSync(out, '');
      execFileSync('bash', ['-eo', 'pipefail', '-c', script], { env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: out, GITHUB_REPOSITORY: 'o/r', GITHUB_SHA: 'a', EVENT: 'push', ...env } });
      return readFileSync(out, 'utf8').trim();
    };
    assert.equal(run({ HEAD_IS: 'a', COUNT: '1171' }), 'run=true', 'the newest');
    assert.equal(run({ HEAD_IS: 'b', COUNT: '1171' }), 'run=false', 'an older one');
    assert.equal(run({ HEAD_IS: 'b', COUNT: '1172' }), 'run=true', 'every fourth');
    assert.equal(run({ HEAD_IS: 'b' }), 'run=true', 'no count');
    assert.equal(run({}), 'run=true', 'main unreadable');
    assert.equal(run({ EVENT: 'pull_request', HEAD_IS: 'b', COUNT: '1171' }), 'run=true', 'a pull request');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ci-gate: on main one macOS test runs and only the newest commit waits behind it; a pull request leg waits for nobody', () => {
  const mac = block(gate, 'test-mac');
  assert.match(mac, /group: test-mac-\$\{\{ github\.event_name == 'push' && format\('main-\{0\}', matrix\.shard\) \|\| format\('\{0\}-\{1\}', github\.run_id, matrix\.shard\) \}\}/);
  assert.match(mac, /cancel-in-progress: false/, 'a macOS test that runs always finishes');
  assert.match(block(gate, 'gate'), /steps\.replaced\.outputs\.mac \}\}" = skipped/, 'a replaced macOS test passes the gate');
});

// The gate job's own step, with a stand-in for gh that applies the step's jq filter to a list of jobs.
test('ci-gate: a macOS test on main counts as replaced only when it never got a runner; a stopped one and an unread answer fail the gate', (t) => {
  try { execFileSync('jq', ['--version']); } catch { return t.skip('no jq on this machine'); }
  const lines = block(gate, 'gate').split('\n'), at = lines.findIndex(l => l.trim() === '- id: replaced');
  assert.match(lines[at + 1], /if: github\.event_name == 'push' && needs\.test-mac\.result == 'cancelled'/);
  const from = lines.findIndex((l, i) => i > at && l.trim() === 'run: |') + 1, to = lines.findIndex((l, i) => i > from && l.trim() === 'env:');
  const script = lines.slice(from, to).map(l => l.slice(10)).join('\n');
  const dir = mkdtempSync(join(tmpdir(), 'replaced-'));
  try {
    writeFileSync(join(dir, 'gh'), '#!/bin/sh\n[ -n "$JOBS" ] || exit 1\nprintf %s "$JOBS" | jq -r "$4"\n', { mode: 0o755 });
    const run = jobs => {
      const out = join(dir, 'out');
      writeFileSync(out, '');
      execFileSync('bash', ['-eo', 'pipefail', '-c', script], { env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: out, GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '1', GITHUB_RUN_ATTEMPT: '1', JOBS: jobs ? JSON.stringify({ jobs }) : '' } });
      return readFileSync(out, 'utf8').trim();
    };
    const mac = (runner_id, conclusion = 'cancelled') => ({ name: 'test-mac (macos-latest, 22, 1/3, 15)', conclusion, runner_id });
    assert.equal(run([mac(0)]), 'mac=skipped', 'never got a runner');
    assert.equal(run([mac(null), { name: 'pack', conclusion: 'success', runner_id: 4 }]), 'mac=skipped');
    assert.equal(run([mac(12)]), '', 'stopped while it ran');
    assert.equal(run([mac(0), mac(7, 'success'), mac(0)]), 'mac=skipped', 'a newer commit replaced the legs that waited');
    assert.equal(run([mac(0), mac(7)]), '', 'one leg was stopped while it ran');
    assert.equal(run([{ name: 'pack', conclusion: 'success', runner_id: 4 }]), '', 'no macOS job in the answer');
    assert.equal(run(null), '', 'unread');
  } finally { rmSync(dir, { recursive: true, force: true }); }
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
