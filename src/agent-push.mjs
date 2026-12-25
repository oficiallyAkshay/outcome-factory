// The pre-push hook of an agent run (adapters/agent/push-guard.mjs): git gives the remote on the command line and one line for each
// ref on stdin. Only the run's branches go to the run's remote, each read by the same outbound screen as the engine's own push
// (src/engine.mjs, screened). With no ticket to ask, a stop refuses the push and says why, so the agent can fix it.
import { readFileSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { screened } from './engine.mjs';
import { github } from '../adapters/github.mjs';
import { refusalLines } from './screen.mjs';
import { checkRoots, ownRoot } from './roots.mjs';
import { isShortFault } from './error-kind.mjs';

const [file, remote, url] = process.argv.slice(2);
let tip = null, upstream = null;
const say = text => { process.stderr.write(`Outcome Factory refused the push: ${text}\n`); process.exit(1); };

try {
  const s = JSON.parse(readFileSync(file, 'utf8'));
  // The session's git may also work in other repositories (a test makes its own): only the run's repository is guarded.
  const here = realpathSync(execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim());
  if (here !== s.common && url !== s.url) process.exit(0);
  if (remote !== s.remote && url !== s.url) say(`a run pushes only to the remote ${s.remote}, not ${remote}`);
  const refs = readFileSync(0, 'utf8').split('\n').filter(Boolean).map(l => l.split(' '));
  // The base the branch starts from, by its name (origin/main), for the squash the refusal names.
  upstream = s.base ? `${s.remote}/${s.base}` : `${s.remote}/HEAD`;
  try { if (!s.base) upstream = execFileSync('git', ['symbolic-ref', '--short', `refs/remotes/${s.remote}/HEAD`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || upstream; } catch { /* no remote HEAD: origin/HEAD stands */ }
  const hub = github({ repo: s.repo, remote: s.remote, base: s.base });
  const others = (s.repos ?? []).filter(r => r !== s.repo).map(repo => github({ repo }));
  const { github: screen } = screened({
    github: { ...hub, tip: async a => a.sha, push: async () => {}, status: undefined },
    githubs: [hub, ...others],
  }, { screen: s.screen });
  for (const [, sha, ref] of refs) {
    tip = sha;
    const branch = ref.replace(/^refs\/heads\//, '');
    if (!ref.startsWith('refs/heads/') || !s.branches.includes(branch)) say(`a run pushes only ${s.branches.join(', ')}, not ${ref}. The default branch and merges are the engine's`);
    if (/^0+$/.test(sha)) say(`a run deletes no branch (${branch})`);
    // The roots of the branch against the remote main's, read fresh: a branch of old history is never pushed, and an unreadable main stops it.
    const at = (s.base ?? 'HEAD').replace(/^refs\/heads\//, '').replace(new RegExp(`^${s.remote}/`), '');
    const git = (...a) => Promise.resolve(execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
    try { await git('fetch', '--quiet', s.remote, `+${at === 'HEAD' ? 'HEAD' : `refs/heads/${at}`}:refs/remotes/${s.remote}/${at}`); }
    catch (e) { if (!ownRoot(branch, s.ownRootBranches)) say(`the remote main cannot be read (${String(e.stderr ?? e.message).trim().slice(0, 200)}), so nothing was pushed`); }
    await checkRoots(git, { branch, commit: sha, main: `refs/remotes/${s.remote}/${at}`, own: s.ownRootBranches, short: isShortFault });
    await screen.push({ branch, sha });
  }
} catch (e) {
  say([e.message, ...refusalLines(e.stops, { tip, upstream })].join('\n'));
}
