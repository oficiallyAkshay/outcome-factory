// Every place claude can live x every way of being signed in x a terminal or a bare GUI start: prepareClaudeEnv then
// claudeStatus must land on the one right answer, never move a Claude account user to an API key, and never put a value in a report.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareClaudeEnv, claudeStatus } from '../adapters/agent/claude-env.mjs';

const HOME = '/srv/u';
const BARE = '/usr/bin:/bin';
const GOOD = `${HOME}/.local/bin/claude`;
const NVM = `${HOME}/.nvm/versions/node/v22.1.0/bin/claude`;
const BUNDLE = `${HOME}/Library/Application Support/Claude/claude-code/2.1.341/h/claude.app/Contents/MacOS/claude`;
const dirOf = p => p.slice(0, p.lastIndexOf('/'));

// where: the files that exist, the PATH of a bare launch, the extra folders the shell rc adds, the claude that should win.
const WHERE = {
  path: { files: ['/usr/local/bin/claude'], bare: `${BARE}:/usr/local/bin`, rc: '', want: '/usr/local/bin/claude' },
  rc: { files: [GOOD], bare: BARE, rc: dirOf(GOOD), want: GOOD },
  nvm: { files: [NVM], bare: BARE, rc: dirOf(NVM), want: NVM },
  desktop: { files: [BUNDLE], bare: BARE, rc: '', want: BUNDLE },
  broken: { files: ['/shim/claude', GOOD], bare: `/shim:${BARE}`, rc: dirOf(GOOD), want: GOOD },
  nowhere: { files: [], bare: BARE, rc: '', want: null },
  // npm's claude is `#!/usr/bin/env node`: it runs only with its own folder on PATH (the fake refuses it otherwise).
  'lazy nvm': { files: [NVM], bare: BARE, rc: '', want: NVM, lazy: NVM },
  // The newest nvm version has no claude; an older one has: every version folder is tried.
  'older nvm version only': { files: [`${HOME}/.nvm/versions/node/v22.9.0/bin/node`, `${HOME}/.nvm/versions/node/v20.1.0/bin/claude`], bare: BARE, rc: '', want: `${HOME}/.nvm/versions/node/v20.1.0/bin/claude` },
};
const SECRETS = ['key-secret-rc', 'tok-secret-rc', 'prof-secret', '/cfg-secret', 'key-kc', 'tok-kc', 'foundry-secret', 'gw-secret'];
// login: what the shell rc exports, what the Keychain holds, what the CLI itself is signed in with, and the right answer.
const LOGIN = {
  'claude.ai': { native: 'claude.ai', method: 'claude.ai' },
  console: { native: 'console', method: 'console' },
  'api key in rc, claude.ai too': { native: 'claude.ai', rc: { ANTHROPIC_API_KEY: 'key-secret-rc' }, method: 'claude.ai', noKey: true },
  'oauth token in rc only': { rc: { CLAUDE_CODE_OAUTH_TOKEN: 'tok-secret-rc' }, method: 'oauth_token' },
  'oauth token in Keychain only': { keychain: { CLAUDE_CODE_OAUTH_TOKEN: 'tok-kc' }, method: 'oauth_token' },
  'api key in Keychain only': { keychain: { ANTHROPIC_API_KEY: 'key-kc' }, method: 'api_key' },
  'bedrock in rc': { rc: { CLAUDE_CODE_USE_BEDROCK: '1', AWS_PROFILE: 'prof-secret' }, method: 'third_party' },
  'custom config dir in rc': { rc: { CLAUDE_CONFIG_DIR: '/cfg-secret' }, method: 'claude.ai' },
  'two claude-swap logins': { cswap: true, method: 'cswap' },
  'foundry in rc': { rc: { CLAUDE_CODE_USE_FOUNDRY: '1', ANTHROPIC_FOUNDRY_RESOURCE: 'foundry-secret' }, method: 'third_party' },
  'mantle in rc': { rc: { CLAUDE_CODE_USE_MANTLE: '1', AWS_REGION: 'us-east-1', AWS_PROFILE: 'prof-secret' }, method: 'third_party' },
  'gateway with a token in rc': { rc: { ANTHROPIC_BASE_URL: 'http://gw.invalid', ANTHROPIC_AUTH_TOKEN: 'gw-secret' }, method: 'third_party', imports: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'] },
  'setup token in rc, claude.ai login in the Keychain': { native: 'claude.ai', rc: { CLAUDE_CODE_OAUTH_TOKEN: 'tok-secret-rc' }, method: 'oauth_token', imports: ['CLAUDE_CODE_OAUTH_TOKEN'] },
  // At boot signed out with a key in the rc (the key serves meanwhile); then the person signs in: the key must not outlive that.
  'signed in after boot, api key in rc': { rc: { ANTHROPIC_API_KEY: 'key-secret-rc' }, method: 'claude.ai', before: 'api_key', later: 'claude.ai', noKey: true },
  'credit balance empty': { native: 'claude.ai', method: 'claude.ai', credit: true },
  'logged out': { method: 'none', next: 'login' },
  'old CLI': { old: true, next: 'update' },
};

function cell(where, loginName, launch) {
  const w = WHERE[where], l = { ...LOGIN[loginName] };
  const shell = { PATH: [w.bare, w.rc].filter(Boolean).join(':'), HOME, ...l.rc };
  const env = launch === 'tty' ? { ...shell } : { PATH: w.bare, HOME };
  const files = w.files;
  const dump = `__OF_ENV_START__${Object.entries(shell).map(([k, v]) => `${k}=${v}\0`).join('')}__OF_ENV_END__`;
  const bad = Object.assign(new Error('broken'), { code: 1, out: '' });
  const run = async (cmd, args, opts) => {
    if (/\/(zsh|bash|fish)$/.test(cmd)) return dump;
    if (cmd === 'cswap') { if (!l.cswap) throw bad; return JSON.stringify({ accounts: [1, 2].map(number => ({ number, usageStatus: 'ok', usage: { sevenDay: { pct: 1 } } })) }); }
    if (cmd === '/shim/claude') throw bad;
    if (w.lazy && cmd === w.lazy && !(opts.env?.PATH ?? '').split(':').includes(dirOf(w.lazy))) throw bad;
    if (args.includes('-p')) { if (l.credit) throw Object.assign(new Error('exit 1'), { code: 1, out: JSON.stringify({ is_error: true, result: 'Credit balance is too low' }) }); return JSON.stringify({ type: 'result', is_error: false, result: 'OK' }); }
    if (args[0] === '--version') return l.old ? '1.0.3' : '2.1.341 (Claude Code)';
    if (args[0] === 'auth' && args[1] === '--help') { if (l.old) throw bad; return 'login status'; }
    if (args[0] === 'auth') {
      if (l.old) throw bad;
      const e = opts.env;
      const native = l.native ?? (e.CLAUDE_CONFIG_DIR ? 'claude.ai' : null); // a config folder is where that login lives
      // A token in the environment, then the stored login, then a key (a terminal that exports one chose it), then a cloud.
      const cloud = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_MANTLE', 'ANTHROPIC_AUTH_TOKEN'].some(k => e[k]);
      const method = (e.CLAUDE_CODE_OAUTH_TOKEN && 'oauth_token') || native || (e.ANTHROPIC_API_KEY && 'api_key') || (cloud && 'third_party') || null;
      const out = JSON.stringify({ loggedIn: !!method, authMethod: method ?? 'none', email: ['me', 'noreply.invalid'].join('@') });
      if (!method) throw Object.assign(new Error('exit 1'), { code: 1, out });
      return out;
    }
    throw new Error(`unexpected ${cmd} ${args}`);
  };
  const platform = { envSecret: async k => (env[k] ? true : l.keychain?.[k] ? ((env[k] = l.keychain[k]), true) : false) };
  const dirs = new Set(files.flatMap(f => { const out = []; for (let d = dirOf(f); d; d = dirOf(d)) out.push(d); return out; }));
  const readdir = d => [...new Set(files.filter(f => f.startsWith(`${d}/`)).map(f => f.slice(d.length + 1).split('/')[0]))].filter(x => dirs.has(`${d}/${x}`) || files.includes(`${d}/${x}`));
  const opts = { env, run, home: HOME, os: 'darwin', exists: p => files.includes(p), readdir };
  return { w, l, env, run, platform, opts, tty: launch === 'tty' };
}

let cells = 0;
for (const where of Object.keys(WHERE)) for (const loginName of Object.keys(LOGIN)) for (const launch of ['tty', 'gui']) {
  test(`claude ${where} / ${loginName} / ${launch}`, async () => {
    cells++;
    const { w, l, env, run, platform, opts, tty } = cell(where, loginName, launch);
    const report = await prepareClaudeEnv({ ...opts, platform, isTTY: tty });
    if (l.before && !tty && w.want) assert.equal((await claudeStatus({ ...opts, run, cswap: undefined })).method, l.before, 'signed out at boot: the shell key serves');
    if (l.later) l.native = l.later; // the person signs in after the engine booted
    const s = await claudeStatus({ ...opts, run, cswap: undefined, check: !!l.credit });
    const found = !!w.want;
    if (l.credit && found) assert.deepEqual([s.works, s.kind, s.loggedIn, s.fix], [false, 'credit', true, 'Your Anthropic credit balance is empty. Add credit, or sign in with your Claude plan.']);
    assert.equal(s.found, found);
    assert.equal(report.path, w.want);
    if (!found) assert.deepEqual([s.loggedIn, s.next, s.fix?.startsWith('Install')], [false, 'install', true]);
    else {
      assert.equal(s.path, w.want);
      assert.equal(s.loggedIn, l.next === 'update' ? null : !l.next, `${s.method}`);
      assert.equal(s.next, l.next ?? null);
      assert.equal(s.method, l.next === 'update' ? null : l.method);
      assert.equal(env.PATH.split(':').find(d => opts.exists(`${d}/claude`)), dirOf(w.want), 'claude by name resolves to the working one');
    }
    // A Claude account login is never moved to an API key by the shell's rc.
    if (l.noKey) {
      assert.ok(!report.imported.includes('ANTHROPIC_API_KEY'));
      if (!tty) assert.equal(env.ANTHROPIC_API_KEY, undefined);
    }
    // The setup token and a gateway's token come from the shell whatever Claude says; only a GUI start reads the shell.
    if (!tty) for (const k of l.imports ?? []) assert.ok(report.imported.includes(k) && env[k], `${k} imported`);
    // The shell's API key never sits in the environment of the process, signed in or not.
    if (l.rc?.ANTHROPIC_API_KEY && !tty) assert.equal(env.ANTHROPIC_API_KEY, undefined);
    for (const v of SECRETS) {
      assert.ok(!JSON.stringify(report).includes(v), `report holds ${v}`);
      assert.ok(!JSON.stringify(s).includes(v), `status holds ${v}`);
    }
    assert.ok(!JSON.stringify(s).includes('noreply'));
  });
}

test('the table covers every cell', () => assert.equal(cells, Object.keys(WHERE).length * Object.keys(LOGIN).length * 2));
