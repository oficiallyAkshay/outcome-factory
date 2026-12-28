import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { install, doctor, engineFaults, format } from '../src/setup.mjs';
import { open } from '../src/db.mjs';
import { exec } from '../adapters/exec.mjs';
import { loadConfig } from '../src/config.mjs';
import { NO_BROWSER } from '../src/signed-in-browser.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const tmp = p => mkdtempSync(join(tmpdir(), p));

// A config repository like the template, with one tool.
function configRepo() {
  const dir = tmp('of-cfg-');
  cpSync(join(root, 'template'), dir, { recursive: true });
  return dir;
}
const okRun = async (cmd, args) => (args?.[0] === 'auth' ? JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }) : 'ok\n');
const here = { home: '/h', exists: p => p === '/bin/claude' }; // the agent check finds claude without touching the real machine

test('install checks its tools and writes the service', async () => {
  const src = configRepo(), home = tmp('of-home-');
  const seen = [];
  const run = async (cmd, args) => { seen.push([cmd, ...args].join(' ')); if (cmd === 'missing-tool') throw new Error('not found'); return 'v1\n'; };
  const cfg = JSON.parse(readFileSync(join(src, 'outcome-factory.json'), 'utf8'));
  cfg.tools = 'tools.json';
  writeFileSync(join(src, 'outcome-factory.json'), JSON.stringify(cfg));
  writeFileSync(join(src, 'tools.json'), JSON.stringify([{ name: 'git', check: ['git', '--version'], install: 'get git' }, { name: 'missing-tool', install: 'get it' }]));
  const r = await install(src, { home, run, os: 'darwin' });
  assert.ok(seen.includes('git --version'));
  assert.deepEqual(r.tools.map(t => [t.name, t.ok]), [['git', true], ['missing-tool', false]]);
  assert.match(r.tools[1].fix, /get it/);
  assert.match(readFileSync(r.service.path, 'utf8'), new RegExp(join(src, 'outcome-factory.json')));
  assert.equal(r.ok, false, 'a missing tool fails the install');
});

test('install clones a config repository from a git url, and pulls it the next time', async () => {
  const src = configRepo(), home = tmp('of-home-');
  const git = (...a) => execFileSync('git', ['-C', src, '-c', 'user.name=t', '-c', 'user.email=t@noreply', ...a]);
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'c');
  const dir = join(home, 'cfg');
  const gitRun = (cmd, args) => (cmd === 'git' ? exec(cmd, args) : okRun());
  const r = await install(`file://${src}`, { home, dir, run: gitRun, os: 'linux', service: false });
  assert.equal(r.dir, dir);
  assert.ok(existsSync(join(dir, 'outcome-factory.json')));
  assert.ok(r.ok);
  writeFileSync(join(src, 'NEW'), 'x'); git('add', '.'); git('commit', '-qm', 'd');
  await install(`file://${src}`, { home, dir, run: gitRun, os: 'linux', service: false });
  assert.ok(existsSync(join(dir, 'NEW')));
});

