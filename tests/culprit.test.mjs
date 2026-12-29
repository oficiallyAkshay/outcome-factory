import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseFailed, splitRerun, runCheck, shardHolding, pickRange, findCulprit, clampCulprit, investigate, annotation, rangeEntries, firstFailing, label, newerGreen, readHistory, HISTORY } from '../scripts/culprit.mjs';

const workflow = readFileSync(fileURLToPath(new URL('../.github/workflows/culprit.yml', import.meta.url)), 'utf8');

const check = { job: 'test', os: 'ubuntu-latest', node: 22, shard: '2/5', tests: ['parses a row'], files: ['tests/b.test.mjs'] };
const FILES = ['tests/a.test.mjs', 'tests/b.test.mjs', 'tests/c.test.mjs', 'tests/d.test.mjs'];

// A made-up checkout: which test files exist, and which test names fail when a shard runs.
const ioOf = ({ files = FILES, failing = [], scripts = true } = {}) => {
  const calls = [];
  return {
    calls,
    exists: () => scripts,
    tests: () => files,
    run: async (cmd, args) => {
      calls.push([cmd, ...args]);
      return failing.length ? { code: 1, out: failing.map((n) => `✖ ${n} (3ms)`).join('\n') } : { code: 0, out: 'ok' };
    },
  };
};

// One side of the GraphQL answer: each commit with what its gate run gave.
const historyOf = (h) => ({ history: { nodes: Object.entries(h).map(([oid, gate], i) => ({ oid, statusCheckRollup: gate === 'none' ? null : { contexts: { nodes: [{},
  { databaseId: i * 10 + 1, name: 'test (ubuntu-latest, 22, 1/5)', status: 'COMPLETED', conclusion: gate === 'skipped' ? 'SKIPPED' : gate === 'success' ? 'SUCCESS' : 'FAILURE' },
  { databaseId: i * 10 + 2, name: 'gate', status: gate === 'waiting' ? 'QUEUED' : 'COMPLETED', conclusion: gate === 'waiting' ? null : gate === 'skipped' ? 'SUCCESS' : gate.toUpperCase() }] } } })) } });

// A history: P passed; A, B, C came after it; C failed. B breaks the test "parses a row".
const history = { failed: 'C', commits: ['C', 'B', 'A', 'P', 'O'], passed: ['P', 'O'], breaks: { B: ['parses a row'], C: ['parses a row'] } };
const atOf = (h, counter = { n: 0 }) => async (sha, c) => { counter.n++; return runCheck(c, ioOf({ failing: h.breaks[sha] ?? [] })); };

test('three commits after the last pass, the second breaks a test: the script names the second', async () => {
  const order = pickRange(history.commits, history.passed);
  assert.deepEqual(order, ['A', 'B']);
  const at = atOf(history);
  const answer = await investigate({ failed: 'C', checks: [check], order, again: (c) => at('C', c), at });
  assert.equal(answer.culprit, 'B');
  assert.equal(answer.failed, 'C');
  assert.equal(answer.check, 'test, ubuntu-latest, node 22, parses a row');
});

test('a failure that does not repeat answers "did not repeat" and runs nothing else', async () => {
  let runs = 0;
  const at = async () => { runs++; return false; };
  const answer = await investigate({ failed: 'C', checks: [check], order: ['A', 'B'], again: (c) => at('C', c), at });
  assert.equal(answer.culprit, 'did not repeat');
  assert.equal(runs, 1);
});

test('a range of one commit is named only after it failed again', async () => {
  const order = pickRange(['C', 'B', 'P'], ['P']);
  assert.deepEqual(order, ['B']);
  const a = await investigate({ failed: 'C', checks: [check], order, again: async () => true, at: async () => true });
  assert.equal(a.culprit, 'B');
  // B passes the check, so the failed commit is the culprit: the one commit is not named without a failure.
  const b = await investigate({ failed: 'C', checks: [check], order, again: async () => true, at: async () => false });
  assert.equal(b.culprit, 'C');
});

