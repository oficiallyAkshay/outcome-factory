// Claude Code's PATH and login on a bare GUI or launchd start. Every OS call is a fake: the real claude never runs here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shellEnv, findClaude, prepareClaudeEnv, claudeStatus, sideKeys, rememberKeys, authLost, KEY_VARS } from '../adapters/agent/claude-env.mjs';
import { PRESETS, isClaudeVar, claudeVars, childEnv } from '../adapters/agent/presets.mjs';
import { isShortFault, isRateFault, classify } from '../src/error-kind.mjs';
import { doctor } from '../src/setup.mjs';

const HOME = '/srv/u';
const S = '__OF_ENV_START__', E = '__OF_ENV_END__';
const dump = vars => `${S}${Object.entries(vars).map(([k, v]) => `${k}=${v}\0`).join('')}${E}`;
const fs = files => ({ exists: p => files.includes(p), readdir: d => { const n = d.endsWith('/') ? d : `${d}/`; return [...new Set(files.filter(f => f.startsWith(n)).map(f => f.slice(n.length).split('/')[0]))]; } });
const pick = ({ path, source }) => ({ path, source });
const json = o => JSON.stringify({ email: ['x', 'noreply.invalid'].join('@'), configDirectory: '/c', ...o });
const good = async () => '2.1.341 (Claude Code)'; // a runner under which every candidate works
const coded = (code, out) => Object.assign(new Error(`claude exited ${code}`), { code, out, err: '' });

// A fake runner: `claude` answers --version and `auth status`, the shell answers its environment, cswap lists its logins.
function runner({ status, shell, cswap, version = '2.1.341 (Claude Code)' } = {}) {
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push([cmd, ...args]);
    if (/zsh|bash|fish/.test(cmd)) { if (!shell) throw new Error('no shell'); return shell; }
    if (cmd === 'cswap') { if (!cswap) throw new Error('ENOENT'); return JSON.stringify({ accounts: cswap }); }
    if (args[0] === '--version') return `${version}\n`;
    if (args[0] === 'auth' && args[1] === '--help') { if (status === 'old') throw coded(1, ''); return 'Commands:\n  login\n  status\n'; }
    if (args[0] === 'auth') {
      if (status === 'old') throw coded(1, '');
      const s = typeof status === 'function' ? status(opts) : status;
      if (s.loggedIn === false) throw coded(1, json(s));
      return json(s);
    }
    throw new Error(`unexpected ${cmd} ${args}`);
  };
  return Object.assign(run, { calls });
}

test('shellEnv reads only between the markers and survives noise, empty values and = in values', async () => {
  const out = `Last login: today\nzsh: no tty\n${dump({ PATH: '/a:/b', ANTHROPIC_BASE_URL: 'http://h/?a=b', EMPTY: '' })}\nbye\n`;
  const seen = [];
  const v = await shellEnv({ shell: '/bin/zsh', run: async (c, a, o) => (seen.push([c, a, o]), out) });
  assert.deepEqual(v, { PATH: '/a:/b', ANTHROPIC_BASE_URL: 'http://h/?a=b', EMPTY: '' });
  assert.equal(seen[0][0], '/bin/zsh');
  assert.equal(seen[0][1][0], '-ilc');
  assert.match(seen[0][1][1], /env -0/);
  assert.equal(seen[0][2].timeout, 10_000);
});

test('shellEnv takes the shell from SHELL, and gives null on a failure, a timeout or missing markers', async () => {
  let used;
  await shellEnv({ env: { SHELL: '/usr/bin/fish' }, run: async c => ((used = c), dump({})) });
  assert.equal(used, '/usr/bin/fish');
  assert.equal(await shellEnv({ shell: 'sh', run: async () => { throw Object.assign(new Error('timed out'), { timedOut: true }); } }), null);
  assert.equal(await shellEnv({ shell: 'sh', run: async () => 'banner only' }), null);
  assert.equal(await shellEnv({ shell: 'sh', run: async () => `${S}A=1\0` }), null); // no end marker: cut short
});

test('findClaude takes PATH first, then the known spots in order', async () => {
  const path = '/usr/bin:/opt/x';
  assert.deepEqual(pick(await findClaude({ env: { PATH: path }, home: HOME, run: good, ...fs(['/opt/x/claude', `${HOME}/.local/bin/claude`]) })), { path: '/opt/x/claude', source: 'path' });
  assert.deepEqual(pick(await findClaude({ env: { PATH: '/usr/bin' }, home: HOME, run: good, ...fs([`${HOME}/.local/bin/claude`, '/opt/homebrew/bin/claude']) })), { path: `${HOME}/.local/bin/claude`, source: 'known' });
  const order = [`${HOME}/.local/bin`, `${HOME}/.claude/local`, '/opt/homebrew/bin', '/usr/local/bin', `${HOME}/.npm-global/bin`, `${HOME}/.volta/bin`, `${HOME}/.bun/bin`,
    `${HOME}/Library/pnpm`, `${HOME}/.local/share/pnpm`, `${HOME}/.asdf/shims`, `${HOME}/.local/share/mise/shims`];
  for (let i = 0; i < order.length; i++) {
    const found = await findClaude({ env: {}, home: HOME, run: good, ...fs(order.slice(i).map(d => `${d}/claude`)) });
    assert.equal(found.path, `${order[i]}/claude`);
  }
});

test('findClaude takes the newest nvm node, comparing versions as numbers', async () => {
  const files = [`${HOME}/.nvm/versions/node/v9.11.2/bin/claude`, `${HOME}/.nvm/versions/node/v22.14.0/bin/claude`, `${HOME}/.nvm/versions/node/v20.1.0/bin/claude`];
  assert.equal((await findClaude({ env: {}, home: HOME, run: good, ...fs(files) })).path, `${HOME}/.nvm/versions/node/v22.14.0/bin/claude`);
});

