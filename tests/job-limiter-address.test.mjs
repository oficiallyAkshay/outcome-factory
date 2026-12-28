// An agent session started by a job process gets the limiter's address and the job token from the file the serving engine keeps beside
// its database, and follows a restart of the engine on another port and token (adapters/agent/write-turn.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { agentLimit, jobToken, keepLimiter, limiterFile, readLimiter } from '../adapters/agent/write-turn.mjs';
import { createApi } from '../src/api.mjs';
import { open } from '../src/db.mjs';
import { isEnabled } from '../src/limiter.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// Without what this test's own session may hold.
const clean = extra => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('OF_') || k === 'OF_RUN_TMP_ROOT')), ...extra });
const listen = async (db, token) => { const api = createApi(db, { token }); await new Promise(r => api.listen(0, '127.0.0.1', r)); return { api, url: `http://127.0.0.1:${api.address().port}` }; };

test('a job process gives its agent session both variables, and the session follows a restart of the engine', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-jobenv-')), seen = join(dir, 'env.json'), script = join(dir, 'agent.mjs'), config = join(dir, 'c.json');
  mkdirSync(join(dir, 'runbooks'));
  mkdirSync(join(dir, 'state'));
  writeFileSync(script, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(seen)}, JSON.stringify(process.env));\nconsole.log('RESULT: {"status":"done","result":"done"}');\n`);
  writeFileSync(join(dir, 'runbooks', 'envjob.json'), JSON.stringify({ id: 'envjob', steps: [{ id: 'a', label: 'Look', kind: 'agent', index: 'i.md' }] }));
  writeFileSync(join(dir, 'i.md'), 'Look.\n');
  writeFileSync(config, JSON.stringify({ db: 'state/work.db', runbooks: 'runbooks', adapters: { tracker: { kind: 'local' }, agent: { cmd: process.execPath, args: [script], output: 'text' } } }));
  const file = join(dir, 'state', 'work.db'), db = open(file);
  db.upsertTicket({ id: 'T-1', source: 'test', title: 't', job: 'envjob', intent: 'open' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'envjob', lane: 'm', ttl: 60_000, owner: 'x' });
  const first = await listen(db, 'engine-token-1');
  let second;
  try {
    keepLimiter(limiterFile(file), { url: first.url, token: jobToken('engine-token-1') });
    assert.equal(statSync(limiterFile(file)).mode & 0o077, 0, 'only its owner reads the file');
    const job = spawn(process.execPath, ['--no-warnings', join(root, 'src', 'job-process.mjs'), '--db', file, '--run', 'T-1#1', '--engine', join(root, 'src', 'engine.mjs'), '--config', config],
      { cwd: dir, env: clean({ HOME: dir, OF_HOME: join(dir, 'home') }), stdio: ['ignore', 'pipe', 'pipe'], detached: true }); // its own group, as the controller starts it
    let said = '';
    for (const s of [job.stdout, job.stderr]) s.on('data', d => { said += d; });
    await new Promise(ok => job.on('exit', ok));
    let env;
    try { env = JSON.parse(readFileSync(seen, 'utf8')); } catch { assert.fail(`the agent never started: ${said}`); }
    assert.equal(env.OF_LIMITER_URL, first.url);
    assert.equal(env.OF_LIMITER_TOKEN, jobToken('engine-token-1'));
    assert.ok(!JSON.stringify(env).includes('engine-token-1'), 'never the engine\'s own token');

    const said2 = [], limit = () => agentLimit(env, { sleep: async () => {}, say: t => said2.push(t) });
    assert.equal(await limit().take('pr.merge', 'k1'), null, said2.join());
    // The engine starts again: another port and another token, and the session keeps its old environment.
    first.api.close();
    second = await listen(db, 'engine-token-2');
    keepLimiter(limiterFile(file), { url: second.url, token: jobToken('engine-token-2') });
    assert.equal(await limit().take('pr.merge', 'k2'), null, said2.join());
  } finally { first.api.close(); second?.api.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('serve keeps the job token and its address beside the database', async () => {
  const home = mkdtempSync(join(tmpdir(), 'of-srv-home-')), work = mkdtempSync(join(tmpdir(), 'of-srv-'));
  const env = clean({ OF_HOME: home, OF_PORT: '0' });
  assert.equal(spawnSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), 'init', '.'], { cwd: work, env }).status, 0);
  const serve = spawn(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), 'serve'], { cwd: work, env, stdio: 'ignore' });
  const exited = new Promise(ok => serve.on('exit', ok));
  try {
    const file = limiterFile(join(work, 'state', 'work.db'));
    let kept = null;
    for (let i = 0; i < 600 && !(kept = readLimiter(file)); i++) await new Promise(r => setTimeout(r, 50));
    assert.ok(kept, 'serve kept no limiter file');
    assert.equal(kept.token, jobToken(readFileSync(join(home, 'owner.token'), 'utf8').trim()));
    const r = await fetch(`${kept.url}/api/limiter/turn`, { method: 'POST', headers: { authorization: `Bearer ${kept.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'pr.merge', key: 'k1' }) });
    assert.equal((await r.json()).go, true);
    // limiter.enabled is read on a reload, with no restart.
    const db = open(join(work, 'state', 'work.db'));
    try {
      assert.equal(isEnabled(db), true);
      const config = join(work, 'outcome-factory.json');
      writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, 'utf8')), limiter: { enabled: false } }));
      for (let i = 0; i < 600 && isEnabled(db); i++) await new Promise(r => setTimeout(r, 50));
      assert.equal(isEnabled(db), false);
    } finally { db.close(); }
  } finally { serve.kill('SIGTERM'); await exited; rmSync(home, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); }
});