test('a commit where a different test fails is not named', async () => {
  const h = { ...history, breaks: { A: ['another test'], B: ['parses a row'], C: ['parses a row'] } };
  const at = atOf(h);
  const answer = await investigate({ failed: 'C', checks: [check], order: ['A', 'B'], again: (c) => at('C', c), at });
  assert.equal(answer.culprit, 'B');
});

test('a test file that does not exist yet at a commit passes there', async () => {
  const io = ioOf({ files: ['tests/a.test.mjs'], failing: ['parses a row'] });
  assert.equal(await runCheck(check, io), false);
  assert.equal(io.calls.length, 0);
});

test('a check with no test name is the same when its job and leg fail', async () => {
  const timeout = { job: 'test', os: 'macos-latest', node: 24, shard: '1/1', tests: [], files: [] };
  const io = ioOf({ failing: ['some other test'] });
  assert.equal(await runCheck(timeout, io), true);
  assert.deepEqual(io.calls[0], ['node', 'scripts/test.mjs', '--shard=1/1']);
  assert.equal(await runCheck(timeout, ioOf()), false);
});

test('a test file is run in the shard that holds it at that commit', () => {
  assert.equal(shardHolding(FILES, 'tests/c.test.mjs', 2), '1/2');
  assert.equal(shardHolding(FILES, 'tests/b.test.mjs', 5), '2/5');
});

test('a commit without the runner is a fault, not a pass', async () => {
  await assert.rejects(runCheck(check, ioOf({ scripts: false })), /no test runner/);
});

test('a failure in a step that cannot be run again gives no answer, not "did not repeat"', async () => {
  const jobs = [
    { id: 1, name: 'pack', conclusion: 'failure', steps: [{ name: 'Run actions/checkout@v4', conclusion: 'success' }, { name: 'Run oficiallyAkshay/spillproof@abc', conclusion: 'failure' }] },
    { id: 2, name: 'gate', conclusion: 'failure', steps: [] },
  ];
  const r = await parseFailed(jobs, async () => '');
  assert.deepEqual(r.checks, []);
  assert.equal(r.unrunnable.length, 1);
  const scope = await parseFailed([{ id: 3, name: 'scope', conclusion: 'failure' }], async () => '');
  assert.match(scope.unrunnable[0], /scope/);
  assert.equal((await parseFailed([], async () => '')).unrunnable.length, 1);
});

test('the failed legs and the pack steps that can run again become checks', async () => {
  const jobs = [
    { id: 7, name: 'test (ubuntu-latest, 22, 2/5)', conclusion: 'failure' },
    { id: 8, name: 'test (ubuntu-latest, 24, 2/5)', conclusion: 'success' },
    { id: 9, name: 'pack', conclusion: 'failure', steps: [{ name: 'Run node scripts/leak-scan.mjs', conclusion: 'failure' }] },
  ];
  const log = 'x\n✖ parses a row (3ms)\n  test at file:///srv/work/r/r/tests/b.test.mjs:10:3\n';
  const r = await parseFailed(jobs, async (id) => (id === 7 ? log : ''));
  assert.deepEqual(r.unrunnable, []);
  assert.deepEqual(r.checks[0], { job: 'test', os: 'ubuntu-latest', node: 22, shard: '2/5', tests: ['parses a row'], files: ['tests/b.test.mjs'] });
  assert.deepEqual(r.checks[1], { job: 'pack', os: 'ubuntu-latest', node: 22, step: 'leak', tests: [], files: [] });
  assert.equal(label(r.checks[1]), 'pack, ubuntu-latest, node 22, leak scan');
});

test('the pack steps are run again as the gate runs them', async () => {
  const io = ioOf({ failing: ['x'] });
  assert.equal(await runCheck({ job: 'pack', step: 'leak', tests: [], files: [] }, io), true);
  assert.equal(await runCheck({ job: 'pack', step: 'npm-pack', tests: [], files: [] }, io), true);
  assert.deepEqual(io.calls, [['node', 'scripts/leak-scan.mjs'], ['npm', 'pack', '--dry-run']]);
});

