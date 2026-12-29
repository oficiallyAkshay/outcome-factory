// The config's `limiter.enabled` (src/limiter.mjs, adapters/agent/write-turn.mjs): off, no GitHub write waits for a turn or is refused
// for want of one; a wait after GitHub's own refusal holds; the guard's checks of what goes out stay on in both states.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { open } from '../src/db.mjs';
import { isEnabled, setEnabled } from '../src/limiter.mjs';
import { writeLimiter } from '../src/pr-limit.mjs';
import { restartKeys } from '../src/config.mjs';
import { assertValid } from '../src/schema.mjs';
import { agentLimit } from '../adapters/agent/write-turn.mjs';
import { pushGuard, guardBin } from '../adapters/agent/push-guard.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';

test('on, a second new pull request waits for its turn; off, each goes at once and is still counted', () => {
  const db = open(':memory:'), l = writeLimiter(db);
  assert.equal(isEnabled(db), true, 'on is the default');
  for (let i = 0; i < 4; i++) l.hold('pr.new', `on-${i}`);
  assert.match(l.hold('pr.new', 'on-last').message, /next try is at/);
  setEnabled(db, false);
  for (let i = 0; i < 100; i++) assert.equal(l.hold('pr.new', `off-${i}`), null);
  assert.ok(db.limitLogs({ service: 'github' }).filter(x => x.event === 'turn').length >= 100);
});

test('off, a wait after a refusal by GitHub itself still holds', () => {
  const db = open(':memory:'), l = writeLimiter(db);
  setEnabled(db, false);
  assert.equal(l.hold('pr.new', 'a'), null);
  assert.ok(l.settle('pr.new', 'a', new Error('You have exceeded a secondary rate limit')).retryAt > db.now());
  assert.ok(l.hold('pr.new', 'b').retryAt > db.now());
  assert.ok(l.hold('pr.merge', 'c').retryAt > db.now());
});

test('a session with the limiter off sends a write it has no turn for, and still waits out a wait the engine names', async () => {
  const env = { OF_LIMITER_URL: 'http://engine.invalid', OF_LIMITER_TOKEN: 't' };
  const down = async () => { throw new Error('ECONNREFUSED'); };
  const refused = async () => ({ ok: false, status: 401 });
  const quiet = { sleep: async () => assert.fail('it waited'), say: () => {}, enabled: false };
  for (const [e, fetch] of [[{}, down], [env, down], [env, refused]]) {
    const limit = agentLimit(e, { ...quiet, fetch });
    assert.equal(await limit.take('pr.merge', 'k'), null);
    await limit.settle('pr.merge', 'k', { code: 0 });
  }
  let n = 0;
  const waits = [];
  const limit = agentLimit(env, { enabled: false, say: () => {}, sleep: async ms => waits.push(ms), fetch: async () => ({ ok: true, status: 200, json: async () => (n++ ? { go: true } : { go: false, error: 'GitHub refused' }) }) });
  assert.equal(await limit.take('pr.merge', 'k'), null);
  assert.equal(waits.length, 1);
});

test('with the limiter on and no address, the refusal names the setting', async () => {
  assert.match(await agentLimit({}).take('pr.merge', 'k'), /did not take a turn from the limiter.*limiter\.enabled is on/);
});

test('the switch applies with no restart, and the rest of the section waits for one', () => {
  const cfg = limiter => ({ ...(limiter && { limiter }) });
  assert.deepEqual(restartKeys(cfg(), cfg({ enabled: false })), []);
  assert.deepEqual(restartKeys(cfg({ enabled: false }), cfg({ enabled: true })), []);
  assert.deepEqual(restartKeys(cfg({ enabled: false }), cfg({ enabled: false, farUrl: 'http://a.invalid' })), ['limiter']);
  assertValid('config', { db: 'x', limiter: { enabled: false } });
  assert.throws(() => assertValid('config', { db: 'x', limiter: { enabled: 'no' } }));
});

// The real guard of a session: real git, the settings file push-guard.mjs writes, and a `gh` that writes down what it was given.
const WORD = 'zebrafish', HELD = 'plain-session-value';
const root = mkdtempSync(join(tmpdir(), 'of-switch-'));
test.after(() => rmSync(root, { recursive: true, force: true }));
const fake = join(root, 'fake'), log = join(root, 'gh.log'), spill = join(fake, 'spill');
mkdirSync(fake);
writeFileSync(join(fake, 'gh'), `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`);
writeFileSync(spill, '#!/bin/sh\nexit 1\n'); // Spillproof finds a leak
for (const f of [join(fake, 'gh'), spill]) chmodSync(f, 0o755);
const base = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|GH_|OF_)/.test(k))), HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 'noreply@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 'noreply@example.invalid', OF_SPILLPROOF_CMD: spill };
base.PATH = [fake, base.PATH].join(delimiter);
const sent = () => { try { return readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l)); } catch { return []; } finally { rmSync(log, { force: true }); } };

