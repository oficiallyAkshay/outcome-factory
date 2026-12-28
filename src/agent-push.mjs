// The pre-push hook of an agent run (adapters/agent/push-guard.mjs): git gives the remote on the command line and one line for each
// ref on stdin. Only the run's branches go to the run's remote, each read by the same outbound screen as the engine's own push
// (src/engine.mjs, screened). A stop refuses the push and says why, so the agent can fix it. A stop only for a protected path is the
// owner's to allow: the guard leaves a mark (heldFile), and the engine asks him once the agent ends. His stored yes comes with the
// settings (`approved`) as the hash of the exact lines, and lets out only those.
// A fourth word `merge`: adapters/agent/out-guard.mjs reads pushed commits before `gh pr merge` with it. The words and whether the
// repository is private then come from the settings, so it asks GitHub nothing.
import { readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { screened } from './engine.mjs';
import { github } from '../adapters/github.mjs';
import { refusalLines, protectedOnly } from './screen.mjs';
import { heldFile } from './landing-step.mjs';
import { checkRoots, ownRoot, repoSlug } from './roots.mjs';
import { remember } from './secrets.mjs';

const [file, remote, url, act = 'push'] = process.argv.slice(2);
let tip = null, upstream = null;
const say = text => { process.stderr.write(`Outcome Factory refused the ${act}: ${text}\n`); process.exit(1); };

try {
  const s = JSON.parse(readFileSync(file, 'utf8'));
  // The session's git may also work in other repositories (a test makes its own): only the run's repository is guarded.
  const here = realpathSync(execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim());
  const same = repoSlug(url) !== null && repoSlug(url) === s.slug;
  if (here !== s.common && !same) process.exit(0);
  if (remote !== s.remote && !same) say(`a run pushes only to the remote ${s.remote}, not ${remote}`);
  // The secret values the session was given are in its environment, which this hook shares: the screen stops a push that holds one.
  for (const name of s.secretEnv ?? []) remember(process.env[name]);
  const refs = readFileSync(0, 'utf8').split('\n').filter(Boolean).map(l => l.split(' '));
  // The base the branch starts from, by its name (origin/main), for the squash the refusal names.
  upstream = s.base ? `${s.remote}/${s.base}` : `${s.remote}/HEAD`;
  try { if (!s.base) upstream = execFileSync('git', ['symbolic-ref', '--short', `refs/remotes/${s.remote}/HEAD`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || upstream; } catch { /* no remote HEAD: origin/HEAD stands */ }
  const hub = github({ repo: s.repo, remote: s.remote, base: s.base });
  const known = act === 'merge' && s.words;
  if (known) hub.visibility = async () => (s.words.length ? 'public' : 'private');
  const others = (s.repos ?? []).filter(r => r !== s.repo).map(repo => github({ repo }));
  const { github: screen } = screened({
    github: { ...hub, tip: async a => a.sha, push: async () => {}, status: undefined },
    githubs: [hub, ...others],
  }, { screen: s.screen, approved: s.approved, ...(known && { words: s.words.map(w => new RegExp(w, 'i')) }) });
  for (const [, sha, ref] of refs) {
    tip = sha;
    const branch = ref.replace(/^refs\/heads\//, '');
    if (!ref.startsWith('refs/heads/') || !s.branches.includes(branch)) say(`a run pushes only ${s.branches.join(', ')}, not ${ref}. Work reaches the default branch only through a merged pull request`);
    if (/^0+$/.test(sha)) say(`a run deletes no branch (${branch})`);
    // The roots of the branch against the remote main's, read fresh: a branch of old history is never pushed, and an unreadable main stops it.
    const at = (s.base ?? 'HEAD').replace(/^refs\/heads\//, '').replace(new RegExp(`^${s.remote}/`), '');
    const git = (...a) => Promise.resolve(execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
    try { await git('fetch', '--quiet', s.remote, `+${at === 'HEAD' ? 'HEAD' : `refs/heads/${at}`}:refs/remotes/${s.remote}/${at}`); }
    catch (e) { if (!ownRoot(branch, s.ownRootBranches)) say(`the remote main cannot be read (${String(e.stderr ?? e.message).trim().slice(0, 200)}), so nothing was pushed`); }
    await checkRoots(git, { branch, commit: sha, main: `refs/remotes/${s.remote}/${at}`, own: s.ownRootBranches });
    await screen.push({ branch, sha });
  }
  rmSync(heldFile(file), { force: true });
} catch (e) {
  if (protectedOnly(e.stops)) {
    writeFileSync(heldFile(file), JSON.stringify({ tip }));
    say([e.message.replace(/; there is no ticket to ask$/, ''), ...refusalLines(e.stops, { tip }).filter(l => l.startsWith('  ')),
      'Only the owner can let a change to a protected path go out. Leave these commits as they are, change nothing else, and end your turn with your RESULT line: the engine asks him, and starts you again with his answer.'].join('\n'));
  }
  say([e.message, ...refusalLines(e.stops, { tip, upstream })].join('\n'));
}