test('no tested pass in the look-back widens the range to every commit it reaches', async () => {
  assert.deepEqual(pickRange(['C', 'B', 'A'], []), ['A', 'B']);
  assert.deepEqual(pickRange(['C', 'B', 'P'], ['P'], 2), ['B']);
  // The look-back holds only passes that skipped their tests (not tested) and cancelled runs (not passed): no pass is left.
  const commits = ['C', 'B', 'A', 'S1', 'S2'];
  const order = pickRange(commits, readHistory(historyOf({ C: 'failure', B: 'cancelled', A: 'cancelled', S1: 'skipped', S2: 'skipped' })).tested);
  assert.deepEqual(order, ['S2', 'S1', 'A', 'B']);
  const at = atOf({ breaks: { A: ['parses a row'], B: ['parses a row'], C: ['parses a row'] } });
  assert.equal((await investigate({ failed: 'C', checks: [check], order, again: (c) => at('C', c), at })).culprit, 'A');
  const none = atOf({ breaks: {} });
  assert.equal((await investigate({ failed: 'C', checks: [check], order, again: async () => true, at: none })).culprit, 'C');
});

test('the result count must match', () => {
  assert.throws(() => findCulprit({ failed: 'C', order: ['A', 'B'], checks: [check], results: [] }), /expected/);
  assert.equal(rangeEntries(['A', 'B'], [check, check]).length, 2, 'one machine for each check');
  assert.deepEqual(rangeEntries([], [check]), []);
  assert.equal(findCulprit({ failed: 'C', order: [], checks: [check], results: [] }), 'C');
  assert.equal(findCulprit({ failed: 'C', order: ['A', 'B'], checks: [check, check], results: [{ first: 'B' }, { first: 'A' }] }), 'A', 'the earliest break of two checks');
});

test('the search halves the range: 99 commits take 7 asks, and every place of the break is found', async () => {
  const order = Array.from({ length: 99 }, (_, i) => `c${i}`);
  for (let bad = 0; bad <= 99; bad++) {
    let asks = 0;
    assert.equal(await firstFailing(order, async (sha) => { asks++; return order.indexOf(sha) >= bad; }), order[bad] ?? null);
    assert.ok(asks <= 7, `${asks} asks`);
  }
  assert.equal(await firstFailing([], async () => true), null);
});

test('range checks out each commit it asks, on a clean tree, and writes the first that fails', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync: read } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync, execFileSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'culprit-range-')), sub = join(dir, 'sub');
  mkdirSync(join(sub, 'scripts'), { recursive: true });
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t', ...a], { cwd: sub, encoding: 'utf8' }).trim();
  git('init', '-q');
  const order = [0, 1, 2, 3, 4].map((n) => {
    // Each run leaves a file behind; a run that meets one fails, unless the tree was cleaned. The break is commit 3.
    writeFileSync(join(sub, 'scripts/leak-scan.mjs'), `import { existsSync, writeFileSync } from 'node:fs';\nif (existsSync('left-${n}')) process.exit(0);\nif (existsSync('left')) process.exit(1);\nwriteFileSync('left-${n}', ''); writeFileSync('left', '');\nprocess.exit(${n >= 3 ? 1 : 0});\n`);
    git('add', '.'); git('commit', '-qm', `c${n}`);
    return git('rev-parse', 'HEAD');
  });
  const r = spawnSync('node', [fileURLToPath(new URL('../scripts/culprit.mjs', import.meta.url)), 'range', join(dir, 'out/r.json')], { cwd: sub, encoding: 'utf8', env: { ...process.env, CHECK: JSON.stringify({ job: 'pack', os: 'ubuntu-latest', node: 22, step: 'leak' }), ORDER: JSON.stringify(order), ENTRY: '1' } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(read(join(dir, 'out/r.json'), 'utf8')), { i: 1, first: order[3] });
});