test('findClaude falls back to the newest Claude desktop bundle, on macOS only', async () => {
  const at = (v, h) => `${HOME}/Library/Application Support/Claude/claude-code/${v}/${h}/claude.app/Contents/MacOS/claude`;
  const files = [at('2.1.9', 'aaa'), at('2.1.341', 'bbb'), at('2.0.1', 'ccc')];
  assert.deepEqual(pick(await findClaude({ env: {}, home: HOME, os: 'darwin', run: good, ...fs(files) })), { path: at('2.1.341', 'bbb'), source: 'desktop' });
  assert.equal(await findClaude({ env: {}, home: HOME, os: 'linux', run: good, ...fs(files) }), null);
  assert.equal(await findClaude({ env: {}, home: HOME, os: 'darwin', run: good, ...fs([]) }), null);
});

test('findClaude skips a broken shim and tries the next candidate, with a 5 s limit on --version', async () => {
  const files = ['/shim/claude', `${HOME}/.local/bin/claude`];
  const seen = [];
  const run = async (c, a, o) => { seen.push([c, o.timeout]); if (c === '/shim/claude') throw coded(1, ''); return a[1] === '--help' ? 'status' : '2.1.341'; };
  const f = await findClaude({ env: { PATH: '/shim' }, home: HOME, run, ...fs(files) });
  assert.deepEqual(pick(f), { path: `${HOME}/.local/bin/claude`, source: 'known' });
  assert.equal(seen[0][1], 5000);
  const dead = async () => { throw coded(1, ''); };
  assert.equal(await findClaude({ env: { PATH: '/shim' }, home: HOME, run: dead, ...fs(files) }), null);
});

test('findClaude prefers a claude with the auth command over an older one without it', async () => {
  const files = ['/old/claude', '/new/claude'];
  const run = async (c, a) => { if (a[0] === 'auth') { if (c === '/old/claude') throw coded(1, ''); return 'login status'; } return c === '/old/claude' ? '1.0.3' : '2.1.341'; };
  const f = await findClaude({ env: { PATH: '/old:/new' }, home: HOME, run, ...fs(files) });
  assert.deepEqual([f.path, f.version, f.auth], ['/new/claude', '2.1.341', true]);
  const onlyOld = await findClaude({ env: { PATH: '/old' }, home: HOME, run, ...fs(files) });
  assert.deepEqual([onlyOld.path, onlyOld.auth], ['/old/claude', false]);
});

const KEYCHAIN = { envSecret: async () => false };

test('prepareClaudeEnv merges the shell PATH, copies routing variables, and reports names only', async () => {
  const env = { PATH: '/usr/bin:/bin', ANTHROPIC_MODEL: 'mine' };
  const shell = dump({ PATH: `/usr/bin:${HOME}/.local/bin:/x/nvm/bin`, ANTHROPIC_BASE_URL: 'http://secret-gateway', ANTHROPIC_MODEL: 'theirs', CLAUDE_CONFIG_DIR: '/cfg', HOME: '/h', FOO: 'bar' });
  const run = runner({ shell, status: { loggedIn: true, authMethod: 'claude.ai' } });
  const r = await prepareClaudeEnv({ env, run, home: HOME, platform: KEYCHAIN, isTTY: false, os: 'linux', ...fs([`${HOME}/.local/bin/claude`]) });
  assert.equal(env.PATH, `/usr/bin:/bin:${HOME}/.local/bin:/x/nvm/bin`);
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://secret-gateway');
  assert.equal(env.ANTHROPIC_MODEL, 'mine'); // never over a value this environment has
  assert.equal(env.CLAUDE_CONFIG_DIR, '/cfg');
  assert.equal(env.FOO, undefined); // only the listed variables
  assert.deepEqual(r, { path: `${HOME}/.local/bin/claude`, source: 'path', shellRead: true, imported: ['ANTHROPIC_BASE_URL', 'CLAUDE_CONFIG_DIR'], held: [] });
  assert.ok(!JSON.stringify(r).includes('secret-gateway'));
});

test('prepareClaudeEnv puts the folder of a known or desktop claude first on PATH', async () => {
  const env = { PATH: '/usr/bin' };
  const r = await prepareClaudeEnv({ env, run: runner({}), home: HOME, platform: KEYCHAIN, isTTY: false, os: 'linux', ...fs([`${HOME}/.local/bin/claude`]) });
  assert.equal(env.PATH, `${HOME}/.local/bin:/usr/bin`);
  assert.deepEqual([r.source, r.shellRead], ['known', false]); // a shell that failed is tolerated
  const mac = { PATH: '/usr/bin' };
  const bundle = `${HOME}/Library/Application Support/Claude/claude-code/2.1.341/h/claude.app/Contents/MacOS/claude`;
  const d = await prepareClaudeEnv({ env: mac, run: runner({}), home: HOME, platform: KEYCHAIN, isTTY: true, os: 'darwin', ...fs([bundle]) });
  assert.equal(d.source, 'desktop');
  assert.ok(mac.PATH.startsWith(`${HOME}/Library/Application Support/Claude/claude-code/2.1.341/h/claude.app/Contents/MacOS:`));
});

test('prepareClaudeEnv leaves a terminal with claude on PATH alone', async () => {
  const env = { PATH: '/opt/x' };
  const run = runner({});
  const r = await prepareClaudeEnv({ env, run, home: HOME, platform: KEYCHAIN, isTTY: true, os: 'linux', ...fs(['/opt/x/claude']) });
  assert.ok(!run.calls.some(c => /zsh|bash|fish/.test(c[0]))); // no shell read for a terminal that has claude
  assert.deepEqual(r, { path: '/opt/x/claude', source: 'path', shellRead: false, imported: [], held: [] });
});

