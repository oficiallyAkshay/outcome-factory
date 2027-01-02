// The hourly step lists a repository that pins an older Spillproof release and opens its pin pull request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { repin, pinOne, watchPins, pinAlarmKey, latestRelease, SPILLPROOF } from '../src/spillproof-pins.mjs';

const OLD = 'a'.repeat(40), NEW = 'b'.repeat(40), rel = { tag: 'v9.9.9', sha: NEW };
const wf = sha => `jobs:\n  gate:\n    steps:\n      - uses: ${SPILLPROOF}@${sha} # v9.9.8\n`;
const b64 = t => Buffer.from(t).toString('base64');

test('repin moves an older pin, keeps a current one, and ignores a file with no step', () => {
  assert.equal(repin(wf(OLD), rel), wf(NEW).replace('# v9.9.8', '# v9.9.9'));
  assert.equal(repin(wf(NEW), rel), null);
  assert.equal(repin('jobs: {}\n', rel), null);
});

// A fake of the gh commands of one repository: files maps a workflow name to its text.
function fake(files, { prs = [] } = {}) {
  const calls = [];
  const gh = async args => {
    calls.push(args);
    const p = args[args[1] === '-X' ? 3 : 1];
    if (p === 'repos/o/R') return JSON.stringify({ default_branch: 'main' });
    if (p.startsWith('repos/o/R/contents/.github/workflows?')) return JSON.stringify(Object.keys(files).map(name => ({ name, path: `.github/workflows/${name}` })));
    if (p.startsWith('repos/o/R/contents/.github/workflows/')) return JSON.stringify({ content: b64(files[p.split('/').pop().split('?')[0]]), sha: 'blob1' });
    if (p.startsWith('repos/o/R/pulls?')) return JSON.stringify(prs);
    if (p.startsWith('repos/o/R/git/ref/heads/')) return JSON.stringify({ object: { sha: 'c'.repeat(40) } });
    if (p === 'repos/o/R/pulls') return JSON.stringify({ number: 7 });
    return '{}';
  };
  return { calls, kernel: { gh } };
}

test('a repository on an older pin gets one pin pull request', async () => {
  const f = fake({ 'ci.yml': wf(OLD) });
  assert.equal(await pinOne('o/R', rel, f.kernel), 'opened');
  const put = f.calls.find(a => a[1] === '-X');
  assert.ok(put.includes('branch=spillproof-v9.9.9'));
  const content = put.find(a => a.startsWith('content=')).slice(8);
  assert.match(Buffer.from(content, 'base64').toString(), new RegExp(`spillproof@${NEW} # v9.9.9`));
  assert.ok(f.calls.some(a => a[1] === 'repos/o/R/pulls' && a.includes('head=spillproof-v9.9.9')));
});

test('current, missing and already-open repositories open nothing', async () => {
  assert.equal(await pinOne('o/R', rel, fake({ 'ci.yml': wf(NEW) }).kernel), 'current');
  assert.equal(await pinOne('o/R', rel, fake({ 'ci.yml': 'jobs: {}\n' }).kernel), 'missing');
  const f = fake({ 'ci.yml': wf(OLD) }, { prs: [{ number: 1 }] });
  assert.equal(await pinOne('o/R', rel, f.kernel), 'open');
  assert.ok(!f.calls.some(a => a[1] === '-X'));
});

