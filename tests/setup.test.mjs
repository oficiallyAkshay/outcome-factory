import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, lstatSync, readlinkSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { install, doctor } from '../src/setup.mjs';
import { exec } from '../adapters/exec.mjs';
import { loadConfig } from '../src/config.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const tmp = p => mkdtempSync(join(tmpdir(), p));

// A config repository like the template, with one dotfile and one tool.
function configRepo() {
  const dir = tmp('of-cfg-');
  cpSync(join(root, 'template'), dir, { recursive: true });
  return dir;
}
const okRun = async () => 'ok\n';

test('install links the dotfiles it lists, checks its tools and writes the service', async () => {
  const src = configRepo(), home = tmp('of-home-');
  mkdirSync(join(home, '.outcome-factory'));
  writeFileSync(join(home, '.outcome-factory/gitconfig'), 'mine\n');
  const seen = [];
  const run = async (cmd, args) => { seen.push([cmd, ...args].join(' ')); if (cmd === 'missing-tool') throw new Error('not found'); return 'v1\n'; };
  const cfg = JSON.parse(readFileSync(join(src, 'outcome-factory.json'), 'utf8'));
  cfg.tools = 'tools.json';
  writeFileSync(join(src, 'outcome-factory.json'), JSON.stringify(cfg));
  writeFileSync(join(src, 'tools.json'), JSON.stringify([{ name: 'git', check: ['git', '--version'], install: 'get git' }, { name: 'missing-tool', install: 'get it' }]));
  const r = await install(src, { home, run, os: 'darwin' });
  const link = join(home, '.outcome-factory/gitconfig');
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(readlinkSync(link), join(src, 'dotfiles/gitconfig'));
  assert.equal(readFileSync(join(home, '.outcome-factory/gitconfig.bak'), 'utf8'), 'mine\n', 'an existing file is kept aside, never lost');
  assert.ok(seen.includes('git --version'));
  assert.deepEqual(r.tools.map(t => [t.name, t.ok]), [['git', true], ['missing-tool', false]]);
  assert.match(r.tools[1].fix, /get it/);
  assert.match(readFileSync(r.service.path, 'utf8'), new RegExp(join(src, 'outcome-factory.json')));
  assert.equal(r.ok, false, 'a missing tool fails the install');
  const again = await install(src, { home, run: okRun, os: 'darwin' });
  assert.equal(again.links[0].state, 'linked already');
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
  const good = await doctor(join(src, 'outcome-factory.json'), { run: okRun, env: { LINEAR_API_KEY: 'k' }, node: '22.13.0' });
  assert.deepEqual(good.lines.filter(l => !l.ok).map(l => l.name), []);
  assert.deepEqual(good.lines.map(l => l.name), ['node', 'node:sqlite', 'gh auth', 'agent cli', 'tracker key', 'config', 'port']);

  const busy = createServer().listen(0, '127.0.0.1');
  await new Promise(r => busy.once('listening', r));
  const cfg = JSON.parse(readFileSync(join(src, 'outcome-factory.json'), 'utf8'));
  cfg.port = busy.address().port;
  cfg.adapters.tracker = { kind: 'linear', team: 'TEAM' }; // a tracker that needs a key
  writeFileSync(join(src, 'outcome-factory.json'), JSON.stringify(cfg));
  const bad = await doctor(join(src, 'outcome-factory.json'), { run: async () => { throw new Error('no'); }, env: {}, node: '20.1.0', secret: async () => null });
  busy.close();
  const failed = Object.fromEntries(bad.lines.filter(l => !l.ok).map(l => [l.name, l.fix]));
  assert.deepEqual(Object.keys(failed), ['node', 'gh auth', 'agent cli', 'tracker key', 'port']);
  for (const fix of Object.values(failed)) assert.ok(fix.length > 5);
  assert.equal(bad.ok, false);
});

test('doctor reads the tracker key from the platform secret store first', async () => {
  const src = configRepo();
  const file = join(src, 'outcome-factory.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), adapters: { tracker: { kind: 'linear', team: 'TEAM' } } }));
  const r = await doctor(join(src, 'outcome-factory.json'), { run: okRun, env: {}, node: '22.13.0', secret: async n => (n === 'LINEAR_API_KEY' ? 'k' : null) });
  assert.ok(r.lines.find(l => l.name === 'tracker key').ok);
});

test('doctor fails a config whose agent step names a missing index file', async () => {
  const src = configRepo();
  writeFileSync(join(src, 'runbooks/build.json'), readFileSync(join(src, 'runbooks/build.json'), 'utf8').replace('index/build.md', 'index/gone.md'));
  const r = await doctor(join(src, 'outcome-factory.json'), { run: okRun, env: { LINEAR_API_KEY: 'k' }, node: '22.13.0' });
  const line = r.lines.find(l => l.name === 'config');
  assert.equal(line.ok, false);
  assert.match(line.detail, /gone\.md/);
});

test('the template runs every job in a lane or a pool and has a README that explains every field', () => {
  const cfg = loadConfig(join(root, 'template/outcome-factory.json'));
  const pooled = new Set(cfg.pools.flatMap(p => p.jobs));
  const catchAll = cfg.lanes.some(l => l.catchAll);
  for (const id of Object.keys(cfg.runbooks)) assert.ok(pooled.has(id) || catchAll, `no lane or pool for job ${id}`);
  const readme = readFileSync(join(root, 'template/README.md'), 'utf8');
  for (const k of Object.keys(JSON.parse(readFileSync(join(root, 'template/outcome-factory.json'), 'utf8')))) assert.match(readme, new RegExp('`' + k + '`'), `README misses ${k}`);
  for (const k of ['id', 'key', 'values', 'catchAll', 'slots', 'jobs', 'wave', 'order']) assert.match(readme, new RegExp('`' + k + '`'));
  assert.ok(Array.isArray(JSON.parse(readFileSync(join(root, 'template/tools.json'), 'utf8'))));
  for (const from of Object.keys(cfg.dotfiles)) assert.ok(existsSync(join(root, 'template', from)));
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
  const r = await doctor(join(src, 'outcome-factory.json'), { run: async () => '', env: {}, node: '22.12.0', secret: async () => null });
  assert.equal(r.lines.find(l => l.name === 'node').ok, false);
});