test('prepareClaudeEnv keeps the shell API key out of the environment, in a side table the agent call reads', async () => {
  const shell = dump({ PATH: '/usr/bin', ANTHROPIC_API_KEY: 'key-shell', CLAUDE_CODE_OAUTH_TOKEN: 'tok' });
  const base = { home: HOME, platform: KEYCHAIN, isTTY: false, os: 'linux', ...fs([`${HOME}/.local/bin/claude`]) };
  const env = { PATH: '/usr/bin' };
  const r = await prepareClaudeEnv({ env, run: runner({ shell, status: { loggedIn: true, authMethod: 'claude.ai' } }), ...base });
  assert.equal(env.ANTHROPIC_API_KEY, undefined); // never in process.env: it would stay there after the person signs in
  assert.deepEqual([r.imported, r.held], [['CLAUDE_CODE_OAUTH_TOKEN'], ['ANTHROPIC_API_KEY']]); // the setup token is a login of its own, always imported
  assert.ok(!JSON.stringify(r).includes('key-shell'));
});

test('sideKeys gives the shell key only while Claude is signed out, from a status cached 5 minutes, refreshed at once after an auth failure', async () => {
  rememberKeys({ ANTHROPIC_API_KEY: 'key-shell' });
  let loggedIn = false, asked = 0, t = 1_000_000;
  const run = async (c, a) => { asked++; if (a[1] !== 'status') throw new Error('x'); const o = JSON.stringify({ loggedIn, authMethod: loggedIn ? 'claude.ai' : 'none' }); if (!loggedIn) throw coded(1, o); return o; };
  const ask = () => sideKeys({ env: { PATH: '/p' }, run, now: () => t });
  assert.deepEqual(await ask(), { ANTHROPIC_API_KEY: 'key-shell' }); // signed out: the key serves
  t += 60_000; loggedIn = true;
  assert.deepEqual([await ask(), asked], [{ ANTHROPIC_API_KEY: 'key-shell' }, 1]); // the person signed in, but the status is 1 minute old
  t += 5 * 60_000;
  assert.deepEqual([await ask(), asked], [{}, 2]); // 5 minutes on: asked again, signed in, no key for ever after
  loggedIn = false; t += 1000;
  assert.deepEqual([await ask(), asked], [{}, 2]); // cached
  authLost();
  assert.deepEqual([await ask(), asked], [{ ANTHROPIC_API_KEY: 'key-shell' }, 3]); // an auth failure asks at once
  assert.deepEqual(await sideKeys({ env: { PATH: '/p', ANTHROPIC_API_KEY: 'key-keychain' }, run, now: () => t }), {}); // the Keychain's key is already in env and wins
  rememberKeys();
  assert.deepEqual(await ask(), {});
});

test('sideKeys never gives a key when the login is unknown (an old CLI, no JSON)', async () => {
  rememberKeys({ ANTHROPIC_API_KEY: 'key-shell' });
  assert.deepEqual(await sideKeys({ env: {}, run: async () => 'Unknown command: auth', now: () => 1 }), {});
  rememberKeys();
});

test('claudeStatus reports the way the engine signs in: with the shell key while signed out, with the login once signed in', async () => {
  rememberKeys({ ANTHROPIC_API_KEY: 'key-shell' });
  let native = false;
  const run = async (c, a, o) => {
    if (a[0] === '--version') return '2.1.341';
    if (a[0] === 'auth' && a[1] === '--help') return 'login status';
    if (a[0] === 'auth') { const m = native ? 'claude.ai' : o.env.ANTHROPIC_API_KEY ? 'api_key' : null; const j = JSON.stringify({ loggedIn: !!m, authMethod: m ?? 'none' }); if (!m) throw coded(1, j); return j; }
    throw new Error(`unexpected ${a}`);
  };
  const out = await claudeStatus({ ...here, run, cswap: async () => null });
  assert.deepEqual([out.loggedIn, out.method], [true, 'api_key']);
  native = true;
  const inn = await claudeStatus({ ...here, run, cswap: async () => null });
  assert.deepEqual([inn.loggedIn, inn.method], [true, 'claude.ai']);
  rememberKeys();
});

test('prepareClaudeEnv imports the shell keys for a gateway with no token, without asking Claude', async () => {
  const shell = dump({ PATH: '/usr/bin', ANTHROPIC_BASE_URL: 'http://gw', ANTHROPIC_AUTH_TOKEN: 'gw-token' });
  const env = { PATH: '/usr/bin' };
  const run = runner({ shell, status: { loggedIn: true, authMethod: 'claude.ai' } });
  const r = await prepareClaudeEnv({ env, run, home: HOME, platform: KEYCHAIN, isTTY: false, os: 'linux', ...fs([`${HOME}/.local/bin/claude`]) });
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'gw-token');
  assert.deepEqual(r.imported, ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN']);
  assert.ok(!run.calls.some(c => c[2] === 'status'));
});

