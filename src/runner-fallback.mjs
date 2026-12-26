// A CI job that finds no Railway runner moves back to GitHub by itself. A job labelled `railway-ci` with no free runner waits and
// does not fail, so no check event comes and nothing wakes. This pass runs in the engine's GitHub poll (bin/of.mjs), on the engine's
// machine and never on Railway: for each repository of adapters.repos it reads the queued runs, and for a job that carries the label
// and has waited more than WAIT_MS it removes the repository's `CI_RUNNER` variable (the workflows fall back to GitHub's own
// runners without it), cancels the waiting run, starts it again and raises one alarm that names the repository and the reason.
// Every call goes through the GitHub kernel (src/github-kernel.mjs): it picks the sign-in, asks a list again with its ETag (the last
// body is then judged again by its age, so the limit still works while the list is unchanged) and waits on a spent limit, which ends
// the pass. The writes take their turn through write() (src/github-write.mjs). Only a repository that can use a Railway runner (the
// variable, or a workflow with the label) is read at each pass. Whether a workflow names the label is kept in the database for a day, or
// until the engine sees another tip of main; that the login may write there for a day, and that it may not for an hour.
// Where GitHub's messages come in (src/hook-health.mjs: the repository is live and has sent a job message) the queued runs are read
// when a job or run a message told of reaches the limit, and otherwise once per backupMs. The first pass after a start reads.
import { guarded, pruneRefused, forget, SKIPPED } from './refused-call.mjs';
import { statusIn } from '../adapters/outbound.mjs';
import { processKernel } from './github-process.mjs';
import { write, writeKind } from './github-write.mjs';
import { isRateFault } from './error-kind.mjs';
import { keptFacts, FACT_DAY } from './kept-facts.mjs';
import { mainTip } from './main-red.mjs';
import { sleep } from './time.mjs';
// The variable itself is read again for every configured repository once its last read is over VAR_MS old, and the time of each read that answered is kept in work.db (`runner-read:<repo>`), where `alarms check runner` reads it.
export const LABEL = 'railway-ci', VARIABLE = 'CI_RUNNER', WAIT_MS = 3 * 60_000, ELIGIBLE_MS = 60 * 60_000, VAR_MS = 5 * 60_000;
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

