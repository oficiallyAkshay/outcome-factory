// What a checkout answers with no call (main clash, behind, files, compare) and the cheap look at waiting pull requests (prStates),
// on a real repository with a stand-in for GitHub's API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { github, useKernel } from '../adapters/github.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { exec } from '../adapters/exec.mjs';

useKernel(createKernel);

const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n');

// A remote at <dir>/o/r.git and a checkout of it. commit(files, subject) writes and commits; a null text removes the file.
function world(t) {
  const root = mkdtempSync(join(tmpdir(), 'of-local-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'o', 'r.git'), work = join(root, 'work');
  const git = (...a) => execFileSync('git', a, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['clone', '-q', remote, work], { stdio: 'ignore' });
  git('config', 'user.email', 'noreply@example.invalid'); git('config', 'user.name', 't');
  const commit = (files, subject = 'c') => {
    for (const [f, text] of Object.entries(files)) {
      if (text === null) git('rm', '-q', f);
      else { mkdirSync(dirname(join(work, f)), { recursive: true }); writeFileSync(join(work, f), text); git('add', f); }
    }
    git('commit', '-q', '-m', subject);
    return git('rev-parse', 'HEAD');
  };
  git('checkout', '-q', '-b', 'main');
  commit({ 'a.txt': lines, 'b.txt': 'b', 'docs/changes/one.md': 'one' }, 'start');
  git('push', '-q', 'origin', 'main');
  // A pull request: its head is pushed to refs/pull/<n>/head, as GitHub keeps it.
  const pull = (number, files) => {
    git('checkout', '-q', '-B', `of/${number}`, 'main');
    const sha = commit(files, `work ${number}`);
    git('push', '-q', '-f', 'origin', `HEAD:refs/pull/${number}/head`);
    git('checkout', '-q', 'main');
    return sha;
  };
  const onMain = (files, subject) => { const sha = commit(files, subject); git('push', '-q', 'origin', 'main'); return sha; };
  return { work, git, pull, onMain };
}
// api(path): the parsed answer of a REST read. Git runs for real; every gh path is kept.
function hub(work, api) {
  const asked = [];
  const run = async (cmd, args, opts) => {
    if (cmd === 'git') return exec(cmd, args, opts);
    const path = args.find(a => a.startsWith('repos/'));
    asked.push(path ?? args.join(' '));
    return JSON.stringify(api(path));
  };
  return { asked, g: github({ repo: 'o/r', run, cwd: work, base: 'main' }) };
}
const pr = (sha, more = {}) => ({ state: 'open', merged: false, head: { ref: 'of/x', sha, repo: { full_name: 'o/r' } }, base: { ref: 'main', repo: { full_name: 'o/r' } }, ...more });

test('one look reads a pull request once: its clash with main takes the head just read, and a write or a later look reads again', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const w = world(t);
  let head = w.pull(7, { 'a.txt': `${lines}\nmine` });
  const { g, asked } = hub(w.work, path => (/pulls\/7$/.test(path) ? pr(head) : {}));
  const reads = () => asked.filter(p => p === 'repos/o/r/pulls/7').length;
  assert.equal(await g.prState(7), 'open');
  assert.equal(await g.mainClash(7), null);
  assert.equal(reads(), 1, 'the second question of the look takes the first answer');
  assert.equal(await g.prState(7), 'open');
  assert.equal(reads(), 2, 'its state is always read');
  await g.closePr(7, 'done');
  await g.mainClash(7);
  assert.equal(reads(), 3, 'a write ends what was kept');
  t.mock.timers.tick(10_001);
  head = w.pull(7, { 'b.txt': 'mine' });
  w.onMain({ 'b.txt': 'theirs' }, 'Add b (#3)');
  assert.deepEqual(await g.mainClash(7), { file: 'b.txt', pr: 3 }, 'a later look sees the new head');
  assert.equal(reads(), 4);
});

test('main clash, behind and files are read from git: a shared file names the pull request that changed it, docs/changes never counts', async t => {
  const w = world(t);
  const head = w.pull(7, { 'a.txt': `${lines}\nmine`, 'docs/changes/one.md': 'mine', 'new name.txt': 'n' });
  const { g, asked } = hub(w.work, () => pr(head));
  assert.equal(await g.behindBase(7), false);
  assert.equal(await g.mainClash(7), null);
  assert.deepEqual(await g.files(7), ['a.txt', 'docs/changes/one.md', 'new name.txt']);
  w.onMain({ 'docs/changes/one.md': 'theirs', 'c.txt': 'c' }, 'Add c (#3)');
  assert.equal(await g.behindBase(7), true);
  assert.equal(await g.mainClash(7), null);
  w.onMain({ 'a.txt': null, 'moved.txt': lines }, 'Move a (#4)');
  w.onMain({ 'd.txt': 'd' }, 'Add d (#5)');
  assert.deepEqual(await g.mainClash(7), { file: 'moved.txt', pr: 4 }, 'a rename on main of a file of the pull request');
  assert.ok(asked.every(p => p === 'repos/o/r/pulls/7'), asked.join('\n'));
});

test('a checkout of another repository, and a merged pull request, are read from the host', async t => {
  const w = world(t);
  const head = w.pull(7, { 'b.txt': 'mine' });
  const api = path => (/files/.test(path) ? [{ filename: 'host.txt' }] : /compare/.test(path) ? { behind_by: 0 } : pr(head, { state: 'closed', merged: true }));
  assert.deepEqual(await hub(w.work, api).g.files(7), ['host.txt']);
  w.git('remote', 'set-url', 'origin', join(dirname(w.work), 'o', 'other.git'));
  assert.equal(await hub(w.work, path => (/compare/.test(path) ? { behind_by: 2 } : pr(head))).g.behindBase(7), true);
});

test('a direct push is found with git, with no compare asked of the host', async t => {
  const w = world(t);
  const from = w.git('rev-parse', 'HEAD');
  const to = w.onMain({ 'b.txt': 'direct' }, 'pushed by hand');
  const { g, asked } = hub(w.work, () => []);
  assert.deepEqual(await g.strayOnBase(from, to), [to]);
  assert.ok(!asked.some(p => p.includes('compare')), asked.join('\n'));
});

test('the look at waiting pull requests changes with a run, a head, an arm or a conflict, and not because main moved', async t => {
  const w = world(t);
  const head = w.pull(7, { 'a.txt': `mine\n${lines}` });
  const state = { open: [{ number: 7, ...pr(head), auto_merge: null }], runs: [{ id: 1, path: '.github/workflows/gate.yml', head_sha: head, status: 'in_progress', conclusion: null }], statuses: [{ context: 'screen', state: 'success' }] };
  const { g, asked } = hub(w.work, path => (/pulls\?state=open/.test(path) ? state.open : /actions\/runs/.test(path) ? { workflow_runs: state.runs }
    : /check-runs/.test(path) ? { check_runs: [{ name: 'gate', status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } }] } : /status/.test(path) ? { statuses: state.statuses } : {}));
  const look = async () => (await g.prStates([7, 9]));
  const [first, gone] = await look();
  assert.deepEqual([first.number, gone], [7, { number: 9, signature: 'closed', main: w.git('rev-parse', 'main'), closed: true, conflict: false, failed: false, clash: null }]);
  assert.deepEqual([first.closed, first.conflict, first.failed, first.clash], [false, false, false, null]);
  assert.deepEqual(JSON.parse(first.signature), ['open', head, false, [['.github/workflows/gate.yml', 1, 'open', null, 1]], false, ['["screen","success"]'], null]);
  state.runs = [{ ...state.runs[0], status: 'queued' }];
  assert.equal((await look())[0].signature, first.signature, 'a run that only waits for a machine, or starts, is no change');
  const tip = w.onMain({ 'b.txt': 'theirs' }, 'Change b (#3)');
  const [moved] = await look();
  assert.deepEqual([moved.signature, moved.main], [first.signature, tip]);
  assert.equal(asked.filter(p => /check-runs/.test(p)).length, 1, 'the other checks are not asked again at once');
  state.runs = [{ ...state.runs[0], status: 'completed', conclusion: 'success' }];
  const [ran] = await look();
  assert.notEqual(ran.signature, first.signature);
  w.onMain({ 'a.txt': `theirs\n${lines}` }, 'Change a (#4)');
  const [clash] = await look();
  assert.deepEqual([JSON.parse(clash.signature)[4], clash.conflict, clash.clash, JSON.parse(clash.signature)[6]], [true, true, 'a.txt', 'a.txt']);
  state.open[0].auto_merge = {};
  assert.equal(JSON.parse((await look())[0].signature)[2], true);
});