test('the hourly step lists the repository that pins an older release, then clears it once current', async () => {
  const db = open(':memory:');
  let state = 'opened';
  const kernel = {
    get: async () => ({ body: { login: 'o' } }),
    gh: async args => {
      const p = args[1];
      if (p === `repos/${SPILLPROOF}/releases/latest`) return JSON.stringify({ tag_name: 'v9.9.9' });
      if (p.includes('/git/ref/tags/')) return JSON.stringify({ object: { type: 'commit', sha: NEW } });
      return JSON.stringify([{ nameWithOwner: 'o/R' }, { nameWithOwner: 'o/Fresh' }]);
    },
  };
  const pin = async slug => (slug === 'o/R' ? state : 'current');
  assert.deepEqual(await watchPins(db, { kernel, pin }), { opened: ['o/R'], behind: ['o/R'], failed: [] });
  assert.equal(db.alarms().length, 0, 'a pin pull request just opened is no fault');
  state = 'pending';
  await watchPins(db, { kernel, pin });
  assert.equal(db.alarms().length, 0, 'a fresh open pin pull request raises nothing');
  state = 'open';
  await watchPins(db, { kernel, pin });
  assert.match(db.alarms().find(a => a.key === pinAlarmKey('o/R')).text, /behind v9.9.9/);
  state = 'current';
  await watchPins(db, { kernel, pin });
  assert.equal(db.alarms().length, 0);
});

test('latestRelease reads through an annotated tag', async () => {
  const kernel = { gh: async args => JSON.stringify(args[1].endsWith('/releases/latest') ? { tag_name: 'v1' } : args[1].includes('/git/ref/tags/') ? { object: { type: 'tag', sha: OLD } } : { object: { sha: NEW } }) };
  assert.deepEqual(await latestRelease(kernel), { tag: 'v1', sha: NEW });
});

test('a repository whose write fails gets an alarm with the reason, and the others are still moved', async () => {
  const db = open(':memory:');
  const kernel = {
    get: async () => ({ body: { login: 'o' } }),
    gh: async args => {
      const p = args[1];
      if (p === `repos/${SPILLPROOF}/releases/latest`) return JSON.stringify({ tag_name: 'v9.9.9' });
      if (p.includes('/git/ref/tags/')) return JSON.stringify({ object: { type: 'commit', sha: NEW } });
      return JSON.stringify([{ nameWithOwner: 'o/Bad' }, { nameWithOwner: 'o/Good' }]);
    },
  };
  let bad = true; const logs = [];
  const pin = async (slug, r, k, limiter) => {
    if (slug === 'o/Bad' && bad) throw new Error('GitHub write api.put did not take a turn\nmore');
    return 'opened';
  };
  const out = await watchPins(db, { kernel, pin, log: m => logs.push(m) });
  assert.deepEqual(out, { opened: ['o/Good'], behind: ['o/Good'], failed: ['o/Bad'] });
  assert.match(db.alarms().find(a => a.key === pinAlarmKey('o/Bad')).text, /could not be moved: GitHub write api.put did not take a turn$/);
  assert.ok(logs.some(m => /o\/Bad/.test(m)));
  // Once its pull request opens the alarm it has stays (no new one is raised) until the pin is current.
  bad = false; await watchPins(db, { kernel, pin, log() {} });
  assert.ok(db.alarms().some(a => a.key === pinAlarmKey('o/Bad')));
  assert.ok(!db.alarms().some(a => a.key === pinAlarmKey('o/Good')));
});

test('pinOne sends each write through the limiter turn', async () => {
  const f = fake({ 'ci.yml': wf(OLD) }); const kinds = [];
  const limiter = { hold: kind => { kinds.push(kind); return null; }, settle: () => null };
  assert.equal(await pinOne('o/R', rel, f.kernel, limiter), 'opened');
  assert.deepEqual(kinds, ['api.post', 'api.put', 'api.post', 'pr.merge']);
});

test('a pin pull request older than the grace is open, a fresh one is pending', async () => {
  const old = new Date(Date.now() - 3 * 3_600_000).toISOString(), fresh = new Date(Date.now() - 60_000).toISOString();
  assert.equal(await pinOne('o/R', rel, fake({ 'ci.yml': wf(OLD) }, { prs: [{ number: 1, created_at: old }] }).kernel), 'open');
  assert.equal(await pinOne('o/R', rel, fake({ 'ci.yml': wf(OLD) }, { prs: [{ number: 1, created_at: fresh }] }).kernel), 'pending');
});

