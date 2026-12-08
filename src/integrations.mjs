// The companion tools: what each does, whether this machine has it, and the one fixed command that installs it.
// None is required. A request names a tool by id and never supplies any part of a command.
import { exec } from '../adapters/exec.mjs';
import { accessSync, constants } from 'node:fs';
import { join, delimiter } from 'node:path';
import { homedir } from 'node:os';

// Where a tool may be installed: the path, then the usual install folders that a login service's path leaves out.
export function onPath(cmd, { path = process.env.PATH ?? '', home = homedir() } = {}) {
  const dirs = [...path.split(delimiter), join(home, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean);
  return dirs.some(d => { try { accessSync(join(d, cmd), constants.X_OK); return true; } catch { return false; } });
}

// The jobs a companion tool does. Each role has one tool in use: the one chosen in the config, else the recommended one.
export const ROLE_INFO = {
  agent: { name: 'Coding agent', question: 'What writes the code?' },
  logins: { name: 'Logins and credit', question: 'What shares out your logins and credit?' },
  cleanup: { name: 'Disk cleanup', question: 'What clears what agents leave behind?' },
  resources: { name: 'Machine load', question: 'What keeps the machine from running too hot?' },
};

const GH = 'https://github.com/';
export const TOOLS = [
  { id: 'claude', name: 'Claude Code', role: 'agent', recommended: true, cmd: 'claude', repo: null,
    description: 'Anthropic\'s coding agent. Every run is one Claude Code session in its own worktree.',
    install: [['npm', ['install', '-g', '@anthropic-ai/claude-code']]] },
  { id: 'trash-panda', name: 'trash-panda', role: 'cleanup', recommended: true, os: ['darwin'], cmd: 'trash-panda', repo: null,
    description: 'Clears what coding agents leave behind, so long runs do not fill the disk. Its install adds a background job that starts in preview and deletes nothing until you say so.',
    install: null },
  { id: 'virama', name: 'virama', role: 'resources', recommended: true, os: ['darwin'], cmd: 'virama', repo: null,
    description: 'Watches CPU and memory, and slows the heaviest jobs before the machine runs too hot.',
    install: null },
  { id: 'claude-swap', name: 'claude-swap', role: 'logins', cmd: 'cswap', repo: `${GH}realiti4/claude-swap`,
    description: 'For two or more Claude logins. When it holds them, each run uses the login with the most room left.',
    install: [['uv', ['tool', 'install', 'claude-swap']]] },
  { id: 'poolshark', name: 'poolshark', role: 'logins', recommended: true, cmd: 'poolshark', args: ['help'], repo: null,
    description: 'You already pay for API credit, weekly usage and free resets. poolshark spends all three for your own scripts and jobs, soonest to expire first, so less of it lapses unused.',
    install: [['npm', ['install', '-g', 'poolshark']]] },
];

export const httpError = (status, message) => Object.assign(new Error(message), { status });

// find(cmd) says whether a tool is installed; a test passes run alone, and the tool's own --version answers instead.
export function integrations({ run = exec, os = process.platform, find = run === exec ? onPath : null, chosen = () => ({}) } = {}) {
  const here = TOOLS.filter(t => !t.os || t.os.includes(os));
  const has = t => (find ? Promise.resolve(find(t.cmd)) : run(t.cmd, t.args ?? ['--version'], { timeout: 15_000 }).then(() => true, () => false));
  const shape = async t => {
    const installed = await has(t);
    return { id: t.id, name: t.name, role: t.role, recommended: !!t.recommended, description: t.description, repo: t.repo, installed, on: installed, installable: !!t.install,
      command: t.install ? t.install.map(([c, a]) => [c, ...a].join(' ')).join(' && ') : null };
  };
  // The tool in use for each role: the chosen one, else the recommended one, else the first one installed.
  const inUse = list => {
    const pick = chosen() ?? {};
    return Object.fromEntries(Object.keys(ROLE_INFO).map(r => {
      const of = list.filter(t => t.role === r);
      const id = of.find(t => t.id === pick[r])?.id ?? of.find(t => t.recommended)?.id ?? of.find(t => t.installed)?.id ?? null;
      return [r, id];
    }));
  };
  return {
    list: async () => { const l = await Promise.all(here.map(shape)); const use = inUse(l); return l.map(t => ({ ...t, inUse: use[t.role] === t.id })); },
    roles: async () => { const l = await Promise.all(here.map(shape)); const use = inUse(l);
      return Object.entries(ROLE_INFO).map(([id, r]) => ({ id, ...r, inUse: use[id], chosen: (chosen() ?? {})[id] ?? null, tools: l.filter(t => t.role === id) })); },
    async install(id) {
      const t = here.find(x => x.id === id);
      if (!t) throw httpError(404, 'no such tool');
      if (!t.install) throw httpError(409, `${t.name} cannot be installed yet`);
      for (const [c, a] of t.install) await run(c, a, { timeout: 5 * 60_000 });
      return shape(t);
    },
  };
}
