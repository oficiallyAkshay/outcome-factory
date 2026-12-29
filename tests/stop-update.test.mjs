// A stop (SIGTERM) while an update runs: the update is drained, the probe's child does not outlive the engine,
// and the engine does not restart on the new version. Real serve, a mock release, a real signal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readClaim } from '../src/claim.mjs';
import { removeDir } from './remove-dir.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'bin/of.mjs');
const until = async (f, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await f(); if (v) return v; await new Promise(r => setTimeout(r, 50)); } return null; };
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

// A release whose `serve` takes 2 seconds to answer, so the probe is still running when the stop arrives.
const SLOW = `import { writeFileSync, mkdirSync } from 'node:fs'; import { createServer } from 'node:http';
const [cmd, arg] = process.argv.slice(2);
if (cmd === 'init') { mkdirSync(arg, { recursive: true }); writeFileSync(arg + '/outcome-factory.json', '{}'); }
if (cmd === 'serve') { writeFileSync(process.env.OF_TEST_PID, String(process.pid));
  setTimeout(() => { const s = createServer((q, r) => r.end(JSON.stringify({ version: '99.0.0' }))); s.listen(0, '127.0.0.1', () => console.log('api on http://127.0.0.1:' + s.address().port)); }, 2000); }`;

async function scene(t, { timer = false, drainMs = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'of-stop-')), home = join(dir, 'home'), work = join(dir, 'work'), pidFile = join(dir, 'probe.pid');
  mkdirSync(join(dir, 'pkg/package/bin'), { recursive: true }); mkdirSync(work); mkdirSync(join(dir, 'tmp'));
  writeFileSync(join(dir, 'pkg/package/package.json'), JSON.stringify({ name: 'outcome-factory', version: '99.0.0', type: 'module' }));
  writeFileSync(join(dir, 'pkg/package/bin/of.mjs'), SLOW);
  execFileSync('tar', ['-czf', join(dir, 'rel.tgz'), '-C', join(dir, 'pkg'), 'package']);
  writeFileSync(join(dir, 'mock.mjs'), `import { readFileSync } from 'node:fs'; const real = globalThis.fetch;
globalThis.fetch = async (u, o) => { u = String(u);
  if (u.startsWith('https://api.github.com/')) return new Response(JSON.stringify({ tag_name: 'v99.0.0', assets: [{ name: 'outcome-factory-99.0.0.tgz', browser_download_url: 'https://dl.test/x.tgz' }] }));
  if (u === 'https://github.com/o/r/releases/latest') return new Response(null, { status: 302, headers: { location: 'https://github.com/o/r/releases/tag/v99.0.0' } });
  if (u.startsWith('https://dl.test/')) return new Response(readFileSync(process.env.OF_TEST_TGZ));
  return real(u, o); };
if (process.env.OF_TEST_TIMER) { // the timer's first update check is due 60 s after the timer starts: one second after the 30 s tick is set, the clock jumps past it and the tick runs at once
  // (counted from the tick, not the process start: a boot slower than a second would otherwise start the timer on the jumped clock, and the check would never fall due)
  const now = Date.now, setIv = globalThis.setInterval; let t0 = null;
  Date.now = () => now() + (t0 !== null && now() - t0 > 1000 ? 61_000 : 0);
  globalThis.setInterval = (f, ms, ...a) => { if (ms === 30_000) t0 ??= now(); return setIv(f, ms === 30_000 ? 200 : ms, ...a); };
}`);
  const env = { ...process.env, OF_HOME: home, OF_PORT: '0', OF_TOKEN: 't', OF_ENGINE_HOME: join(dir, 'eh'), HOME: dir, OF_RELEASE_REPO: 'o/r', OF_TEST_TGZ: join(dir, 'rel.tgz'), OF_TEST_PID: pidFile, TMPDIR: join(dir, 'tmp'), ...(timer && { OF_TEST_TIMER: '1' }), ...(drainMs && { OF_DRAIN_MS: String(drainMs) }) };
  delete env.OF_SUPERVISED; delete env.OF_REPLACES_PID;
  assert.equal(spawnSync(process.execPath, ['--no-warnings', bin, 'init', '.'], { cwd: work, env }).status, 0);
  const engine = spawn(process.execPath, ['--no-warnings', '--import', join(dir, 'mock.mjs'), bin, 'serve'], { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'] });
  engine.out = '';
  for (const s of [engine.stdout, engine.stderr]) s.on('data', d => { engine.out += d; });
  engine.exited = new Promise(ok => engine.on('exit', ok));
  t.after(() => {
    engine.kill('SIGKILL');
    const c = readClaim(home); if (c && c.pid !== engine.pid) try { process.kill(c.pid, 'SIGKILL'); } catch {}
    if (existsSync(pidFile)) try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch {}
    removeDir(dir);
  });
  const claim = await until(() => readClaim(home));
  assert.ok(claim, 'the engine claims its port');
  // The app's "install now" button; the answer comes after the stop, so it is never awaited. Or the timer's own check.
  if (!timer) fetch(`http://127.0.0.1:${claim.port}/api/update`, { method: 'POST', headers: { authorization: 'Bearer t' } }).catch(() => {});
  const probe = Number(await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8')));
  assert.ok(probe, 'the probe started');
  return { engine, home, probe, tmp: join(dir, 'tmp') };
}

test('a stop while an update runs waits for it, so the probe child does not outlive the engine', async t => {
  const { engine, probe } = await scene(t);
  engine.kill('SIGTERM');
  await engine.exited;
  assert.equal(alive(probe), false, 'the probe child is gone when the engine is');
});

test('a stop while the timed update runs does not restart the engine on the new version', async t => {
  const { engine, home } = await scene(t, { timer: true });
  engine.kill('SIGTERM');
  await engine.exited;
  assert.equal(await until(() => readClaim(home), 3000), null, 'no new engine claims the port');
  assert.doesNotMatch(engine.out, /restarting/);
});

test('a stop whose drain is cut while the probe runs still kills the probe child and removes its scratch folder', async t => {
  const { engine, probe, tmp } = await scene(t, { drainMs: 100 });
  assert.equal(readdirSync(tmp).filter(n => n.startsWith('of-probe-')).length, 1, 'the probe made its scratch folder');
  engine.kill('SIGTERM');
  await engine.exited;
  assert.ok(await until(() => !alive(probe), 2000), 'the probe child is gone when the engine is');
  assert.deepEqual(readdirSync(tmp).filter(n => n.startsWith('of-probe-')), [], 'the probe scratch folder is gone');
});