test('a pin pull request is armed to merge itself, new or already open', async () => {
  const f = fake({ 'ci.yml': wf(OLD) });
  await pinOne('o/R', rel, f.kernel);
  assert.ok(f.calls.some(a => a[0] === 'pr' && a[1] === 'merge' && a[2] === '7' && a.includes('--auto') && a.includes('--rebase')));
  const g = fake({ 'ci.yml': wf(OLD) }, { prs: [{ number: 3, created_at: new Date(Date.now() - 9 * 3_600_000).toISOString() }] });
  assert.equal(await pinOne('o/R', rel, g.kernel), 'open');
  assert.ok(g.calls.some(a => a[0] === 'pr' && a[2] === '3' && a.includes('--auto')));
});

test('a repository that refuses auto-merge as clean has its pin pull request merged now', async () => {
  const f = fake({ 'ci.yml': wf(OLD) }); const inner = f.kernel.gh;
  f.kernel.gh = async args => { if (args[0] === 'pr' && args.includes('--auto')) throw new Error('Pull request is in clean status'); return inner(args); };
  await pinOne('o/R', rel, f.kernel);
  assert.ok(f.calls.some(a => a[0] === 'pr' && a[1] === 'merge' && !a.includes('--auto')));
});

test('a repository that does not allow auto-merge has its green pin pull request merged now', async () => {
  const f = fake({ 'ci.yml': wf(OLD) }); const inner = f.kernel.gh;
  f.kernel.gh = async args => {
    if (args[0] === 'pr' && args.includes('--auto')) throw new Error('Auto merge is not allowed for this repository (enablePullRequestAutoMerge)');
    if (args[0] === 'pr' && args[1] === 'view') { f.calls.push(args); return JSON.stringify({ mergeStateStatus: 'CLEAN' }); }
    return inner(args);
  };
  await pinOne('o/R', rel, f.kernel);
  assert.ok(f.calls.some(a => a[0] === 'pr' && a[1] === 'merge' && !a.includes('--auto')));
});

test('a repository that does not allow auto-merge keeps a pin pull request whose checks are not green', async () => {
  const f = fake({ 'ci.yml': wf(OLD) }); const inner = f.kernel.gh;
  f.kernel.gh = async args => {
    if (args[0] === 'pr' && args.includes('--auto')) throw new Error('Auto merge is not allowed for this repository (enablePullRequestAutoMerge)');
    if (args[0] === 'pr' && args[1] === 'view') { f.calls.push(args); return JSON.stringify({ mergeStateStatus: 'BLOCKED' }); }
    return inner(args);
  };
  await pinOne('o/R', rel, f.kernel);
  assert.ok(!f.calls.some(a => a[0] === 'pr' && a[1] === 'merge' && !a.includes('--auto')));
});

test('a fresh pin pull request that is not clean yet raises no failure; an old one does', async () => {
  const mk = created => {
    const f = fake({ 'ci.yml': wf(OLD) }, { prs: [{ number: 4, created_at: created }] }); const inner = f.kernel.gh;
    f.kernel.gh = async args => {
      if (args[0] === 'pr' && args.includes('--auto')) throw new Error('GraphQL: Auto merge is not allowed for this repository (enablePullRequestAutoMerge)');
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ mergeStateStatus: 'UNKNOWN' });
      return inner(args);
    };
    return f;
  };
  const seen = [];
  await pinOne('o/R', rel, mk(new Date().toISOString()).kernel, undefined, r => seen.push(r));
  assert.deepEqual(seen, []);
  await pinOne('o/R', rel, mk(new Date(Date.now() - 9 * 3_600_000).toISOString()).kernel, undefined, r => seen.push(r));
  assert.equal(seen.length, 1);
});