test('the look notices an older run of a workflow that was started again, and it decides', async t => {
  const w = world(t);
  const head = w.pull(7, { 'b.txt': 'mine' });
  const run = (id, status, conclusion, minute) => ({ id, path: '.github/workflows/gate.yml', head_sha: head, status, conclusion, run_started_at: `2026-01-01T00:0${minute}:00Z` });
  let runs = [run(101, 'completed', 'cancelled', 2), run(100, 'completed', 'success', 1)];
  const { g } = hub(w.work, path => (/pulls\?state=open/.test(path) ? [{ number: 7, ...pr(head) }] : /actions\/runs/.test(path) ? { workflow_runs: runs }
    : /check-runs/.test(path) ? { check_runs: [] } : /status/.test(path) ? { statuses: [] } : {}));
  const look = async () => (await g.prStates([7]))[0];
  const first = await look();
  runs = [runs[0], run(100, 'in_progress', null, 3)];
  const again = await look();
  assert.notEqual(again.signature, first.signature);
  runs = [runs[0], run(100, 'completed', 'failure', 3)];
  const red = await look();
  assert.notEqual(red.signature, again.signature);
  assert.equal(red.failed, true);
  // Run again, with the same end between two looks: the attempt tells it.
  runs = [runs[0], { ...runs[1], run_attempt: 2 }];
  assert.notEqual((await look()).signature, red.signature);
  // A run started later that passes speaks for the workflow: the older failure is no verdict.
  runs = [run(102, 'completed', 'success', 4), ...runs];
  assert.equal((await look()).failed, false);
});