test('prepareClaudeEnv asks the platform for the stored keys and names what it filled', async () => {
  const env = { PATH: '/usr/bin' };
  const asked = [];
  const platform = { envSecret: async k => { asked.push(k); if (k === 'ANTHROPIC_API_KEY') env[k] = 'from-keychain'; return k === 'ANTHROPIC_API_KEY'; } };
  const r = await prepareClaudeEnv({ env, run: runner({}), home: HOME, platform, isTTY: false, os: 'linux', ...fs([`${HOME}/.local/bin/claude`]) });
  assert.deepEqual(asked, ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']);
  assert.deepEqual(r.imported, ['ANTHROPIC_API_KEY']);
});

const here = { env: { PATH: '/p' }, home: HOME, os: 'linux', ...fs(['/p/claude']) };

test('claudeStatus: claude missing says install', async () => {
  const s = await claudeStatus({ env: { PATH: '/nowhere' }, run: runner({}), home: HOME, os: 'linux', ...fs([]) });
  assert.deepEqual(s, { found: false, path: null, version: null, source: null, auth: false, loggedIn: false, method: null, how: null, logins: null, next: 'install', fix: 'Install Claude Code: curl -fsSL https://claude.ai/install.sh | bash', works: null, error: null, kind: null });
});

test('claudeStatus: an old CLI with no auth command says update', async () => {
  const s = await claudeStatus({ ...here, run: runner({ status: 'old', version: '1.0.3 (Claude Code)' }) });
  // No JSON is no answer: the login is unknown (null), not out; runs work meanwhile if it is signed in.
  assert.deepEqual([s.found, s.version, s.auth, s.loggedIn, s.next, s.fix], [true, '1.0.3', false, null, 'update', 'Update Claude Code: claude update (runs work meanwhile if it is signed in)']);
});

test('claudeStatus: logged out says sign in', async () => {
  const s = await claudeStatus({ ...here, run: runner({ status: { loggedIn: false, authMethod: 'none' } }) });
  assert.deepEqual([s.auth, s.loggedIn, s.method, s.how, s.next, s.fix], [true, false, 'none', null, 'login', 'Sign in: outcome-factory claude login']);
});

test('claudeStatus names each way of being logged in, and never carries the email', async () => {
  const cases = [
    [{ authMethod: 'claude.ai' }, 'claude.ai', 'your Claude account'],
    [{ authMethod: 'console' }, 'console', 'an Anthropic Console account'],
    [{ authMethod: 'api_key', apiKeySource: 'ANTHROPIC_API_KEY' }, 'api_key', 'an Anthropic API key'],
    [{ authMethod: 'oauth_token' }, 'oauth_token', 'a Claude token'],
    [{ authMethod: 'third_party', apiProvider: 'bedrock' }, 'third_party', "your company's cloud (Bedrock or Vertex)"],
  ];
  for (const [st, method, how] of cases) {
    const s = await claudeStatus({ ...here, run: runner({ status: { loggedIn: true, ...st } }) });
    assert.deepEqual([s.found, s.path, s.version, s.source, s.auth, s.loggedIn, s.method, s.how, s.logins, s.next, s.fix], [true, '/p/claude', '2.1.341', 'path', true, true, method, how, null, null, null]);
    assert.ok(!JSON.stringify(s).includes('noreply'));
    assert.deepEqual(Object.keys(s), ['found', 'path', 'version', 'source', 'auth', 'loggedIn', 'method', 'how', 'logins', 'next', 'fix', 'works', 'error', 'kind']);
  }
});

test('claudeStatus: logged out with two working claude-swap logins counts as signed in', async () => {
  const ok = n => ({ number: n, usageStatus: 'ok', usage: { fiveHour: { pct: 1 }, sevenDay: { pct: 2 } } });
  const out = { status: { loggedIn: false, authMethod: 'none' } };
  const s = await claudeStatus({ ...here, run: runner({ ...out, cswap: [ok(1), ok(2)] }) });
  assert.deepEqual([s.loggedIn, s.method, s.how, s.logins, s.next, s.fix], [true, 'cswap', 'claude-swap (2 logins)', 2, null, null]);
  const one = await claudeStatus({ ...here, run: runner({ ...out, cswap: [ok(1), { number: 2, usageStatus: 'needs login' }] }) });
  assert.deepEqual([one.loggedIn, one.next], [false, 'login']);
});

test('claudeStatus finds the desktop bundle when nothing else has claude', async () => {
  const bundle = `${HOME}/Library/Application Support/Claude/claude-code/2.1.341/h/claude.app/Contents/MacOS/claude`;
  const s = await claudeStatus({ env: { PATH: '/usr/bin' }, home: HOME, os: 'darwin', ...fs([bundle]), run: runner({ status: { loggedIn: true, authMethod: 'claude.ai' } }) });
  assert.deepEqual([s.source, s.path, s.loggedIn], ['desktop', bundle, true]);
});

test('the claude-code preset passes provider variables by prefix, no session variable, and nothing of the engine', () => {
  const env = {
    PATH: '/p', HOME: '/h', ANTHROPIC_API_KEY: 'a', CLAUDE_CODE_OAUTH_TOKEN: 't', ANTHROPIC_AUTH_TOKEN: 'u', CLAUDE_CONFIG_DIR: '/c', ANTHROPIC_BASE_URL: 'b',
    CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_FOUNDRY: '1', CLAUDE_CODE_USE_MANTLE: '1', ANTHROPIC_FOUNDRY_RESOURCE: 'r', AWS_PROFILE: 'p', AWS_BEARER_TOKEN_BEDROCK: 'x',
    CLOUDSDK_CORE_PROJECT: 'g', VERTEX_REGION_CLAUDE_4_5_SONNET: 'us-east5', CLOUD_ML_REGION: 'r', GOOGLE_APPLICATION_CREDENTIALS: '/g', HTTPS_PROXY: 'p', https_proxy: 'p', NODE_EXTRA_CA_CERTS: '/ca', SHELL: '/bin/zsh', XDG_CONFIG_HOME: '/x',
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: '9', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    // a running Claude session, and the engine's own tokens
    CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_SESSION_ID: 's', CLAUDE_CODE_SSE_PORT: '1', CLAUDE_CODE_EXECPATH: '/e', CLAUDE_CODE_HOST_SESSION_ID: 'h', CLAUDE_CODE_USER_EMAIL: 'e', CLAUDE_CODE_ACCOUNT_UUID: 'u', CLAUDE_CODE_CHILD_SESSION: '1',
    LINEAR_API_KEY: 'l', OF_TOKEN: 'o', OF_WEBHOOK_SECRET: 'w', GITHUB_TOKEN: 'g', GH_TOKEN: 'g', WEBHOOK_SECRET: 'w',
  };
  const seen = Object.keys(childEnv(PRESETS['claude-code'], env));
  for (const k of ['PATH', 'HOME', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_MANTLE', 'ANTHROPIC_FOUNDRY_RESOURCE', 'AWS_PROFILE', 'AWS_BEARER_TOKEN_BEDROCK', 'CLOUDSDK_CORE_PROJECT', 'VERTEX_REGION_CLAUDE_4_5_SONNET', 'CLOUD_ML_REGION', 'GOOGLE_APPLICATION_CREDENTIALS', 'HTTPS_PROXY', 'https_proxy', 'NODE_EXTRA_CA_CERTS', 'SHELL', 'XDG_CONFIG_HOME', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC']) assert.ok(seen.includes(k), k);
  for (const k of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_HOST_SESSION_ID', 'CLAUDE_CODE_USER_EMAIL', 'CLAUDE_CODE_ACCOUNT_UUID', 'CLAUDE_CODE_CHILD_SESSION']) assert.ok(!seen.includes(k), `${k} is a session variable`);
  for (const k of ['LINEAR_API_KEY', 'OF_TOKEN', 'OF_WEBHOOK_SECRET', 'GITHUB_TOKEN', 'GH_TOKEN', 'WEBHOOK_SECRET']) assert.ok(!seen.includes(k), `${k} reached the agent`);
  assert.ok(isClaudeVar('AWS_REGION') && !isClaudeVar('OF_AWS') && !isClaudeVar('LINEAR_API_KEY'));
  assert.deepEqual(Object.keys(claudeVars({ ANTHROPIC_MODEL: 'm', FOO: 'x', CLAUDECODE: '1' })), ['ANTHROPIC_MODEL']);
});

test('prepareClaudeEnv takes provider variables by the same rule from the shell, and the gateway token only with a gateway', async () => {
  const shell = dump({ PATH: '/usr/bin', CLAUDE_CODE_USE_FOUNDRY: '1', ANTHROPIC_FOUNDRY_RESOURCE: 'r', CLOUDSDK_CORE_PROJECT: 'g', VERTEX_REGION_X: 'us', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 's', LINEAR_API_KEY: 'lin', OF_TOKEN: 'o', ANTHROPIC_AUTH_TOKEN: 'gw', CLAUDE_CODE_OAUTH_TOKEN: 'tok' });
  const env = { PATH: '/usr/bin' };
  const r = await prepareClaudeEnv({ env, run: runner({ shell, status: { loggedIn: true, authMethod: 'claude.ai' } }), home: HOME, platform: KEYCHAIN, isTTY: false, os: 'linux', ...fs([`${HOME}/.local/bin/claude`]) });
  assert.deepEqual(r.imported, ['CLAUDE_CODE_USE_FOUNDRY', 'ANTHROPIC_FOUNDRY_RESOURCE', 'CLOUDSDK_CORE_PROJECT', 'VERTEX_REGION_X', 'CLAUDE_CODE_OAUTH_TOKEN']);
  for (const k of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'LINEAR_API_KEY', 'OF_TOKEN', 'ANTHROPIC_AUTH_TOKEN']) assert.equal(env[k], undefined, k);
});

test('a logged-out Claude is a machine fault, not a ticket failure', () => {
  for (const t of ['Not logged in · Please run /login', 'OAuth token has expired', 'oauth token expired', 'Invalid bearer token', 'claude: not logged in']) assert.ok(isShortFault(new Error(t)), t);
  for (const t of ['Please sign in again', 'Please log in again', 'Authentication required', 'Failed to authenticate. API Error: 401', 'Invalid auth token', 'OAuth access token is invalid', 'OAuth refresh token is no longer valid', 'OAuth token revoked', 'OAuth token has expired', 'Login expired', 'Your session reached its time limit']) assert.ok(isShortFault(new Error(t)), t);
});

test('doctor gives the agent cli and agent login lines from the Claude status', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-claude-'));
  const cfg = join(dir, 'outcome-factory.json');
  writeFileSync(cfg, JSON.stringify({ adapters: { tracker: { kind: 'local' }, agent: { preset: 'claude-code' } } }));
  const gh = run => async (c, a, o) => (c === 'gh' ? 'ok' : run(c, a, o));
  const ask = async (run, files = ['/p/claude']) => (await doctor(cfg, { run: gh(run), env: { PATH: '/p' }, node: '22.13.0', home: HOME, exists: p => files.includes(p) })).lines.filter(l => l.name.startsWith('agent'));
  const good = await ask(runner({ status: { loggedIn: true, authMethod: 'claude.ai' } }));
  assert.deepEqual(good.map(l => [l.name, l.ok]), [['agent cli', true], ['agent login', true]]);
  assert.match(good[0].detail, /2\.1\.341/);
  assert.match(good[1].detail, /signed in with your Claude account/);
  const out = await ask(runner({ status: { loggedIn: false, authMethod: 'none' } }));
  assert.deepEqual(out.map(l => [l.name, l.ok, l.fix]), [['agent cli', true, undefined], ['agent login', false, 'Sign in: outcome-factory claude login']]);
  const none = await ask(runner({}), []);
  assert.deepEqual(none.map(l => [l.name, l.ok, l.fix]), [['agent cli', false, 'Install Claude Code: curl -fsSL https://claude.ai/install.sh | bash']]);
  const old = await ask(runner({ status: 'old' }));
  // An old CLI is no failure: its login is unknown, and runs work meanwhile if it is signed in.
  assert.deepEqual(old.map(l => [l.name, l.ok, l.fix]), [['agent cli', true, undefined], ['agent login', true, undefined]]);
  assert.match(old[1].detail, /cannot tell.*claude update \(runs work meanwhile if it is signed in\)/);
});

