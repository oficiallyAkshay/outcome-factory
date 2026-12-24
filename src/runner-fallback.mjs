// A CI job that finds no Railway runner moves back to GitHub by itself. A job labelled `railway-ci` with no free runner waits and
// does not fail, so no check event comes and nothing wakes. This pass runs in the engine's GitHub poll (bin/of.mjs), on the engine's
// machine and never on Railway: for each repository of adapters.repos it reads the queued runs, and for a job that carries the label
// and has waited more than WAIT_MS it removes the repository's `CI_RUNNER` variable (the workflows fall back to GitHub's own
// runners without it), cancels the waiting run, starts it again and raises one alarm that names the repository and the reason.
// The reads (queued runs, their jobs, the eligibility) go with the pool's lent token while it lends one, and with the login's otherwise;
// the writes stay with the login. Each list read sends the ETag of its last answer: a 304 does not count against the hourly allowance,
// and the last body is judged again by its age, so the limit still works while the list is unchanged. Only a repository that can use a
// Railway runner (the variable, or a workflow with the label) is read at each pass; that set is read again once an hour. The pass stops
// while the token in hand has fewer than STOP_BELOW calls left, as the GitHub poll does.
import { guarded, pruneRefused, forget, SKIPPED } from './refused-call.mjs';
// What `outcome-factory alarms check runner` prints: the standing alarms of the runner watch (a failed pass, a job moved to GitHub's
// runners), plus 1 while a refused alarm of the watch stands (engine:refused:runner-watch:<repository>): a repository the guard
// skips is not read, whatever number of repositories it holds.
export function runnerAlarmCount(db) {
  const keys = db.alarms().map(a => a.key);
  return keys.filter(k => k === 'engine:ci-runner' || k.startsWith('ci-runner:')).length + (keys.some(k => k.startsWith('engine:refused:runner-watch:')) ? 1 : 0);
}
export const LABEL = 'railway-ci', VARIABLE = 'CI_RUNNER', WAIT_MS = 3 * 60_000, STOP_BELOW = 500, ELIGIBLE_MS = 60 * 60_000;

export function runnerFallback(db, { repos = () => ({}), fetch = globalThis.fetch, token = async () => '', api = 'https://api.github.com',
  now = () => Date.now(), log = () => {}, waitMs = WAIT_MS, lend } = {}) {
  let auth = null, until = 0, forceLogin = false; // forceLogin: the guard's second try of a refused read, with the login
  const seen = new Map(), eligible = new Map(); // path -> { etag, body }; repo -> { at, yes }
  async function call(method, path, { quiet = false, read = false, etag } = {}) {
    const lent = read && lend && !forceLogin ? (await lend().catch(() => null))?.token : null;
    if (!lent) auth ??= await token();
    const res = await fetch(`${api}/${path}`, { method, signal: AbortSignal.timeout(20_000),
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${lent ?? auth}`, 'user-agent': 'outcome-factory', ...(etag && { 'if-none-match': etag }) } });
    if (read) {
      const left = Number(res.headers.get('x-ratelimit-remaining') ?? Infinity), reset = Number(res.headers.get('x-ratelimit-reset') ?? 0) * 1000;
      if (left < STOP_BELOW) until = Math.max(reset, now() + 60_000);
    }
    if (res.status === 401 && !lent) auth = null;
    if (!res.ok && res.status !== 304 && !(quiet && res.status === 404)) throw Object.assign(new Error(`GitHub answered ${res.status} for ${method} ${path}`), { status: res.status, signIn: lent ? 'lent' : 'login' });
    return res;
  }
  // A list read: the last answer's ETag goes with it, and a 304 gives that answer again.
  async function json(path) {
    const kept = seen.get(path), res = await call('GET', path, { read: true, etag: kept?.etag });
    if (res.status === 304 && kept) return kept.body;
    const body = await res.json(), etag = res.headers.get('etag');
    if (seen.size > 2000) seen.clear();
    if (etag) seen.set(path, { etag, body }); else seen.delete(path);
    return body;
  }
  // Whether a repository can use a Railway runner: its variable is set, or a workflow names the label. Read once an hour.
  async function usesRunner(repo) {
    const kept = eligible.get(repo);
    if (kept && now() - kept.at < ELIGIBLE_MS) return kept.yes;
    let yes = (await call('GET', `repos/${repo}/actions/variables/${VARIABLE}`, { quiet: true, read: true })).ok;
    if (!yes) {
      const dir = await call('GET', `repos/${repo}/contents/.github/workflows`, { quiet: true, read: true });
      const files = dir.ok ? (await dir.json()).filter(f => /\.ya?ml$/.test(f.name)) : [];
      for (const f of files) {
        if (yes) break;
        const { content = '' } = await (await call('GET', `repos/${repo}/contents/${f.path}`, { read: true })).json();
        yes = Buffer.from(content, 'base64').toString().includes(LABEL);
      }
    }
    eligible.set(repo, { at: now(), yes: !!yes });
    return !!yes;
  }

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
    if (had) forget(db, 'runner-watch', repo); // the engine's own write changed the variable the reads depend on: the next pass reads once more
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
      const slugs = [...new Set(Object.values(repos() ?? {}).filter(r => r?.github).map(r => r.github))];
      pruneRefused(db, 'runner-watch', slugs);
      for (const slug of slugs) {
        if (now() < until) break;
        // A repository whose read is refused is read once, then skipped while the settings, the engine start and the sign-in stay the same.
        try {
          const n = await guarded(db, { name: 'runner-watch', target: slug, settings: repos(), lender: !!lend, named: true }, async o => {
            forceLogin = o.login;
            try { return (await usesRunner(slug)) ? await repoPass(slug) : 0; } finally { forceLogin = false; }
          });
          if (n !== SKIPPED) moved += n;
        } catch (e) { failed ??= e; }
      }
      if (failed) throw failed;
      return moved;
    },
  };
}
