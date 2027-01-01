// The config on a running engine: a repository added to adapters.repos takes work with no restart, and every other
// top-level section is either applied live or shown on the board as "restart needed: <key>". The schema's x-reload
// mark is the one list of which key needs a restart. Real `serve` processes, a code step in place of an agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SCHEMAS } from '../src/schema.mjs';
import { open } from '../src/db.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'bin/of.mjs');
const TOKEN = 'live-config-test-token';
const until = async (f, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await f(); if (v) return v; await new Promise(r => setTimeout(r, 50)); } throw new Error('timed out'); };

// An install whose outcome job is one code step that writes a file named for the ticket's repository: a started run leaves it.
function install() {
  const home = mkdtempSync(join(tmpdir(), 'of-live-home-')), work = mkdtempSync(join(tmpdir(), 'of-live-'));
  assert.equal(spawnSync(process.execPath, ['--no-warnings', bin, 'init', '.'], { cwd: work, env: { ...process.env, OF_HOME: home } }).status, 0);
  for (const r of ['alpha', 'beta']) mkdirSync(join(work, 'clones', r), { recursive: true });
  writeFileSync(join(work, 'steps.mjs'), `import { writeFileSync } from 'node:fs';\nexport const code = { probe: ({ ticket }) => { writeFileSync(${JSON.stringify(work)} + '/started-' + ticket.repo, ticket.id); return 'ok'; } };\n`);
  writeFileSync(join(work, 'runbooks', 'probe.json'), JSON.stringify({ id: 'probe', steps: [{ id: 'probe', kind: 'code', run: 'probe' }] }));
  const file = join(work, 'outcome-factory.json');
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  cfg.code = 'steps.mjs';
  cfg.update = { auto: false };
  cfg.strays = { everyHours: 500 };
  cfg.guard = { maxLoad: 1000 }; // a busy CI runner must not hold the probe ticket for load
  cfg.adapters.tracker.parentJob = 'probe';
  cfg.adapters.repos = { alpha: { path: 'clones/alpha', github: 'o/alpha' } };
  writeFileSync(file, JSON.stringify(cfg, null, 2));
  return { home, work, file, cfg };
}

