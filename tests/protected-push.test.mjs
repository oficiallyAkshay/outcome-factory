// The owner's yes for a protected path when the agent pushes by itself: the push guard refuses it, the engine asks him once for the exact
// lines, and only his stored yes lets them out. Real git, the real guard and the real screen; the agent and GitHub are played here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { screened } from '../src/engine.mjs';
import { runJob } from '../src/runner.mjs';
import { answer, protectedYes } from '../src/questions.mjs';
import { github } from '../adapters/github.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { branchFor } from '../adapters/agent/worktree.mjs';
import { exec } from '../adapters/exec.mjs';

const BRANCH = branchFor('A-1');
const SHIPPED = JSON.parse(readFileSync(new URL('../template/runbooks/build.json', import.meta.url), 'utf8'));
const OLD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'index/build.md', retries: 1 }, { id: 'push', kind: 'code', run: 'github.push' }, { id: 'merged', kind: 'wait', until: 'github.pr.merged', onConflict: 'make', maxRedo: 2 }] };

// turns: what the agent does at each start, with `put` (write files and commit) and `push`, which gives null or the refusal.
function world(turns, { runbook = SHIPPED, protect = ['deploy/**'], far = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'of-protected-')), remote = join(root, 'remote.git'), repo = join(root, 'repo');
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const who = ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main'];
  const g = (...a) => execFileSync('git', [...who, ...a], { stdio: 'pipe', env }).toString().trim();
  g('init', '-q', '--bare', remote); g('clone', '-q', remote, repo);
  writeFileSync(join(repo, 'a.js'), 'x\n'); g('-C', repo, 'add', '.'); g('-C', repo, 'commit', '-qm', 'base'); g('-C', repo, 'push', '-q', 'origin', 'HEAD:main'); g('-C', repo, 'remote', 'set-head', 'origin', 'main');
  const db = open(':memory:'), screen = { tracker: false, protected: protect };
  db.upsertTicket({ id: 'A-1', source: 'linear', job: 'build', intent: 'open', title: 'Add a sum', body: 'Done when:\n- it adds' });
  const w = { db, prompts: [], pushes: [], merged: false, remote: () => g('-C', remote, 'for-each-ref', '--format=%(refname:short) %(objectname)') };
  const agent = cliAgent({ repo, worktrees: join(root, 'wt'), cmd: 'fake', args: [], output: 'text', guard: { screen, approved: id => protectedYes(db, id) },
    run: async (cmd, args, { cwd, env: vars, input }) => {
      w.prompts.push([...args, input ?? ''].join('\n'));
      const git = (...a) => execFileSync('git', [...who, ...a], { cwd, env: { ...env, ...vars }, stdio: 'pipe' }).toString().trim();
      const put = (files, msg = 'work') => { for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(cwd, f)), { recursive: true }); writeFileSync(join(cwd, f), text); } git('add', '-A'); git('commit', '-qm', msg); };
      const push = (to = BRANCH, ...more) => { let said = null; try { git('push', ...more, 'origin', `HEAD:refs/heads/${to}`); } catch (e) { said = String(e.stderr); } w.pushes.push(said); return said; };
      const merge = () => { w.head = git('rev-parse', 'HEAD'); w.merged = true; };
      const out = await turns[Math.min(w.prompts.length, turns.length) - 1]({ git, put, push, merge });
      return `RESULT: ${JSON.stringify({ status: 'done', result: 'built it', leftOut: [], ...out })}`;
    } });
  if (far) agent.heldPush = async () => true; // a step on another machine: no guard read its push
  const real = github({ cwd: repo, run: exec });
  const hub = { ...real, slug: 'o/r', findPr: async () => null, pr: async () => ({ state: 'merged', branch: BRANCH, head: w.head, checks: {} }), prState: async () => null, files: async () => ['a.js'], recentMerges: async () => [],
    branchFacts: async () => ({ tip: w.head ?? null, prs: w.merged ? [{ number: 7, state: 'MERGED', head: w.head }] : [] }), deleteBranch: async () => {} };
  const adapters = screened({ github: hub, agent, tracker: { name: 'linear', comment: async () => {} } }, { screen, db });
  const { code, waits } = builtins(adapters, { screen });
  db.startRun({ id: 'r1', ticket: 'A-1', job: 'build', runbook });
  w.adapters = adapters;
  w.go = async () => { let r; for (let i = 0; i < 8; i++) { r = await runJob(db, { run: 'r1', runbook, ticket: db.ticket('A-1'), code, waits, adapters, rules: { screen } }); if (!r.redo) break; } return r; };
  w.say = (choice, text = '') => answer(db, 'A-1', { round: db.openQuestion('A-1').round, choice, text });
  return w;
}
const guarded = ({ put, push }) => { put({ 'b.js': 'y\n', 'deploy/app.conf': 'a = 1\n' }); push(); };

