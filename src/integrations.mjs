// The companion tools: what each does, whether this machine has it, and the one fixed command that installs it.
// None is required. A request names a tool by id and never supplies any part of a command.
import { exec } from '../adapters/exec.mjs';

const GH = 'https://github.com/';
export const TOOLS = [
  { id: 'trash-panda', name: 'trash-panda', os: ['darwin'], cmd: 'trash-panda', repo: `${GH}oficiallyAkshay/trash-panda`,
    description: 'Clears what coding agents leave behind, so long runs do not fill the disk. Install adds a background job that starts in preview and deletes nothing until you say so.',
    install: [['npm', ['install', '-g', '@oficiallyakshay/trash-panda']], ['trash-panda', ['setup']]] },
  { id: 'virama', name: 'Virama', os: ['darwin'], cmd: 'virama', repo: null,
    description: 'Pauses heavy test runs and builds when your Mac runs hot, then resumes them. Not public yet.',
    install: null },
  { id: 'claude-swap', name: 'claude-swap', cmd: 'cswap', repo: `${GH}realiti4/claude-swap`,
    description: 'For two or more Claude logins. When it holds them, each run uses the login with the most room left.',
    install: [['uv', ['tool', 'install', 'claude-swap']]] },
  { id: 'poolshark', name: 'poolshark', cmd: 'poolshark', args: ['help'], repo: `${GH}oficiallyAkshay/poolshark`,
    description: 'You already pay for API credit, weekly usage and free resets. poolshark spends all three for your own scripts and jobs, soonest to expire first, so less of it lapses unused.',
    install: [['npm', ['install', '-g', 'poolshark']]] },
];

export const httpError = (status, message) => Object.assign(new Error(message), { status });

export function integrations({ run = exec, os = process.platform } = {}) {
  const here = TOOLS.filter(t => !t.os || t.os.includes(os));
  const has = t => run(t.cmd, t.args ?? ['--version'], { timeout: 15_000 }).then(() => true, () => false);
  const shape = async t => {
    const installed = await has(t);
    return { id: t.id, name: t.name, description: t.description, repo: t.repo, installed, on: installed, installable: !!t.install,
      command: t.install ? t.install.map(([c, a]) => [c, ...a].join(' ')).join(' && ') : null };
  };
  return {
    list: () => Promise.all(here.map(shape)),
    async install(id) {
      const t = here.find(x => x.id === id);
      if (!t) throw httpError(404, 'no such tool');
      if (!t.install) throw httpError(409, `${t.name} cannot be installed yet`);
      for (const [c, a] of t.install) await run(c, a, { timeout: 5 * 60_000 });
      return shape(t);
    },
  };
}
