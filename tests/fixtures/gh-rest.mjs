// The adapter reads a pull request over REST. This lets a fake written in the words of `gh pr view --json` answer those reads: a REST
// read the fake does not answer by its path is built from its answer to `pr view <n>`. `-i` and If-None-Match, which the kernel
// adds, are taken off, so the fake sees the call as the adapter made it.
const FIELDS = 'title,state,mergeable,mergeStateStatus,statusCheckRollup,headRefName,headRefOid,baseRefName,autoMergeRequest,changedFiles,isCrossRepository,mergeCommit';
const low = x => (x == null ? x : String(x).toLowerCase());

export function viaPrView(run) {
  const heads = new Map(); // head -> the statusCheckRollup of the last pull request read at it
  return async (cmd, args, opts) => {
    if (cmd !== 'gh' || args[0] !== 'api') return run(cmd, args, opts);
    const plain = args.filter((a, i) => a !== '-i' && !/^If-None-Match:/.test(a) && !(a === '-H' && /^If-None-Match:/.test(args[i + 1])));
    const own = await run(cmd, plain, opts);
    const [path = '', query = ''] = String(plain[1]).split('?');
    // A fake that answers `api repos/o/r` also matches every path under it: the repository's settings are no answer for those.
    if ((own !== '' && own !== '[]' && !(path.split('/').length > 3 && own.includes('"allow_'))) || plain.length !== 2) return own;
    const view = async (n, fields) => JSON.parse((await run('gh', ['pr', 'view', n, '--json', fields, '--repo', path.split('/').slice(1, 3).join('/')], opts)) || 'null');
    let m;
    if ((m = /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/.exec(path))) {
      const v = await view(m[1], FIELDS);
      if (!v) return own;
      const sha = v.headRefOid ?? `head-of-${m[1]}`, repo = { full_name: path.split('/').slice(1, 3).join('/') };
      heads.set(sha, v.statusCheckRollup ?? []);
      return JSON.stringify({
        title: v.title, state: v.state === 'CLOSED' || v.state === 'MERGED' ? 'closed' : 'open', merged: v.state === 'MERGED' || !!v.mergeCommit,
        merge_commit_sha: v.mergeCommit?.oid, mergeable: v.mergeable === 'MERGEABLE' ? true : v.mergeable === 'CONFLICTING' ? false : null,
        mergeable_state: low(v.mergeStateStatus), changed_files: v.changedFiles, auto_merge: v.autoMergeRequest,
        head: { ref: v.headRefName, sha, repo: v.isCrossRepository ? { full_name: 'fork/r' } : repo }, base: { ref: v.baseRefName, repo },
      });
    }
    if ((m = /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/files$/.exec(path))) return JSON.stringify(((await view(m[1], 'files'))?.files ?? []).map(f => ({ filename: f.path })));
    if ((m = /\/commits\/([^/]+)\/check-runs$/.exec(path)) && heads.has(m[1]) && query === 'per_page=100')
      return JSON.stringify({ check_runs: heads.get(m[1]).filter(c => c.__typename !== 'StatusContext' && !c.context).map(c => ({ name: c.name, status: low(c.status), conclusion: low(c.conclusion), details_url: c.detailsUrl, started_at: c.startedAt, completed_at: c.completedAt })) });
    if ((m = /\/commits\/([^/]+)\/status$/.exec(path)) && heads.has(m[1]))
      return JSON.stringify({ statuses: heads.get(m[1]).filter(c => c.context).map(c => ({ context: c.context, state: low(c.state) })) });
    if (/\/actions\/runs$/.test(path) && query.startsWith('head_sha=')) {
      const runs = new Map();
      for (const c of heads.get(/head_sha=([^&]+)/.exec(query)[1]) ?? []) {
        const id = /\/runs\/(\d+)/.exec(c.detailsUrl ?? '')?.[1];
        if (id && c.workflowName) runs.set(Number(id), { id: Number(id), name: c.workflowName });
      }
      return runs.size ? JSON.stringify({ workflow_runs: [...runs.values()] }) : own;
    }
    return own;
  };
}