test('with no usable checkout, an armed pull request changes once for each new tip of main, and an unarmed one does not', async t => {
  const w = world(t);
  const head = w.pull(7, { 'a.txt': 'mine' }), other = w.pull(8, { 'b.txt': 'mine' });
  let tip = w.git('rev-parse', 'main');
  w.git('remote', 'set-url', 'origin', join(dirname(w.work), 'o', 'other.git')); // the repository's old name
  const open = [{ number: 7, ...pr(head), auto_merge: {} }, { number: 8, ...pr(other), auto_merge: null }];
  const { g, asked } = hub(w.work, path => (/pulls\?state=open/.test(path) ? open : /commits\?sha=main/.test(path) ? [{ sha: tip }]
    : /pulls\/\d+$/.test(path) ? pr(head, { mergeable: true }) : /actions\/runs/.test(path) ? { workflow_runs: [] }
    : /check-runs/.test(path) ? { check_runs: [] } : /status/.test(path) ? { statuses: [] } : {}));
  const look = async () => (await g.prStates([7, 8])).map(p => p.signature);
  const first = await look();
  assert.deepEqual(await look(), first, 'nothing repeats while main stands');
  tip = 'd'.repeat(40);
  const before = asked.length;
  const moved = await look();
  assert.notEqual(moved[0], first[0]);
  assert.equal(moved[1], first[1]);
  assert.ok(!asked.slice(before).some(p => /compare|files/.test(p)), asked.slice(before).join('\n'));
  assert.deepEqual(await look(), moved);
});

