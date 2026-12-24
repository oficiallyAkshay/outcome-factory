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
import { http } from '../adapters/outbound.mjs';
// The variable itself is read again for every configured repository once its last read is over VAR_MS old, with the ETag of the last
// answer, and the time of each read that answered is kept in work.db (`runner-read:<repo>`), where `alarms check runner` reads it.
// A read the lent token is refused (403 with no rate-limit sign) is asked once with the login, and that kind of read of that
// repository goes with the login until the engine starts again.
export const LABEL = 'railway-ci', VARIABLE = 'CI_RUNNER', WAIT_MS = 3 * 60_000, STOP_BELOW = 500, ELIGIBLE_MS = 60 * 60_000, VAR_MS = 5 * 60_000;
const REFUSED_HEAD = 'engine:refused:runner-watch:';
export const READ_KEY = 'runner-read:', READ_BACK_MS = 10 * 60_000;
const slugsOf = repos => [...new Set(Object.values(repos ?? {}).filter(r => r?.github).map(r => r.github))];

// The number `outcome-factory alarms check runner` prints: configured repositories whose variable was not read back in the last
// 10 minutes, 1 while engine:ci-runner stands, 1 when no repository is configured. A repository with a refused alarm of the watch
// (engine:refused:runner-watch:<repository>), such as a slug GitHub cannot resolve, is left out: that one alarm names it and the
// setting is the owner's call, so it never holds the count above 0 for the others. Reads only.
export function unreadRunnerCount(db, repos, now = Date.now()) {
  const refused = new Set((db.alarms?.() ?? []).filter(a => a.key.startsWith(REFUSED_HEAD) && a.count !== 0).map(a => a.key.slice(REFUSED_HEAD.length)));
  const slugs = slugsOf(repos).filter(r => !refused.has(r));
  const unread = slugs.filter(r => !(now - Number(db.kv(READ_KEY + r) ?? -Infinity) < READ_BACK_MS)).length;
  return unread + (db.alarmed('engine:ci-runner').count > 0 ? 1 : 0) + (slugsOf(repos).length ? 0 : 1);
}

export function runnerFallback(db, { repos = () => ({}), fetch = globalThis.fetch, token = async () => '', api = 'https://api.github.com',
  now = () => Date.now(), log = () => {}, waitMs = WAIT_MS, lend } = {}) {
  let auth = null, until = 0, forceLogin = false; // forceLogin: the guard's second try of a refused read, with the login
  const mine = new Map(), seen = new Map(), eligible = new Map(), vars = new Map(), withLogin = new Set(); // path -> { etag, body }; repo -> { at, yes }; repo -> { at, yes, etag }; `repo kind`
  const refused = res => res.status === 403 && res.headers.get('x-ratelimit-remaining') !== '0' && !res.headers.get('retry-after');
  async function call(method, path, { quiet = false, read = false, etag } = {}) {
    const key = `${path.split('/').slice(1, 3).join('/')} ${path.split('?')[0].split('/').slice(3, 5).join('/')}`; // repository and kind of read
    const lent = read && lend && !forceLogin && !withLogin.has(key) ? (await lend().catch(() => null))?.token : null;
    if (!lent) auth ??= await token();
    const send = bearer => http({ call: 'runner-watch', target: path.split('/').slice(1, 3).join('/'), signIn: bearer === lent ? 'lent' : 'login', named: !quiet, fetch }, `${api}/${path}`, { method,
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${bearer}`, 'user-agent': 'outcome-factory', ...(etag && { 'if-none-match': etag }) } });
    let res = await send(lent ?? auth), usedLent = !!lent;
    if (usedLent && refused(res)) { // the lent token may not read this: once with the login, and the login from then on
      withLogin.add(key); auth ??= await token(); res = await send(auth); usedLent = false;
    }
    if (read) {
      const left = Number(res.headers.get('x-ratelimit-remaining') ?? Infinity), reset = Number(res.headers.get('x-ratelimit-reset') ?? 0) * 1000;
      if (left < STOP_BELOW) until = Math.max(reset, now() + 60_000);
    }
    if (res.status === 401 && !usedLent) auth = null;
    if (!res.ok && res.status !== 304 && !(quiet && res.status === 404)) throw Object.assign(new Error(`GitHub answered ${res.status} for ${method} ${path}`), { status: res.status, signIn: usedLent ? 'lent' : 'login', lentTried: withLogin.has(key), limited: res.headers.get('x-ratelimit-remaining') === '0' || !!res.headers.get('retry-after') });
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
  async function canWrite(repo) {
    const body = await (await call('GET', `repos/${repo}`, { read: true })).json().catch(() => ({}));
    const yes = body.permissions ? !!(body.permissions.push || body.permissions.admin) : true; // no answer about rights: ask the variable
    mine.set(repo, { at: now(), yes });
    return yes;
  }
  // Whether a repository can use a Railway runner: its variable is set, or a workflow names the label. Read once an hour.
  async function usesRunner(repo) {
    let v = vars.get(repo);
    if (!v || now() - v.at >= VAR_MS) {
      // A repository the sign-in cannot write to has no variable to read or remove: the watch has nothing to do there, and GitHub would refuse the read.
      const own = mine.get(repo);
      if (own && now() - own.at < ELIGIBLE_MS ? !own.yes : !(await canWrite(repo))) { db.kv?.(READ_KEY + repo, now()); return false; }
      const res = await call('GET', `repos/${repo}/actions/variables/${VARIABLE}`, { quiet: true, read: true, etag: v?.etag });
      const yes = res.status === 304 && v ? v.yes : res.ok;
      v = { at: now(), yes, etag: res.status === 304 ? v?.etag : res.headers.get('etag') ?? undefined };
      vars.set(repo, v);
      db.kv?.(READ_KEY + repo, v.at); // a 200 or the 404 of a variable not set; a refused or skipped call never gets here
    }
    if (v.yes) return true;
    const kept = eligible.get(repo);
    if (kept && now() - kept.at < ELIGIBLE_MS) return kept.yes;
    let yes = false;
    const dir = await call('GET', `repos/${repo}/contents/.github/workflows`, { quiet: true, read: true });
    const files = dir.ok ? (await dir.json()).filter(f => /\.ya?ml$/.test(f.name)) : [];
    for (const f of files) {
      if (yes) break;
      const { content = '' } = await (await call('GET', `repos/${repo}/contents/${f.path}`, { read: true })).json();
      yes = Buffer.from(content, 'base64').toString().includes(LABEL);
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
    vars.delete(repo);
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
      const slugs = slugsOf(repos());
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