export function runnerFallback(db, { repos = () => ({}), kernel = processKernel(), limiter = null, now = () => Date.now(), log = () => {}, waitMs = WAIT_MS, health = null, backupMs = 10 * 60_000 } = {}) {
  const vars = new Map(), facts = keptFacts(db, { now }); // vars: repo -> { at, yes }
  const readAt = new Map(); // repo -> the start of the last read of its queued runs that answered
  // Whether the queued runs are read at this pass. A job told of that is past the limit is read at each pass until a message says it
  // started or ended, for backupMs at most: the message that says so may be lost.
  function due(repo) {
    if (!health?.live(repo) || !health.tellsJobs(repo)) return true;
    let past = false;
    const ci = health.ci(repo);
    for (const [key, c] of ci) {
      const age = now() - c.at;
      if ((c.labels && !c.labels.includes(LABEL)) || age > waitMs + backupMs) ci.delete(key);
      else if (age > waitMs) past = true;
    }
    return past || now() - (readAt.get(repo) ?? -Infinity) >= backupMs;
  }
  const statusOf = e => e?.status ?? statusIn(e?.message);
  const json = async (path, opts) => (await kernel.get(path, opts)).body;
  // undefined for what is not there (404); any other fault is thrown.
  const maybe = (path, opts) => json(path, opts).catch(e => { if (statusOf(e) === 404) return undefined; throw e; });
  const send = (repo, method, path) => {
    const args = ['api', '-X', method, path];
    return write(limiter, writeKind('gh', args), `runner:${repo}:${method}:${path}`, () => kernel.gh(args), { paced: false });
  };
  async function canWrite(repo) {
    const body = await json(`repos/${repo}`, { own: true }); // the rights named are those of who asks: the writes go with the login
    const yes = body?.permissions ? !!(body.permissions.push || body.permissions.admin) : true; // no answer about rights: ask the variable
    return facts.set(repo, 'can-write', yes);
  }
  // Whether the variable is set, from the list of all variables: GitHub answers a list that did not change for free, and a variable that is
  // not there ("not found") never. A list with more than one page: the variable is asked by its name.
  async function isSet(repo) {
    const all = await maybe(`repos/${repo}/actions/variables?per_page=30`), list = all?.variables;
    if (Array.isArray(list) && (list.some(v => v.name === VARIABLE) || !(all.total_count > list.length))) return list.some(v => v.name === VARIABLE);
    return (await maybe(`repos/${repo}/actions/variables/${VARIABLE}`)) !== undefined;
  }
  // Whether a repository can use a Railway runner: its variable is set, or a workflow names the label.
  async function usesRunner(repo) {
    let v = vars.get(repo);
    if (!v || now() - v.at >= VAR_MS) {
      // A repository the sign-in cannot write to has no variable to read or remove: the watch has nothing to do there, and GitHub would refuse the read.
      const own = facts.get(repo, 'can-write', FACT_DAY);
      if (!(own && (own.value || now() - own.at < ELIGIBLE_MS) ? own.value : await canWrite(repo))) { db.kv?.(READ_KEY + repo, now()); return false; }
      v = { at: now(), yes: await isSet(repo) };
      vars.set(repo, v);
      db.kv?.(READ_KEY + repo, v.at); // a 200 or the 404 of a variable not set; a refused or skipped call never gets here
    }
    if (v.yes) return true;
    const tip = mainTip(db, repo), kept = facts.get(repo, 'runner-label', FACT_DAY)?.value;
    if (kept && kept.tip === tip) return kept.yes;
    let yes = false;
    const files = ((await maybe(`repos/${repo}/contents/.github/workflows`)) ?? []).filter(f => /\.ya?ml$/.test(f.name));
    for (const f of files) {
      if (yes) break;
      const { content = '' } = await json(`repos/${repo}/contents/${f.path}`);
      yes = Buffer.from(content, 'base64').toString().includes(LABEL);
    }
    return facts.set(repo, 'runner-label', { yes: !!yes, tip }).yes;
  }

  // The jobs of one queued run that wait on the label past the limit.
  async function waiting(repo, run) {
    const { jobs = [] } = await json(`repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`);
    const queued = jobs.filter(j => j.status === 'queued' && (j.labels ?? []).includes(LABEL));
    // A job seen waiting is read again at its limit, also when no message told of it.
    for (const j of queued) {
      health?.ci(repo).set(`job:${j.id}`, { at: Date.parse(j.created_at), labels: j.labels });
      // Neither the job nor its run was told of: a message is lost, and the repository is read at each pass until one comes. The
      // record keeps the grace of a message on its way, and passes over a job queued before this start or the first message.
      if (health?.tellsJobs(repo) && !health.named(repo, `job:${j.id}`, `run:${run.id}`)) health.missed(repo, 'a CI job waiting for a runner', Date.parse(j.created_at));
    }
    return queued.filter(j => now() - Date.parse(j.created_at) > waitMs);
  }

  async function repoPass(repo) {
    const start = now();
    const { workflow_runs: runs = [] } = await json(`repos/${repo}/actions/runs?status=queued&per_page=50`);
    const stuck = [];
    for (const run of runs) if ((await waiting(repo, run)).length) stuck.push(run);
    readAt.set(repo, start);
    for (const [key, c] of health?.ci(repo) ?? []) if (key.startsWith('run:') && start - c.at > waitMs) health.ci(repo).delete(key); // a run is read for once
    if (!stuck.length) return 0;
    // The variable goes first: a rerun that still named the Railway runner would wait again.
    const had = await send(repo, 'DELETE', `repos/${repo}/actions/variables/${VARIABLE}`).then(() => true, e => { if (statusOf(e) === 404) return false; throw e; });
    vars.delete(repo);
    if (had) forget(db, 'runner-watch', repo); // the engine's own write changed the variable the reads depend on: the next pass reads once more
    for (const run of stuck) {
      await send(repo, 'POST', `repos/${repo}/actions/runs/${run.id}/cancel`);
      await settled(repo, run.id);
      await send(repo, 'POST', `repos/${repo}/actions/runs/${run.id}/rerun`);
      log(`ci run ${run.id} of ${repo} moved to GitHub`);
    }
    db.alarm({ key: `ci-runner:${repo}`, text: `${repo}: no Railway runner took a CI job for ${Math.round(waitMs / 60_000)} minutes, so ${had ? `${VARIABLE} was removed and ` : ''}${stuck.length} run${stuck.length > 1 ? 's' : ''} (${stuck.map(r => r.html_url ?? r.id).join(', ')}) started again on GitHub` });
    return stuck.length;
  }
  // A cancelled run takes a moment to finish; a rerun of a run that has not finished is refused.
  async function settled(repo, id) {
    for (let i = 0; i < 10; i++) {
      if ((await json(`repos/${repo}/actions/runs/${id}`, { fresh: true })).status === 'completed') return;
      await sleep(i ? 2000 : 500);
    }
  }

  // One pass over every repository of the config; throws the first failure after the rest were read. Returns the runs moved.
  return {
    async pass() {
      let moved = 0, failed = null;
      const slugs = slugsOf(repos());
      pruneRefused(db, 'runner-watch', slugs);
      for (const slug of slugs) {
        // A repository whose read is refused is read once, then skipped while the settings, the engine start and the sign-in stay the same.
        try {
          const n = await guarded(db, { name: 'runner-watch', target: slug, settings: repos(), named: true }, async () => ((await usesRunner(slug)) && due(slug) ? repoPass(slug) : 0));
          if (n !== SKIPPED) moved += n;
        } catch (e) {
          if (e?.retryAt && isRateFault(e)) { log(`runner watch waits: ${e.message}`); break; } // a spent limit ends the pass
          failed ??= e;
        }
      }
      if (failed) throw failed;
      return moved;
    },
  };
}
