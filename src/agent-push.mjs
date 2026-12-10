// The pre-push hook of an agent run (adapters/agent/push-guard.mjs): git gives the remote on the command line and one line for each
// ref on stdin. Only the run's branches go to the run's remote, each read by the same outbound screen as the engine's own push
// (src/engine.mjs, screened). With no ticket to ask, a stop refuses the push and says why, so the agent can fix it.
import { readFileSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { screened } from './engine.mjs';
import { github } from '../adapters/github.mjs';
import { KEY_SHAPES } from './screen.mjs';

const [file, remote, url] = process.argv.slice(2);
const say = text => { process.stderr.write(`Outcome Factory refused the push: ${text}\n`); process.exit(1); };

try {
  const s = JSON.parse(readFileSync(file, 'utf8'));
  // The session's git may also work in other repositories (a test makes its own): only the run's repository is guarded.
  const here = realpathSync(execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim());
  if (here !== s.common && url !== s.url) process.exit(0);
  if (remote !== s.remote && url !== s.url) say(`a run pushes only to the remote ${s.remote}, not ${remote}`);
  const refs = readFileSync(0, 'utf8').split('\n').filter(Boolean).map(l => l.split(' '));
  const hub = github({ repo: s.repo, remote: s.remote, base: s.base });
  const others = (s.repos ?? []).filter(r => r !== s.repo).map(repo => github({ repo }));
  const { github: screen } = screened({
    github: { ...hub, tip: async a => a.sha, push: async () => {}, status: undefined },
    githubs: [hub, ...others],
  }, { screen: s.screen });
  for (const [, sha, ref] of refs) {
    const branch = ref.replace(/^refs\/heads\//, '');
    if (!ref.startsWith('refs/heads/') || !s.branches.includes(branch)) say(`a run pushes only ${s.branches.join(', ')}, not ${ref}. The default branch and merges are the engine's`);
    if (/^0+$/.test(sha)) say(`a run deletes no branch (${branch})`);
    await screen.push({ branch, sha });
  }
} catch (e) {
  const line = l => (KEY_SHAPES.some(p => p.test(l.text)) ? `${l.path}: a line that looks like a credential` : `${l.path} ${l.sign}${String(l.text).slice(0, 120)}`);
  say([e.message, ...(e.stops ?? []).flatMap(x => x.lines.slice(0, 10).map(l => `  ${x.rule}: ${line(l)}`))].join('\n'));
}
