// The stop sign, blockers and lanes routes on the engine that serves runs (bin/of.mjs serve), not on a bare API: the
// pause route was removed for the stop sign (PUT /api/tickets/:id/sign), so the installed engine must answer these three,
// and a sign on an outcome must stop the run that works under it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readClaim } from '../src/claim.mjs';
import { open } from '../src/db.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'bin/of.mjs');
const until = async (f, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await f(); if (v) return v; await new Promise(r => setTimeout(r, 50)); } return null; };

test('the serving engine answers the sign, blockers and lanes routes, and a sign on an outcome stops the run under it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'of-sign-serve-')), home = join(dir, 'home'), work = join(dir, 'work');
  mkdirSync(work);
  const env = { ...process.env, OF_HOME: home, OF_PORT: '0', OF_TOKEN: 't', OF_ENGINE_HOME: join(dir, 'eh'), HOME: dir, OF_UPDATE_AUTO: '0' };
  delete env.OF_REPLACES_PID; delete env.OF_SUPERVISED;
  assert.equal(spawnSync(process.execPath, ['--no-warnings', bin, 'init', '.'], { cwd: work, env }).status, 0);
  // A fake agent that marks its start and then works until it is stopped or the test is over: an agent started again after the
  // sign was lifted would otherwise outlive the killed engine and hold its output pipes open for the whole timer.
  const started = join(dir, 'started'), over = join(dir, 'over'), agent = join(dir, 'agent.mjs');
  writeFileSync(agent, `import { writeFileSync, existsSync } from 'node:fs'; writeFileSync(${JSON.stringify(started)}, String(process.pid)); setInterval(() => { if (existsSync(${JSON.stringify(over)})) process.exit(0); }, 100); setTimeout(() => {}, 120000);\n`);
  const file = join(work, 'outcome-factory.json'), cfg = JSON.parse(readFileSync(file, 'utf8'));
  cfg.adapters.agent = { cmd: process.execPath, args: [agent], output: 'text' };
  // A busy or full CI machine must not hold the run back: the load and disk guards are off here.
  cfg.guard = { maxLoad: 1e9, minFree: 0 }; cfg.minFreeGb = 0;
  writeFileSync(file, JSON.stringify(cfg, null, 2));
  // Outcome O-1 with one build ticket under it; T-9 stands apart for the blockers route.
  mkdirSync(join(work, 'state'), { recursive: true });
  const seed = open(join(work, cfg.db));
  seed.upsertTicket({ id: 'O-1', source: 'local', title: 'Outcome', job: 'review', intent: 'open' });
  seed.upsertTicket({ id: 'O-1-1', source: 'local', title: 'Work', job: 'build', parent: 'O-1', outcome: 'O-1', intent: 'open' });
  seed.upsertTicket({ id: 'T-9', source: 'local', title: 'Apart', job: 'build', intent: 'held' });
  seed.close?.();

  const engine = spawn(process.execPath, ['--no-warnings', bin, 'serve'], { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  for (const s of [engine.stdout, engine.stderr]) s.on('data', d => { out += d; });
  // 'close' comes once its output pipes are shut too: a pipe still open would count as a leak of the shared test process.
  const closed = new Promise(ok => engine.once('close', ok));
  t.after(async () => { writeFileSync(over, ''); engine.kill('SIGKILL'); await closed; rmSync(dir, { recursive: true, force: true }); });
  const claim = await until(() => readClaim(home));
  assert.ok(claim, `the engine claims its port:\n${out}`);
  const call = (method, path, b) => fetch(`http://127.0.0.1:${claim.port}${path}`, { method, headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, ...(b && { body: JSON.stringify(b) }) });
  const runsOf = async id => (await (await call('GET', '/api/runs')).json()).filter(r => r.ticket === id);
  // A stopped agent whose parent never collects it stays a zombie, which a signal 0 still finds: it runs nothing, so it counts as stopped.
  const alive = pid => {
    try { process.kill(pid, 0); } catch { return false; }
    try { return !/^\d+ \(.*\) [ZX]/.test(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return true; }
  };

  // The lanes route.
  const lanes = await call('GET', '/api/lanes');
  assert.equal(lanes.status, 200);
  assert.ok((await lanes.json()).lanes.some(l => l.id === 'main'), 'the lanes of the config');

  // The blockers route: T-9 waits on O-1-1, then not.
  const on = await call('PUT', '/api/tickets/T-9/blockers', { add: ['O-1-1'] });
  assert.equal(on.status, 200, out);
  assert.deepEqual((await on.json()).blockers, ['O-1-1']);
  const off = await call('PUT', '/api/tickets/T-9/blockers', { remove: ['O-1-1'] });
  assert.equal(off.status, 200);
  assert.deepEqual((await off.json()).blockers, []);

  // A run starts under O-1; the sign on O-1 stops it.
  assert.ok(await until(() => existsSync(started)), `the build under the outcome starts:\n${out}`);
  const signed = await call('PUT', '/api/tickets/O-1/sign', { signed: true });
  assert.equal(signed.status, 200, out);
  assert.equal((await signed.json()).signed, true);
  assert.ok(await until(() => /O-1-1 withdrawn: a stop sign holds it/.test(out)), `the run under the sign stops:\n${out}`);
  // The agent writes its pid in one call, but the file exists a moment before it holds it: read it once it does.
  const pid = Number(await until(() => readFileSync(started, 'utf8').trim()));
  assert.ok(pid > 0, 'the agent wrote its pid');
  assert.ok(await until(() => !alive(pid), 60000), `the agent of the run is stopped (pid ${pid}, state ${(() => { try { return readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^\d+ \(.*\) /, '').slice(0, 1); } catch { return 'gone'; } })()}):\n${out}`);
  assert.ok(await until(async () => (rs => rs.length > 0 && rs.every(r => !['running', 'cancelling'].includes(r.state)))(await runsOf('O-1-1')), 60000), 'the run is no longer running');
  assert.ok(await until(async () => (await (await call('GET', '/api/tickets/O-1-1')).json()).explain === 'held: the stop sign on O-1', 60000), 'the ticket waits on the sign');
  assert.equal((await call('PUT', '/api/tickets/O-1/sign', { signed: false })).status, 200);
  // With the sign lifted the engine starts the run again: a slow machine kills the engine after that, so wait for it here.
  assert.ok(await until(async () => (await runsOf('O-1-1')).some(r => r.state === 'running'), 30000), 'the run starts again once the sign is lifted');
});

test('docs/api.md and docs/openapi.json say a stop sign stops running work', () => {
  const md = readFileSync(join(root, 'docs/api.md'), 'utf8').split('\n').find(l => l.includes('PUT /api/tickets/:id/sign'));
  assert.match(md, /a running run stops/);
  const api = JSON.parse(readFileSync(join(root, 'docs/openapi.json'), 'utf8'));
  assert.match(api.paths['/api/tickets/{id}/sign'].put.summary, /a running run stops/);
});
