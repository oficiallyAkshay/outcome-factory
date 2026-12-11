// Claude Code's PATH and login on a bare GUI or launchd start. Every OS call is a fake: the real claude never runs here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shellEnv, findClaude, prepareClaudeEnv, claudeStatus, KEY_VARS, ROUTING_VARS } from '../adapters/agent/claude-env.mjs';
import { PRESETS } from '../adapters/agent/presets.mjs';
import { isShortFault } from '../src/error-kind.mjs';
import { doctor } from '../src/setup.mjs';

const HOME = '/home/u';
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
  assert.deepEqual(r, { path: `${HOME}/.local/bin/claude`, source: 'path', shellRead: true, imported: ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL'] });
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
  assert.deepEqual(r, { path: '/opt/x/claude', source: 'path', shellRead: false, imported: [] });
});

test('prepareClaudeEnv imports the shell keys only when Claude says logged out', async () => {
  const shell = dump({ PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-shell', CLAUDE_CODE_OAUTH_TOKEN: 'tok' });
  const base = { home: HOME, platform: KEYCHAIN, isTTY: false, os: 'linux', ...fs([`${HOME}/.local/bin/claude`]) };
  const signedIn = { PATH: '/usr/bin' };
  const a = await prepareClaudeEnv({ env: signedIn, run: runner({ shell, status: { loggedIn: true, authMethod: 'claude.ai' } }), ...base });
  assert.equal(signedIn.ANTHROPIC_API_KEY, undefined); // a subscription user is never moved to API billing
  assert.deepEqual(a.imported, []);
  const out = { PATH: '/usr/bin' };
  const b = await prepareClaudeEnv({ env: out, run: runner({ shell, status: { loggedIn: false, authMethod: 'none' } }), ...base });
  assert.equal(out.ANTHROPIC_API_KEY, 'sk-shell');
  assert.deepEqual(b.imported, ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']);
  assert.ok(!JSON.stringify(b).includes('sk-shell'));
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
  assert.deepEqual(s, { found: false, path: null, version: null, source: null, auth: false, loggedIn: false, method: null, how: null, logins: null, next: 'install', fix: 'Install Claude Code: curl -fsSL https://claude.ai/install.sh | bash', works: null, error: null });
});

test('claudeStatus: an old CLI with no auth command says update', async () => {
  const s = await claudeStatus({ ...here, run: runner({ status: 'old', version: '1.0.3 (Claude Code)' }) });
  assert.deepEqual([s.found, s.version, s.auth, s.loggedIn, s.next, s.fix], [true, '1.0.3', false, false, 'update', 'Update Claude Code: claude update']);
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
    assert.deepEqual(Object.keys(s), ['found', 'path', 'version', 'source', 'auth', 'loggedIn', 'method', 'how', 'logins', 'next', 'fix', 'works', 'error']);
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

test('the claude-code preset passes the key and routing variables, and nothing of the engine', () => {
  assert.deepEqual(PRESETS['claude-code'].env, [...KEY_VARS, ...ROUTING_VARS]);
  for (const k of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'AWS_PROFILE', 'GOOGLE_APPLICATION_CREDENTIALS', 'HTTPS_PROXY', 'https_proxy', 'NODE_EXTRA_CA_CERTS', 'SHELL', 'XDG_CONFIG_HOME']) assert.ok(PRESETS['claude-code'].env.includes(k), k);
  for (const k of ['LINEAR_API_KEY', 'OF_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN']) assert.ok(!PRESETS['claude-code'].env.includes(k), k);
});

test('a logged-out Claude is a machine fault, not a ticket failure', () => {
  for (const t of ['Not logged in · Please run /login', 'OAuth token has expired', 'oauth token expired', 'Invalid bearer token', 'claude: not logged in']) assert.ok(isShortFault(new Error(t)), t);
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
  assert.deepEqual(old.map(l => [l.name, l.ok, l.fix]), [['agent cli', false, 'Update Claude Code: claude update']]);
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
});

test('claudeStatus --check: a dead login says sign in; any other failure shows its first line; no email', async () => {
  const dead = live(() => { throw coded(1, JSON.stringify({ type: 'result', is_error: true, result: `OAuth token has expired for ${['me', 'noreply.invalid'].join('@')}\nmore` })); });
  const a = await claudeStatus({ ...here, run: dead, check: true });
  assert.deepEqual([a.works, a.loggedIn, a.next, a.fix], [false, false, 'login', 'Sign in: outcome-factory claude login']);
  assert.ok(!a.error.includes('@'));
  const odd = live(() => { throw coded(1, JSON.stringify({ is_error: true, result: 'Credit balance is too low\nsecond line' })); });
  const b = await claudeStatus({ ...here, run: odd, check: true });
  assert.deepEqual([b.works, b.loggedIn, b.next, b.error, b.fix], [false, true, null, 'Credit balance is too low', 'Credit balance is too low']);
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
  assert.deepEqual([withLive.ok, withLive.fix], [false, 'Credit balance is too low']);
});

test('the agent looks for claude again when its binary vanished, and tries the call once more', async () => {
  const { cliAgent } = await import('../adapters/agent/cli.mjs');
  const enoent = Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' });
  const result = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'RESULT: branch-x', session_id: 's' });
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
  assert.deepEqual([s.works, s.loggedIn, s.next], [true, true, null]);
  assert.match(s.error, /weekly limit/);
});
