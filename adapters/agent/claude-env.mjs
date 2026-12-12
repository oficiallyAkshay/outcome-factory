// Finds Claude Code and its login when the engine starts outside the user's terminal. The Mac app and launchd give a bare
// PATH and load nothing of ~/.zshrc, yet the native installer (~/.local/bin), nvm and most `export ANTHROPIC_API_KEY=...`
// lines live there. Every OS call goes through an argument (run, env, home, exists, readdir), so tests pass fakes.
// Nothing here prints or returns a value of the environment: reports carry names only.
import { existsSync, readdirSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { homedir } from 'node:os';
import { exec } from '../exec.mjs';
import { cswapAccounts } from '../accounts/cswap.mjs';
import { KEY_VARS, PRESETS, isClaudeVar, childEnv } from './presets.mjs';
import { holdToken, TOKEN_VAR } from '../../src/secrets.mjs';
import { CLAUDE_AUTH_TEXT, CLAUDE_CREDIT_TEXT, LIMIT_TEXT } from '../../src/error-kind.mjs';

export { KEY_VARS };

const split = p => String(p ?? '').split(delimiter).filter(Boolean);
const START = '__OF_ENV_START__', END = '__OF_ENV_END__';
// What a failed model choice says: a model the account may not use, or one that does not exist (the live check then asks with no --model).
const MODEL_TEXT = /model.{0,60}(not found|not_found|does not exist|not available|not supported|access|denied|unavailable)|(not found|access|denied|unavailable).{0,60}model|issue with the selected model|invalid model/i;
const RECHECK = 5 * 60_000;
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
    ...newestFirst(list(readdir, nvm)).map(v => join(nvm, v, 'bin')), // every version, newest first: claude sits in the one it was installed under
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
    // An npm install is `#!/usr/bin/env node`: node must be found, so each candidate runs with its own folder first on PATH.
    const own = { ...env, PATH: [join(c.path, '..'), ...split(env.PATH)].join(delimiter) };
    let version;
    try { version = String(await run(c.path, ['--version'], { timeout: 5000, env: own })).match(/\d+\.\d+\.\d+\S*/)?.[0] ?? ''; } catch { continue; }
    let auth = false;
    try { auth = /\bstatus\b/.test(String(await run(c.path, ['auth', '--help'], { timeout: 5000, env: own }))); } catch {}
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
// runner keeps stdout on its error. null: no JSON came (an old CLI with no `auth`, a hang): the login is UNKNOWN, never "out".
// The email in it is never read on. bare: the child sees exactly `env`, the way an agent run does.
async function authStatus(path, { run, env }) {
  let out;
  try { out = await run(path, ['auth', 'status'], { timeout: 20_000, env, bare: true }); } catch (e) { out = e?.out; }
  try {
    const s = JSON.parse(String(out));
    return typeof s?.loggedIn === 'boolean' ? s : null;
  } catch { return null; }
}

const onPath = (env, name = 'claude', exists = existsSync) => split(env.PATH).some(d => exists(join(d, name)));

// The keys read from the user's shell, kept OUT of process.env. An ANTHROPIC_API_KEY in .zshrc moves `claude -p` to API billing
// for a subscription user, and once in process.env it would stay there after the user signs in. So each agent call decides
// (sideKeys): the key goes to the child only while Claude says signed out, from a status cached for 5 minutes.
const side = { keys: {}, loggedIn: undefined, at: 0 };
export const rememberKeys = (keys = {}) => { side.keys = { ...keys }; side.loggedIn = undefined; side.at = 0; };
export const authLost = () => { side.at = 0; }; // an auth failure: the next call asks again at once

// The side-table keys a call with `env` (the child's, built by childEnv) takes: none while Claude is signed in, or when it
// cannot tell, or when a key is already in env (the Keychain's is the user's explicit choice and wins as it always did).
export async function sideKeys({ env, run = exec, path = 'claude', now = Date.now, fresh = false } = {}) {
  if (!side.keys.ANTHROPIC_API_KEY || env.ANTHROPIC_API_KEY) return {};
  if (fresh || now() - side.at >= RECHECK) {
    side.loggedIn = (await authStatus(path, { run, env }))?.loggedIn;
    side.at = now();
  }
  return side.loggedIn === false ? { ANTHROPIC_API_KEY: side.keys.ANTHROPIC_API_KEY } : {};
}

// Makes env ready for Claude Code, in place, and says what it did (names only, never a value).
//   a. A GUI or launchd start (no terminal) or a missing claude: read the user's shell once. Add its PATH folders and the
//      variables Claude Code reads to reach Claude (isClaudeVar: config folder, gateway, Bedrock, Vertex, Foundry, proxy) where env has none.
//   b. Still no claude on PATH: find it in the usual places and put its folder first, so `claude` and `cswap run <n> -- claude`
//      both resolve by name.
//   c. The Keychain: the Mac app stores a pasted key there. It is the user's explicit choice and stays in env.
//   d. The shell's setup token (CLAUDE_CODE_OAUTH_TOKEN) is a login of its own and comes always; ANTHROPIC_AUTH_TOKEN when a
//      gateway is set. The shell's ANTHROPIC_API_KEY never enters env: it waits in a side table (sideKeys).
//   e. The shell's 1Password service account token is held aside for vault reads (src/secrets.mjs holdToken), never in env.
export async function prepareClaudeEnv({ env = process.env, run = exec, home = homedir(), platform, isTTY = process.stdout.isTTY, exists = existsSync, readdir = readdirSync, os = process.platform } = {}) {
  const imported = [], held = [];
  rememberKeys(); // this start's truth: keys of an earlier start are gone
  holdToken(null);
  const take = (from, names) => { for (const k of names) if (!env[k] && from[k]) { env[k] = from[k]; imported.push(k); } };
  let shell = null, shellRead = false;
  if (!isTTY || !onPath(env, 'claude', exists)) {
    shell = await shellEnv({ env, run });
    shellRead = !!shell;
    if (shell) {
      const have = split(env.PATH);
      const add = split(shell.PATH).filter(d => !have.includes(d));
      if (add.length) env.PATH = [...have, ...add].join(delimiter);
      take(shell, Object.keys(shell).filter(k => isClaudeVar(k) && !KEY_VARS.includes(k)));
    }
  }
  const found = await findClaude({ env, home, exists, readdir, os, run });
  putOnPath(env, found, exists);
  if (!platform) platform = (await import('../platform/index.mjs')).createPlatform({ env, home, run });
  for (const k of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) {
    const had = !!env[k];
    if (await platform.envSecret(k) && !had) imported.push(k);
  }
  if (shell) {
    take(shell, ['CLAUDE_CODE_OAUTH_TOKEN']);
    if (env.ANTHROPIC_BASE_URL) take(shell, ['ANTHROPIC_AUTH_TOKEN']);
    holdToken(shell[TOKEN_VAR]); // the 1Password service account token a code step's vault read needs (src/secrets.mjs)
    if (shell.ANTHROPIC_API_KEY && !env.ANTHROPIC_API_KEY) { rememberKeys({ ANTHROPIC_API_KEY: shell.ANTHROPIC_API_KEY }); held.push('ANTHROPIC_API_KEY'); }
  }
  return { path: found?.path ?? null, source: found?.source ?? null, shellRead, imported, held };
}

const HOW = {
  'claude.ai': 'your Claude account', console: 'an Anthropic Console account', api_key: 'an Anthropic API key',
  oauth_token: 'a Claude token', third_party: "your company's cloud (Bedrock or Vertex)",
};

// One real call, the proof that a login works (a token can be set and dead): a one-turn question. The model is the agent's
// own when known (a small one by default; none for a company cloud or gateway, whose names differ). A model the account may
// not use is asked again once with no --model. Fails with the first line of what the CLI said, never an email address.
async function liveCall(cmd, head, { run, env, model }) {
  const ask = async m => {
    const args = [...head, '-p', 'Reply with the word OK.', '--max-turns', '1', ...(m ? ['--model', m] : []), '--output-format', 'json'];
    let out, err = null;
    try { out = String(await run(cmd, args, { timeout: 90_000, env, bare: true })); } catch (e) { out = String(e?.out ?? ''); err = e; }
    let said = '';
    try { const r = JSON.parse(out); if (r?.is_error || err) said = String(r?.result ?? ''); else return null; } catch { if (!err) return 'no answer'; }
    const line = (said || out || err?.message || 'no answer').split('\n').map(l => l.trim()).find(Boolean) ?? 'no answer';
    return line.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '').trim().slice(0, 200) || 'no answer';
  };
  const first = await ask(model);
  return first && model && MODEL_TEXT.test(first) && !CLAUDE_AUTH_TEXT.test(first) ? { error: await ask(null), model: first } : { error: first };
}

