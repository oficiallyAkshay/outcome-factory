// One ticket whose agent pushes by itself, for the tests of the push guard and of the owner's answer to a refused push. Real git, the
// real guard, the real screen and the real agent adapter; the agent's turns and GitHub are played here.
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { open } from '../../src/db.mjs';
import { builtins } from '../../src/steps.mjs';
import { screened } from '../../src/engine.mjs';
import { runJob } from '../../src/runner.mjs';
import { answer, protectedYes } from '../../src/questions.mjs';
import { github } from '../../adapters/github.mjs';
import { cliAgent } from '../../adapters/agent/cli.mjs';
import { branchFor } from '../../adapters/agent/worktree.mjs';
import { exec } from '../../adapters/exec.mjs';

import { startLimiter } from './limiter-stub.mjs';

// The engine's limiter, played by a process of its own, for every session these worlds start.
const limiter = await startLimiter();
process.on('exit', () => limiter.stop());

export const BRANCH = branchFor('A-1');
export const SHIPPED = JSON.parse(readFileSync(new URL('../../template/runbooks/build.json', import.meta.url), 'utf8'));
export const OLD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'index/build.md', retries: 1 }, { id: 'push', kind: 'code', run: 'github.push' }, { id: 'merged', kind: 'wait', until: 'github.pr.merged', onConflict: 'make', maxRedo: 2 }] };

// secrets: { items, reader } for the 1Password items of the agent's step. sh: git in the clone with no guard, as a person runs it.
// turns: what the agent does at each start, with `put` (write files and commit) and `push`, which gives null or the refusal.
export function world(turns, { runbook = SHIPPED, protect = ['deploy/**'], far = false, secrets = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'of-protected-')), remote = join(root, 'remote.git'), repo = join(root, 'repo');
  const env = { ...limiter.env, ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const who = ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main'];
  const g = (...a) => execFileSync('git', [...who, ...a], { stdio: 'pipe', env }).toString().trim();
  g('init', '-q', '--bare', remote); g('clone', '-q', remote, repo);
  writeFileSync(join(repo, 'a.js'), 'x\n'); g('-C', repo, 'add', '.'); g('-C', repo, 'commit', '-qm', 'base'); g('-C', repo, 'push', '-q', 'origin', 'HEAD:main'); g('-C', repo, 'remote', 'set-head', 'origin', 'main');
  if (secrets) runbook = { ...runbook, steps: runbook.steps.map(s => (s.id === 'make' ? { ...s, secrets: secrets.items } : s)) };
  const db = open(':memory:'), screen = { tracker: false, protected: protect };
  db.upsertTicket({ id: 'A-1', source: 'linear', job: 'build', intent: 'open', title: 'Add a sum', body: 'Done when:\n- it adds' });
  const w = { db, sh: (...a) => g('-C', repo, ...a), prompts: [], pushes: [], merged: false, remote: () => g('-C', remote, 'for-each-ref', '--format=%(refname:short) %(objectname)') };
  const agent = cliAgent({ repo, worktrees: join(root, 'wt'), cmd: 'fake', args: [], output: 'text', guard: { screen, approved: id => protectedYes(db, id) }, ...(secrets && { secretVaults: secrets.items.map(s => s.vault) }),
    run: async (cmd, args, { cwd, env: vars, input }) => {
      w.prompts.push([...args, input ?? ''].join('\n'));
      const git = (...a) => execFileSync('git', [...who, ...a], { cwd, env: { ...env, ...vars }, stdio: 'pipe' }).toString().trim();
      const put = (files, msg = 'work') => { for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(cwd, f)), { recursive: true }); writeFileSync(join(cwd, f), text); } git('add', '-A'); git('commit', '-qm', msg); };
      const push = (to = BRANCH, ...more) => { let said = null; try { git('push', ...more, 'origin', `HEAD:refs/heads/${to}`); } catch (e) { said = String(e.stderr); } w.pushes.push(said); return said; };
      const merge = () => { w.head = git('rev-parse', 'HEAD'); w.merged = true; };
      const out = await turns[Math.min(w.prompts.length, turns.length) - 1]({ git, put, push, merge });
      return `RESULT: ${JSON.stringify({ status: 'done', result: 'built it', met: [{ line: 1, evidence: 'read back' }], leftOut: [], ...out })}`;
    } }, secrets ? { secretReader: secrets.reader } : {});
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
export const guarded = ({ put, push }) => { put({ 'b.js': 'y\n', 'deploy/app.conf': 'a = 1\n' }); push(); };
