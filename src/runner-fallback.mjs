// A CI job that finds no Railway runner moves back to GitHub by itself. A job labelled `railway-ci` with no free runner waits and
// does not fail, so no check event comes and nothing wakes. This pass runs in the engine's GitHub poll (bin/of.mjs), on the engine's
// machine and never on Railway: for each repository of adapters.repos it reads the queued runs, and for a job that carries the label
// and has waited more than WAIT_MS it removes the repository's `CI_RUNNER` variable (the workflows fall back to GitHub's own
// runners without it), cancels the waiting run, starts it again and raises one alarm that names the repository and the reason.
// A repository with no waiting job costs one list read (a 304 answers while it is unchanged, with the poll's ETag).
export const LABEL = 'railway-ci', VARIABLE = 'CI_RUNNER', WAIT_MS = 3 * 60_000;

export function runnerFallback(db, { repos = () => ({}), fetch = globalThis.fetch, token = async () => '', api = 'https://api.github.com',
  now = () => Date.now(), log = () => {}, waitMs = WAIT_MS } = {}) {
  let auth = null;
  async function call(method, path, { quiet = false } = {}) {
    auth ??= await token();
    const res = await fetch(`${api}/${path}`, { method, signal: AbortSignal.timeout(20_000),
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${auth}`, 'user-agent': 'outcome-factory' } });
    if (res.status === 401) auth = null;
    if (!res.ok && !(quiet && res.status === 404)) throw new Error(`GitHub answered ${res.status} for ${method} ${path}`);
    return res;
  }
  const json = async path => (await call('GET', path)).json();

  // The jobs of one queued run that wait on the label past the limit.
  async function waiting(repo, run) {
    const { jobs = [] } = await json(`repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`);
    return jobs.filter(j => j.status === 'queued' && (j.labels ?? []).includes(LABEL) && now() - Date.parse(j.created_at) > waitMs);
  }

  async function repoPass(repo) {
    const { workflow_runs: runs = [] } = await json(`repos/${repo}/actions/runs?status=queued&per_page=50`);
    const stuck = [];
    for (const run of runs) if ((await waiting(repo, run)).length) stuck.push(run);
    if (!stuck.length) return 0;
    // The variable goes first: a rerun that still named the Railway runner would wait again.
    const had = (await call('DELETE', `repos/${repo}/actions/variables/${VARIABLE}`, { quiet: true })).ok;
    for (const run of stuck) {
      await call('POST', `repos/${repo}/actions/runs/${run.id}/cancel`);
      await settled(repo, run.id);
      await call('POST', `repos/${repo}/actions/runs/${run.id}/rerun`);
      log(`ci run ${run.id} of ${repo} moved to GitHub`);
    }
    db.alarm({ key: `ci-runner:${repo}`, text: `${repo}: no Railway runner took a CI job for ${Math.round(waitMs / 60_000)} minutes, so ${had ? `${VARIABLE} was removed and ` : ''}${stuck.length} run${stuck.length > 1 ? 's' : ''} (${stuck.map(r => r.html_url ?? r.id).join(', ')}) started again on GitHub` });
    return stuck.length;
  }
  // A cancelled run takes a moment to finish; a rerun of a run that has not finished is refused.
  async function settled(repo, id) {
    for (let i = 0; i < 10; i++) {
      if ((await json(`repos/${repo}/actions/runs/${id}`)).status === 'completed') return;
      await new Promise(r => setTimeout(r, i ? 2000 : 500));
    }
  }

  // One pass over every repository of the config; throws the first failure after the rest were read. Returns the runs moved.
  return {
    async pass() {
      let moved = 0, failed = null;
      for (const slug of new Set(Object.values(repos() ?? {}).filter(r => r?.github).map(r => r.github))) {
        try { moved += await repoPass(slug); } catch (e) { failed ??= e; }
      }
      if (failed) throw failed;
      return moved;
    },
  };
}
