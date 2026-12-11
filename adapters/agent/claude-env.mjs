// Finds Claude Code and its login when the engine starts outside the user's terminal. The Mac app and launchd give a bare
// PATH and load nothing of ~/.zshrc, yet the native installer (~/.local/bin), nvm and most `export ANTHROPIC_API_KEY=...`
// lines live there. Every OS call goes through an argument (run, env, home, exists, readdir), so tests pass fakes.
// Nothing here prints or returns a value of the environment: reports carry names only.
import { existsSync, readdirSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { homedir } from 'node:os';
import { exec } from '../exec.mjs';
import { cswapAccounts } from '../accounts/cswap.mjs';
import { KEY_VARS, ROUTING_VARS } from './presets.mjs';
import { CLAUDE_AUTH_TEXT } from '../../src/error-kind.mjs';

export { KEY_VARS, ROUTING_VARS };

const split = p => String(p ?? '').split(delimiter).filter(Boolean);
const START = '__OF_ENV_START__', END = '__OF_ENV_END__';
const SPENT = /hit your (\w+[ -])*limit|usage limit|limit reached|rate.?limit|(weekly|session|5-hour|daily) limit|overloaded/i;
const INSTALL_FIX = 'Install Claude Code: curl -fsSL https://claude.ai/install.sh | bash';

// The user's shell as an interactive login shell (zsh, bash and fish all read their rc files that way), with its environment
// between two markers: an interactive shell prints banners and warnings of its own around them. Stdin is closed. A shell that
// fails or hangs (a slow rc file) gives null, never an error.
export async function shellEnv({ shell, env = process.env, run = exec, timeout = 10_000 } = {}) {
  shell ||= env.SHELL || '/bin/zsh';
  const script = `printf '%s' ${START}; env -0; printf '%s' ${END}`;
  let out;
  try { out = String(await run(shell, ['-ilc', script], { timeout, grace: 1000 })); } catch { return null; }
  const a = out.indexOf(START);
  const b = a < 0 ? -1 : out.indexOf(END, a);
  if (b < 0) return null;
  const vars = {};
  for (const item of out.slice(a + START.length, b).split('\0')) {
    const i = item.indexOf('=');
    if (i > 0) vars[item.slice(0, i)] = item.slice(i + 1);
  }
  return vars;
}

// Newest first: v22.1.0 comes before v22.0.9 and v9.0.0 (a plain sort puts "v9" last).
const parts = s => String(s).match(/\d+/g)?.map(Number) ?? [];
const newestFirst = names => [...names].sort((x, y) => {
  const [p, q] = [parts(x), parts(y)];
  for (let i = 0; i < Math.max(p.length, q.length); i++) if ((p[i] ?? 0) !== (q[i] ?? 0)) return (q[i] ?? 0) - (p[i] ?? 0);
  return 0;
});
const list = (readdir, dir) => { try { return readdir(dir); } catch { return []; } };

// Every place a `claude` may sit, in the order to try: PATH, the folders installers use, then the CLI that ships inside the
// Claude desktop app (it shares that app's login). source says which: 'path', 'known' or 'desktop'.
function candidates({ env, home, exists, readdir, os }) {
  const out = split(env.PATH).map(d => ({ path: join(d, 'claude'), source: 'path' }));
  const nvm = join(home, '.nvm/versions/node');
  const spots = [
    join(home, '.local/bin'), join(home, '.claude/local'), '/opt/homebrew/bin', '/usr/local/bin', join(home, '.npm-global/bin'),
    join(home, '.volta/bin'), join(home, '.bun/bin'), join(home, 'Library/pnpm'), join(home, '.local/share/pnpm'),
    join(home, '.asdf/shims'), join(home, '.local/share/mise/shims'),
    ...newestFirst(list(readdir, nvm)).slice(0, 1).map(v => join(nvm, v, 'bin')),
  ];
  out.push(...spots.map(d => ({ path: join(d, 'claude'), source: 'known' })));
  if (os === 'darwin') {
    const base = join(home, 'Library/Application Support/Claude/claude-code');
    for (const v of newestFirst(list(readdir, base))) {
      for (const hash of list(readdir, join(base, v))) out.push({ path: join(base, v, hash, 'claude.app/Contents/MacOS/claude'), source: 'desktop' });
    }
  }
  return out.filter(c => exists(c.path));
}

// The first `claude` that runs. A file that is there is not enough: an old npm global or an asdf shim with no version set
// exists and fails, so each candidate must answer `--version` (5 s). Of the ones that run, the first with the `auth`
// command wins over an older one without it (that one is the fallback). Returns { path, source, version, auth } or null.
export async function findClaude({ env = process.env, home = homedir(), exists = existsSync, readdir = readdirSync, os = process.platform, run = exec } = {}) {
  let old = null;
  const seen = new Set();
  for (const c of candidates({ env, home, exists, readdir, os })) {
    if (seen.has(c.path)) continue;
    seen.add(c.path);
    let version;
    try { version = String(await run(c.path, ['--version'], { timeout: 5000, env })).match(/\d+\.\d+\.\d+\S*/)?.[0] ?? ''; } catch { continue; }
    let auth = false;
    try { auth = /\bstatus\b/.test(String(await run(c.path, ['auth', '--help'], { timeout: 5000, env }))); } catch {}
    const found = { ...c, version: version || null, auth };
    if (auth) return found;
    old ??= found;
  }
  return old;
}

// Puts the folder of a found claude first on PATH when `claude` by name would not reach it (a broken shim ahead of it counts).
export function putOnPath(env, found, exists = existsSync) {
  if (!found) return;
  const first = split(env.PATH).find(d => exists(join(d, 'claude')));
  const dir = join(found.path, '..');
  if (first !== dir) env.PATH = [dir, ...split(env.PATH)].join(delimiter);
}

// What `claude auth status` says, as an object: it prints JSON, exits 1 when logged out and still prints the JSON, and the
// runner keeps stdout on its error. null: no JSON came (an old CLI with no `auth`, a hang). The email in it is never read on.
async function authStatus(path, { run, env }) {
  let out;
  try { out = await run(path, ['auth', 'status'], { timeout: 20_000, env }); } catch (e) { out = e?.out; }
  try {
    const s = JSON.parse(String(out));
    return typeof s?.loggedIn === 'boolean' ? s : null;
  } catch { return null; }
}

const onPath = (env, name = 'claude', exists = existsSync) => split(env.PATH).some(d => exists(join(d, name)));

// Makes env ready for Claude Code, in place, and says what it did (names only, never a value).
//   a. A GUI or launchd start (no terminal) or a missing claude: read the user's shell once. Add its PATH folders and its
//      routing variables (config folder, gateway, Bedrock, proxy) where env has none.
//   b. Still no claude on PATH: find it in the usual places and put its folder first, so `claude` and `cswap run <n> -- claude`
//      both resolve by name.
//   c. The Keychain: the Mac app stores a pasted key there.
//   d. The shell's keys come last and only when needed. An ANTHROPIC_API_KEY in .zshrc would silently move a subscription
//      user's `claude -p` runs to API billing, so they are imported only when Claude says logged out, or a gateway is set
//      (ANTHROPIC_BASE_URL) and no token goes with it.
export async function prepareClaudeEnv({ env = process.env, run = exec, home = homedir(), platform, isTTY = process.stdout.isTTY, exists = existsSync, readdir = readdirSync, os = process.platform } = {}) {
  const imported = [];
  const take = (from, names) => { for (const k of names) if (!env[k] && from[k]) { env[k] = from[k]; imported.push(k); } };
  let shell = null, shellRead = false;
  if (!isTTY || !onPath(env, 'claude', exists)) {
    shell = await shellEnv({ env, run });
    shellRead = !!shell;
    if (shell) {
      const have = split(env.PATH);
      const add = split(shell.PATH).filter(d => !have.includes(d));
      if (add.length) env.PATH = [...have, ...add].join(delimiter);
      take(shell, ROUTING_VARS);
    }
  }
  const found = await findClaude({ env, home, exists, readdir, os, run });
  putOnPath(env, found, exists);
  if (!platform) platform = (await import('../platform/index.mjs')).createPlatform({ env, home, run });
  for (const k of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) {
    const had = !!env[k];
    if (await platform.envSecret(k) && !had) imported.push(k);
  }
  if (shell && found && KEY_VARS.some(k => !env[k] && shell[k])) {
    const gateway = env.ANTHROPIC_BASE_URL && !KEY_VARS.some(k => env[k]);
    if (gateway || !(await authStatus(found.path, { run, env }))?.loggedIn) take(shell, KEY_VARS);
  }
  return { path: found?.path ?? null, source: found?.source ?? null, shellRead, imported };
}

const HOW = {
  'claude.ai': 'your Claude account', console: 'an Anthropic Console account', api_key: 'an Anthropic API key',
  oauth_token: 'a Claude token', third_party: "your company's cloud (Bedrock or Vertex)",
};

// One real call, the proof that a login works (a token can be set and dead): a one-turn question to the small model.
// Fails with the first line of what the CLI said, never an email address.
async function liveCall(cmd, head, { run, env }) {
  const args = [...head, '-p', 'Reply with the word OK.', '--max-turns', '1', '--model', 'haiku', '--output-format', 'json'];
  let out, err = null;
  try { out = String(await run(cmd, args, { timeout: 90_000, env })); } catch (e) { out = String(e?.out ?? ''); err = e; }
  let said = '';
  try { const r = JSON.parse(out); if (r?.is_error || err) said = String(r?.result ?? ''); else return null; } catch { if (!err) return 'no answer'; }
  const line = (said || out || err?.message || 'no answer').split('\n').map(l => l.trim()).find(Boolean) ?? 'no answer';
  return line.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '').trim().slice(0, 200) || 'no answer';
}