test('doctor keeps the --version check for other agents', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-claude-'));
  const cfg = join(dir, 'outcome-factory.json');
  writeFileSync(cfg, JSON.stringify({ adapters: { tracker: { kind: 'local' }, agent: { preset: 'codex' } } }));
  const r = await doctor(cfg, { run: async () => 'ok', env: {}, node: '22.13.0' });
  assert.deepEqual(r.lines.filter(l => l.name.startsWith('agent')).map(l => [l.name, l.detail]), [['agent cli', 'codex']]);
});

const OKJSON = JSON.stringify({ type: 'result', is_error: false, result: 'OK' });
const live = (answer, status = { loggedIn: true, authMethod: 'claude.ai' }) => {
  const base = runner({ status });
  const run = async (cmd, args, opts) => { if (args.includes('-p')) { run.asked = [cmd, args, opts]; return answer(); } return base(cmd, args, opts); };
  return run;
};

test('claudeStatus without check never makes the real call, and says works is null', async () => {
  const run = live(() => { throw new Error('must not run'); });
  const s = await claudeStatus({ ...here, run });
  assert.deepEqual([s.works, s.error, run.asked], [null, null, undefined]);
});

test('claudeStatus --check proves a login with one real haiku call', async () => {
  const run = live(async () => OKJSON);
  const s = await claudeStatus({ ...here, run, check: true });
  assert.deepEqual([s.works, s.error, s.loggedIn, s.next], [true, null, true, null]);
  assert.deepEqual(run.asked[1], ['-p', 'Reply with the word OK.', '--max-turns', '1', '--model', 'haiku', '--output-format', 'json']);
  assert.equal(run.asked[2].timeout, 90_000);
  assert.equal(s.kind, null);
});

