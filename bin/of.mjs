#!/usr/bin/env node
// outcome-factory: init | goal | install | doctor | serve | update | version | tick | status | restart <id> | service | schema check | runbook check | workflow plan <id> | lanes | lane | lessons import <folder> | learn | compare | screen history <repo>
import { parseArgs } from 'node:util';
import { mkdirSync, writeFileSync, existsSync, readFileSync, cpSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { execFileSync } from 'node:child_process';
import { planGoal } from '../src/outcomes.mjs';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { loadConfig, pinConfig, prunePins, setLaneMode, watchConfig, bootView, restartKeys } from '../src/config.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';
import { schedule } from '../src/router.mjs';
import { modeOf, layoutOf } from '../src/lanes.mjs';
import { scheduler, pullSeconds } from '../src/scheduler.mjs';
import { serial, periodic, pullAndTick, trackerHealth, fault, healed, tickFinished, tickAge, watchTick } from '../src/intake.mjs';
import { checkFile, formatErrors } from '../src/schema.mjs';
import { planWorkflow, formatPlan, checkConfig } from '../src/workflows.mjs';
import { buildEngine, allSteps } from '../src/engine.mjs';
import { createPlatform } from '../adapters/platform/index.mjs';
import { install, doctor, format, bootFailed, bootWorked, engineFaults } from '../src/setup.mjs';
import { update, VERSION } from '../src/update.mjs';
import { running, lock, claim, release, newToken } from '../src/claim.mjs';
import { importLessons, learn } from '../src/lessons.mjs';
import { privateWords, screenHistory, screenState } from '../src/screen.mjs';
import { exec } from '../adapters/exec.mjs';
import { settleStrays } from '../src/strays.mjs';
import { restartEngine, stopEngine } from '../src/restart.mjs';
import { tracker } from '../src/drain.mjs';
import { register, secrets } from '../src/webhooks.mjs';
import { compareLane, formatCompare, guardReload, guardBoot, decideLaneMode } from '../src/compare.mjs';
import { spawn } from 'node:child_process';

const platform = createPlatform();
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let { values: o, positionals: [cmd = 'help', ...rest] } = parseArgs({ allowPositionals: true, options: {
  config: { type: 'string', default: 'outcome-factory.json' }, every: { type: 'string' }, json: { type: 'boolean' }, param: { type: 'string', multiple: true }, schema: { type: 'string' },
  dir: { type: 'string' }, repo: { type: 'string', multiple: true }, team: { type: 'string' }, scope: { type: 'string' }, lane: { type: 'string' }, since: { type: 'string' }, 'no-service': { type: 'boolean' }, check: { type: 'boolean' }, force: { type: 'boolean' }, port: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
if (o.help) rest.unshift(cmd), cmd = 'help';

// The one start guard for a controller (serve and tick): a probe of the claim, then the O_EXCL lock, which also catches an engine that is
// still booting or has a blocked loop. Returns the reason to stand down, or null with the lock held by this process.
async function standDown({ except = [] } = {}) {
  const other = await running({ except });
  if (other) return `Outcome Factory already runs on port ${other.port} (pid ${other.pid})`;
  if (!lock({ except })) return 'Outcome Factory already starts or runs on this Mac (engine.lock is held by a live process)';
  return null;
}

// The read side of the commands that only look (status): the config and the database, never a controller (its constructor writes).
function openOnly() {
  const cfg = loadConfig(o.config);
  mkdirSync(dirname(cfg.db), { recursive: true });
  return { cfg, db: open(cfg.db) };
}

async function boot() {
  const cfg0 = loadConfig(o.config);
  mkdirSync(dirname(cfg0.db), { recursive: true });
  try { const b = await bootOne(cfg0); bootWorked(cfg0.db); return b; } catch (e) { bootFailed(cfg0.db, e); throw e; } // the reason stays where doctor and status read it
}
async function bootOne(cfg0) {
  const db = open(cfg0.db, { copyTo: cfg0.snapshotCopyTo });
  const cfg = guardBoot(db, cfg0); // a lane the file turns live against a held cutover decision stays held
  let b;
  const { adapters, rules, code, waits } = await buildEngine(cfg, { db });
  // A runbook that names a missing step, a wait check or a fix target is refused at boot, not found by a run halfway.
  const problems = checkConfig(cfg, { code, waits });
  if (problems.length) throw new Error(`runbooks refused:\n${problems.join('\n')}`);
  // Each job runs in its own process, built from the same config.
  const proc = { db: cfg.db, engine: join(root, 'src/engine.mjs'), config: pinConfig(o.config, cfg.text).path };
  const ctl = createController(db, { lanes: cfg.lanes, slots: cfg.slots, pools: cfg.pools, paused: cfg.paused, minFreeGb: cfg.minFreeGb, workDir: resolve(cfg.adapters?.agent?.worktrees ?? join(dirname(cfg.db), 'worktrees.noindex')), runbooks: cfg.runbooks, code, waits, adapters, rules, policy: cfg.policy, process: proc,
    onGate: () => b?.gate?.(), // the pause or a guard reason changed: the API tells its stream
    guard: () => platform.busy(b.cfg.guard), // read on use: a reload changes the limits
    awake: platform.awake, log: m => console.log(new Date().toISOString(), m) });
  const hooks = secrets(cfg); // webhook secrets from `webhooks register`; set, the tracker pull is a slow fallback
  b = { cfg, pinned: cfg, code, waits, db, adapters, ctl, proc, hooks, hooked: !!hooks };
  return b;
}

// A command that changes state goes to the serving engine's API, so the engine stays the one writer. With none serving it is
// the same typed event, appended here and applied at the next start. Returns the API answer, or null when no engine serves.
async function toEngine(path, body) {
  const engine = await running();
  if (!engine) return null;
  const r = await fetch(`${engine.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(engine.token && { authorization: `Bearer ${engine.token}` }) }, body: JSON.stringify(body ?? {}) });
  const answer = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(answer.error ?? `the engine answered ${r.status}`), { details: answer.details });
  return answer;
}

const commands = {
  help() { console.log('outcome-factory init [dir] [--repo <path>...] | goal "<text>" [--repo <name>] | install <git url or folder> [--dir d] [--no-service] | doctor | serve [--port n] | tick | status | restart <id> | service [install|start|stop|status|uninstall] | schema check <file...> [--schema id] | runbook check | workflow plan <id> [--param k=v] | lanes | lane <id> <live|plan-only|off> [--force] | lessons import <folder> [--scope all|repo:<name>|board:<name>] | learn | webhooks register | compare [--lane <id>] [--since <date>] [--json] | screen history <repo> | update [--check] | version'); },
  async init([dir = '.']) {
    const target = resolve(dir);
    if (existsSync(join(target, 'outcome-factory.json'))) return console.log(`config exists in ${target}`);
    // Settle everything before writing, so a bad --repo leaves no half-made folder.
    const repos = Object.fromEntries((o.repo ?? []).map(p => {
      const path = resolve(p);
      let url = '';
      try { url = execFileSync('git', ['-C', path, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch {}
      const github = url.match(/github\.com[:/]([^/]+\/[^/]+?)(\.git)?$/)?.[1];
      if (!github) throw new Error(`${path} has no GitHub origin; clone the repository from GitHub first`);
      return [basename(path).replace(/[^A-Za-z0-9_.-]/g, '-'), { path, github }];
    }));
    // The local board unless Linear is asked for: only with LINEAR_API_KEY set, and a team (--team, or asked here).
    let team = o.team ?? '';
    if (process.env.LINEAR_API_KEY && !team && process.stdin.isTTY) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      team = (await rl.question('LINEAR_API_KEY is set. Linear team key to use as the board (empty: the local board): ')).trim();
      rl.close();
    }
    cpSync(join(root, 'template'), target, { recursive: true });
    const file = join(target, 'outcome-factory.json');
    const cfg = JSON.parse(readFileSync(file, 'utf8'));
    cfg.adapters.tracker = process.env.LINEAR_API_KEY && team ? { kind: 'linear', team, parentJob: 'review' } : { kind: 'local' };
    if (Object.keys(repos).length) { cfg.adapters.repos = repos; cfg.adapters.github = { repo: Object.values(repos)[0].github }; }
    writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`);
    console.log(`config written to ${target} (board: ${cfg.adapters.tracker.kind})`);
    if (!Object.keys(repos).length) console.log('next: run init again with --repo <path to a GitHub clone>, or set adapters.repos by hand');
    console.log(`start it: cd ${target} && outcome-factory serve; then type a goal: outcome-factory goal "<what and when it is done>"`);
  },
  async goal([text]) {
    const cfg = loadConfig(o.config);
    try {
      const sent = await toEngine('/api/goals', { text, repo: o.repo?.[0] ?? null });
      let t = sent;
      if (!sent) {
        const db = open(cfg.db);
        try {
          t = planGoal(db, { text, repo: o.repo?.[0] ?? null }, { repos: cfg.adapters.repos });
          db.addEvent({ key: `goal:${t.id}`, source: 'cli', type: 'goal', ticket: t.id, payload: { text: t.body, repo: t.repo } });
        } finally { db.close(); }
      }
      console.log(`goal ${t.id} added: ${t.title}${t.repo ? ` (repo ${t.repo})` : ''}. outcome-factory serve runs it.`);
    } catch (e) { console.error(e.message); process.exitCode = 1; }
  },
  async install([src]) {
    if (!src) return console.log('usage: outcome-factory install <git url or folder> [--dir <where to clone>] [--no-service]');
    const r = await install(src, { dir: o.dir && resolve(o.dir), service: !o['no-service'] });
    console.log(`config ${r.config}`);
    for (const t of r.tools) console.log(`${t.missing ? 'SKIP' : t.ok ? 'PASS' : 'FAIL'} tool ${t.name}${t.fix ? ` (fix: ${t.fix})` : ''}`);
    if (r.service) console.log(`service file ${r.service.path}; start it with: ${r.service.start.join(' ')}`);
    const d = await doctor(r.config);
    for (const l of d.lines) console.log(format(l));
    process.exitCode = r.ok && d.ok ? 0 : 1;
  },
  async webhooks([sub]) {
    if (sub !== 'register') return commands.help();
    const cfg = loadConfig(o.config);
    const { adapters } = await buildEngine(cfg);
    const made = await register(cfg, { tracker: adapters.tracker });
    console.log(`webhooks made for ${made.join(', ') || 'nothing (no Linear tracker, no GitHub repository)'}; restart the engine to use them`);
  },
  async doctor() {
    const d = await doctor(o.config);
    for (const l of d.lines) console.log(format(l));
    process.exitCode = d.ok ? 0 : 1;
  },
  async tick() {
    // One controller per Mac: a tick beside a running or booting engine would read the same pending events twice, so it stands down.
    const why = await standDown();
    if (why) { console.error(`${why}; it ticks by itself. Post an event to it instead of running a second controller.`); process.exitCode = 1; return; }
    process.once('exit', () => release());
    const b = await boot();
    console.log(`started ${await pullAndTick(b)}`); await b.ctl.settle();
  },
  async serve() {
    try { pullSeconds(o.every); } catch (e) { console.error(e.message); process.exitCode = 1; return; } // a bad --every stops here, before any engine work
    // One engine per Mac: when one already answers, this start is a no-op. A planned restart names the engine it replaces.
    const except = [Number(process.env.OF_REPLACES_PID)].filter(Boolean);
    const why = await standDown({ except });
    if (why) return console.log(why);
    process.once('exit', () => release());
    const fatal = e => { console.error(`serve failed: ${e?.message ?? e}`); try { bootFailed(loadConfig(o.config).db, e); } catch {} release(); process.exit(1); };
    if (o.port) process.env.OF_PORT = String(o.port); // loadConfig reads it: the engine's own links and the job processes see the override
    const b = await boot();
    prunePins(o.config, [b.proc.config]); // only the serving engine prunes old pinned copies, never its own
    const port = b.cfg.port;
    const token = process.env.OF_TOKEN || newToken(); // the API always has a token: OF_TOKEN, else one made at this boot and kept in the claim file
    const api = createApi(b.db, { token, lanes: b.cfg.lanes, slots: b.cfg.slots, pools: b.cfg.pools, configFile: resolve(o.config), web: b.cfg.web, cors: b.cfg.cors, repos: b.cfg.adapters.repos, agent: b.adapters.agent, jobs: Object.keys(b.cfg.runbooks), outcomeJob: b.cfg.adapters.tracker?.parentJob, paused: () => b.ctl.isPaused(),
      onSettings: ({ paused }) => { b.cfg = { ...b.cfg, paused }; b.ctl.configure({ paused }); }, // the pause button: the controller takes it even when the full reload then fails on an unrelated file
      hooks: { prefix: b.cfg.adapters.agent?.branchPrefix, tracker: b.adapters.tracker, ...b.hooks }, cutover: b.cfg.cutover, limits: b.cfg.apiLimits });
    b.gate = () => api.changed();
    api.once('error', fatal); // a failed bind (EADDRINUSE) must not leave a headless engine ticking
    api.listen(port, '127.0.0.1', () => {
      try {
        const bound = api.address().port;
        claim({ port: bound, version: VERSION, token });
        console.log(`api on http://127.0.0.1:${bound}`);
      } catch (e) { fatal(e); }
    });
    // A stray failure in an event callback is logged; the serve loop stays up.
    process.on('uncaughtException', e => console.error('uncaught:', e?.stack ?? e));
    process.on('unhandledRejection', e => console.error('unhandled rejection:', e?.stack ?? e));
    const one = serial(e => { console.error(e.message); fault(b.db, 'tick', e); }); // one tick at a time; a tick that throws leaves its reason as an alarm
    tickFinished(b.db); // the clock of the stalled-tick check starts with the engine
    const work = tracker(); // the periodic chains below: a stop or a restart waits for them (bounded) before the database closes
    const sched = scheduler(); // owns every timer, the config watch and the event listener; stop and restart close it first
    // Every deadline arms its own wake-up: after each tick one timer is set for the earliest due time the controller
    // reports, never sooner than 1 s so no condition can spin the loop; the --every beat is only the safety net (and the intake pull).
    let dueTimer = null;
    sched.own({ close: () => clearTimeout(dueTimer) });
    const arm = () => {
      clearTimeout(dueTimer); dueTimer = null;
      if (sched.closed) return;
      const ms = b.ctl.nextDue?.();
      if (ms != null) { dueTimer = setTimeout(() => wake(), Math.min(Math.max(ms + 5, 1000), 2 ** 31 - 1)); dueTimer.unref?.(); }
    };
    const loop = one(async () => { try { platform.rotateLog(); await pullAndTick(b); tickFinished(b.db); } finally { arm(); } });
    const wake = one(async () => { try { await pullAndTick(b, { pull: false }); tickFinished(b.db); } finally { arm(); } }); // tick, then push at once; a paused tick is cheap and holds the sessions at once
    sched.listen(b.db, 'event', wake); // a new event wakes the controller at once
    loop();
    // The pull beat re-reads the live config each time, so a changed pullEverySeconds applies at the next beat.
    const beat = () => sched.timeout(async () => { try { await loop(); } finally { beat(); } }, pullSeconds(o.every, b.cfg) * 1000);
    beat();
    // Shut down gracefully: running steps finish (or are recorded for resume), then the process exits.
    const stop = () => stopEngine({ sched, api, ctl: b.ctl, db: b.db, release, drain: () => work.drain(), supervised: process.env.OF_SUPERVISED, exit: code => process.exit(code) });
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    // Updates: check now and then; a newer release is installed and the engine restarts on it at once. Running jobs
    // are handed over, not stopped and not waited for. Off with "update": { "auto": false } in the config.
    const auto = () => b.cfg.update.auto !== false;
    const restart = version => restartEngine({ sched, api, ctl: b.ctl, db: b.db, release, drain: () => work.drain({ except: ['update'] }), version, supervised: process.env.OF_SUPERVISED,
      spawnNew: () => spawn(process.execPath, process.argv.slice(1), { stdio: 'inherit', detached: true, env: { ...process.env, OF_REPLACES_PID: String(process.pid) } }).unref(),
      exit: code => process.exit(code) });
    const check = serial(e => console.error(e.message))(async () => { // its own chain: a slow update fetch never holds the tick
      if (!auto()) return;
      const r = await update();
      if (r.state === 'failed') fault(b.db, 'update', r.error); else healed(b.db, 'update'); // a failed check or install is an engine alarm until a good one
      if (r.state === 'installed') return restart(r.version);
      if (r.state !== 'current') console.log(new Date().toISOString(), `update ${r.state}${r.version ? ` ${r.version}` : ''}${r.error ? `: ${r.error}` : ''}`);
    });
    // Update checks, the learning pass (off unless "learn": { "everyHours": n }) and the stray pull request sweep are named periodic work on one timer, never inside the tick.
    // Each due-time reads the live config, so a changed interval takes effect at once; while "paused" is on, none of it runs.
    const learnOne = serial(e => console.error(`learn: ${e.message}`))(() => learn(b.db, b.adapters.agent, b.cfg.learn));
    // Stray pull requests (an open one on the engine's branches with no live run): closed with a comment, or adopted
    // with "github": { "strays": "adopt" }; once an hour ("strays": { "everyHours": n } changes it), never inside the tick.
    const straysOne = serial(e => console.error(`strays: ${e.message}`))(() => settleStrays(b.db, b.adapters.githubs ?? [b.adapters.github], { strays: b.cfg.adapters?.github?.strays, prefix: b.cfg.adapters?.agent?.branchPrefix, limit: b.cfg.policy.startFails }));
    const due = periodic({
      update: { hours: () => b.cfg.update.everyHours ?? 6, first: 60_000, run: work.track('update', check) },
      learn: { hours: () => (b.adapters.agent?.complete ? b.cfg.learn.everyHours ?? 0 : 0), run: work.track('learn', learnOne) },
      strays: { hours: () => b.cfg.strays?.everyHours ?? 1, run: work.track('strays', straysOne) },
    }, { paused: () => b.cfg.paused });
    sched.interval(serial(e => console.error(e.message))(due), 30_000).unref();
    sched.interval(() => { try { b.db.snapshot(); healed(b.db, 'snapshot'); } catch (e) { console.error(`snapshot failed: ${e.message}`); fault(b.db, 'snapshot', e); } }, 3_600_000).unref();
    sched.interval(() => watchTick(b.db, b.cfg.policy.recheck), 30_000).unref(); // a tick chain that hangs raises an alarm of its own // an hourly copy of the work database
    // Hot reload: the keys the schema marks x-reload live (paused, slots, lanes, pools, guard) and the runbook files take effect on the next tick;
    // watchConfig logs "restart needed: <key>" for a changed key that needs a restart.
    sched.own(watchConfig(o.config, cfg => { cfg = bootView(b.pinned, guardReload(b.db, b.cfg, cfg, b.pinned.cutover)); b.cfg = cfg; // Jobs follow the file only while no boot key differs from the one they were pinned at: a changed boot key applies to jobs and the controller together, after a restart.
      if (!restartKeys(b.pinned, cfg, ['boot']).length) { b.proc.config = pinConfig(o.config, cfg.text).path; b.pinned = cfg; } prunePins(o.config, [b.proc.config]); b.ctl.configure(cfg); api.configure(cfg); }, m => console.log(new Date().toISOString(), m), { validate: next => checkConfig(next, { code: b.code, waits: b.waits }), settled: e => (e ? fault(b.db, 'config', e) : healed(b.db, 'config')) }));
  },
  async update() {
    const r = await update({ install: !o.check });
    console.log(r.state === 'current' ? `outcome-factory ${VERSION} is the latest` : r.state === 'available' ? `outcome-factory ${r.version} is available (this is ${VERSION})${o.check ? '' : '; this copy is not a global npm install, so update it with git or npm'}` :
      r.state === 'installed' ? `outcome-factory ${r.version} installed; a running engine restarts on it at its next check` : `update failed: ${r.error}`);
    process.exitCode = r.state === 'failed' ? 1 : 0;
  },
  version() { console.log(VERSION); },
  async status() {
    const engine = await running();
    const { cfg, db } = openOnly();
    const by = db.stageCounts(), total = Object.values(by).reduce((a, b) => a + b, 0);
    const next = schedule(db, layoutOf(cfg.lanes, cfg.slots, cfg.pools)).live.map(p => `${p.ticket.id}@${p.lane}`);
    const tracker = trackerHealth(db);
    const failing = Object.entries(tracker ?? {}).filter(([, v]) => v.error).map(([c, v]) => `tracker ${c} failing x${v.failures}: ${v.error} (last ok ${v.ok ? new Date(v.ok).toISOString() : 'never'})`);
    const faults = engineFaults(cfg.db), age = tickAge(db);
    const line = engine ? `engine ${engine.url} pid ${engine.pid} version ${engine.version} since ${engine.startedAt}` : 'engine not running';
    console.log(o.json ? JSON.stringify({ engine, paused: cfg.paused, stages: by, next, screen: screenState(cfg.screen), tickAgeMs: age, faults, ...(tracker && { tracker }) }) : [line, `last tick finished ${age == null ? 'never' : `${Math.round(age / 1000)} s ago`}`, `tickets ${total} ${JSON.stringify(by)}`, `next ${next.join(' ') || '-'}`, `outbound screen: ${screenState(cfg.screen).detail}`, ...(cfg.paused ? ['paused: no job starts until the pause is lifted'] : []), ...failing, ...faults.map(f => `fault: ${f}`)].join('\n'));
  },
  schema([sub, ...files]) {
    if (sub !== 'check' || !files.length) return console.log('outcome-factory schema check <file...> [--schema config|runbook|workflow|lane|ticket|entry|event]');
    let bad = 0;
    for (const f of files) {
      const { id, errors } = checkFile(f, o.schema);
      if (errors.length) { bad++; console.error(formatErrors(`${f} (${id ?? 'unknown'})`, errors)); } else console.log(`${f} (${id}): ok`);
    }
    process.exitCode = bad ? 1 : 0;
  },
  async service([action = 'install']) {
    const s = platform.service;
    if (action === 'install') {
      const f = await s.install({ bin: join(root, 'bin/of.mjs'), config: resolve(o.config) });
      return console.log(`service file ${f.path}; start it with: outcome-factory service start`);
    }
    if (!['start', 'stop', 'status', 'uninstall'].includes(action)) throw new Error(`unknown service action ${action}`);
    const r = await s[action]();
    console.log(action === 'status' ? JSON.stringify(r) : `service ${action}: done`);
  },
  async runbook([sub]) {
    if (sub !== 'check') return commands.help();
    const cfg = loadConfig(o.config);
    const problems = checkConfig(cfg, await allSteps(cfg, {}));
    if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
    console.log(`runbooks ok: ${Object.keys(cfg.runbooks).length} runbooks, ${Object.keys(cfg.workflows).length} workflows`);
  },
  workflow([sub, id]) {
    if (sub !== 'plan' || !id) return commands.help();
    const cfg = loadConfig(o.config);
    const params = Object.fromEntries((o.param ?? []).map(kv => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));
    const p = planWorkflow(id, { runbooks: cfg.runbooks, workflows: cfg.workflows, params });
    console.log(o.json ? JSON.stringify(p, null, 2) : formatPlan(p));
  },
  // Restart a stopped ticket: it becomes ready, so a new run can start.
  async restart([id]) {
    if (!id) return console.log('usage: restart <id>');
    try { if (await toEngine(`/api/tickets/${encodeURIComponent(id)}/restart`)) return console.log(`${id} is ready`); } catch (e) { console.error(e.message); process.exit(1); }
    const db = open(loadConfig(o.config).db);
    try {
      if (!db.ticket(id)) { console.error(`no ticket ${id}`); process.exit(1); }
      if (db.ticket(id).stage !== 'stopped') { console.error(`${id} is ${db.ticket(id).stage}, not stopped`); process.exit(1); }
      db.addEvent({ key: `restart:${id}:${db.now()}`, source: 'cli', type: 'restart', ticket: id });
    } finally { db.close(); }
    console.log(`${id} is ready`);
  },
  lanes() {
    const { lanes, pools, laneKey } = loadConfig(o.config);
    const rows = [...lanes.map(l => ({ id: l.id, kind: 'lane', mode: modeOf(l), slots: l.slots, of: l.catchAll ? 'everything else' : `${laneKey} ${l.values.join(', ')}` })),
      ...pools.map(p => ({ id: p.id, kind: 'pool', mode: modeOf(p), slots: p.slots, of: `jobs ${p.jobs.join(', ')}` }))];
    console.log(o.json ? JSON.stringify(rows.map(({ id, kind, mode }) => ({ id, kind, mode })))
      : rows.map(r => `${r.id.padEnd(16)} ${r.kind} ${r.mode.padEnd(9)} ${r.slots} slots  ${r.of}`).join('\n'));
  },
  // Fill the lesson store from a folder of markdown lesson files; a lesson already there is not added again.
  lessons([sub, dir]) {
    if (sub !== 'import' || !dir) return console.log('usage: lessons import <folder> [--scope all|repo:<name>|board:<name>]');
    const cfg = loadConfig(o.config);
    const db = open(cfg.db);
    db.setLessonRules({ privateWords: () => privateWords(cfg.screen?.wordsFile) }); // the same rule buildEngine sets
    try {
      const r = importLessons(db, resolve(dir), { scope: o.scope });
      console.log(`${r.found} lessons found, ${r.added} new`);
    } finally { db.close(); }
  },
  // One learning pass now: read the runs finished since the last pass and propose lessons through the agent.
  async learn() {
    const { cfg, db, adapters } = await boot();
    if (!adapters.agent?.complete) { console.error('no agent configured'); process.exitCode = 1; return; }
    const r = await learn(db, adapters.agent, cfg.learn);
    console.log(`${r.runs} runs read, ${r.proposed} lessons proposed, ${r.refused.length} refused`);
  },
  // Before a repository goes public: name each commit whose message, added lines or file names hold a private word
  // (never the word). Exit 1 on a hit; with no word list it refuses.
  async screen([sub, repo]) {
    if (sub !== 'history' || !repo) return console.log('usage: screen history <repo>');
    const hits = await screenHistory(resolve(repo), privateWords(loadConfig(o.config).screen.wordsFile), exec);
    for (const h of hits) console.log(`${h.commit}: a private word in the ${h.where.join(', ')}`);
    console.log(hits.length ? `${hits.length} commits hold a private word` : 'history clean');
    if (hits.length) process.exitCode = 1;
  },
  // Each lane's cutover gates beside the incumbent worker's: owner stops per 100 done, median time to merge, failures by kind.
  compare() {
    const cfg = loadConfig(o.config);
    const since = o.since ? Date.parse(o.since) : 0;
    if (Number.isNaN(since)) { console.error(`--since ${o.since} is not a date`); process.exit(1); }
    const ids = o.lane ? [o.lane] : [...cfg.lanes, ...cfg.pools].map(l => l.id);
    const db = open(cfg.db);
    try {
      const all = ids.map(id => compareLane(db, id, { ...cfg.cutover, since }));
      console.log(o.json ? JSON.stringify(all) : all.map(formatCompare).join('\n\n'));
    } finally { db.close(); }
  },
  async lane([id, mode]) {
    if (!id || !mode) return console.log('usage: lane <id> <live|plan-only|off>');
    const cfg = loadConfig(o.config), lane = [...cfg.lanes, ...cfg.pools].find(l => l.id === id);
    if (!lane) throw new Error(`no lane or pool ${id}`);
    // Going live goes through the same cutover gate as the API: a decision is recorded; --force overrides it. A serving engine decides it through its API.
    try { if (await toEngine(`/api/lanes/${encodeURIComponent(id)}`, { mode, force: o.force === true })) return console.log(`lane ${id} is ${mode}`); }
    catch (e) { if (e.details?.engine) console.log(formatCompare(e.details)); console.log(`lane ${id} stays ${lane.mode ?? 'live'}: ${e.message} (use --force to override)`); process.exitCode = 1; return; }
    const db = open(cfg.db);
    let d;
    try { d = decideLaneMode(db, lane, mode, { cutover: cfg.cutover, force: o.force === true, by: 'cli' }); } finally { db.close(); }
    if (d.gate) console.log(formatCompare(d.gate));
    if (!d.ok) { console.log(`lane ${id} stays ${lane.mode ?? 'live'}: the cutover gate is not met (use --force to override)`); process.exitCode = 1; return; }
    setLaneMode(o.config, id, mode);
    console.log(`lane ${id} is ${mode}${d.forced ? ' (forced)' : ''}`);
  },
};

await (commands[cmd] ?? commands.help)(rest);
