// The companion tools: what each does, whether this machine has it, and the one fixed command that installs it.
// None is required. A request names a tool by id and never supplies any part of a command.
import { exec } from '../adapters/exec.mjs';
import { httpError } from './http-error.mjs';

const GH = 'https://github.com/';
const TOOLS = [
  { id: 'trash-panda', name: 'trash-panda', role: 'cleanup', os: ['darwin'], cmd: 'trash-panda', repo: null,
    description: 'Clears what coding agents leave behind, so long runs do not fill the disk. Its install adds a background job that starts in preview and deletes nothing until you say so.',
    install: null },
  { id: 'claude-swap', name: 'claude-swap', role: 'logins', cmd: 'cswap', repo: `${GH}realiti4/claude-swap`,
    description: 'For two or more Claude logins. When it holds them, each run uses the login with the most room left.',
    install: [['uv', ['tool', 'install', 'claude-swap']]] },
  { id: 'poolshark', name: 'poolshark', role: 'resources', cmd: 'poolshark', args: ['help'], repo: null,
    description: 'You already pay for API credit, weekly usage and free resets. poolshark spends all three for your own scripts and jobs, soonest to expire first, so less of it lapses unused.',
    install: [['npm', ['install', '-g', 'poolshark']]] },
];

export function integrations({ run = exec, os = process.platform } = {}) {
  const here = TOOLS.filter(t => !t.os || t.os.includes(os));
  const has = (t, { signal } = {}) => run(t.cmd, t.args ?? ['--version'], { timeout: 15_000, signal }).then(() => true, () => false);
  const shape = async (t, o) => {
    const installed = await has(t, o);
    return { id: t.id, name: t.name, role: t.role, description: t.description, repo: t.repo, installed, on: installed, installable: !!t.install,
      command: t.install ? t.install.map(([c, a]) => [c, ...a].join(' ')).join(' && ') : null };
  };
  return {
    list: o => Promise.all(here.map(t => shape(t, o))),
    has,
    async install(id, { signal } = {}) {
      const t = here.find(x => x.id === id);
      if (!t) throw httpError(404, 'no such tool');
      if (!t.install) throw httpError(409, `${t.name} cannot be installed yet`);
      for (const [c, a] of t.install) await run(c, a, { timeout: 5 * 60_000, signal });
      return shape(t, { signal });
    },
  };
}