test('claudeStatus --check: a dead login says sign in; any other failure shows its first line; no email', async () => {
  const dead = live(() => { throw coded(1, JSON.stringify({ type: 'result', is_error: true, result: `OAuth token has expired for ${['me', 'noreply.invalid'].join('@')}\nmore` })); });
  const a = await claudeStatus({ ...here, run: dead, check: true });
  assert.deepEqual([a.works, a.loggedIn, a.next, a.fix], [false, false, 'login', 'Sign in: outcome-factory claude login']);
  assert.ok(!a.error.includes('@'));
  const odd = live(() => { throw coded(1, JSON.stringify({ is_error: true, result: 'Credit balance is too low\nsecond line' })); });
  const b = await claudeStatus({ ...here, run: odd, check: true });
  assert.deepEqual([b.works, b.loggedIn, b.next, b.error, b.kind, b.fix], [false, true, null, 'Credit balance is too low', 'credit', 'Your Anthropic credit balance is empty. Add credit, or sign in with your Claude plan.']);
  assert.equal(a.kind, 'auth');
  const soft = live(async () => JSON.stringify({ is_error: true, result: 'Invalid API key · Please run /login' }));
  assert.equal((await claudeStatus({ ...here, run: soft, check: true })).next, 'login');
});

test('claudeStatus --check runs through the first claude-swap login when that is the way in', async () => {
  const ok = n => ({ number: n, usageStatus: 'ok', usage: { fiveHour: { pct: 1 }, sevenDay: { pct: 2 } } });
  const base = runner({ status: { loggedIn: false, authMethod: 'none' }, cswap: [ok(1), ok(2)] });
  const seen = [];
  const run = async (c, a, o) => { if (a.includes('-p')) { seen.push([c, ...a.slice(0, 4)]); return OKJSON; } return base(c, a, o); };
  const s = await claudeStatus({ ...here, run, check: true });
  assert.deepEqual([s.works, seen[0]], [true, ['cswap', 'run', '1', '--', '-p']]);
});

test('doctor --live checks the login with a real call; plain doctor does not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-claude-'));
  const cfg = join(dir, 'outcome-factory.json');
  writeFileSync(cfg, JSON.stringify({ adapters: { tracker: { kind: 'local' }, agent: { preset: 'claude-code' } } }));
  const base = runner({ status: { loggedIn: true, authMethod: 'claude.ai' } });
  const calls = [];
  const run = async (c, a, o) => { if (c === 'gh') return 'ok'; if (a.includes('-p')) { calls.push(1); throw coded(1, JSON.stringify({ is_error: true, result: 'Credit balance is too low' })); } return base(c, a, o); };
  const opts = { run, env: { PATH: '/p' }, node: '22.13.0', home: HOME, exists: p => p === '/p/claude' };
  const plain = (await doctor(cfg, opts)).lines.find(l => l.name === 'agent login');
  assert.deepEqual([plain.ok, calls.length], [true, 0]);
  const withLive = (await doctor(cfg, { ...opts, live: true })).lines.find(l => l.name === 'agent login');
  assert.deepEqual([withLive.ok, withLive.fix], [false, 'Your Anthropic credit balance is empty. Add credit, or sign in with your Claude plan.']);
});