test('a green pin pull request that will not merge puts the reason in the alarm', async () => {
  const db = open(':memory:');
  const seen = [];
  const kernel = {
    get: async () => ({ body: { login: 'o' } }),
    gh: async args => {
      const p = args[1];
      if (args[0] === 'pr' && args.includes('--auto')) throw new Error('Auto merge is not allowed for this repository');
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ mergeStateStatus: 'CLEAN' });
      if (args[0] === 'pr' && args[1] === 'merge') throw new Error('Resource not accessible by personal access token\nmore');
      if (p === `repos/${SPILLPROOF}/releases/latest`) return JSON.stringify({ tag_name: 'v9.9.9' });
      if (p.includes('/git/ref/tags/')) return JSON.stringify({ object: { type: 'commit', sha: NEW } });
      if (p === 'repos/o/R') return JSON.stringify({ default_branch: 'main' });
      if (p.startsWith('repos/o/R/contents/.github/workflows?')) return JSON.stringify([{ name: 'ci.yml', path: '.github/workflows/ci.yml' }]);
      if (p.startsWith('repos/o/R/contents/.github/workflows/')) return JSON.stringify({ content: b64(wf(OLD)), sha: 'blob1' });
      if (p.startsWith('repos/o/R/pulls?')) return JSON.stringify([{ number: 5, created_at: new Date(Date.now() - 3 * 3_600_000).toISOString() }]);
      seen.push(args);
      return JSON.stringify([{ nameWithOwner: 'o/R' }]);
    },
  };
  await watchPins(db, { kernel, log() {} });
  assert.match(db.alarms().find(a => a.key === pinAlarmKey('o/R')).text, /behind v9\.9\.9 \(its pin pull request did not merge: Resource not accessible by personal access token\)/);
});

test('a repository that refuses rebase merges has its pin pull request squashed', async () => {
  const f = fake({ 'ci.yml': wf(OLD) }); const inner = f.kernel.gh;
  f.kernel.gh = async args => (args[1] === 'repos/o/R' ? JSON.stringify({ default_branch: 'main', allow_rebase_merge: false, allow_squash_merge: true }) : inner(args));
  await pinOne('o/R', rel, f.kernel);
  const m = f.calls.filter(a => a[0] === 'pr' && a[1] === 'merge');
  assert.ok(m.length && m.every(a => a.includes('--squash') && !a.includes('--rebase')));
});

test('a repository whose settings hide the merge methods still merges its pin pull request by the method it allows', async () => {
  const f = fake({ 'ci.yml': wf(OLD) }); const inner = f.kernel.gh; const tried = [];
  f.kernel.gh = async (args, o) => {
    if (args[0] === 'pr' && args[1] === 'merge') {
      tried.push(args.filter(a => /^--(rebase|squash|merge|auto)$/.test(a)).join(' '));
      if (args.includes('--auto')) throw new Error('GraphQL: Pull request is in clean status (enablePullRequestAutoMerge)');
      if (args.includes('--rebase')) throw new Error('gh exited 1: GraphQL: Rebase merges are not allowed on this repository. (mergePullRequest)');
    }
    return inner(args, o);
  };
  const seen = []; await pinOne('o/R', rel, f.kernel, undefined, r => seen.push(r));
  assert.deepEqual(seen, []);
  assert.ok(tried.includes('--squash'), tried.join(' | '));
});

test('a refusal worded "rebase merging is not allowed" on the auto-merge call still falls back to the next method', async () => {
  const f = fake({ 'ci.yml': wf(OLD) }); const inner = f.kernel.gh; const tried = [];
  f.kernel.gh = async (args, o) => {
    if (args[0] === 'pr' && args[1] === 'merge') {
      tried.push(args.filter(a => /^--(rebase|squash|merge|auto)$/.test(a)).join(' '));
      if (args.includes('--rebase')) throw new Error('gh exited 1: GraphQL: Merge method rebase merging is not allowed on this repository (enablePullRequestAutoMerge)');
    }
    return inner(args, o);
  };
  const seen = []; await pinOne('o/R', rel, f.kernel, undefined, r => seen.push(r));
  assert.deepEqual(seen, []);
  assert.ok(tried.some(t => t.includes('--squash')), tried.join(' | '));
});