// What a failed live call was: auth (signed out), credit (empty balance: needs a person), limit (a plan that resets: still
// connected), model (a model the account cannot use) or other.
const kindOfError = e => (CLAUDE_AUTH_TEXT.test(e) ? 'auth' : CLAUDE_CREDIT_TEXT.test(e) ? 'credit' : LIMIT_TEXT.test(e) ? 'limit' : MODEL_TEXT.test(e) ? 'model' : 'other');

const LOGIN_FIX = 'Sign in: outcome-factory claude login';
const CREDIT_FIX = 'Your Anthropic credit balance is empty. Add credit, or sign in with your Claude plan.';
const UPDATE_FIX = 'Update Claude Code: claude update (runs work meanwhile if it is signed in)';

// The one answer the Mac app and `outcome-factory claude --json` read; keep these field names. works, error and kind are null
// unless check is on: then a logged-in answer is proven by one real call. kind: "auth" | "limit" | "credit" | "model" | "other",
// or null when the call worked and nothing was hit (or no call was made). A plan limit stays works true with kind "limit".
// loggedIn is null when Claude cannot say (an old CLI with no `auth`). Every call here sees the environment an agent run sees
// (childEnv, and the shell's API key only while signed out), so the check tests what runs.
export async function claudeStatus({ env = process.env, run = exec, home = homedir(), exists = existsSync, readdir = readdirSync, os = process.platform, cswap = cswapAccounts, check = false, model = null } = {}) {
  const out = { found: false, path: null, version: null, source: null, auth: false, loggedIn: false, method: null, how: null, logins: null, next: null, fix: null, works: null, error: null, kind: null };
  const found = await findClaude({ env, home, exists, readdir, os, run });
  if (!found) return { ...out, next: 'install', fix: INSTALL_FIX };
  Object.assign(out, { found: true, path: found.path, source: found.source, version: found.version });
  const spec = PRESETS['claude-code'];
  let child = childEnv(spec, env);
  let s = await authStatus(found.path, { run, env: child });
  if (!s) {
    // No JSON: an old CLI that has no `auth`, or a CLI that failed to answer. The login is unknown, not out: runs may work.
    return { ...out, loggedIn: null, next: 'update', fix: UPDATE_FIX };
  }
  out.auth = true;
  let wrap = [found.path];
  if (!s.loggedIn) {
    // Logged out here, but a pool of logins (claude-swap) is the engine's way in: it runs each job as one of them.
    const accounts = await cswap({ run: (c, a, o) => run(c, a, { ...o, env }) });
    if (accounts) {
      Object.assign(out, { loggedIn: true, method: 'cswap', how: `claude-swap (${accounts.length} logins)`, logins: accounts.length });
      wrap = accounts[0].wrap;
    } else {
      // Else the API key the engine read from the shell: runs add it exactly while Claude is signed out, so the status does too.
      const keys = await sideKeys({ env: child, run, path: found.path, fresh: true });
      const withKey = keys.ANTHROPIC_API_KEY ? await authStatus(found.path, { run, env: { ...child, ...keys } }) : null;
      if (!withKey?.loggedIn) return { ...out, method: 'none', next: 'login', fix: LOGIN_FIX, ...(check && { kind: 'auth' }) };
      child = { ...child, ...keys }; s = withKey;
    }
  }
  if (s.loggedIn) {
    const method = Object.hasOwn(HOW, s.authMethod) ? s.authMethod : null;
    Object.assign(out, { loggedIn: true, method, how: HOW[method] ?? 'a Claude login' });
  }
  if (!check) return out;
  // A third-party cloud or a gateway names its own models: the call takes the one the CLI is set to.
  const own = out.method === 'third_party' || !!child.ANTHROPIC_BASE_URL ? null : model || 'haiku';
  const { error, model: wrong } = await liveCall(wrap[0], wrap.slice(1), { run, env: child, model: own });
  if (!error) return wrong ? { ...out, works: true, error: wrong, kind: 'model' } : { ...out, works: true };
  const kind = kindOfError(error);
  // A plan limit that resets is a login that works and is spent for now: connected, and the engine waits it out (or moves to
  // another login). An empty credit balance is no such thing: it needs the person, so it stays a failure.
  if (kind === 'limit') return { ...out, works: true, error, kind };
  return { ...out, works: false, error, kind, loggedIn: kind !== 'auth', ...(kind === 'auth' ? { next: 'login', fix: LOGIN_FIX } : { fix: kind === 'credit' ? CREDIT_FIX : error }) };
}