// The one answer the Mac app and `outcome-factory claude --json` read; keep these field names. works and error are null
// unless check is on: then a logged-in answer is proven by one real call.
export async function claudeStatus({ env = process.env, run = exec, home = homedir(), exists = existsSync, readdir = readdirSync, os = process.platform, cswap = cswapAccounts, check = false } = {}) {
  const out = { found: false, path: null, version: null, source: null, auth: false, loggedIn: false, method: null, how: null, logins: null, next: null, fix: null, works: null, error: null };
  const found = await findClaude({ env, home, exists, readdir, os, run });
  if (!found) return { ...out, next: 'install', fix: INSTALL_FIX };
  Object.assign(out, { found: true, path: found.path, source: found.source, version: found.version });
  const s = await authStatus(found.path, { run, env });
  if (!s) {
    // No JSON: an old CLI that has no `auth` (update it), or a CLI that failed to answer (say the same, update fixes both).
    return { ...out, next: 'update', fix: 'Update Claude Code: claude update' };
  }
  out.auth = true;
  let wrap = [found.path];
  if (s.loggedIn) {
    const method = Object.hasOwn(HOW, s.authMethod) ? s.authMethod : null;
    Object.assign(out, { loggedIn: true, method, how: HOW[method] ?? 'a Claude login' });
  } else {
    // Logged out here, but a pool of logins (claude-swap) is the engine's way in: it runs each job as one of them.
    const accounts = await cswap({ run: (c, a, o) => run(c, a, { ...o, env }) });
    if (!accounts) return { ...out, method: 'none', next: 'login', fix: 'Sign in: outcome-factory claude login' };
    Object.assign(out, { loggedIn: true, method: 'cswap', how: `claude-swap (${accounts.length} logins)`, logins: accounts.length });
    wrap = accounts[0].wrap;
  }
  if (!check) return out;
  const error = await liveCall(wrap[0], wrap.slice(1), { run, env });
  if (!error) return { ...out, works: true };
  // A plan limit that resets is a login that works and is spent for now: connected, and the engine waits it out (or moves to
  // another login). An empty credit balance is no such thing: it needs the person, so it stays a failure.
  if (SPENT.test(error)) return { ...out, works: true, error };
  const signedOut = CLAUDE_AUTH_TEXT.test(error);
  return { ...out, works: false, error, loggedIn: !signedOut, ...(signedOut ? { next: 'login', fix: 'Sign in: outcome-factory claude login' } : { fix: error }) };
}