test('an old armed pin pull request is read: behind is updated, in conflict is closed, other states are named', async () => {
  const run = async st => {
    const f = fake({ 'ci.yml': wf(OLD) }, { prs: [{ number: 6, created_at: new Date(Date.now() - 3 * 3_600_000).toISOString() }] }); const inner = f.kernel.gh;
    f.kernel.gh = async args => { if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ mergeStateStatus: st }); return inner(args); };
    const seen = []; const state = await pinOne('o/R', rel, f.kernel, undefined, r => seen.push(r));
    return { f, seen, state };
  };
  let r = await run('BEHIND');
  assert.ok(r.f.calls.some(a => a[1] === 'update-branch')); assert.equal(r.seen.length, 0); assert.equal(r.state, 'pending');
  r = await run('DIRTY');
  assert.ok(r.f.calls.some(a => a[1] === 'close' && a.includes('--delete-branch'))); assert.match(r.seen[0], /conflict/);
  r = await run('BLOCKED');
  assert.match(r.seen[0], /BLOCKED/); assert.equal(r.state, 'open');
  r = await run('CLEAN');
  assert.ok(r.f.calls.some(a => a[1] === 'merge' && !a.includes('--auto'))); assert.equal(r.seen.length, 0); assert.equal(r.state, 'pending');
});

test('an old blocked pin pull request whose check died on first attempt has that run run again once', async () => {
  const run = async attempt => {
    const f = fake({ 'ci.yml': wf(OLD) }, { prs: [{ number: 6, created_at: new Date(Date.now() - 3 * 3_600_000).toISOString() }] }); const inner = f.kernel.gh;
    f.kernel.gh = async args => {
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ mergeStateStatus: 'BLOCKED' });
      // The real `gh run list` refuses --json attempt; the run attempt comes from the Actions API.
      if (args[0] === 'run' && args[1] === 'list') throw new Error('Unknown JSON field: "attempt"');
      if (args[0] === 'api' && /\/actions\/runs\?branch=/.test(args[1])) { f.calls.push(args); return JSON.stringify({ workflow_runs: [{ id: 55, conclusion: 'failure', run_attempt: attempt }, { id: 56, conclusion: 'success', run_attempt: 1 }] }); }
      return inner(args);
    };
    const seen = []; const state = await pinOne('o/R', rel, f.kernel, undefined, r => seen.push(r));
    return { f, seen, state };
  };
  let r = await run(1);
  assert.ok(r.f.calls.some(a => a[0] === 'run' && a[1] === 'rerun' && a[2] === '55' && a.includes('--failed')));
  assert.ok(!r.f.calls.some(a => a[1] === 'rerun' && a[2] === '56')); assert.equal(r.seen.length, 0); assert.equal(r.state, 'pending');
  r = await run(2);
  assert.ok(r.f.calls.some(a => a[1] === 'rerun' && a[2] === '55')); assert.equal(r.seen.length, 0);
  r = await run(3);
  assert.ok(!r.f.calls.some(a => a[1] === 'rerun')); assert.match(r.seen[0], /BLOCKED/);
});

test('a pin pull request blocked by a check that keeps failing in a step names that check after the last attempt', async () => {
  const f = fake({ 'ci.yml': wf(OLD) }, { prs: [{ number: 6, created_at: new Date(Date.now() - 3 * 3_600_000).toISOString() }] }); const inner = f.kernel.gh;
  f.kernel.gh = async args => {
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ mergeStateStatus: 'BLOCKED' });
    if (args[0] === 'api' && /\/actions\/runs\?branch=/.test(args[1])) return JSON.stringify({ workflow_runs: [{ id: 55, conclusion: 'failure', run_attempt: 3 }] });
    if (args[0] === 'api' && /\/actions\/runs\/55\/jobs/.test(args[1])) return JSON.stringify({ jobs: [{ name: 'mac', conclusion: 'failure', steps: [{ name: 'Run cargo test', conclusion: 'failure' }] }, { name: 'ci', conclusion: 'failure', steps: [{ name: 'Gate', conclusion: 'failure' }] }] });
    return inner(args);
  };
  const seen = []; await pinOne('o/R', rel, f.kernel, undefined, r => seen.push(r));
  assert.match(seen[0], /its check mac \(step Run cargo test\) failed after 3 attempts/); assert.doesNotMatch(seen[0], /ci \(/);
});