for (const on of [true, false]) {
  test(`the guard's checks of what goes out stay on with the limiter ${on ? 'on' : 'off'}`, async () => {
    const dir = join(root, `repo-${on}`);
    const git = (...a) => { const r = spawnSync('git', ['-C', dir, ...a], { env: base, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
    spawnSync('git', ['init', '-q', '-b', 'main', dir], { env: base });
    writeFileSync(join(dir, 'a.txt'), 'a\n'); git('add', 'a.txt'); git('commit', '-qm', 'first'); git('remote', 'add', 'origin', 'https://github.com/acme/app.git');
    const guard = await pushGuard(dir, { screen: {}, words: [WORD], repo: 'acme/app', remote: 'origin', base: 'main', branches: ['of/a-1'], secretEnv: ['HELD'], limiterOn: on });
    const env = { ...base, ...guard, HELD, PATH: [guardBin(guard), base.PATH].join(delimiter) };
    const run = (cmd, ...args) => { const x = spawnSync(cmd, args, { cwd: dir, env, encoding: 'utf8' }); return { code: x.status, err: x.stderr }; };

    for (const [args, why] of [
      [['issue', 'comment', '1', '--body', `a ${WORD}`], /private word/],
      [['issue', 'comment', '1', '--body', HELD], /secret value/],
      [['api', '-X', 'PUT', 'repos/acme/app/pulls/1/merge'], /merge with `gh pr merge/],
      [['repo', 'edit', 'acme/app', '--visibility', 'public'], /Spillproof found a leak/],
    ]) { const r = run('gh', ...args); assert.equal(r.code, 1, args.join(' ')); assert.match(r.err, why); }
    writeFileSync(join(dir, 'b.txt'), `${WORD}\n`); git('add', 'b.txt');
    assert.notEqual(run('git', 'commit', '-qm', 'more').code, 0, 'the commit screen');
    assert.match(run('git', 'push', '--no-verify', 'origin', 'main').err, /skips the hook/);
    assert.deepEqual(sent(), []);

    // A clean write with no limiter address: refused while the limiter is on, sent while it is off. No variable of the session says which.
    const r = run('gh', 'issue', 'comment', '1', '--body', 'clean');
    if (on) { assert.equal(r.code, 1); assert.match(r.err, /limiter\.enabled is on/); assert.deepEqual(sent(), []); }
    else { assert.equal(r.code, 0, r.err); assert.equal(sent().length, 1); }
  });
}

test('each step of an agent reads the switch and writes it in the guard settings file', async () => {
  const at = join(root, 'agent'), remote = join(at, 'remote.git'), repo = join(at, 'repo');
  mkdirSync(at);
  const git = (...a) => spawnSync('git', a, { env: base });
  git('init', '-q', '--bare', '-b', 'main', remote); git('clone', '-q', remote, repo);
  writeFileSync(join(repo, 'a.js'), 'x\n'); git('-C', repo, 'add', 'a.js'); git('-C', repo, 'commit', '-qm', 'base'); git('-C', repo, 'push', '-q', 'origin', 'HEAD:main'); git('-C', repo, 'remote', 'set-head', 'origin', 'main');
  const db = open(':memory:'), seen = [];
  db.upsertTicket({ id: 'T-1', source: 'test', title: 't', job: 'build', intent: 'open' });
  const agent = cliAgent({ repo, worktrees: join(at, 'wt'), cmd: 'fake', args: [], output: 'text', guard: { screen: {} },
    run: async (cmd, args, { env }) => { seen.push(JSON.parse(readFileSync(join(env.GIT_CONFIG_VALUE_0, 'settings.json'), 'utf8')).limiterOn); return 'RESULT: {"status":"done","result":"done"}'; } });
  for (const [i, on] of [true, false].entries()) {
    setEnabled(db, on);
    db.startRun({ id: `r${i}`, ticket: 'T-1', job: 'build' });
    await agent.run({ db, run: `r${i}`, step: { id: 'make' }, ticket: db.ticket('T-1'), outputs: {}, instructions: [] });
    db.moveRun?.(`r${i}`, ['running'], 'done');
  }
  assert.deepEqual(seen, [true, false]);
});
