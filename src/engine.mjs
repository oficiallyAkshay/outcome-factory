// Build what a job needs from an install's config: runbooks, adapters, code steps and wait checks.
// The controller and every job process build it the same way, so a job runs the same in either.
import { join, dirname } from 'node:path';
import { open } from './db.mjs';
import { loadConfig } from './config.mjs';
import { resolvePolicy, MODEL_MS } from './policy.mjs';
import { builtins } from './steps.mjs';
import { loadCodeSteps, workflowSteps } from './workflows.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { github } from '../adapters/github.mjs';
import { PRESETS } from '../adapters/agent/presets.mjs';
import { privateWords, screenText, screenDiff, refusal } from './screen.mjs';
import { cleared } from './questions.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { accountPool } from '../adapters/accounts/index.mjs';
import { chat } from '../adapters/chat.mjs';
import { cswapAccounts } from '../adapters/accounts/cswap.mjs';

export async function buildEngine(cfg, { db, detect = cswapAccounts } = {}) {
  // The companions chosen in the app fill what adapters leave unset: companions.agent names the agent preset and
  // companions.logins says whether the cswap logins are the pool. An adapters key always wins.
  const co = cfg.companions ?? {};
  db?.setLessonRules?.({ privateWords: () => privateWords(cfg.screen?.wordsFile) }); // the screen's own word file, read at each check; // every lesson writer is held to the same rule (db.keepLesson)
  const a = { ...cfg.adapters, ...(!cfg.adapters?.agent && PRESETS[co.agent] && { agent: { preset: co.agent } }) };
  const swap = !co.logins || co.logins === 'claude-swap';
  // adapters.accounts: the pool agent runs draw from (see adapters/accounts). Not set: the logins cswap holds,
  // when it is installed and the agent is Claude Code. An empty list: the agent CLI's own login. The pool is made
  // at the first agent call, so a job that only checks a wait never reads the accounts.
  const claude = (a.agent?.preset ?? 'claude-code') === 'claude-code' && !a.agent?.cmd;
  let pool;
  const poolOf = () => (pool ??= (async () => {
    const accounts = a.accounts ?? (claude && swap ? await detect() : null);
    return accounts?.length ? accountPool({ accounts, db: db ?? open(':memory:'), recheckMs: pol.recheck }) /* with no work database the pool keeps its state in memory */ : null;
  })());
  // Each lane's ability catalog (lanes[].abilities) goes into the prompt of a run in that lane. Every worktree lives under
  // one parent folder beside the database (agent.worktrees to name another); macOS Spotlight skips a folder named *.noindex.
  const pol = cfg.policy ?? resolvePolicy();
  const lim = { callMs: pol.callTimeout, pushMs: pol.pushTimeout, grace: pol.killGrace };
  // The planner's model call ends 20 s before the API route's deadline (api.modelSeconds), so a longer deadline reaches the call too.
  const agentCfg = { policy: pol, completeTimeout: Math.max(1, (cfg.apiLimits?.model ?? MODEL_MS) / 1000 - 20), ...(cfg.db && { worktrees: join(dirname(cfg.db), 'worktrees.noindex') }), ...(a.agent ?? {}), abilities: Object.fromEntries((cfg.lanes ?? []).filter(l => l.abilities).map(l => [l.id, l.abilities])), env: async go => { const p = await poolOf(); return p ? p.env(go) : go({}); } };
  const where = { ...(a.agent?.base && { base: a.agent.base }), ...(a.agent?.remote && { remote: a.agent.remote }) }; // agent.base and agent.remote reach every consumer
  const adapters = {
    // No tracker set (or kind "local"): the engine's own database is the board.
    tracker: a.tracker?.kind === 'linear' ? linear({ ...(a.repos && { repos: Object.keys(a.repos) }), ...a.tracker })
      : (!a.tracker || a.tracker.kind === 'local') && db ? local({ db, gateTitles: a.tracker?.gateTitles ?? [], ...(a.tracker?.parentJob && { parentJob: a.tracker.parentJob }), ...(a.tracker?.defaultJob && { defaultJob: a.tracker.defaultJob }) }) : null,
    github: github({ ...where, ...(a.github ?? {}), limits: lim }),
    agent: a.repos ? routedAgent(a.repos, agentCfg) : cliAgent(agentCfg),
    // A ticket names its repository (repos.<name>): its GitHub adapter and its agent's worktrees follow it.
    // Every repository's GitHub adapter, for the sweeps that span them (stray pull requests).
    githubs: a.repos ? Object.values(a.repos).map(r => gh(r.github, r.path, r.requiredCheck, a.github?.minuteCost, lim, { ...where, deploy: r.deploy })) : null,
    githubFor: a.repos ? (t => { const r = repoOf(a.repos, t?.repo); if (!r) throw new Error(`ticket ${t?.id} has no known repo (${t?.repo ?? 'none'})`); return gh(r.github, r.path, r.requiredCheck, a.github?.minuteCost, lim, { ...where, deploy: r.deploy }); }) : null,
    chat: chat({ policy: pol, ...(a.chat ?? {}) }),
  };
  // What a run follows, beside its adapters (the doors): the outbound screen's settings (protected paths, deletion cap,
  // known hosts, private word list file), the engine's address that links in posts point at (the public one when set),
  // the owner's classes a stop or a question may carry (questions.mjs CLASSES when not set), the generated files whose
  // conflicts settle with no session (GENERATED by default), and the repository base branch and remote.
  const rules = {
    screen: cfg.screen ?? {},
    base: cfg.webhooks?.publicUrl?.replace(/\/+$/, '') || `http://127.0.0.1:${cfg.port}`,
    ...(cfg.classes && { classes: cfg.classes }),
    generated: a.github?.generated,
    agentBase: a.agent?.base, agentRemote: a.agent?.remote,
  };
  const out = screened(adapters, { screen: rules.screen, db });
  const { code, waits } = await allSteps(cfg, out, { ...rules, policy: pol });
  return { runbooks: cfg.runbooks, adapters: out, rules, code, waits, policy: pol };
}