test('an old blocked pin pull request whose rerun died before any step ran is closed so a fresh one opens', async () => {
  const run = async stepName => {
    const f = fake({ 'ci.yml': wf(OLD) }, { prs: [{ number: 6, created_at: new Date(Date.now() - 3 * 3_600_000).toISOString() }] }); const inner = f.kernel.gh;
    f.kernel.gh = async args => {
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ mergeStateStatus: 'BLOCKED' });
      if (args[0] === 'api' && /\/actions\/runs\?branch=/.test(args[1])) return JSON.stringify({ workflow_runs: [{ id: 55, conclusion: 'failure', run_attempt: 2 }] });
      if (args[0] === 'api' && /\/actions\/runs\/55\/jobs/.test(args[1])) return JSON.stringify({ jobs: [{ conclusion: 'failure', steps: [{ name: stepName, conclusion: 'failure' }] }] });
      return inner(args);
    };
    const seen = []; await pinOne('o/R', rel, f.kernel, undefined, r => seen.push(r));
    return { f, seen };
  };
  let r = await run('Set up job');
  assert.ok(r.f.calls.some(a => a[1] === 'close' && a.includes('--delete-branch'))); assert.match(r.seen[0], /died before any step/);
  r = await run('Run tests');
  assert.ok(!r.f.calls.some(a => a[1] === 'close')); assert.ok(r.f.calls.some(a => a[1] === 'rerun')); assert.equal(r.seen.length, 0);
});

test('an old blocked pin pull request on which no check ever ran is closed so a fresh one opens', async () => {
  const run = async runs => {
    const f = fake({ 'ci.yml': wf(OLD) }, { prs: [{ number: 6, created_at: new Date(Date.now() - 3 * 3_600_000).toISOString() }] }); const inner = f.kernel.gh;
    f.kernel.gh = async args => {
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ mergeStateStatus: 'BLOCKED' });
      if (args[0] === 'api' && /\/actions\/runs\?branch=/.test(args[1])) return JSON.stringify({ workflow_runs: runs });
      return inner(args);
    };
    const seen = []; await pinOne('o/R', rel, f.kernel, undefined, r => seen.push(r));
    return { f, seen };
  };
  let r = await run([]);
  assert.ok(r.f.calls.some(a => a[1] === 'close' && a.includes('--delete-branch'))); assert.match(r.seen[0], /no check ever ran/);
  r = await run([{ id: 56, conclusion: 'success', run_attempt: 1 }]);
  assert.ok(r.f.calls.some(a => a[1] === 'close' && a.includes('--delete-branch'))); assert.match(r.seen[0], /never reported/);
  r = await run([{ id: 57, conclusion: 'cancelled', run_attempt: 1 }]);
  assert.ok(r.f.calls.some(a => a[1] === 'rerun' && a[2] === '57')); assert.equal(r.seen.length, 0);
  r = await run([{ id: 58, conclusion: null, status: 'in_progress', run_attempt: 1 }]);
  assert.ok(!r.f.calls.some(a => a[1] === 'close')); assert.match(r.seen[0], /BLOCKED/);
});