test('the answer is one line of JSON in an error annotation titled broken-by', () => {
  const line = annotation({ failed: 'C', culprit: 'B', pull: null, check: '100% of a "name"' });
  assert.ok(line.startsWith('::error title=broken-by::'));
  assert.equal(line.split('\n').length, 1);
  assert.deepEqual(JSON.parse(line.slice('::error title=broken-by::'.length).replace(/%25/g, '%')), { failed: 'C', culprit: 'B', pull: null, check: '100% of a "name"' });
});

test('the workflow runs after the gate on main, names the failed commit and has no job named gate, test or pack', () => {
  assert.match(workflow, /workflow_run: \{ workflows: \[gate\], types: \[completed\], branches: \[main\] \}/);
  assert.match(workflow, /^run-name: culprit of \$\{\{ github\.event\.workflow_run\.head_sha \|\| inputs\.sha \}\}$/m);
  assert.match(workflow, /workflow_run\.event == 'push' && github\.event\.workflow_run\.conclusion == 'failure'/);
  const jobs = [...workflow.slice(workflow.indexOf('\njobs:')).matchAll(/^  ([\w-]+):$/gm)].map((m) => m[1]);
  assert.deepEqual(jobs, ['plan', 'again', 'decide', 'range', 'culprit']);
  for (const bad of ['gate', 'test', 'pack']) assert.ok(!jobs.includes(bad), bad);
  assert.match(workflow, /timeout-minutes: 75/); // inside the 90 minutes the proof allows
  assert.match(workflow, /path: sub, fetch-depth: 101,/, 'every commit of the look-back is in the checkout');
  assert.match(workflow, /OF_LEAK_WORDS: \$\{\{ secrets\.OF_LEAK_WORDS \}\}/);
  assert.match(workflow, /contents: read\n  actions: read\n  checks: read\n  pull-requests: read/);
});

test('a culprit run stops when a newer commit of main passed the gate, and runs when none did', () => {
  const main = ['E', 'D', 'C', 'B', 'A'];
  assert.equal(newerGreen(main, 'C', ['A', 'D']), 'D', 'the repair on main is a newer green commit');
  assert.equal(newerGreen(main, 'C', ['A', 'B']), null, 'older passes say nothing');
  assert.equal(newerGreen(main, 'E', ['D']), null, 'the failed commit is the newest');
  assert.equal(newerGreen(main, 'E', ['E']), 'E', 'the failed commit passed on a rerun of its gate run');
  assert.equal(newerGreen(main, 'Z', ['E']), null, 'a commit outside the list is not judged');
  assert.match(workflow, /again:\n    needs: plan\n    if: needs\.plan\.outputs\.again != '\[\]'/, 'no job runs after a stale plan');
  assert.match(workflow, /decide:\n    needs: \[plan, again\]/, 'decide waits for again, so it is skipped with it');
});

test('exec writes a result and exits 0 for a check that prints and fails, or passes', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync: read } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const script = fileURLToPath(new URL('../scripts/culprit.mjs', import.meta.url));
  const run = (body) => {
    const dir = mkdtempSync(join(tmpdir(), 'culprit-exec-'));
    mkdirSync(join(dir, 'scripts'));
    writeFileSync(join(dir, 'scripts/leak-scan.mjs'), body);
    const r = spawnSync('node', [script, 'exec', join(dir, 'out/r.json')], { cwd: dir, encoding: 'utf8', env: { ...process.env, CHECK: JSON.stringify({ job: 'pack', os: 'ubuntu-latest', node: '22', step: 'leak' }), SHA: 'a'.repeat(40), ENTRY: '0' } });
    return { status: r.status, result: JSON.parse(read(join(dir, 'out/r.json'), 'utf8')) };
  };
  const bad = run("console.log('out'); console.error('err'); process.exit(1);");
  assert.equal(bad.status, 0);
  assert.equal(bad.result.reproduced, true);
  const good = run("console.log('fine');");
  assert.equal(good.status, 0);
  assert.equal(good.result.reproduced, false);
});