test('a merge refused for checks that still run names the head it was refused for, so each head has its own deadlines', async t => {
  const w = world(t);
  for (const text of ['one', 'two']) {
    const head = w.pull(7, { 'b.txt': text });
    const { g } = hub(w.work, path => (/pulls\/7$/.test(path) ? { ...pr(head), head: { ref: 'of/7', sha: head, repo: { full_name: 'o/r' } }, changed_files: 1 }
      : /actions\/runs/.test(path) ? { workflow_runs: [] } : /check-runs/.test(path) ? { check_runs: [{ name: 'gate', status: 'in_progress', conclusion: null }] } : /status/.test(path) ? { statuses: [] } : []));
    await assert.rejects(g.merge(7, { method: 'squash' }), e => e.notGreen && /still run/.test(e.message) && e.head === head);
  }
});

test('a merge lists check runs past the first 100, so a red one is never missed', async () => {
  const many = Array.from({ length: 100 }, (_, i) => ({ name: `c${i}`, status: 'completed', conclusion: 'success' }));
  const run = async (cmd, args) => {
    const path = args.find(a => a.startsWith('repos/')) ?? '';
    return JSON.stringify(/pulls\/7$/.test(path) ? pr('abc') : /check-runs\?per_page=100&page=2/.test(path) ? { check_runs: [{ name: 'late', status: 'completed', conclusion: 'failure' }] }
      : /check-runs/.test(path) ? { check_runs: /commits\/abc/.test(path) ? many : [] } : /status/.test(path) ? { statuses: [] } : []);
  };
  assert.deepEqual((await github({ repo: 'o/r', run, requiredCheck: 'late' }).checks(7)).failing, ['late']);
});

test('a head that is not in the checkout is never read as a conflict: the host is asked', async t => {
  const w = world(t);
  w.pull(7, { 'b.txt': 'mine' });
  const gone = 'c'.repeat(40);
  const { g, asked } = hub(w.work, path => (/pulls\?state=open/.test(path) ? [{ number: 7, ...pr(gone) }] : /pulls\/7$/.test(path) ? pr(gone, { mergeable: true })
    : /actions\/runs/.test(path) ? { workflow_runs: [] } : /check-runs/.test(path) ? { check_runs: [] } : /status/.test(path) ? { statuses: [] } : {}));
  const [got] = await g.prStates([7]);
  assert.deepEqual([got.conflict, got.clash], [false, null]);
  assert.ok(asked.includes('repos/o/r/pulls/7'), asked.join('\n'));
});

test('a moved submodule that is set to be ignored is still a changed file, as GitHub lists it', async t => {
  const w = world(t);
  const link = (sha, files = {}) => {
    for (const [f, text] of Object.entries(files)) { writeFileSync(join(w.work, f), text); w.git('add', f); }
    w.git('update-index', '--add', '--cacheinfo', `160000,${sha},sub`);
    w.git('commit', '-q', '-m', 'sub');
    return w.git('rev-parse', 'HEAD');
  };
  link('1'.repeat(40), { '.gitmodules': '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = all\n' });
  w.git('push', '-q', 'origin', 'main');
  w.git('checkout', '-q', '-b', 'of/7');
  const head = link('2'.repeat(40));
  w.git('push', '-q', 'origin', 'HEAD:refs/pull/7/head');
  w.git('checkout', '-q', 'main');
  link('3'.repeat(40));
  w.git('push', '-q', 'origin', 'main');
  const { g } = hub(w.work, () => pr(head));
  assert.deepEqual(await g.files(7), ['sub']);
  assert.deepEqual((await g.mainClash(7))?.file, 'sub');
});