test('the agent looks for claude again when its binary vanished, and tries the call once more', async () => {
  const { cliAgent } = await import('../adapters/agent/cli.mjs');
  const enoent = Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' });
  const result = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'RESULT: {"status":"done","result":"branch-x"}', session_id: 's' });
  let calls = 0, moved = 0;
  const agent = cliAgent({ run: async () => { if (++calls === 1) throw enoent; return `${result}\n`; } }, { relocate: async () => { moved++; return true; } });
  const r = await agent.run({ index: 'i.md', ticket: { id: 'T-1' }, outputs: {} }).catch(e => e);
  assert.equal(calls, 2);
  assert.equal(moved, 1);
  assert.ok(!(r instanceof Error), String(r?.message));
  calls = 0; moved = 0;
  const gone = cliAgent({ run: async () => { calls++; throw enoent; } }, { relocate: async () => { moved++; return false; } });
  const e = await gone.run({ index: 'i.md', ticket: { id: 'T-1' }, outputs: {} }).catch(x => x);
  assert.deepEqual([calls, moved, e.code], [1, 1, 'ENOENT']);
  const twice = cliAgent({ run: async () => { calls++; throw enoent; } }, { relocate: async () => true });
  calls = 0;
  await twice.run({ index: 'i.md', ticket: { id: 'T-1' }, outputs: {} }).catch(() => {});
  assert.equal(calls, 2); // one retry, never a loop
});

test('a spent plan reads as a limit, and a live check on it counts as connected', async () => {
  const { isLimitError } = await import('../adapters/accounts/index.mjs');
  for (const t of ["You've hit your weekly limit · resets Dec 13 at 10am", "You've hit your session limit", 'Claude AI usage limit reached|1700000000']) assert.equal(isLimitError(t), true, t);
  assert.equal(isLimitError('Invalid API key · Please run /login'), false);
});

test('claudeStatus --check: a plan at its limit is connected; its line is kept', async () => {
  const spent = live(() => { throw coded(1, JSON.stringify({ is_error: true, result: "You've hit your weekly limit · resets Dec 13 at 10am" })); });
  const s = await claudeStatus({ ...here, run: spent, check: true });
  assert.deepEqual([s.works, s.loggedIn, s.next, s.kind], [true, true, null, 'limit']);
  assert.match(s.error, /weekly limit/);
});

test('findClaude runs each candidate with its own folder first on PATH, and tries every nvm version, newest first', async () => {
  const v = n => `${HOME}/.nvm/versions/node/${n}/bin/claude`;
  const seen = [];
  const run = async (c, a, o) => { seen.push([c, o.env.PATH.split(':')[0]]); if (c === v('v22.9.0') && !o.env.PATH.startsWith(`${HOME}/.nvm/versions/node/v22.9.0/bin:`)) throw coded(127, ''); return a[1] === '--help' ? 'status' : '2.1.341'; };
  const f = await findClaude({ env: { PATH: '/usr/bin' }, home: HOME, run, ...fs([v('v22.9.0'), v('v20.1.0')]) });
  assert.equal(f.path, v('v22.9.0')); // `#!/usr/bin/env node` finds node in its own folder
  assert.ok(seen.every(([c, first]) => first === c.slice(0, c.lastIndexOf('/'))));
  const older = await findClaude({ env: {}, home: HOME, run: good, ...fs([`${HOME}/.nvm/versions/node/v22.9.0/bin/node`, v('v20.1.0'), v('v18.0.0')]) });
  assert.equal(older.path, v('v20.1.0'));
});

test('claudeStatus --check: the live call uses the configured model, none for a cloud or gateway, and asks again with none when the model is refused', async () => {
  const asks = [];
  const mk = (fail, status = { loggedIn: true, authMethod: 'claude.ai' }) => {
    const base = runner({ status });
    return async (c, a, o) => { if (a.includes('-p')) { asks.push(a.includes('--model') ? a[a.indexOf('--model') + 1] : null); if (fail && a.includes('--model')) throw coded(1, JSON.stringify({ is_error: true, result: 'There is an issue with the selected model (x). It may not exist or you may not have access to it.' })); return OKJSON; } return base(c, a, o); };
  };
  assert.equal((await claudeStatus({ ...here, run: mk(false), check: true, model: 'sonnet' })).works, true);
  assert.deepEqual(asks.splice(0), ['sonnet']);
  await claudeStatus({ ...here, run: mk(false, { loggedIn: true, authMethod: 'third_party' }), check: true, model: 'sonnet' });
  assert.deepEqual(asks.splice(0), [null]);
  await claudeStatus({ env: { ...here.env, ANTHROPIC_BASE_URL: 'http://gw.invalid' }, ...{ home: HOME, os: 'linux', ...fs(['/p/claude']) }, run: mk(false), check: true, model: 'sonnet' });
  assert.deepEqual(asks.splice(0), [null]);
  const r = await claudeStatus({ ...here, run: mk(true), check: true, model: 'my-model' });
  assert.deepEqual(asks.splice(0), ['my-model', null]); // once more with no --model, never a loop
  assert.deepEqual([r.works, r.kind, r.loggedIn], [true, 'model', true]);
  assert.match(r.error, /selected model/);
});

test('claudeStatus --check names what it hit: auth, limit, credit, model, other, and null when nothing', async () => {
  const kindOf = async result => (await claudeStatus({ ...here, run: live(() => { throw coded(1, JSON.stringify({ is_error: true, result })); }), check: true })).kind;
  assert.equal(await kindOf('Failed to authenticate. API Error: 401'), 'auth');
  assert.equal(await kindOf("You've hit your weekly limit"), 'limit');
  assert.equal(await kindOf('Credit balance is too low'), 'credit');
  assert.equal(await kindOf('Something else broke'), 'other');
  assert.equal((await claudeStatus({ ...here, run: live(async () => OKJSON), check: true })).kind, null);
  assert.equal((await claudeStatus({ ...here, run: live(async () => OKJSON) })).kind, null); // no check: no call, no kind
});