test('a failed commit whose red is repaired still gets an answer from the culprit job', async () => {
  const { repairedAnswer } = await import('../scripts/culprit.mjs');
  assert.deepEqual(repairedAnswer('C', 'D'), { failed: 'C', culprit: 'repaired', pull: null, check: 'repaired by D' });
  assert.match(workflow, /green: \$\{\{ steps\.plan\.outputs\.green \}\}/, 'plan hands the repairing commit on');
  assert.match(workflow, /needs\.plan\.result == 'success'[^\n]*needs\.plan\.outputs\.again == '\[\]'/, 'the culprit job runs after a stale plan');
  assert.match(workflow, /REPAIRED_BY: \$\{\{ needs\.plan\.outputs\.green \}\}/);
  assert.match(readFileSync(fileURLToPath(new URL('../scripts/culprit.mjs', import.meta.url)), 'utf8'), /out\('green', green\)/);
});

test('a passed run that skipped its tests is not a pass: the range reaches back to the last tested commit and still names the culprit', async () => {
  // main, newest first: F failed; S2 and S1 passed the gate with their tests skipped; B broke it; P was tested and green.
  const { commits, tested } = readHistory(historyOf({ F: 'failure', S2: 'skipped', S1: 'skipped', B: 'cancelled', P: 'success' }));
  assert.deepEqual(commits, ['F', 'S2', 'S1', 'B', 'P']);
  assert.deepEqual(tested, ['P']);
  const order = pickRange(commits, tested);
  assert.deepEqual(order, ['B', 'S1', 'S2']);
  const at = async (sha) => ['B', 'S1', 'S2', 'F'].includes(sha);
  const a = await investigate({ failed: 'F', checks: [check], order, again: async () => true, at });
  assert.equal(a.culprit, 'B', 'the bad commit among the skipped ones');
});

test('a skipped run is never a newer green, and a commit with no readable result is not a pass', () => {
  const green = (h) => { const { commits, tested } = readHistory(historyOf(h)); return newerGreen(commits, 'C', tested); };
  assert.equal(green({ E: 'waiting', D: 'skipped', C: 'failure' }), null);
  assert.equal(green({ E: 'waiting', D: 'none', C: 'failure' }), null);
  assert.equal(green({ E: 'waiting', D: 'success', C: 'failure' }), 'D');
  assert.deepEqual(readHistory(null), { commits: [], tested: [], green: [] });
});

test('one query reads 100 commits with their check results', () => {
  assert.match(HISTORY, /main:object\(expression:"main"\)/);
  assert.match(HISTORY, /history\(first:100\)/);
  assert.match(HISTORY, /statusCheckRollup/);
  assert.match(workflow, /statuses: read/);
});

test('a failed test-mac job of every name the gate emits becomes a check', async () => {
  const jobs = [
    { id: 1, name: 'test-mac (macos-latest, 22, 1/1, 25)', conclusion: 'failure' },
    { id: 2, name: 'test-mac (macos-latest, 24, 1/1, tests/a.test.mjs tests/b.test.mjs, 5)', conclusion: 'timed_out' },
    { id: 3, name: 'test-mac (macos-latest, 24, 3/5)', conclusion: 'failure' },
  ];
  const r = await parseFailed(jobs, async () => '');
  assert.deepEqual(r.unrunnable, []);
  assert.deepEqual(r.checks.map((c) => [c.os, c.node, c.shard]), [['macos-latest', 22, '1/1'], ['macos-latest', 24, '1/1'], ['macos-latest', 24, '3/5']]);
  assert.ok(r.checks.every((c) => c.job === 'test'));
});

test('a failed leg that passed on a later attempt splits off as rerun, one that did not stays open', () => {
  const first = [{ id: 1, name: 'test (ubuntu-latest, 22, 4/5)', conclusion: 'failure' }, { id: 2, name: 'test (ubuntu-latest, 22, 1/5)', conclusion: 'failure' }, { id: 3, name: 'pack', conclusion: 'success' }];
  const second = [{ id: 4, name: 'test (ubuntu-latest, 22, 4/5)', conclusion: 'success' }, { id: 5, name: 'test (ubuntu-latest, 22, 1/5)', conclusion: 'cancelled' }];
  const r = splitRerun(first, [second]);
  assert.deepEqual(r.rerun.map((j) => j.id), [1]);
  assert.deepEqual(r.open.map((j) => j.id), [2, 3]);
});