function serve({ home, work }) {
  const p = spawn(process.execPath, ['--no-warnings', bin, 'serve'], { cwd: work, env: { ...process.env, OF_HOME: home, OF_PORT: '0', OF_TOKEN: TOKEN, OF_UPDATE_AUTO: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.out = '';
  p.stdout.on('data', d => { p.out += d; });
  p.stderr.on('data', d => { p.out += d; });
  p.exited = new Promise(ok => p.on('exit', ok));
  return p;
}

async function started(home, p) {
  const claim = await until(() => { try { return JSON.parse(readFileSync(join(home, 'engine.json'), 'utf8')); } catch { return null; } }).catch(() => { throw new Error(`no claim; engine said:\n${p.out}`); });
  const call = async (method, path, body) => {
    const r = await fetch(`${claim.url}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, ...(body && { body: JSON.stringify(body) }) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  return call;
}

// The engine's log lines about a reload (the Mac app writes the engine's output to engine.log).
const reloadLines = p => p.out.split('\n').filter(l => /config (not )?reloaded|restart needed/.test(l));

// Write the config file and wait for the engine to read it: each reload, kept or refused, writes exactly one log line.
async function write(p, file, text, kept = true) {
  const before = reloadLines(p).length;
  writeFileSync(file, text);
  await until(() => reloadLines(p).length > before).catch(() => { throw new Error(`no reload; engine said:\n${p.out}`); });
  await new Promise(r => setTimeout(r, 300)); // any second line of the same reload has landed
  const lines = reloadLines(p).slice(before);
  assert.equal(lines.length, 1, `one log line a reload:\n${lines.join('\n')}`);
  assert.match(lines[0], kept ? /^\S+ config reloaded from / : /^\S+ config not reloaded, old config kept: /);
}
const edit = (p, file, cfg) => write(p, file, JSON.stringify(cfg, null, 2));

const stop = async (p, ...dirs) => { p.kill('SIGTERM'); let giveUp; await Promise.race([p.exited, new Promise(r => { giveUp = setTimeout(r, 5000); })]); clearTimeout(giveUp); p.kill('SIGKILL'); await p.exited; p.stdout.destroy(); p.stderr.destroy(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); };
const restartAlarms = async call => (await call('GET', '/api/stats')).body.alarms.filter(a => a.key.startsWith('engine:restart:')).map(a => a.text).sort();
// The window's sums (stats, lanes) may come from the front's memory, up to about a second older than the board (header x-sum-stale), so a
// read just after a reload is read again until it shows the board's state; it fails with the last answer when none does.
const settles = async (read, want, why) => {
  let last;
  await until(async () => { last = await read(); return JSON.stringify(last) === JSON.stringify(want); }, 8000).catch(() => assert.deepEqual(last, want, why));
};

test('a repository added to adapters.repos on a running engine takes its first ticket with no restart', async () => {
  const x = install();
  const p = serve(x);
  try {
    const call = await started(x.home, p);
    const refused = await call('POST', '/api/goals', { text: 'Ship the beta page', repo: 'beta' });
    assert.equal(refused.status, 400, 'beta is not a known repository yet');
    assert.match(refused.body.error ?? JSON.stringify(refused.body), /no repo beta/);
    await write(p, x.file, '{ "adapters": ', false); // a half-written file is refused: the old config stays and the log says so
    assert.equal((await call('POST', '/api/goals', { text: 'Ship the beta page', repo: 'beta' })).status, 400);
    await edit(p, x.file, { ...x.cfg, adapters: { ...x.cfg.adapters, repos: { ...x.cfg.adapters.repos, beta: { path: 'clones/beta', github: 'o/beta' } } } });
    const made = await call('POST', '/api/goals', { text: 'Ship the beta page', repo: 'beta' });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    await until(() => existsSync(join(x.work, 'started-beta'))).catch(() => { throw new Error(`the beta ticket never started; engine said:\n${p.out}`); });
    assert.equal(readFileSync(join(x.work, 'started-beta'), 'utf8'), made.body.id);
    assert.deepEqual(await restartAlarms(call), [], 'a repository added live needs no restart');
    assert.doesNotMatch(p.out, /restart needed/);
  } finally { await stop(p, x.home, x.work); }
});

// One edit for every top-level section of the config schema. A section added to the schema with no edit here fails the test.
function edits(work) {
  cpSync(join(work, 'runbooks'), join(work, 'runbooks2'), { recursive: true });
  cpSync(join(work, 'workflows'), join(work, 'workflows2'), { recursive: true });
  cpSync(join(work, 'steps.mjs'), join(work, 'steps2.mjs'));
  cpSync(join(work, 'tools.json'), join(work, 'tools2.json'));
  return {
    paused: () => true,
    cards: () => ({ npm: true }),
    minFreeGb: () => 1,
    slots: () => 5,
    sideJobs: () => 4,
    port: () => 7421,
    db: () => 'state/other.db',
    snapshots: () => ({ copyTo: 'snaps' }),
    web: () => 'site',
    runbooks: () => 'runbooks2',
    workflows: () => 'workflows2',
    code: () => 'steps2.mjs',
    lanes: c => c.lanes.map(l => ({ ...l, slots: l.slots + 1 })),
    pools: c => c.pools.map(l => ({ ...l, slots: l.slots + 1 })),
    laneOrder: c => (c.lanes ?? []).map(l => l.id).reverse(),
    tools: () => 'tools2.json',
    cards: () => ({ reviews: true }),
    companions: () => ({ cleanup: 'none' }),
    update: () => ({ auto: false, everyHours: 400 }),
    strays: () => ({ everyHours: 400 }),
    updaters: () => [{ tool: 'tp', machine: 'dev Mac', version: 'tp --version' }],
    githubPollSeconds: () => 0,
    pullEverySeconds: () => 120,
    pullBackoffSeconds: () => 60,
    pullBackoffMaxMinutes: () => 20,
    learn: () => ({ everyHours: 400 }),
    screen: () => ({ maxDeletions: 500 }),
    spillproof: () => ({ enabled: false }),
    designMethod: () => ({ version: '2' }),
    cards: () => ({ reviews: true, commands: true }),
    classes: () => ['security'],
    cors: () => ['http://localhost:3000'],
    proxy: () => ({ logins: ['person@corp'] }),
    filing: c => ({ ...c.filing, compound: 'Fix it all' }),
    webhooks: () => ({ fallbackMinutes: 20 }),
    limiter: () => ({ farUrl: 'http://engine-mac.tail.invalid:7421' }),
    limits: () => ({ resumes: 4 }),
    api: () => ({ busy: 7 }),
    guard: () => ({ maxLoad: 2000 }),
    chatPlant: () => ({ url: 'http://localhost:3000' }),
    chat: () => ({ writingContract: "/tmp/contract.txt" }),
    meters: () => ({ thermal: { file: 'thermal.json' } }),
    adapters: c => ({ ...c.adapters, agent: { ...c.adapters.agent, branchPrefix: 'live/' } }),
  };
}

test('every top-level config section edited on a running engine is applied live or shown on the board as restart needed', async () => {
  const x = install();
  const p = serve(x);
  try {
    const call = await started(x.home, p);
    const props = SCHEMAS.config.properties;
    const keys = Object.keys(props).filter(k => !['$schema', 'version'].includes(k));
    const change = edits(x.work);
    assert.deepEqual(keys.filter(k => !change[k]), [], 'each config section has an edit in this test');
    assert.deepEqual(keys.filter(k => !['live', 'job', 'boot'].includes(props[k]['x-reload'])), [], 'each config section says in the schema when it applies');
    const next = structuredClone(x.cfg);
    for (const k of keys) next[k] = change[k](next);
    assert.notDeepEqual(next.lanes, x.cfg.lanes);
    await edit(p, x.file, next);
    const needs = keys.filter(k => props[k]['x-reload'] !== 'live');
    await settles(() => restartAlarms(call), needs.map(k => `restart needed: ${k}`).sort(), 'the board names exactly the sections that wait for a restart');
    // A live section reached the engine: the lane and pool slots, read back through the API.
    const slotsOf = async () => { const l = (await call('GET', '/api/lanes')).body; return [l.lanes.map(x => x.slots), l.pools.map(x => x.slots)]; };
    await settles(slotsOf, [next.lanes.map(l => l.slots), next.pools.map(l => l.slots)], 'the lane and pool slots reached the engine');
    // Putting the file back clears every restart alarm: nothing differs from what the engine booted with.
    await edit(p, x.file, x.cfg);
    await settles(() => restartAlarms(call), [], 'putting the file back clears every restart alarm');
  } finally { await stop(p, x.home, x.work); }
});

test('a config that still holds the retired proof canary keys starts with no error and no alarm, and an old alarm of its key is cleared', async () => {
  const x = install();
  x.cfg.proofCanary = { repo: 'o/throwaway', stream: 'OF-System' };
  x.cfg.adapters.repos.alpha.canary = true;
  writeFileSync(x.file, JSON.stringify(x.cfg, null, 2));
  mkdirSync(join(x.work, 'state'), { recursive: true });
  const db = open(join(x.work, 'state/work.db'));
  db.alarm({ key: 'proof-canary', text: 'The proof canary failed after the update to 0.1.0' });
  db.close();
  const p = serve(x);
  try {
    const call = await started(x.home, p);
    await until(async () => !(await call('GET', '/api/stats')).body.alarms.some(a => a.key === 'proof-canary'));
    assert.deepEqual((await call('GET', '/api/stats')).body.alarms.filter(a => /canary/i.test(a.key + a.text)), []);
    assert.doesNotMatch(p.out, /canary|invalid config|not valid/i);
    assert.equal((await call('GET', '/api/stats')).body.proof_canary, undefined);
  } finally { await stop(p, x.home, x.work); }
});
