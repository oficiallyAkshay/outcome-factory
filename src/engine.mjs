// Build what a job needs from an install's config: runbooks, adapters, code steps and wait checks.
// The controller and every job process build it the same way, so a job runs the same in either.
import { join, dirname } from 'node:path';
import { loadConfig } from './config.mjs';
import { resolvePolicy } from './policy.mjs';
import { builtins } from './steps.mjs';
import { loadCodeSteps, workflowSteps } from './workflows.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { assertTracker } from '../adapters/tracker/interface.mjs';
import { github } from '../adapters/github.mjs';
import { PRESETS } from '../adapters/agent/presets.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { accountPool } from '../adapters/accounts/index.mjs';
import { chat } from '../adapters/chat.mjs';
import { cswapAccounts } from '../adapters/accounts/cswap.mjs';

export async function buildEngine(cfg, { db, detect = cswapAccounts } = {}) {
  // The companions chosen in the app fill what adapters leave unset: companions.agent names the agent preset and
  // companions.logins says whether the cswap logins are the pool. An adapters key always wins.
  const co = cfg.companions ?? {};
  const a = { ...cfg.adapters, ...(!cfg.adapters?.agent && PRESETS[co.agent] && { agent: { preset: co.agent } }) };
  const swap = !co.logins || co.logins === 'claude-swap';
  // adapters.accounts: the pool agent runs draw from (see adapters/accounts). Not set: the logins cswap holds,
  // when it is installed and the agent is Claude Code. An empty list: the agent CLI's own login. The pool is made
  // at the first agent call, so a job that only checks a wait never reads the accounts.
  const claude = (a.agent?.preset ?? 'claude-code') === 'claude-code' && !a.agent?.cmd;
  let pool;
  const poolOf = () => (pool ??= (async () => {
    const accounts = a.accounts ?? (claude && swap ? await detect() : null);
    return accounts?.length ? accountPool({ accounts, db }) : null;
  })());
  const agentCfg = { ...(a.agent ?? {}), env: async go => { const p = await poolOf(); return p ? p.env(go) : go({}); } };
  const adapters = {
    // No tracker set (or kind "local"): the engine's own database is the board.
    tracker: a.tracker?.kind === 'linear' ? linear({ cursorFile: join(dirname(cfg.db), 'linear-cursor.json'), ...(a.repos && { repos: Object.keys(a.repos) }), ...a.tracker })
      : (!a.tracker || a.tracker.kind === 'local') && db ? local({ db, gateTitles: a.tracker?.gateTitles ?? [] }) : null,
    github: github(a.github ?? {}),
    agent: a.repos ? routedAgent(a.repos, agentCfg) : cliAgent(agentCfg),
    // A ticket names its repository (repos.<name>): its GitHub adapter and its agent's worktrees follow it.
    githubFor: a.repos ? (t => { const r = a.repos[t?.repo]; if (!r) throw new Error(`ticket ${t?.id} has no known repo (${t?.repo ?? 'none'})`); return gh(r.github, r.path, r.requiredCheck); }) : null,
    chat: chat(a.chat ?? {}),
    // The outbound screen's settings (protected paths, deletion cap, known hosts, private word list file).
    screen: cfg.screen ?? {},
    // The policy limits (src/policy.mjs): the code steps' timeout and the review round cap read it.
    policy: cfg.policy ?? resolvePolicy(),
    // The engine's own address: links in posts (a question's attachments) point at its API.
    base: `http://127.0.0.1:${cfg.port}`,
  };
  if (adapters.tracker) assertTracker(adapters.tracker); // the adapter contract is checked at boot, not at the first call
  const { code, waits } = await allSteps(cfg, adapters);
  return { runbooks: cfg.runbooks, adapters, code, waits, policy: adapters.policy };
}

// The built-in steps, the workflow steps, and the config's own code module, in that order of override.
// One agent per repository, made on first use; finish closes the run's worktree wherever it is.
function routedAgent(repos, cfg) {
  const made = {};
  const forRepo = name => {
    const r = repos[name];
    if (!r) throw new Error(`no repo ${name ?? '(none)'} in adapters.repos`);
    return (made[name] ??= cliAgent({ ...cfg, repo: r.path, worktrees: cfg.worktrees ? `${cfg.worktrees}/${name}` : undefined }));
  };
  return {
    name: cfg.preset ?? 'claude-code',
    run: async ctx => forRepo(ctx.ticket?.repo).run(ctx),
    dir: ctx => forRepo(ctx.ticket?.repo).dir?.(ctx),
    // The ticket's repository when it is known (a controller that never ran the job made no agent for it).
    finish: async ctx => {
      if (ctx.ticket?.repo && repos[ctx.ticket.repo]) return forRepo(ctx.ticket.repo).finish?.(ctx);
      for (const a of Object.values(made)) await a.finish?.(ctx);
    },
    interpret: (...x) => cliAgent(cfg).interpret?.(...x),
    reply: (...x) => cliAgent(cfg).reply?.(...x),
    complete: (...x) => cliAgent(cfg).complete?.(...x),
  };
}
const hubs = {};
const gh = (repo, cwd, requiredCheck) => (hubs[repo] ??= github({ repo, cwd, requiredCheck }));

export async function allSteps(cfg, adapters) {
  const b = builtins(adapters);
  const own = await loadCodeSteps(cfg, adapters);
  return { code: { ...b.code, ...workflowSteps(adapters, cfg), ...own.code }, waits: { ...b.waits, ...own.waits } };
}

// The entry a job process loads: config file and the job's database in, engine out.
export default async function engine({ config, db }) {
  return buildEngine(loadConfig(config), { db });
}