test('doctor passes a good setup and names the fix for each failure', async () => {
  const src = configRepo();
  const good = await doctor(join(src, 'outcome-factory.json'), { run: okRun, env: { LINEAR_API_KEY: 'k', PATH: '/bin' }, node: '22.13.0', ...here });
  assert.deepEqual(good.lines.filter(l => !l.ok).map(l => l.name), []);
  assert.deepEqual(good.lines.map(l => l.name), ['node', 'node:sqlite', 'gh auth', 'agent cli', 'agent login', 'tracker key', 'config', 'outbound screen', 'signed-in browser', 'browser logins', 'spillproof', 'engine faults', 'port']);
  // With no browser setting, the doctor line says the words a run gets in OF_BROWSER_ERROR, and it still passes (a browser is optional).
  assert.equal(good.lines.find(l => l.name === 'signed-in browser').detail, NO_BROWSER);

  // Spillproof is on by default: the line says what it is and offers it when missing, and installs nothing. Off means no line.
  const sp = good.lines.find(l => l.name === 'spillproof');
  assert.match(sp.detail, /separate open-source tool from the same maker/);
  assert.match(sp.detail, /"enabled": false/);
  const missing = await doctor(join(src, 'outcome-factory.json'), { run: async (c, a) => { if (c === 'spillproof') throw new Error('not found'); return okRun(c, a); }, env: { LINEAR_API_KEY: 'k', PATH: '/bin' }, node: '22.13.0', ...here });
  assert.match(missing.lines.find(l => l.name === 'spillproof').detail, /is not installed/);
  const offCfg = JSON.parse(readFileSync(join(src, 'outcome-factory.json'), 'utf8')); offCfg.spillproof = { enabled: false };
  writeFileSync(join(src, 'off.json'), JSON.stringify(offCfg));
  const off = await doctor(join(src, 'off.json'), { run: okRun, env: { LINEAR_API_KEY: 'k', PATH: '/bin' }, node: '22.13.0', ...here });
  assert.ok(!off.lines.some(l => l.name === 'spillproof'));

  const busy = createServer().listen(0, '127.0.0.1');
  await new Promise(r => busy.once('listening', r));
  const cfg = JSON.parse(readFileSync(join(src, 'outcome-factory.json'), 'utf8'));
  cfg.port = busy.address().port;
  cfg.adapters.tracker = { kind: 'linear', team: 'TEAM' }; // a tracker that needs a key
  writeFileSync(join(src, 'outcome-factory.json'), JSON.stringify(cfg));
  const bad = await doctor(join(src, 'outcome-factory.json'), { run: async () => { throw new Error('no'); }, env: {}, node: '20.1.0', ...here, exists: () => false });
  busy.close();
  const failed = Object.fromEntries(bad.lines.filter(l => !l.ok).map(l => [l.name, l.fix]));
  assert.deepEqual(Object.keys(failed), ['node', 'gh auth', 'agent cli', 'tracker key', 'port']);
  for (const fix of Object.values(failed)) assert.ok(fix.length > 5);
  assert.equal(bad.ok, false);
});

test('doctor finds the tracker key in the environment', async () => {
  const src = configRepo();
  const file = join(src, 'outcome-factory.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), adapters: { tracker: { kind: 'linear', team: 'TEAM' } } }));
  const r = await doctor(join(src, 'outcome-factory.json'), { run: okRun, env: { LINEAR_API_KEY: 'k', PATH: '/bin' }, node: '22.13.0', ...here });
  assert.ok(r.lines.find(l => l.name === 'tracker key').ok);
});

test('doctor finds the GitHub Issues tracker key in GITHUB_TOKEN', async () => {
  const src = configRepo();
  const file = join(src, 'outcome-factory.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), adapters: { tracker: { kind: 'github-issues', repo: 'o/r' } } }));
  const r = await doctor(file, { run: okRun, env: { GITHUB_TOKEN: 'k', PATH: '/bin' }, node: '22.13.0', ...here });
  const key = r.lines.find(l => l.name === 'tracker key');
  assert.deepEqual([key.ok, key.detail], [true, 'GITHUB_TOKEN found']);
});

test('doctor reports a missing for-of label on a GitHub Issues repository, with the fix to make it again', async () => {
  const src = configRepo();
  const file = join(src, 'outcome-factory.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), adapters: { tracker: { kind: 'github-issues', repo: 'o/r' } } }));
  const runWith = labelThere => async (cmd, args) => (cmd === 'gh' && args[0] === 'repo' ? JSON.stringify({ visibility: 'PRIVATE' })
    : cmd === 'gh' && args[0] === 'api' && args[1] === 'repos/o/r/labels/for-of' ? (labelThere ? '{"name":"for-of"}' : Promise.reject(new Error('HTTP 404')))
    : okRun(cmd, args));
  const at = async labelThere => (await doctor(file, { run: runWith(labelThere), env: { GITHUB_TOKEN: 'k', PATH: '/bin' }, node: '22.13.0', ...here })).lines.find(l => l.name === 'tracker label');
  const gone = await at(false);
  assert.deepEqual([gone.ok, gone.detail], [false, 'o/r has no for-of label: no issue starts, and the held tickets are parked']);
  assert.equal(gone.fix, 'make the label again: gh label create for-of --repo o/r');
  const there = await at(true);
  assert.deepEqual([there.ok, there.detail], [true, 'o/r has the for-of label']);
});

test('doctor fails a config whose agent step names a missing index file', async () => {
  const src = configRepo();
  writeFileSync(join(src, 'runbooks/build.json'), readFileSync(join(src, 'runbooks/build.json'), 'utf8').replace('index/build.md', 'index/gone.md'));
  const r = await doctor(join(src, 'outcome-factory.json'), { run: okRun, env: { LINEAR_API_KEY: 'k', PATH: '/bin' }, node: '22.13.0', ...here });
  const line = r.lines.find(l => l.name === 'config');
  assert.equal(line.ok, false);
  assert.match(line.detail, /gone\.md/);
});

test('doctor passes the config check on a fresh init, whose index folder holds no shipped file', async () => {
  const src = tmp('of-fresh-');
  execFileSync('node', [join(root, 'bin/of.mjs'), 'init', src], { stdio: 'ignore' });
  const r = await doctor(join(src, 'outcome-factory.json'), { run: okRun, env: { LINEAR_API_KEY: 'k', PATH: '/bin' }, node: '22.13.0', ...here });
  const line = r.lines.find(l => l.name === 'config');
  assert.equal(line.ok, true, line.detail);
});

test('the template runs every job in a lane or a pool and has a README that explains every field', () => {
  const cfg = loadConfig(join(root, 'template/outcome-factory.json'));
  const pooled = new Set(cfg.pools.flatMap(p => p.jobs));
  const catchAll = cfg.lanes.some(l => l.catchAll);
  for (const id of Object.keys(cfg.runbooks)) assert.ok(pooled.has(id) || catchAll, `no lane or pool for job ${id}`);
  const readme = readFileSync(join(root, 'template/README.md'), 'utf8');
  for (const k of Object.keys(JSON.parse(readFileSync(join(root, 'template/outcome-factory.json'), 'utf8')))) assert.match(readme, new RegExp('`' + k + '`'), `README misses ${k}`);
  for (const k of ['id', 'key', 'values', 'catchAll', 'slots', 'jobs', 'order']) assert.match(readme, new RegExp('`' + k + '`'));
  assert.ok(Array.isArray(JSON.parse(readFileSync(join(root, 'template/tools.json'), 'utf8'))));
});

test('doctor after init has no FAIL and no line over 200 characters, and SKIPs what is not set up', async () => {
  const dir = tmp('of-');
  execFileSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), 'init', '.'], { cwd: dir, encoding: 'utf8', env: { ...process.env, LINEAR_API_KEY: '' } });
  const r = await doctor(join(dir, 'outcome-factory.json'), { run: async (c, a) => { if (c === 'spillproof') throw new Error('nf'); return okRun(c, a); }, env: { PATH: '/bin' }, node: '22.13.0', ...here });
  const out = r.lines.map(format);
  assert.deepEqual(out.filter(l => l.startsWith('FAIL') && !/^FAIL (gh auth|agent|port)/.test(l)), []);
  assert.equal(r.lines.find(l => l.name === 'config').ok, true);
  assert.deepEqual(out.filter(l => l.split('\n').some(x => x.length > 200)), []);
  assert.match(out.find(l => l.includes('signed-in browser')), /^SKIP /);
  assert.match(out.find(l => l.includes('spillproof')), /^SKIP /);
});