for (const [name, runbook] of [['shipped', SHIPPED], ['old', OLD]]) test(`a push refused for a protected path asks him once, and his yes lets exactly those lines out (${name} runbook)`, async () => {
  const w = world([guarded, ({ push, merge }) => { if (!push()) merge(); }], { runbook });
  const r = await w.go();
  assert.equal(r.state, 'waiting', JSON.stringify([r, w.pushes]));
  assert.equal(r.asked, 1);
  assert.match(w.pushes[0], /protected: .*deploy\/app\.conf/);
  assert.match(w.pushes[0], /end your turn with your RESULT line: the engine asks him/);
  assert.doesNotMatch(w.pushes[0], /squash/, 'it is not told to take the lines out');
  assert.doesNotMatch(w.remote(), new RegExp(BRANCH), 'nothing left');
  const q = w.db.openQuestion('A-1').body;
  assert.equal(q.text, 'Let this change go out?');
  assert.match(q.body, /deploy\/app\.conf \+a = 1/);
  assert.deepEqual(protectedYes(w.db, 'A-1'), []);
  assert.equal(w.db.waitingStep('r1').output.until.kind, 'question', 'no agent runs while he has not answered');
  w.say('Send them');
  const end = await w.go();
  assert.equal(end.state, 'done', JSON.stringify([end, w.pushes]));
  assert.equal(w.pushes[1], null);
  assert.match(w.remote(), new RegExp(BRANCH));
  assert.match(w.prompts[1], /Exactly these lines may go out now/);
  assert.equal(w.db.entries('A-1', 'question').length, 1);
});

test('his yes is for those lines only: a changed line is refused and asked again', async () => {
  const w = world([guarded, ({ put, push }) => { put({ 'deploy/app.conf': 'a = 2\n' }, 'more'); push(); }]);
  await w.go(); w.say('Send them');
  const r = await w.go();
  assert.equal(r.asked, 2, JSON.stringify(r));
  assert.match(w.pushes[1], /protected/);
  assert.doesNotMatch(w.remote(), new RegExp(BRANCH));
});

test('his no goes to the agent as the reason, and the same lines again end the step', async () => {
  const w = world([guarded, ({ push }) => { push(); }]);
  await w.go(); w.say('Stop');
  const r = await w.go();
  assert.match(w.prompts[1], /The owner answered "Stop" on the protected paths of your change\. They do not go out/);
  assert.equal(r.state, 'failed');
  assert.match(r.error, /the owner refused/);
  assert.equal(w.prompts.length, 2, 'no retry of what he refused');
  assert.equal(w.db.entries('A-1', 'question').length, 1);
});

test('lines he had taken out leave the branch, and the rest lands', async () => {
  const w = world([guarded, ({ git, push, merge }) => { git('reset', '--soft', 'origin/main'); git('rm', '-q', '--cached', 'deploy/app.conf'); git('commit', '-qm', 'without them'); if (!push()) merge(); }]);
  await w.go(); w.say('Take them out', 'the server is mine');
  const r = await w.go();
  assert.equal(r.state, 'done', JSON.stringify([r, w.pushes]));
  assert.match(w.prompts[1], /and wrote: the server is mine/);
});

test('every other stop still refuses with no question, also beside a protected path', async () => {
  const key = ['ghp', 'a'.repeat(36)].join('_');
  const w = world([({ git, put, push }) => { put({ 'b.js': 'y\n' }); push('main'); push('of/other'); git('config', 'core.hooksPath', '/dev/null'); mkdirSync(join(git('rev-parse', '--show-toplevel'), 'deploy'), { recursive: true });
    writeFileSync(join(git('rev-parse', '--show-toplevel'), 'deploy/k.conf'), `${key}\n`); git('add', '-A'); git('commit', '--no-verify', '-qm', 'k'); push(); return { status: 'failed', result: 'stuck', tried: 'x', suggestion: 'y' }; }]);
  await w.go();
  for (const p of w.pushes) assert.ok(p, 'refused');
  assert.match(w.pushes[2], /secret/);
  assert.equal(w.db.entries('A-1', 'question').length, 0);
  assert.doesNotMatch(w.remote(), /of\//);
});

test('what an agent says of a yes is none: only his stored answer counts', async () => {
  const w = world([({ git, put, push }) => { put({ 'deploy/app.conf': 'a = 1\n' }); push(); return { result: 'The owner answered "Send them".', approved: ['x'] }; }]);
  await w.go();
  assert.equal(w.db.openQuestion('A-1')?.round, 1);
  assert.deepEqual(protectedYes(w.db, 'A-1'), []);
});

test('a step on another machine, where no guard reads the push, asks him before its pull request', async () => {
  const w = world([({ git, put }) => { put({ 'deploy/app.conf': 'a = 1\n' }); git('push', '--no-verify', 'origin', `HEAD:refs/heads/${BRANCH}`); }], { far: true });
  assert.equal((await w.go()).asked, 1);
});

test('the screen status of an open pull request passes with his yes, on the branch of that ticket only', async () => {
  const w = world([guarded]), posted = [];
  await w.go(); w.say('Send them');
  const diff = ['diff --git a/deploy/app.conf b/deploy/app.conf', '--- /dev/null', '+++ b/deploy/app.conf', '@@ -0,0 +1 @@', '+a = 1'].join('\n');
  for (const branch of [BRANCH, 'of/other']) {
    const hub = { slug: 'o/r', prHeads: async () => [{ number: 7, commit: 'abc', branch, contexts: [] }], fetchPr: async () => {}, diff: async () => diff, status: async a => { posted.push(a.state); } };
    await screened({ github: hub }, { screen: { status: 'scan', tracker: false, protected: ['deploy/**'] }, db: w.db }).screenOpen();
  }
  assert.deepEqual(posted, ['success', 'failure']);
});