test('plan reads the attempt the event names and answers "did not repeat" when a later attempt passed the leg', async () => {
  const { mkdtempSync, writeFileSync, chmodSync, readFileSync: read } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { spawnSync } = await import('node:child_process');
  const dir = mkdtempSync(`${tmpdir()}/culprit-plan-`);
  const reply = (re, body) => `if echo "$*" | grep -Eq '${re}'; then printf '%s' '${JSON.stringify(body)}'; exit 0; fi\n`;
  const leg = 'test (ubuntu-latest, 22, 4/5)';
  writeFileSync(`${dir}/gh`, '#!/bin/sh\n'
    + reply('api graphql', { data: { repository: { main: historyOf({ F: 'failure', E: 'skipped' }), failed: historyOf({ F: 'failure', E: 'skipped' }) } } })
    + reply('attempts/1/jobs', [{ id: 1, name: leg, conclusion: 'failure' }, { id: 2, name: 'gate', conclusion: 'failure' }])
    + reply('attempts/2/jobs', [{ id: 3, name: leg, conclusion: 'success' }])
    + reply('actions/runs/9 ', 2) + reply('actions/runs/9$', 2)
    + reply('actions/jobs/1/logs', '')
    + 'exit 1\n');
  chmodSync(`${dir}/gh`, 0o755);
  const outFile = `${dir}/out`;
  writeFileSync(outFile, '');
  const r = spawnSync('node', [fileURLToPath(new URL('../scripts/culprit.mjs', import.meta.url)), 'plan'], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: 'o/r', FAILED_SHA: 'F', RUN_ID: '9', RUN_ATTEMPT: '1', GITHUB_OUTPUT: outFile }, encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  const lines = read(outFile, 'utf8');
  assert.match(lines, /^again=\[\]$/m);
  assert.match(lines, /^checks=\[\{"job":"test"/m, 'the answer still names the leg');
});

test('the workflow hands the event attempt to plan and the plan result to the answer', () => {
  const workflow = readFileSync(fileURLToPath(new URL('../.github/workflows/culprit.yml', import.meta.url)), 'utf8');
  assert.match(workflow, /RUN_ATTEMPT: \$\{\{ github\.event\.workflow_run\.run_attempt \}\}/);
  assert.match(workflow, /UNRUNNABLE: \$\{\{ needs\.plan\.outputs\.unrunnable \}\}/);
});

test('an answer the count would reject is moved into the range after the newest gate pass', async () => {
  // F failed; B broke it; S1 passed the gate with tests skipped (the count ends its range there); P was tested.
  const { commits, tested, green } = readHistory(historyOf({ F: 'failure', A: 'cancelled', S1: 'skipped', B: 'cancelled', P: 'success' }));
  assert.deepEqual(green, ['S1', 'P']);
  const order = pickRange(commits, tested), inRange = pickRange(commits, green);
  assert.deepEqual(order, ['B', 'S1', 'A']);
  assert.deepEqual(inRange, ['A']);
  const at = async (sha) => ['B', 'S1', 'A', 'F'].includes(sha);
  const found = (await investigate({ failed: 'F', checks: [check], order, again: async () => true, at })).culprit;
  assert.equal(found, 'B', 'the search names a commit before the gate pass');
  const sha = (c) => c.padEnd(40, '0');
  assert.equal(clampCulprit(sha('b'), sha('f'), [sha('a')]), sha('a'));
  assert.equal(clampCulprit(sha('b'), sha('f'), []), sha('f'));
  assert.equal(clampCulprit(sha('a'), sha('f'), [sha('a')]), sha('a'));
  assert.equal(clampCulprit('did not repeat', sha('f'), []), 'did not repeat');
  assert.equal(clampCulprit('repaired', sha('f'), []), 'repaired');
});