test('doctor lists each missing index file once, on its own line', async () => {
  const src = configRepo();
  for (const f of ['build', 'review']) writeFileSync(join(src, `runbooks/${f}.json`), readFileSync(join(src, `runbooks/${f}.json`), 'utf8').replaceAll(/index\/[a-z-]+\.md/g, 'index/gone-x.md'));
  const r = await doctor(join(src, 'outcome-factory.json'), { run: okRun, env: { LINEAR_API_KEY: 'k', PATH: '/bin' }, node: '22.13.0', ...here });
  const lines = r.lines.find(l => l.name === 'config').detail.split('\n').filter(l => /gone-x\.md/.test(l));
  assert.equal(lines.length, 1);
});

test('the CLI runs doctor and prints a pass or fail line per check', () => {
  const dir = tmp('of-');
  const cli = (...a) => { try { return execFileSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), ...a], { cwd: dir, encoding: 'utf8', env: { ...process.env, LINEAR_API_KEY: '' } }); } catch (e) { return e.stdout; } };
  cli('init', '.');
  const out = cli('doctor');
  assert.match(out, /^(PASS|FAIL) node\b/m);
  assert.match(out, /^(PASS|FAIL) port\b/m);
  assert.match(out, /^(PASS|FAIL) tracker key\b/m);
});

test('exec survives a command that exits before it reads its input', async () => {
  for (let i = 0; i < 5; i++) assert.equal(await exec('true', [], { input: 'x'.repeat(1 << 20) }), '');
});

test('doctor refuses a Node 22 release older than the one that loads node:sqlite without a flag', async () => {
  const src = mkdtempSync(join(tmpdir(), 'of-node-'));
  const r = await doctor(join(src, 'outcome-factory.json'), { run: async () => '', env: {}, node: '22.12.0' });
  assert.equal(r.lines.find(l => l.name === 'node').ok, false);
});

