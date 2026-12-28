// What the run of a question's commands (src/command-run.mjs) knows of the world, read from the settings file on each call:
//   commands.machines: { <name>: { url, tokenEnv | keychain: "service:account" } }   a Mac and the address of its receiver (cell/receiver, POST /command)
//   commands.folders:  { <name>: <path> }                                              the folders a command may run in, by the name a card gives
//   commands.repos:    { <name>: { commit, files: [path] } }                           the scripts a command may run: the files on the default branch and its commit
//   commands.idleMinutes                                                               how long a step may print nothing (10 by default)
// The receiver of a Mac is the one the engine already has for its jobs: the same address and the same token. A machine with no entry here has no
// receiver, and a card for it keeps Copy. The token is read when a step is sent and is never kept in a record or a log.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { commandCardsOn } from './command-cards.mjs';
import { exec } from '../adapters/exec.mjs';
import { remember } from './secrets.mjs';

const READ_MS = 3000;

export function commandRunDeps({ file, self = process.env.OF_MACHINE || 'this machine', port = null, run = exec, fetchImpl = fetch } = {}) {
  const cfg = () => { try { return JSON.parse(readFileSync(resolve(file), 'utf8')).commands ?? {}; } catch { return {}; } };
  const reach = new Map(); // machine -> true | false: its receiver answered /health at the last look
  const tokens = new Map();
  const tokenOf = async spec => {
    if (spec.tokenEnv && process.env[spec.tokenEnv]) return process.env[spec.tokenEnv];
    const [service, account] = String(spec.keychain ?? '').split(':');
    if (!service || !account) return null;
    const out = await run('/usr/bin/security', ['find-generic-password', '-s', service, '-a', account, '-w'], { timeout: 30_000 }).catch(() => '');
    return String(out).replace(/\r?\n$/, '') || null;
  };
  const deps = {
    on: () => commandCardsOn(file),
    env: () => {
      const c = cfg();
      return { self, enginePort: port, folders: c.folders ?? {}, repos: c.repos ?? {},
        machines: { [self]: { on: true, reachable: true }, ...Object.fromEntries(Object.keys(c.machines ?? {}).map(n => [n, { reachable: reach.get(n) !== false }])) } };
    },
    // The receiver of a Mac as { url, token }, or null when the machine has none or its token cannot be read.
    receivers: name => { const spec = cfg().machines?.[name], token = tokens.get(name); return spec?.url && token ? { url: spec.url, token } : null; },
    idleMs: Math.max(1, Number(cfg().idleMinutes) || 10) * 60_000,
    // Looked at on the clock: each receiver's health and its token, so the synchronous reads above have an answer.
    async look() {
      for (const [name, spec] of Object.entries(cfg().machines ?? {})) {
        reach.set(name, await fetchImpl(`${String(spec.url).replace(/\/$/, '')}/health`, { signal: AbortSignal.timeout(READ_MS) }).then(r => r.ok, () => false));
        if (!tokens.has(name)) { const t = await tokenOf(spec); if (t) { remember(t); tokens.set(name, t); } }
      }
    },
  };
  return deps;
}
