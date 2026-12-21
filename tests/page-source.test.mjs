import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { servedPage, pageLive, stampOf } from '../src/page-source.mjs';
import { builtins } from '../src/steps.mjs';
import { createApi } from '../src/api.mjs';
import { open } from '../src/db.mjs';

const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' }).trim();

// A page repository: web/ at commit `before` (the old look), then `after` (the merged change).
function pageRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'of-page-')), web = join(dir, 'web');
  mkdirSync(web);
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(web, 'index.html'), 'old look'); writeFileSync(join(web, 'page.json'), '{"minEngineApi":"0.2.0"}');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'old');
  const before = git(dir, 'rev-parse', 'HEAD');
  writeFileSync(join(web, 'index.html'), 'new look'); git(dir, 'commit', '-qam', 'new');
  return { dir, web, before, after: git(dir, 'rev-parse', 'HEAD') };
}
// The host's reads, done by git in the repository: ref holds sha when sha is its ancestor.
const hostOf = dir => ({
  holds: async (sha, ref) => { try { git(dir, 'merge-base', '--is-ancestor', sha, ref); return true; } catch { return false; } },
  commitTime: async sha => git(dir, 'show', '-s', '--format=%cI', sha),
});

test('a branch switch in a working checkout changes what it reports, and never a pinned copy', async () => {
  const r = pageRepo();
  const pinned = mkdtempSync(join(tmpdir(), 'of-pinned-'));
  cpSync(r.web, pinned, { recursive: true });
  writeFileSync(join(pinned, 'page.json'), JSON.stringify({ version: '20261221020000', commit: r.after, branch: 'main' }));
  assert.deepEqual(await servedPage(r.web), { source: 'checkout', commit: r.after, branch: 'main', stamp: null });
  git(r.dir, 'checkout', '-q', '-b', 'old', r.before);
  assert.deepEqual(await servedPage(r.web), { source: 'checkout', commit: r.before, branch: 'old', stamp: null });
  assert.deepEqual(await servedPage(pinned), { source: 'pinned', commit: r.after, branch: 'main', stamp: '20261221020000' });
  // The app's dev link names the checkout it copies: git reads that one.
  writeFileSync(join(pinned, 'page.json'), JSON.stringify({ version: '99999999999999', dev: r.web }));
  assert.deepEqual(await servedPage(pinned), { source: 'dev', commit: r.before, branch: 'old', stamp: '99999999999999' });
  assert.equal(await servedPage(null), null);
});

test('a page release with only its stamp is live once the stamp is not older than the merge', async () => {
  const r = pageRepo(), host = hostOf(r.dir), t = await host.commitTime(r.after);
  assert.equal((await pageLive({ source: 'pinned', commit: null, branch: null, stamp: stampOf(t) }, r.after, host)).live, true);
  const old = await pageLive({ source: 'pinned', commit: null, branch: null, stamp: '20200101000000' }, r.after, host);
  assert.deepEqual(old, { live: false, why: `The app serves page release 20200101000000, which does not hold merge commit ${r.after.slice(0, 12)}.` });
  assert.equal((await pageLive({ source: 'pinned', commit: null, branch: null, stamp: null }, r.after, host)).live, false);
  assert.equal((await pageLive(null, r.after, host)).live, false);
});

test('the version endpoint names the commit and branch of the page it serves', async () => {
  const r = pageRepo();
  const srv = createApi(open(), { web: r.web }).listen(0, '127.0.0.1');
  await new Promise(ok => srv.once('listening', ok));
  try {
    const v = await (await fetch(`http://127.0.0.1:${srv.address().port}/api/version`)).json();
    assert.deepEqual(v.page, { source: 'checkout', commit: r.after, branch: 'main', stamp: null });
  } finally { srv.close(); }
});

test('the close step of page work says "Not live" while the served page lacks the merge commit', async () => {
  const r = pageRepo();
  let posted;
  const host = { ...hostOf(r.dir), files: async () => ['web/index.html'], mergeCommit: async () => r.after };
  const { code } = builtins({ web: r.web, repoInfo: { app: { path: r.dir } }, github: host, tracker: { comment: async (_id, text) => { posted = text; } } });
  const ctx = { db: { pr: () => 7 }, run: 1, ticket: { id: 'T-1', repo: 'app' }, outputs: { make: { status: 'done', result: 'New look' }, pr: 'https://github.com/o/r/pull/7' } };
  await code['tracker.comment'](ctx);
  assert.equal(posted, `Done: New look\nPull request: https://github.com/o/r/pull/7\nLive: The app serves page commit ${r.after.slice(0, 12)} on branch main, which holds merge commit ${r.after.slice(0, 12)}.`);
  // Another session switches the served checkout to a commit without the change.
  git(r.dir, 'checkout', '-q', '-b', 'old', r.before);
  await code['tracker.comment'](ctx);
  assert.equal(posted, `Not live: New look\nPull request: https://github.com/o/r/pull/7\nThe app serves page commit ${r.before.slice(0, 12)} on branch old, which does not hold merge commit ${r.after.slice(0, 12)}.`);
  // A host read that fails never reads as live.
  host.files = async () => { throw new Error('HTTP 502'); };
  await code['tracker.comment'](ctx);
  assert.equal(posted, 'Not live: New look\nPull request: https://github.com/o/r/pull/7\nThe served page could not be checked: HTTP 502');
  // Work that changes no page file is reported as before.
  host.files = async () => ['mac/app.swift'];
  await code['tracker.comment'](ctx);
  assert.equal(posted, 'Done: New look\nPull request: https://github.com/o/r/pull/7');
});