test('status and doctor read an unexpired capacity pause, never a guard reason a stopped engine left behind', () => {
  const path = join(tmp('of-wait-'), 'work.db');
  const db = open(path);
  assert.deepEqual(engineFaults(path), []);
  db.setGuardReason('low disk: 1.2 GB free'); db.setCapacityUntil(Date.now() + 3.6e6);
  db.close();
  const faults = engineFaults(path);
  assert.equal(faults.length, 1, 'the guard reason says nothing once the engine stopped');
  assert.match(faults.join('\n'), /every account is at its limit/);
  const past = open(path); past.setGuardReason(null); past.setCapacityUntil(Date.now() - 1000); past.close();
  assert.deepEqual(engineFaults(path), [], 'an expired pause is not shown');
});

test('init and install leave a new factory with exactly one catch-all workstream', async () => {
  const dir = tmp('of-');
  execFileSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), 'init', '.'], { cwd: dir, encoding: 'utf8', env: { ...process.env, LINEAR_API_KEY: '' } });
  const one = lanes => assert.deepEqual(lanes.map(l => [l.id, !!l.catchAll, l.slots]), [['main', true, 2]]);
  one(JSON.parse(readFileSync(join(dir, 'outcome-factory.json'), 'utf8')).lanes);
  // A config repository with no workstreams (an earlier version's) installs and loads with the same one.
  const src = configRepo();
  const f = join(src, 'outcome-factory.json');
  const cfg = JSON.parse(readFileSync(f, 'utf8'));
  delete cfg.lanes;
  writeFileSync(f, JSON.stringify(cfg));
  const r = await install(src, { home: tmp('of-home-'), run: okRun, service: false });
  one(loadConfig(r.config).lanes);
});

test('doctor takes the gh sign-in for GitHub Issues with no GITHUB_TOKEN, and checks the repository is reachable and private', async () => {
  const src = configRepo();
  const file = join(src, 'outcome-factory.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), adapters: { tracker: { kind: 'github-issues', repo: 'o/r' } } }));
  const runWith = visibility => async (cmd, args) => (cmd === 'gh' && args[0] === 'repo' ? (visibility ? JSON.stringify({ visibility }) : Promise.reject(new Error('not found')))
    : okRun(cmd, args));
  const at = async visibility => Object.fromEntries((await doctor(file, { run: runWith(visibility), env: { PATH: '/bin' }, node: '22.13.0', ...here, tokenOf: () => 'gho_madeUpToken' })).lines.map(l => [l.name, l]));
  const priv = await at('PRIVATE');
  assert.deepEqual([priv['tracker key'].ok, priv['tracker key'].detail], [true, 'GITHUB_TOKEN not set: the gh sign-in is used']);
  assert.deepEqual([priv['tracker repo'].ok, priv['tracker repo'].detail], [true, 'o/r is private']);
  const pub = await at('PUBLIC');
  assert.deepEqual([pub['tracker repo'].ok, pub['tracker repo'].detail], [false, 'o/r is public']);
  assert.match(pub['tracker repo'].fix, /private/);
  const gone = await at(null);
  assert.deepEqual([gone['tracker repo'].ok, gone['tracker repo'].detail], [false, 'o/r cannot be reached']);
  const none = await doctor(file, { run: async (cmd, args) => (cmd === 'gh' && args[0] !== 'auth' ? Promise.reject(new Error('no')) : okRun(cmd, args)), env: { PATH: '/bin' }, node: '22.13.0', ...here, tokenOf: () => '' });
  const key = none.lines.find(l => l.name === 'tracker key');
  assert.deepEqual([key.ok, key.detail], [false, 'GITHUB_TOKEN not found and gh is not signed in']);
});

test('doctor tells a missing config to run init and a broken one to fix the file', async () => {
  const src = mkdtempSync(join(tmpdir(), 'of-nocfg-'));
  const opts = { run: async () => '', env: {}, node: '22.13.0' };
  const none = await doctor(join(src, 'outcome-factory.json'), opts);
  assert.match(none.lines.find(l => l.name === 'config').fix, /outcome-factory init/);
  writeFileSync(join(src, 'broken.json'), '{ not json');
  const broken = await doctor(join(src, 'broken.json'), opts);
  const fix = broken.lines.find(l => l.name === 'config').fix;
  assert.match(fix, /^fix .*broken\.json/);
  assert.doesNotMatch(fix, /init/);
});
