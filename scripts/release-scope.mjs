#!/usr/bin/env node
// Which commit the release workflow releases, if any. It reads the newest release tag, so a change that sat in a passed commit
// no later run released (the gate run of a newer push replaced it) goes out with the next passed commit, however small.
//   after a push to main: the pushed commit. The release does not wait for the gate run of main (about 27 minutes, and a newer merge
//     cancels the run that waits): a merge needs the pull request's required checks, so the commit counts as passed when a merged
//     pull request holds it. Several merges in a row give one release at the newest, which holds the older ones.
//   after a gate run: that run's head commit (an older start, kept for a hand use).
//   on a hand start:  the newest commit on the branch whose gate check passed (not the tip while the tip waits or is red).
// The commit is released only when all three hold: its gate check passed (after a push: a merged pull request holds it); it is a descendant of the commit of the newest
// release tag v<x.y.z> (not the same commit, not an older one); and a path of RELEASE_PATHS differs between the two.
// With no release tag yet, a passed commit is released. A gate result that cannot be read releases nothing and fails the run.
// Usage: node scripts/release-scope.mjs <workflow_run|workflow_dispatch> [<commit of the gate run>] [--branch origin/main] [--gate-file <json>]
//   RELEASE_PATHS (space separated, git pathspecs) and GITHUB_REPOSITORY come from the environment.
//   <event> push reads a merged pull request in place of the gate run.
//   --gate-file: a JSON object { "<commit>": "<conclusion>" } read in place of GitHub (tests).
// Prints the commit to release on standard output, or nothing; the reason goes to standard error.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { newestTag } from './release-tags.mjs';
import { gateOf } from '../src/gate-of.mjs'; // the engine's adapter reads it too, so it lives in a leaf the package ships

const WALK = 300; // with no release tag, how far back a hand start looks for a passed commit

export { gateOf };

export function githubGate(repo, run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 26 })) {
  return sha => gateOf(JSON.parse(run('gh', ['api', `repos/${repo}/commits/${sha}/check-runs?per_page=100`, '--jq', '[.check_runs[] | {id, name, status, conclusion}]']) || '[]'));
}

// The commit of a push to main counts as passed when a merged pull request holds it (its required checks passed before the merge).
export function githubMerged(repo, run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 26 })) {
  return sha => Number(run('gh', ['api', `repos/${repo}/commits/${sha}/pulls`, '--jq', '[.[] | select(.merged_at != null)] | length']).trim()) > 0 ? 'success' : null;
}

// git(args): the output of a git command, throwing when it fails. gate(sha): the conclusion above (may throw).
// Returns { sha: <commit to release> | null, reason }.
export function scope({ event, sha: runSha, paths, git, gate, branch = 'origin/main' }) {
  if (!['push', 'workflow_run', 'workflow_dispatch'].includes(event)) throw new Error(`release scope: unknown event ${event}`);
  const ok = args => { try { git(args); return true; } catch { return false; } };
  const tag = newestTag(git(['tag', '--list', 'v*']).split('\n'));
  const base = tag ? git(['rev-list', '-n', '1', `v${tag}`]).trim() : null;
  const passed = c => gate(c) === 'success';
  let sha = runSha;
  if (event === 'workflow_dispatch') {
    sha = null;
    const ahead = git(['rev-list', '--first-parent', ...(base ? [`${base}..${branch}`] : [`--max-count=${WALK}`, branch])]).split('\n').filter(Boolean);
    for (const c of ahead) if (passed(c)) { sha = c; break; }
    if (!sha) return { sha: null, reason: base ? `no commit after v${tag} has a passed gate: nothing to release` : 'no commit on main has a passed gate: nothing to release' };
  } else {
    if (!/^[0-9a-f]{40}$/.test(String(sha ?? ''))) throw new Error('release scope: a push or a gate run needs its head commit');
    if (!passed(sha)) return { sha: null, reason: event === 'push' ? `no merged pull request holds ${sha.slice(0, 7)}: nothing to release` : `the gate did not pass on ${sha.slice(0, 7)}: nothing to release` };
  }
  if (!base) return { sha, reason: `${sha.slice(0, 7)} passed the gate and no release tag exists yet: release it` };
  if (sha === base) return { sha: null, reason: `${sha.slice(0, 7)} is the commit of v${tag}: already released` };
  if (!ok(['merge-base', '--is-ancestor', base, sha])) return { sha: null, reason: `${sha.slice(0, 7)} is not ahead of v${tag} (${base.slice(0, 7)}): already held or older` };
  let same = false;
  try { git(['diff', '--quiet', base, sha, '--', ...paths]); same = true; } catch (e) { if (e?.status !== 1 && e?.status !== undefined) throw e; }
  if (same) return { sha: null, reason: `${sha.slice(0, 7)} changes nothing the release ships since v${tag}: nothing to release` };
  return { sha, reason: `${sha.slice(0, 7)} passed the gate and changes the engine since v${tag}: release it` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), opt = name => { const i = args.indexOf(name); return i < 0 ? null : args.splice(i, 2)[1]; };
  const gateFile = opt('--gate-file'), branch = opt('--branch') ?? 'origin/main';
  const [event, sha] = args;
  try {
    const paths = (process.env.RELEASE_PATHS ?? '').split(/\s+/).filter(Boolean);
    if (!paths.length) throw new Error('RELEASE_PATHS is empty');
    const git = a => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 1 << 26 });
    let gate;
    if (gateFile) { const known = JSON.parse(readFileSync(gateFile, 'utf8')); gate = c => known[c] ?? null; }
    else {
      if (!process.env.GITHUB_REPOSITORY) throw new Error('GITHUB_REPOSITORY is not set');
      const read = (event === 'push' ? githubMerged : githubGate)(process.env.GITHUB_REPOSITORY);
      gate = c => { try { return read(c); } catch (e) { throw new Error(`the gate result of ${c.slice(0, 7)} could not be read: ${String(e?.message ?? e).split('\n')[0]}`); } };
    }
    const r = scope({ event, sha, paths, git, gate, branch });
    console.error(r.reason);
    if (r.sha) console.log(r.sha);
  } catch (e) {
    console.error(`release scope failed: ${e?.message ?? e}`);
    process.exit(1);
  }
}