test('one look fetches every pull head in one git fetch and reads the other checks a few at a time, spread over the next looks', async t => {
  const w = world(t);
  const open = Array.from({ length: 20 }, (_, i) => ({ number: i + 1, ...pr(w.pull(i + 1, { [`f${i}.txt`]: 'x' })), auto_merge: null }));
  w.onMain({ 'b.txt': 'theirs' }, 'Change b');
  const fetches = [], asked = [];
  let going = 0, most = 0;
  const run = async (cmd, args, opts) => {
    if (cmd === 'git') { if (args[0] === 'fetch') fetches.push(args); return exec(cmd, args, opts); }
    const path = args.find(a => a.startsWith('repos/'));
    asked.push(path);
    most = Math.max(most, ++going);
    await new Promise(r => setTimeout(r, 2));
    going--;
    return JSON.stringify(/pulls\?state=open/.test(path) ? open : /actions\/runs/.test(path) ? { workflow_runs: [] } : /check-runs/.test(path) ? { check_runs: [] } : /status/.test(path) ? { statuses: [{ context: 's', state: 'failure' }] } : {});
  };
  let at = Date.parse('2026-01-01T00:00:00Z');
  t.mock.method(Date, 'now', () => at);
  const g = github({ repo: 'o/r', run, cwd: w.work, base: 'main' }), numbers = open.map(p => p.number);
  const first = await g.prStates(numbers);
  assert.deepEqual(first.map(p => p.number), numbers);
  assert.ok(first.every(p => p.failed && !p.conflict), 'a failed status is a failure');
  assert.equal(fetches.length, 1, JSON.stringify(fetches));
  assert.ok(most > 1 && most <= 5, `reads at once: ${most}`);
  const others = () => asked.filter(p => /check-runs/.test(p)).length;
  assert.equal(others(), 20);
  const rounds = [];
  for (let i = 0; i < 20; i++) { at += 30_000; const before = others(); await g.prStates(numbers); rounds.push(others() - before); }
  assert.ok(Math.max(...rounds) <= 3, `all fall due together: ${rounds}`);
  assert.ok(rounds.slice(0, 9).every(n => n === 0), `never sooner than 5 minutes: ${rounds}`);
  assert.equal(fetches.length, 1, 'nothing new to fetch');
});

test('a pull request whose runs all ended and left the newest list is asked again after 5 minutes or when a message names it', async t => {
  const w = world(t), head = w.pull(7, { 'b.txt': 'mine' });
  let at = Date.parse('2026-01-01T00:00:00Z'), run = { id: 1, path: 'gate.yml', head_sha: head, status: 'in_progress', conclusion: null };
  t.mock.method(Date, 'now', () => at);
  const { g, asked } = hub(w.work, path => (/pulls\?state=open/.test(path) ? [{ number: 7, ...pr(head) }] : /runs\?head_sha/.test(path) ? { workflow_runs: [run] }
    : /actions\/runs/.test(path) ? { workflow_runs: [] } : /check-runs/.test(path) ? { check_runs: [] } : /status/.test(path) ? { statuses: [] } : {}));
  const look = async more => { at += 30_000; const n = asked.length, [p] = await g.prStates([7], more); return [asked.slice(n).filter(p => /runs\?head_sha/.test(p)).length, p.signature]; };
  assert.equal((await look())[0], 1);
  assert.equal((await look())[0], 1, 'one that still runs is asked at each look');
  run = { ...run, status: 'completed', conclusion: 'failure' };
  const [n, red] = await look();
  assert.equal(n, 1);
  assert.deepEqual(await look(), [0, red]);
  run = { ...run, status: 'in_progress', conclusion: null, run_attempt: 2 }; // started again
  const [told, again] = await look({ runs: [7] });
  assert.equal(told, 1);
  assert.notEqual(again, red);
  run = { ...run, status: 'completed', conclusion: 'success' };
  assert.equal((await look())[0], 1);
  assert.equal((await look())[0], 0);
  at += 5 * 60_000;
  assert.equal((await look())[0], 1);
});

// Every read of one look at pull requests 7 and 8; more(path) answers first.
const lookApi = (open, more = () => undefined) => path => more(path) ?? (/pulls\?state=open/.test(path) ? open : /pulls\/\d+$/.test(path) ? { ...open[0], mergeable: true }
  : /actions\/runs/.test(path) ? { workflow_runs: [] } : /check-runs/.test(path) ? { check_runs: [] } : /status/.test(path) ? { statuses: [] } : {});