test('a plan limit reads as a rate fault, an empty credit balance does not (it needs a person)', () => {
  for (const t of ["You've hit your weekly limit · resets Dec 13", '5-hour limit reached', 'Claude AI usage limit reached|1700000000', 'session limit']) assert.equal(isRateFault(new Error(t)), true, t);
  assert.equal(isRateFault(new Error('Credit balance is too low')), false);
  assert.equal(isRateFault(new Error('ticket 429 not found')), false);
});

const stream = (fields, result = 'x') => `${JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result, session_id: 's', ...fields })}\n`;

test('the stream keeps the typed api_error and its status', async () => {
  const { parseStream } = await import('../adapters/agent/stream.mjs');
  const s = parseStream(stream({ api_error: 'no_credential', api_error_status: 401 }));
  assert.deepEqual([s.apiError, s.apiStatus], ['no_credential', 401]);
  assert.equal(parseStream(stream({})).apiError, null);
});

test('a lost login from the typed fields or the new words is held at once as a lost login, never failed', async () => {
  const { cliAgent } = await import('../adapters/agent/cli.mjs');
  const ask = async (fields, result) => cliAgent({ run: async () => stream(fields, result) }).run({ index: 'i.md', ticket: { id: 'T-1' }, outputs: {} }).catch(e => e);
  for (const [fields, result] of [[{ api_error_status: 401 }, 'API Error'], [{ api_error: 'no_credential' }, 'x'], [{ api_error: 'token_revoked' }, 'x'], [{}, 'Please sign in again'], [{}, 'OAuth refresh token is no longer valid'], [{ subtype: 'error_during_execution', api_error: 'authentication_error' }, 'x']]) {
    const e = await ask(fields, result);
    assert.equal(e.claudeAuth, true, JSON.stringify(fields) + result);
    assert.deepEqual([classify(e), isShortFault(e)], ['transient', true]);
  }
  const other = await ask({ api_error: 'max_tokens', subtype: 'error_max_turns' }, 'x');
  assert.deepEqual([other.claudeAuth, classify(other)], [undefined, 'fatal']);
  const credit = await ask({}, 'Credit balance is too low');
  assert.deepEqual([credit.claudeCredit, classify(credit)], [true, 'transient']);
  const spent = await ask({}, "You've hit your weekly limit");
  assert.deepEqual([spent.claudeAuth, classify(spent)], [undefined, 'transient']); // a plan limit is held and waited out, not failed
});

test('the agent adds the shell API key to a call only while Claude is signed out', async () => {
  const { cliAgent } = await import('../adapters/agent/cli.mjs');
  rememberKeys({ ANTHROPIC_API_KEY: 'key-shell' });
  let signedIn = false;
  const result = `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'RESULT: {"status":"done","result":"x"}', session_id: 's' })}\n`;
  const seen = [];
  const run = async (c, a, o) => { if (a[0] === 'auth') { const j = JSON.stringify({ loggedIn: signedIn, authMethod: signedIn ? 'claude.ai' : 'none' }); if (!signedIn) throw coded(1, j); return j; } seen.push(o.env.ANTHROPIC_API_KEY); return result; };
  const agent = cliAgent({ run });
  const go = () => agent.run({ index: 'i.md', ticket: { id: 'T-1' }, outputs: {} });
  await go();
  authLost(); signedIn = true;
  await go();
  assert.deepEqual(seen, ['key-shell', undefined]);
  rememberKeys();
});

test('a run whose agent reports a lost login is held, not failed, and the sign-in alarm stands at once', async () => {
  const { open } = await import('../src/db.mjs');
  const { createController } = await import('../src/controller.mjs');
  const { cliAgent } = await import('../adapters/agent/cli.mjs');
  const db = open(':memory:');
  const agent = cliAgent({ run: async () => stream({ api_error: 'no_credential' }, 'API Error') });
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: { id: 'build', steps: [{ id: 's', kind: 'agent', index: 'i.md' }] } }, adapters: { agent } });
  db.addEvent({ key: 't1', source: 't', type: 'ticket.upsert', payload: { id: 'A', job: 'build' } });
  await ctl.tick(); await ctl.settle(); await ctl.tick();
  assert.deepEqual(db.runsOf('A').map(r => r.state), ['waiting']);
  assert.match(db.alarms().find(a => a.key === 'engine:claude-login').text, /^Claude is not signed in/);
});

test('prepareClaudeEnv holds the shell 1Password service account token aside, where a vault read finds it and no child inherits it', async () => {
  const { opReader, TOKEN_VAR } = await import('../src/secrets.mjs');
  const shell = dump({ PATH: '/usr/bin', [TOKEN_VAR]: 'made-up-op-token' });
  const env = { PATH: '/usr/bin' };
  await prepareClaudeEnv({ env, run: runner({ shell, status: { loggedIn: true, authMethod: 'claude.ai' } }), home: HOME, platform: KEYCHAIN, isTTY: false, os: 'linux', ...fs([`${HOME}/.local/bin/claude`]) });
  assert.equal(env[TOKEN_VAR], undefined); // never in process.env: every child process would inherit it
  const calls = [];
  const read = opReader({ env: { PATH: '/bin' }, run: async (cmd, args, opts) => { calls.push(opts.env[TOKEN_VAR]); return 'a-value\n'; } });
  assert.equal(await read({ vault: 'V', item: 'I', field: 'F' }), 'a-value'); // a Mac app start (no shell profile) still reads the vault
  assert.deepEqual(calls, ['made-up-op-token']);
  await prepareClaudeEnv({ env: { PATH: '/usr/bin' }, run: runner({ shell: dump({ PATH: '/usr/bin' }) }), home: HOME, platform: KEYCHAIN, isTTY: false, os: 'linux', ...fs([`${HOME}/.local/bin/claude`]) });
  await assert.rejects(read({ vault: 'V', item: 'I', field: 'F' }), /no 1Password service account token is set/); // a later start's shell without one: gone
});
