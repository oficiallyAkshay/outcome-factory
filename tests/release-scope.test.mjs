import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scope } from '../scripts/release-scope.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const MAIL = ['t', 'example.invalid'].join('@');
const PATHS = ['src/**', 'bin/**', 'package.json'];

// A made-up repository on branch main. commit(file, text) returns the new commit.
function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'of-scope-'));
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: MAIL, GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: MAIL } });
  git('init', '-q', '-b', 'main');
  let n = 0;
  const commit = (file, text = String(++n)) => { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), text + '\n'); git('add', '-A'); git('commit', '-q', '-m', `c${++n}`); return git('rev-parse', 'HEAD').trim(); };
  return { dir, git, commit, run: (event, sha, gates, opts = {}) => scope({ event, sha, paths: PATHS, git: a => git(...a), gate: c => { if (gates instanceof Error) throw gates; return gates[c] ?? null; }, branch: 'main', ...opts }), done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('three merges of which only the last gets a gate verdict give one release at the last commit that holds all three', () => {
  const r = repo();
  try {
    r.commit('src/a.mjs');
    r.git('tag', 'v0.1.0');
    r.commit('src/engine.mjs');
    const m2 = r.commit('tests/a.test.mjs'), m3 = r.commit('docs/notes.md');
    // The old rule read only the parent of the passed commit: the engine change of m1 was never seen.
    assert.doesNotThrow(() => r.git('diff', '--quiet', m2, m3, '--', ...PATHS), 'the parent of the last commit differs in notes only');
    const gates = { [m3]: 'success' }; // m1 and m2 were replaced while they waited: no verdict
    const a = r.run('workflow_run', m3, gates);
    assert.equal(a.sha, m3);
    // A hand start gives the same answer: the newest commit whose gate passed.
    assert.equal(r.run('workflow_dispatch', null, gates).sha, m3);
  } finally { r.done(); }
});

test('a commit that the newest release already holds is not released, after a gate run and on a hand start', () => {
  const r = repo();
  try {
    r.commit('src/a.mjs');
    const older = r.commit('src/b.mjs'), held = r.commit('src/c.mjs');
    r.git('tag', 'v0.2.0');
    const gates = { [older]: 'success', [held]: 'success' };
    const same = r.run('workflow_run', held, gates);
    assert.equal(same.sha, null);
    assert.match(same.reason, /already released/);
    const back = r.run('workflow_run', older, gates);
    assert.equal(back.sha, null);
    assert.match(back.reason, /not ahead of v0\.2\.0/);
    const hand = r.run('workflow_dispatch', null, gates);
    assert.equal(hand.sha, null);
    assert.match(hand.reason, /no commit after v0\.2\.0 has a passed gate/);
  } finally { r.done(); }
});

test('a commit that differs from the newest release only in tests or notes is not released', () => {
  const r = repo();
  try {
    r.commit('src/a.mjs');
    r.git('tag', 'v0.1.0');
    r.commit('tests/a.test.mjs');
    const tip = r.commit('docs/notes.md');
    const gates = { [tip]: 'success' };
    const a = r.run('workflow_run', tip, gates);
    assert.equal(a.sha, null);
    assert.match(a.reason, /changes nothing the release ships since v0\.1\.0/);
    assert.equal(r.run('workflow_dispatch', null, gates).sha, null);
  } finally { r.done(); }
});

test('a hand start while the tip has no passed gate releases the newest passed commit, and says why when none is ahead of the newest release', () => {
  const r = repo();
  try {
    r.commit('src/a.mjs');
    r.git('tag', 'v0.1.0');
    const m1 = r.commit('src/engine.mjs'), m2 = r.commit('src/more.mjs'), tip = r.commit('src/tip.mjs');
    // m2 passed, the tip still waits (no result) or is red.
    for (const tipResult of [undefined, 'failure']) {
      const got = r.run('workflow_dispatch', null, { [m1]: 'success', [m2]: 'success', ...(tipResult && { [tip]: tipResult }) });
      assert.equal(got.sha, m2);
    }
    // Only a commit older than the release passed: nothing is ahead of the release.
    const none = r.run('workflow_dispatch', null, { [m1]: 'failure', [tip]: 'cancelled' });
    assert.equal(none.sha, null);
    assert.match(none.reason, /no commit after v0\.1\.0 has a passed gate/);
  } finally { r.done(); }
});

test('a failed or cancelled gate releases nothing, with no tag the first passed commit is released, the newest tag is by version', () => {
  const r = repo();
  try {
    const first = r.commit('src/a.mjs'), second = r.commit('tests/t.test.mjs');
    assert.equal(r.run('workflow_run', second, { [second]: 'success' }).sha, second, 'no release tag yet: release');
    assert.equal(r.run('workflow_dispatch', null, { [first]: 'success' }).sha, first, 'the newest passed commit, with no tag');
    for (const bad of ['failure', 'cancelled', null]) assert.equal(r.run('workflow_run', second, { [second]: bad }).sha, null);
    r.git('tag', 'v0.2.0', first); r.git('tag', 'v0.10.0', first); r.git('tag', 'page-1', second);
    const tip = r.commit('src/b.mjs');
    assert.equal(r.run('workflow_run', tip, { [tip]: 'success' }).reason.includes('since v0.10.0'), true, 'v0.10.0 is newer than v0.2.0');
  } finally { r.done(); }
});

test('a gate result that cannot be read releases nothing and fails with the reason', () => {
  const r = repo();
  try {
    const c = r.commit('src/a.mjs');
    assert.throws(() => r.run('workflow_run', c, new Error('the gate result of abc could not be read: HTTP 502')), /HTTP 502/);
    assert.throws(() => r.run('workflow_dispatch', null, new Error('boom')), /boom/);
    assert.throws(() => r.run('schedule', c, {}), /unknown event/);
    assert.throws(() => r.run('workflow_run', 'abc', {}), /head commit/);
    // The command: the commit alone on standard output, the reason on standard error, exit 1 on a bad result file.
    const file = join(r.dir, '..', `gates-${process.pid}.json`);
    writeFileSync(file, JSON.stringify({ [c]: 'success' }));
    const env = { ...process.env, RELEASE_PATHS: PATHS.join(' ') };
    const ok = spawnSync('node', [join(root, 'scripts/release-scope.mjs'), 'workflow_run', c, '--branch', 'main', '--gate-file', file], { cwd: r.dir, env, encoding: 'utf8' });
    assert.equal(ok.status, 0);
    assert.equal(ok.stdout.trim(), c);
    assert.match(ok.stderr, /no release tag exists yet/);
    writeFileSync(file, '{ not json');
    const bad = spawnSync('node', [join(root, 'scripts/release-scope.mjs'), 'workflow_run', c, '--gate-file', file], { cwd: r.dir, env, encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, '');
    assert.match(bad.stderr, /release scope failed/);
    rmSync(file);
  } finally { r.done(); }
});

const wf = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8');
const afterJobs = wf.slice(wf.indexOf('\njobs:'));

test('the release workflow runs the scope script before it builds, on the full history and tags', () => {
  const at = s => afterJobs.indexOf(s);
  assert.ok(at('scripts/release-scope.mjs') > 0, 'the scope script runs');
  for (const later of ['npm version', 'npm pack', 'outcome-factory/shipsheet@'])
    assert.ok(at('scripts/release-scope.mjs') < at(later), `the scope script runs before ${later}`);
  assert.match(wf, /fetch-depth: 0/);
  assert.match(wf, /fetch-tags: true/);
  assert.match(wf, /^\s+checks: read/m);
  assert.match(wf, /RELEASE_PATHS: '[^']*scripts\/release-scope\.mjs/);
  assert.doesNotMatch(wf, /git diff --quiet HEAD\^ HEAD/, 'the parent of one commit no longer decides');
});

test('the release job has no gate condition and keeps one release at a time', () => {
  const head = wf.slice(0, wf.indexOf('\njobs:'));
  assert.doesNotMatch(head, /^concurrency:/m);
  assert.doesNotMatch(head, /workflow_run/, 'no release waits for the gate run of main');
  const job = afterJobs.slice(afterJobs.indexOf('  release:'));
  assert.doesNotMatch(job, /^    if: /m);
  assert.match(job, /^    concurrency: \{ group: release, cancel-in-progress: false \}/m);
  assert.doesNotMatch(job, /continue-on-error/);
});

test('three merges in a row: each push is released as soon as it runs, and the newest holds the older ones', async () => {
  const { githubMerged } = await import('../scripts/release-scope.mjs');
  const r = repo();
  try {
    r.commit('src/a.mjs');
    r.git('tag', 'v0.1.0');
    const m1 = r.commit('src/one.mjs'), m2 = r.commit('src/two.mjs'), m3 = r.commit('src/three.mjs');
    const merged = { [m1]: 'success', [m2]: 'success', [m3]: 'success' }; // no gate run of main has ended
    assert.equal(r.run('push', m1, merged).sha, m1, 'the first merge is released at once');
    assert.equal(r.run('push', m3, merged).sha, m3, 'the newest holds the two before it');
    r.git('tag', 'v0.2.0', m3);
    assert.equal(r.run('push', m2, merged).sha, null, 'a replaced older run finds the newest release and stops');
    assert.equal(r.run('push', m3, {}).sha, null);
    assert.match(r.run('push', m3, {}).reason, /no merged pull request/);
  } finally { r.done(); }
  const calls = [];
  const read = githubMerged('o/r', (cmd, args) => { calls.push(args[1]); return args[1].includes('aaa') ? '1\n' : '0\n'; });
  assert.equal(read('aaa'), 'success');
  assert.equal(read('bbb'), null, 'a commit that no merged pull request holds is not released');
  assert.deepEqual(calls, ['repos/o/r/commits/aaa/pulls', 'repos/o/r/commits/bbb/pulls']);
});

test('a gate that passed with its tests skipped is not released; a tested one is', async () => {
  const { gateOf } = await import('../scripts/release-scope.mjs');
  const gate = { id: 9, name: 'gate', status: 'completed', conclusion: 'success' };
  const skipped = [gate, { id: 5, name: 'test', status: 'completed', conclusion: 'skipped' }];
  const ran = [gate, { id: 6, name: 'test (ubuntu-latest, 22, 1/5)', status: 'completed', conclusion: 'success' }];
  assert.equal(gateOf(skipped), 'skipped');
  assert.equal(gateOf(ran), 'success');
  const mac = conclusion => ({ id: 7, name: 'test-mac (macos-latest, 22, 1/1, 25)', status: 'completed', conclusion });
  assert.equal(gateOf([...ran, mac('success')]), 'success');
  assert.equal(gateOf([...ran, mac('cancelled')]), 'skipped', 'a macOS test that a newer commit replaced leaves the commit untested');
  assert.equal(gateOf([{ ...gate, conclusion: 'failure' }]), 'failure');
  assert.equal(gateOf([{ ...gate, status: 'in_progress', conclusion: null }]), null);
  assert.equal(gateOf([]), null);
  // A web repository's gate: legs named 'tests (N)', with its macOS leg skipped.
  const web = (c = 'success') => [gate, { id: 1, name: 'scope', status: 'completed', conclusion: 'success' }, ...[1, 2, 3, 4].map(n => ({ id: 10 + n, name: `tests (${n})`, status: 'completed', conclusion: n === 3 ? c : 'success' })), { id: 20, name: 'macos', status: 'completed', conclusion: 'skipped' }];
  assert.equal(gateOf(web()), 'success');
  assert.equal(gateOf(web('skipped')), 'skipped');
  assert.equal(gateOf(web('cancelled')), 'skipped');
  assert.equal(gateOf([gate, { id: 1, name: 'scope', status: 'completed', conclusion: 'success' }]), 'skipped');
  const r = scope({ event: 'workflow_run', sha: 'a'.repeat(40), paths: ['src'], git: () => '', gate: () => gateOf(skipped) });
  assert.equal(r.sha, null);
  assert.match(r.reason, /gate did not pass/);
});