test('a fetch that fails leaves the shared file unknown: the last one stands, the signature stays, and the next look finds it', async t => {
  const w = world(t);
  const head = w.pull(7, { 'a.txt': `${lines}\nmine`, 'b.txt': 'mine' });
  let broken = false;
  const api = lookApi([{ number: 7, ...pr(head), auto_merge: {} }]), hosts = [];
  const run = async (cmd, args, opts) => {
    if (cmd === 'git') { if (broken && args[0] === 'fetch') throw new Error('git exited 128: could not read from remote'); return exec(cmd, args, opts); }
    const path = args.find(a => a.startsWith('repos/'));
    if (/pulls\/7$/.test(path)) hosts.push(path);
    return JSON.stringify(api(path));
  };
  const g = github({ repo: 'o/r', run, cwd: w.work, base: 'main' }), look = async () => (await g.prStates([7]))[0];
  // Main moves from another clone, so the new tip is here only after a fetch.
  const other = join(dirname(w.work), 'other');
  const elsewhere = (file, text) => {
    execFileSync('git', ['clone', '-q', join(dirname(w.work), 'o', 'r.git'), other], { stdio: 'ignore' });
    writeFileSync(join(other, file), text);
    execFileSync('git', ['add', '.'], { cwd: other });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'theirs'], { cwd: other });
    execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: other });
    rmSync(other, { recursive: true, force: true });
  };
  const first = await look();
  assert.equal(first.clash, null);
  elsewhere('a.txt', `theirs\n${lines}`);
  broken = true;
  assert.equal((await look()).signature, first.signature);
  broken = false;
  const found = await look();
  assert.equal(found.clash, 'a.txt');
  assert.notEqual(found.signature, first.signature);
  elsewhere('c.txt', 'c'.repeat(3));
  broken = true; hosts.length = 0;
  const later = [await look(), await look()];
  assert.deepEqual(later.map(p => [p.signature, p.clash]), [[found.signature, 'a.txt'], [found.signature, 'a.txt']], 'the file known before stands');
  assert.equal(hosts.length, 1, 'the host is asked once for a tip');
  // A checkout that stays broken wakes an armed one once for this tip, to ask about the shared file itself.
  const woken = await look();
  assert.notEqual(woken.signature, found.signature);
  assert.equal((await look()).signature, woken.signature);
  broken = false;
  assert.equal((await look()).signature, found.signature);
});

test('one pull request that cannot be read does not stop the look for the others; a spent limit, or a fault of every one, does', async t => {
  const w = world(t);
  const open = [7, 8].map(n => ({ number: n, ...pr(w.pull(n, { [`f${n}.txt`]: 'x' })), auto_merge: null }));
  let fail = null;
  const { g } = hub(w.work, lookApi(open, path => { if (/check-runs/.test(path) && fail) { const e = fail(path); if (e) throw e; } }));
  const bad = p => (p.includes(open[1].head.sha) ? new Error('gh exited 1: HTTP 502 Bad Gateway') : null);
  fail = bad;
  for (let i = 0; i < 2; i++) assert.deepEqual((await g.prStates([7, 8])).map(p => p.number), [7]);
  await assert.rejects(g.prStates([8]), /502/);
  fail = p => bad(p) && Object.assign(new Error('gh exited 1: API rate limit exceeded'), { rateLimited: true, retryAt: Date.now() + 60_000 });
  await assert.rejects(g.prStates([7, 8]), e => e.retryAt > Date.now());
});

