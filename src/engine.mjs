// Build what a job needs from an install's config: runbooks, adapters, code steps and wait checks.
// The controller and every job process build it the same way, so a job runs the same in either.
import { join, dirname } from 'node:path';
import { loadConfig } from './config.mjs';
import { builtins } from './steps.mjs';
import { loadCodeSteps, workflowSteps } from './workflows.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { github } from '../adapters/github.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { accountPool } from '../adapters/accounts/index.mjs';
import { chat } from '../adapters/chat.mjs';

export async function buildEngine(cfg, { db } = {}) {
  const a = cfg.adapters;
  // adapters.accounts: the pool agent runs draw from (see adapters/accounts). None: the agent CLI's own login.
  const pool = a.accounts?.length ? accountPool({ accounts: a.accounts, db }) : null;
  const adapters = {
    tracker: a.tracker?.kind === 'linear' ? linear({ cursorFile: join(dirname(cfg.db), 'linear-cursor.json'), ...a.tracker }) : null,
    github: github(a.github ?? {}),
    agent: cliAgent({ ...(a.agent ?? {}), ...(pool && { env: pool.env }) }),
    chat: chat(a.chat ?? {}),
  };
  const { code, waits } = await allSteps(cfg, adapters);
  return { runbooks: cfg.runbooks, adapters, code, waits };
}

// The built-in steps, the workflow steps, and the config's own code module, in that order of override.
export async function allSteps(cfg, adapters) {
  const b = builtins(adapters);
  const own = await loadCodeSteps(cfg, adapters);
  return { code: { ...b.code, ...workflowSteps(adapters, cfg), ...own.code }, waits: { ...b.waits, ...own.waits } };
}

// The entry a job process loads: config file and the job's database in, engine out.
export default async function engine({ config, db }) {
  return buildEngine(loadConfig(config), { db });
}