test('an old blocked pin pull request whose run stayed queued past the grace is closed so a fresh one opens', async () => {
  const f = fake({ 'ci.yml': wf(OLD) }, { prs: [{ number: 6, created_at: new Date(Date.now() - 5 * 3_600_000).toISOString() }] }); const inner = f.kernel.gh;
  f.kernel.gh = async args => {
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ mergeStateStatus: 'BLOCKED' });
    if (args[0] === 'api' && /\/actions\/runs\?branch=/.test(args[1])) return JSON.stringify({ workflow_runs: [{ id: 59, conclusion: null, status: 'queued', run_attempt: 1, created_at: new Date(Date.now() - 4 * 3_600_000).toISOString() }] });
    return inner(args);
  };
  const seen = []; await pinOne('o/R', rel, f.kernel, undefined, r => seen.push(r));
  assert.ok(f.calls.some(a => a[1] === 'close' && a.includes('--delete-branch'))); assert.match(seen[0], /never reported/);
});

test('a pin pull request whose check was cancelled on every attempt is closed so a fresh one opens', async () => {
  const run = async job => {
    const f = fake({ 'ci.yml': wf(OLD) }, { prs: [{ number: 6, created_at: new Date(Date.now() - 3 * 3_600_000).toISOString() }] }); const inner = f.kernel.gh;
    f.kernel.gh = async args => {
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ mergeStateStatus: 'BLOCKED' });
      if (args[0] === 'api' && /\/actions\/runs\?branch=/.test(args[1])) return JSON.stringify({ workflow_runs: [{ id: 55, conclusion: 'failure', run_attempt: 3 }] });
      if (args[0] === 'api' && /\/actions\/runs\/55\/jobs/.test(args[1])) return JSON.stringify({ jobs: [job, { name: 'ci', conclusion: 'failure', steps: [{ name: 'Gate', conclusion: 'failure' }] }] });
      return inner(args);
    };
    const seen = []; await pinOne('o/R', rel, f.kernel, undefined, r => seen.push(r));
    return { f, seen };
  };
  let r = await run({ name: 'mac', conclusion: 'cancelled', steps: [{ name: 'Run cargo test', conclusion: 'cancelled' }] });
  assert.ok(r.f.calls.some(a => a[1] === 'close' && a.includes('--delete-branch'))); assert.match(r.seen[0], /mac was cancelled on every attempt/);
  r = await run({ name: 'mac', conclusion: 'failure', steps: [{ name: 'Run cargo test', conclusion: 'failure' }] });
  assert.ok(!r.f.calls.some(a => a[1] === 'close')); assert.match(r.seen[0], /its check mac \(step Run cargo test\) failed/);
});

test('a spent GitHub limit raises no pin alarm and ends the pass', async () => {
  const db = { list: [], alarms() { return this.list; }, alarm(a) { this.list.push(a); }, clearAlarm() {} };
  const kernel = { get: async () => ({ body: { login: 'o' } }), gh: async args => {
    const p = args[1];
    if (p === `repos/${SPILLPROOF}/releases/latest`) return JSON.stringify({ tag_name: 'v9.9.9' });
    if (p.includes('/git/ref/tags/')) return JSON.stringify({ object: { type: 'commit', sha: NEW } });
    return JSON.stringify([{ nameWithOwner: 'o/A' }, { nameWithOwner: 'o/B' }]);
  } };
  const asked = [];
  const pin = async slug => { asked.push(slug); throw Object.assign(new Error('GitHub API rate limit low; retry after 5:29 AM'), { rateLimited: true }); };
  await watchPins(db, { kernel, pin, log: () => {} });
  assert.equal(db.alarms().length, 0);
  assert.deepEqual(asked, ['o/A']);
});

