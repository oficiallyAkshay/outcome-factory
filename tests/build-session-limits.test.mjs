// A build session cannot change the live cell limits, the lane slots, the machine total or the job runner setting: its outage
// trial runs on a second engine. The app's same call is accepted, and each change (refused ones too) shows on GET /api/config.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { loadConfig } from '../src/config.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { LIMIT } from '../src/burst.mjs';
import { callerOf, peerRun, noteRunnerFile, runnerChanges, RUN_VAR } from '../src/caller.mjs';

const far = { cmd: ['runner'], slots: 2, repos: ['priv'] };
const CONFIG = { slots: 6, lanes: [{ id: 'web', key: 'repo', values: ['web'], slots: 2 }, { id: 'rest', catchAll: true, slots: 4 }], adapters: { agent: { remoteSlots: far } } };

async function start(caller) {
  const file = join(mkdtempSync(join(tmpdir(), 'of-session-')), 'outcome-factory.json');
  writeFileSync(file, JSON.stringify(CONFIG, null, 2) + '\n');
  const cfg = loadConfig(file), db = open();
  const agent = cliAgent({ run: async () => '', remoteSlots: cfg.adapters.agent.remoteSlots });
  const srv = createApi(db, { lanes: cfg.lanes, slots: cfg.machineSlots, pools: cfg.pools, configFile: file, agent, token: '', log: () => {}, ...(caller && { caller }) }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = (method, path, b, headers = {}) => fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(b) });
  return { file, db, srv, base, call };
}

const WRITES = [
  ['PUT', '/api/cells/limits', { remote: 0 }],
  ['PUT', '/api/config/slots', { total: 6, remote: 0 }],
  ['PUT', '/api/config/models', { build: 'opus' }],
  ['POST', '/api/lanes/web', { slots: 0 }],
];

test('a call from a build session that sets a cell limit, lane slots or the machine total is refused with the reason', async () => {
  const s = await start(async () => ({ run: 'run-42', by: 'process' }));
  const before = readFileSync(s.file, 'utf8');
  try {
    for (const [method, path, b] of WRITES) {
      const r = await s.call(method, path, b);
      assert.equal(r.status, 403, path);
      const e = await r.json();
      assert.equal(e.code, 'build_session', path);
      assert.match(e.error, /build session may not change the live cell limits, lane slots, machine total or job runner setting/, path);
      assert.match(e.error, /second engine with its own database, port and settings/, path);
    }
    assert.equal(readFileSync(s.file, 'utf8'), before, 'the settings file is unchanged');
    assert.equal(s.db.kv(`${LIMIT}remote`), null, 'no limit is set');
    const shown = (await (await fetch(`${s.base}/api/config`)).json()).runnerChanges;
    assert.equal(shown.length, WRITES.length);
    assert.ok(shown.every(c => c.refused && c.by === 'build session run-42'), 'each refusal shows on the Settings page');
    assert.equal((await s.call('POST', '/api/lanes/web', { mode: 'off' })).status, 200, 'a lane mode is not a limit');
  } finally { s.srv.close(); }
});

test('the same calls from the app are accepted, and each change shows who made it', async () => {
  const s = await start(async () => null);
  try {
    for (const [method, path, b] of WRITES) assert.equal((await s.call(method, path, b)).status, 200, path);
    const saved = JSON.parse(readFileSync(s.file, 'utf8'));
    assert.equal(saved.adapters.agent.remoteSlots.slots, 0);
    assert.equal(saved.lanes[0].slots, 0);
    assert.equal(s.db.kv(`${LIMIT}remote`), '0');
    const shown = (await (await fetch(`${s.base}/api/config`)).json()).runnerChanges;
    assert.deepEqual(shown.map(c => [c.what, c.by, c.refused ?? false]), [['remoteSlots', 'the API', false], ['remote cell limit', 'the API', false]]);
    assert.equal(shown[0].from.slots, 2);
    assert.equal(shown[0].to.slots, 0);
    assert.deepEqual([shown[1].from, shown[1].to], [null, 0]);
  } finally { s.srv.close(); }
});

test('the x-of-run header names a build session', async () => {
  const s = await start(async req => callerOf(req, { peer: async () => null }));
  try {
    assert.equal((await s.call('PUT', '/api/cells/limits', { remote: 1 }, { 'x-of-run': 'run-7' })).status, 403);
    assert.equal((await s.call('PUT', '/api/cells/limits', { remote: 1 })).status, 200);
  } finally { s.srv.close(); }
});

const hasLsof = (() => { try { execFileSync('lsof', ['-v'], { stdio: 'ignore' }); return true; } catch (e) { return e.status !== undefined && e.code !== 'ENOENT'; } })();

test('a process with the session mark is found at the other end of its connection', { skip: !hasLsof && 'this machine has no lsof' }, async () => {
  const s = await start();
  try {
    const script = `fetch(process.argv[1], { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"remote":1}' }).then(r => console.log(r.status))`;
    const status = env => new Promise((ok, no) => {
      const c = spawn(process.execPath, ['-e', script, `${s.base}/api/cells/limits`], { env: { PATH: process.env.PATH, ...env } });
      let out = ''; c.stdout.on('data', d => { out += d; }); c.on('error', no); c.on('close', () => ok(Number(out.trim())));
    });
    assert.equal(await status({ [RUN_VAR]: 'run-9' }), 403, 'a process of a build session is refused');
    assert.equal(await status({}), 200, 'a process without the mark is accepted');
    assert.equal(runnerChanges(s.db).find(c => c.refused).by, 'build session run-9');
  } finally { s.srv.close(); }
});

test('peerRun reads the mark of the process at the other end, never its own', async () => {
  const run = async (cmd, args) => cmd === 'lsof' ? `${process.pid}\n4242\n` : args.at(-1) === '4242' ? `node x.mjs PATH=/bin ${RUN_VAR}=run-3 HOME=/h` : '';
  assert.equal(await peerRun(5000, { run, os: 'darwin' }), 'run-3');
  assert.equal(await peerRun(5000, { run: async cmd => cmd === 'lsof' ? `${process.pid}\n` : `${RUN_VAR}=run-1` , os: 'darwin' }), null, 'its own process is left out');
  assert.equal(await peerRun(5000, { run: async () => { throw new Error('no lsof'); }, os: 'darwin' }), null, 'no lsof: cannot tell');
  assert.equal(await peerRun(undefined, { run }), null);
});

test('a job runner setting changed in the settings file is logged once, and the API write read back is not', () => {
  const db = open(), said = [];
  noteRunnerFile(db, far, { ...far, slots: 5 }, m => said.push(m));
  assert.equal(runnerChanges(db)[0].by, 'the settings file');
  assert.match(said[0], /remoteSlots changed by the settings file/);
  assert.equal(noteRunnerFile(db, far, { ...far, slots: 5 }), null, 'the same change read again is not logged twice');
  assert.equal(noteRunnerFile(db, far, far), null, 'no change');
});

test('each agent session gets its run id as the session mark', async () => {
  const script = `console.log("RESULT: " + JSON.stringify({ status: "done", result: process.env.${RUN_VAR} ?? "none" }))`;
  const out = await cliAgent({ preset: 'codex', cmd: process.execPath, args: ['-e', script] }).run({ run: 'run-5', index: 'i.md', ticket: { id: 'T-1', title: 't' }, outputs: {} });
  assert.equal(out.result, 'run-5');
});
