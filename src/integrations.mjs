// The companion tools: what each does, whether this machine has it, and the one fixed command that installs it.
// None is required. A request names a tool by id and never supplies any part of a command.
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { exec } from '../adapters/exec.mjs';
import { COMPANIONS, settings, saveSettings } from './config.mjs';

const GH = 'https://github.com/';
export const TOOLS = [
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

// The one typed API error: { status, code, message, details? }. The code is a machine word; it defaults from the status.
const CODES = { 400: 'bad_request', 401: 'unauthorized', 403: 'forbidden', 404: 'not_found', 405: 'method_not_allowed', 409: 'conflict', 413: 'payload_too_large', 499: 'client_closed', 501: 'not_implemented', 502: 'bad_gateway', 503: 'unavailable', 504: 'timeout' };
export const httpError = (status, message, { code, details } = {}) =>
  Object.assign(new Error(message), { status, code: code ?? CODES[status] ?? (status >= 500 ? 'internal' : 'error'), ...(details === undefined ? {} : { details }), apiError: true });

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

// The companion roles the app's page asks about, each with the tools that can fill it: the tools above, and the
// entries of the config's tools file that name a role ({ name, role, check?, install?, recommended?, os? }).
const ROLES = {
  agent: { name: 'Agent', question: 'Which coding agent does the work?' },
  logins: { name: 'Logins', question: 'Which program spreads runs across your logins?' },
  cleanup: { name: 'Cleanup', question: 'Which program clears what runs leave behind?' },
  resources: { name: 'Resources', question: 'Which program spends credit you already paid for?' },
};

export async function roles(tools, configFile, o) {
  const raw = JSON.parse(readFileSync(configFile, 'utf8'));
  const listed = raw.tools && join(dirname(configFile), raw.tools);
  const own = (listed && existsSync(listed) ? JSON.parse(readFileSync(listed, 'utf8')) : [])
    .filter(t => t.role && (!t.os || t.os === process.platform));
  const all = [
    ...(await tools.list(o)).map(t => ({ id: t.id, name: t.name, role: t.role, recommended: true, installed: t.installed, install: t.command })),
    ...await Promise.all(own.map(async t => {
      const [cmd, ...args] = t.check ?? [t.name, '--version'];
      return { id: t.name, name: t.name, role: t.role, recommended: t.recommended === true, installed: await tools.has({ cmd, args }, o), install: t.install ?? null };
    })),
  ];
  const { companions } = settings(configFile);
  return COMPANIONS.map(role => ({ role, ...ROLES[role], tools: all.filter(t => t.role === role).map(({ role, ...t }) => t), chosen: companions[role] }));
}

// Record the tool chosen for a role (null clears it). The tool must be one the role offers.
export async function choose(tools, configFile, role, tool, o) {
  const view = (await roles(tools, configFile, o)).find(r => r.role === role);
  if (!view) throw httpError(404, 'no such role');
  if (tool !== null && !view.tools.some(t => t.id === tool)) throw httpError(400, `${tool} is not a tool for ${role}`);
  return { ...view, chosen: saveSettings(configFile, { companions: { [role]: tool } }).companions[role] };
}