test('a pass clears a pin alarm that only names a spent GitHub limit', async () => {
  const cleared = [];
  const db = { list: [{ key: 'spillproof-pin:o/a', text: 'o/A: its Spillproof step could not be moved: GitHub API rate limit low; retry after 5:29 AM' }, { key: 'spillproof-pin:o/b', text: 'o/B: its Spillproof step is behind v9.9.9' }], alarms() { return this.list; }, alarm() {}, clearAlarm(k) { cleared.push(k); } };
  const kernel = { get: async () => ({ body: { login: 'o' } }), gh: async args => {
    const p = args[1];
    if (p === `repos/${SPILLPROOF}/releases/latest`) return JSON.stringify({ tag_name: 'v9.9.9' });
    if (p.includes('/git/ref/tags/')) return JSON.stringify({ object: { type: 'commit', sha: NEW } });
    return JSON.stringify([{ nameWithOwner: 'o/A' }]);
  } };
  await watchPins(db, { kernel, pin: async () => { throw Object.assign(new Error('GitHub API rate limit low; retry after 5:29 AM'), { rateLimited: true }); }, log: () => {} });
  assert.deepEqual(cleared, ['spillproof-pin:o/a']);
});

test('a spent limit while reading the release still clears a pin alarm that only names the limit', async () => {
  const cleared = [];
  const db = { list: [{ key: 'spillproof-pin:o/a', text: 'o/A: its Spillproof step could not be moved: GitHub API rate limit low; retry after 5:29 AM' }], alarms() { return this.list; }, alarm() {}, clearAlarm(k) { cleared.push(k); } };
  const kernel = { get: async () => ({ body: { login: 'o' } }), gh: async () => { throw Object.assign(new Error('GitHub API rate limit low; retry after 5:29 AM'), { rateLimited: true }); } };
  await watchPins(db, { kernel, pin: async () => 'current', log: () => {} });
  assert.deepEqual(cleared, ['spillproof-pin:o/a']);
});

test('an old pin pull request whose check failed on a branch behind the default branch is updated, not run again', async () => {
  const run = async behind => {
    const f = fake({ 'ci.yml': wf(OLD) }, { prs: [{ number: 6, created_at: new Date(Date.now() - 3 * 3_600_000).toISOString() }] }); const inner = f.kernel.gh;
    f.kernel.gh = async args => {
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ mergeStateStatus: 'BLOCKED' });
      if (args[0] === 'api' && /\/compare\/main\.\.\.spillproof-v9\.9\.9/.test(args[1])) return JSON.stringify({ status: 'diverged', behind_by: behind });
      if (args[0] === 'api' && /\/actions\/runs\?branch=/.test(args[1])) return JSON.stringify({ workflow_runs: [{ id: 55, conclusion: 'failure', run_attempt: 1 }] });
      return inner(args);
    };
    const seen = []; const state = await pinOne('o/R', rel, f.kernel, undefined, r => seen.push(r));
    return { f, seen, state };
  };
  let r = await run(23);
  assert.ok(r.f.calls.some(a => a[0] === 'pr' && a[1] === 'update-branch' && a[2] === '6'));
  assert.ok(!r.f.calls.some(a => a[1] === 'rerun')); assert.equal(r.seen.length, 0); assert.equal(r.state, 'pending');
  r = await run(0);
  assert.ok(!r.f.calls.some(a => a[1] === 'update-branch')); assert.ok(r.f.calls.some(a => a[1] === 'rerun' && a[2] === '55'));
});

test('a write refused for a stale sha is sent again with the sha read fresh from the pin branch', async () => {
  const f = fake({ 'ci.yml': wf(OLD) });
  const inner = f.kernel.gh; let puts = 0;
  f.kernel.gh = async args => {
    if (args[1] === '-X') { f.calls.push(args); puts++; if (puts === 1) throw new Error('.github/workflows/ci.yml does not match blob1'); return '{}'; }
    if (args[1].includes('ci.yml?ref=spillproof-')) return JSON.stringify({ content: b64(wf(OLD)), sha: 'blob2' });
    return inner(args);
  };
  assert.equal(await pinOne('o/R', rel, f.kernel), 'opened');
  assert.equal(puts, 2);
  const retry = f.calls.filter(a => a[1] === '-X').pop();
  assert.ok(retry.includes('sha=blob2'));
});