// The outbound screen (src/screen.mjs), applied once, here: every adapter method that sends text or code out of the
// engine (tracker comment, chat post, code-host push, pull request, release) runs it first. A stop with a ticket
// asks the owner (a typed question tied to the exact lines); with no ticket or no database it refuses. A push or
// pull request names its ticket in its arguments. The screen reads the push's diff and changed paths itself.
export function screened(adapters, { screen = {}, db } = {}) {
  const gate = (ticket, stops) => {
    if (!stops.length) return;
    if (!db || !ticket) throw refusal(`${stops.map(s => s.rule).join(', ')}; there is no ticket to ask`);
    cleared(db, ticket, stops);
  };
  const say = (ticket, texts) => gate(ticket, screenText(texts, privateWords(screen.wordsFile)));
  const wrap = (obj, fns) => obj && { ...obj, ...Object.fromEntries(Object.keys(fns).filter(k => obj[k]).map(k => [k, (...a) => fns[k](obj[k].bind(obj), ...a)])) };
  const made = new WeakMap(); // one screened wrapper for each adapter, so a hub stays one object
  const code = g => g && (made.get(g) ?? made.set(g, wrapCode(g)).get(g));
  const wrapCode = g => wrap(g, {
    async push(go, a) {
      const words = privateWords(screen.wordsFile), stops = screenText({ branch: a.branch }, words);
      if (g.diff) {
        let diff;
        try { a = { ...a, commit: await g.tip?.(a) }; diff = await g.diff(a); }
        catch (e) { throw refusal(`the diff cannot be read: ${e.message}`); }
        stops.push(...await screenDiff(diff, { ...screen, words }, host => g.named(host, a)));
      }
      gate(a.ticket, stops);
      return go(a);
    },
    async openPr(go, a) { say(a.ticket, { branch: a.branch, title: a.title, body: a.body }); return go(a); },
    async release(go, a) { say(a.ticket, { tag: a.tag, title: a.title, notes: a.notes }); return go(a); },
  });
  return {
    ...adapters,
    tracker: wrap(adapters.tracker, { async comment(go, ticket, text, key) { say(ticket, { comment: text }); return go(ticket, text, key); } }),
    chat: wrap(adapters.chat, { async post(go, text, o) { say(null, { post: text }); return go(text, o); } }),
    github: code(adapters.github),
    githubFor: adapters.githubFor && (t => code(adapters.githubFor(t))),
  };
}

// The built-in steps, the workflow steps, and the config's own code module, in that order of override.
// One agent per repository, made on first use; finish closes the run's worktree wherever it is.
// A repository by name: only a name the config lists (a ticket's `constructor` is no repository).
const repoOf = (repos, name) => (Object.hasOwn(repos, name) ? repos[name] : undefined);
function routedAgent(repos, cfg) {
  const made = {};
  const forRepo = name => {
    const r = repoOf(repos, name);
    if (!r) throw new Error(`no repo ${name ?? '(none)'} in adapters.repos`);
    return (made[name] ??= cliAgent({ ...cfg, repo: r.path, worktrees: cfg.worktrees ? `${cfg.worktrees}/${name}` : undefined }));
  };
  return {
    name: cfg.preset ?? 'claude-code',
    branchPrefix: cfg.branchPrefix,
    run: async ctx => forRepo(ctx.ticket?.repo).run(ctx),
    dir: ctx => forRepo(ctx.ticket?.repo).dir?.(ctx),
    // The ticket's repository when it is known (a controller that never ran the job made no agent for it).
    finish: async ctx => {
      if (repoOf(repos, ctx.ticket?.repo)) return forRepo(ctx.ticket.repo).finish?.(ctx);
      for (const a of Object.values(made)) await a.finish?.(ctx);
    },
    limitMs: step => cliAgent(cfg).limitMs(step),
    interpret: (...x) => cliAgent(cfg).interpret?.(...x),
    reply: (...x) => cliAgent(cfg).reply?.(...x),
    complete: (...x) => cliAgent(cfg).complete?.(...x),
  };
}
const hubs = {};
const gh = (repo, cwd, requiredCheck, minuteCost, lim, where = {}) => (hubs[repo] ??= github({ repo, cwd, requiredCheck, limits: lim, ...where, ...(minuteCost && { minuteCost }) }));

export async function allSteps(cfg, adapters, rules = {}) {
  const b = builtins(adapters, rules);
  const own = await loadCodeSteps(cfg, adapters);
  return { code: { ...b.code, ...workflowSteps(adapters, cfg), ...own.code }, waits: { ...b.waits, ...own.waits } };
}

// The entry a job process loads: config file and the job's database in, engine out.
export default async function engine({ config, db }) {
  return buildEngine(loadConfig(config, { job: true }), { db });
}