test('a merge joins no read already in hand: a main that turned red meanwhile holds it', async t => {
  const w = world(t);
  const head = w.pull(7, { 'b.txt': 'mine' });
  const check = conclusion => ({ check_runs: [{ id: 1, name: 'gate', status: 'completed', conclusion }] });
  let slow = null, red = false;
  const run = async (cmd, args, opts) => {
    if (cmd === 'git') return exec(cmd, args, opts);
    const path = args.find(a => a.startsWith('repos/')) ?? args.join(' ');
    const body = JSON.stringify(/pulls\/7$/.test(path) ? { ...pr(head, { head: { ref: 'of/7', sha: head, repo: { full_name: 'o/r' } } }), title: 't', changed_files: 1 } : /commits\?sha=main/.test(path) ? [{ sha: 'm1' }]
      : /m1\/check-runs/.test(path) ? check(red ? 'failure' : 'success') : /check-runs/.test(path) ? check('success') : /status/.test(path) ? { statuses: [] } : /actions\/runs/.test(path) ? { workflow_runs: [] } : {});
    if (/m1\/check-runs/.test(path) && slow) { const wait = slow; slow = null; await wait; }
    return body;
  };
  const g = github({ repo: 'o/r', run, cwd: w.work, base: 'main', requiredCheck: 'gate' });
  let release;
  slow = new Promise(ok => { release = ok; });
  const old = g.mainRun(); // another caller's read, answered before main turned red and still on its way
  await new Promise(r => setTimeout(r, 50));
  red = true;
  setTimeout(release, 1500);
  await assert.rejects(g.merge(7, { method: 'squash' }), e => e.mainRed === true);
  assert.equal((await old).conclusion, 'success');
});

test('a group check is built on the newest main, names the heads it read, passes a kind check, and is out of date only when main changes its files', async t => {
  const w = world(t);
  const heads = { 7: w.pull(7, { 'a.txt': `${lines}\nseven` }), 8: w.pull(8, { 'eight.txt': '8' }), 9: w.pull(9, { 'b.txt': 'nine' }) };
  w.onMain({ 'a.txt': `first\n${lines}`, 'b.txt': 'main' }, 'main moved (#6)'); // 7 still merges, 9 conflicts
  const made = [];
  let group = null;
  const run = async (cmd, args, opts) => {
    if (cmd === 'git') return exec(cmd, args, opts);
    if (args[0] === 'pr' && args[1] === 'create') { made.push(args); return 'https://github.com/o/r/pull/900'; }
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ title: `Change ${args[2]}`, headRefName: `of/${args[2]}`, headRefOid: heads[args[2]], baseRefName: 'main', isCrossRepository: false, changedFiles: 1, files: [{ path: 'x' }] });
    const path = args.find(a => a.startsWith('repos/')) ?? '', n = Number(/pulls\/(\d+)/.exec(path)?.[1]);
    if (/\/files/.test(path)) return JSON.stringify([{ filename: 'x', status: 'modified' }]);
    if (n === 900) return JSON.stringify(pr(group.head, { number: 900, head: { ref: group.branch, sha: group.head, repo: { full_name: 'o/r' } } }));
    if (n) return JSON.stringify(pr(heads[n], { number: n, title: `Change ${n}`, changed_files: 1, head: { ref: `of/${n}`, sha: heads[n], repo: { full_name: 'o/r' } } }));
    return '{}';
  };
  const g = github({ repo: 'o/r', run, cwd: w.work, base: 'main' });
  group = await g.groupOpen([7, 8, 9]);
  assert.deepEqual([group.included, group.left, group.heads], [[7, 8], [9], { 7: heads[7], 8: heads[8] }]);
  assert.equal(w.git('rev-parse', `${group.head}~2`), w.git('rev-parse', 'origin/main'), 'on the newest main, one commit for each');
  assert.equal(w.git('show', `${group.head}:a.txt`), `first\n${lines}\nseven`);
  const body = made[0][made[0].indexOf('--body') + 1];
  assert.equal((await import('../scripts/pr-kind.mjs')).kindOf(body), 'fix');
  w.git('push', '-q', 'origin', `${group.head}:refs/pull/900/head`);
  assert.equal(await g.mainClash(900), null);
  w.onMain({ 'other.txt': 'o' }, 'elsewhere (#10)');
  assert.equal(await g.mainClash(900), null, 'main moved in another file');
  w.onMain({ 'eight.txt': 'main' }, 'the same file (#11)');
  assert.deepEqual(await g.mainClash(900), { file: 'eight.txt', pr: 11 });
  await assert.rejects(g.merge(7, { method: 'squash', at: heads[8] }), e => e.kind === 'refused' && e.faultCause === 'head-moved' && /group check read/.test(e.message));
});
