// The app asks the engine to restart (POST /api/engine/restart), as after an app update that changes the settings it
// gives the engine at start. Real serve under a supervisor, two calls: one answer each, one restart, exit 75, claim released.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readClaim } from '../src/claim.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'bin/of.mjs');
const until = async (f, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await f(); if (v) return v; await new Promise(r => setTimeout(r, 50)); } return null; };

test('POST /api/engine/restart answers first, then restarts the engine once with its jobs handed over', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'of-restart-route-')), home = join(dir, 'home'), work = join(dir, 'work');
  mkdirSync(work);
  const env = { ...process.env, OF_HOME: home, OF_PORT: '0', OF_TOKEN: 't', OF_ENGINE_HOME: join(dir, 'eh'), HOME: dir, OF_SUPERVISED: '1', OF_UPDATE_AUTO: '0' };
  delete env.OF_REPLACES_PID;
  assert.equal(spawnSync(process.execPath, ['--no-warnings', bin, 'init', '.'], { cwd: work, env }).status, 0);
  const engine = spawn(process.execPath, ['--no-warnings', bin, 'serve'], { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  for (const s of [engine.stdout, engine.stderr]) s.on('data', d => { out += d; });
  const exited = new Promise(ok => engine.on('close', code => ok(code)));
  t.after(() => { engine.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); });
  const claim = await until(() => readClaim(home));
  assert.ok(claim, 'the engine claims its port');
  const call = () => fetch(`http://127.0.0.1:${claim.port}/api/engine/restart`, { method: 'POST', headers: { authorization: 'Bearer t' } });
  const [a, b] = await Promise.all([call(), call()]);
  assert.equal(a.status, 202);
  assert.deepEqual(await a.json(), { restarting: true }, 'the answer reaches the caller before the engine stops');
  assert.equal(b.status, 202);
  assert.equal(await exited, 75, 'under a supervisor the engine exits 75 so the supervisor starts it again');
  assert.equal(out.match(/restarting, \d+ running job\(s\) keep running/g)?.length, 1, `one restart, jobs handed over:\n${out}`);
  assert.equal(readClaim(home), null, 'the claim is released for the new engine');
});
