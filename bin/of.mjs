#!/usr/bin/env node
// outcome-factory: init | install | doctor | serve | tick | status | event | shadow | service | schema check | runbook check | workflow plan <id>
import { parseArgs } from 'node:util';
import { mkdirSync, writeFileSync, existsSync, readFileSync, cpSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { loadConfig } from '../src/config.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';
import { plan } from '../src/router.mjs';
import { compare, engineOrder, readOrder, recordSnapshot, shadowLanes, controlLanes, parseSince, report } from '../src/shadow.mjs';
import { builtins } from '../src/steps.mjs';
import { checkFile, formatErrors } from '../src/schema.mjs';
import { planWorkflow, formatPlan, checkConfig, loadCodeSteps, workflowSteps } from '../src/workflows.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { github } from '../adapters/github.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { accountPool } from '../adapters/accounts/index.mjs';
import { chat } from '../adapters/chat.mjs';
import { createPlatform } from '../adapters/platform/index.mjs';
import { install, doctor, format } from '../src/setup.mjs';

const platform = createPlatform();
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { values: o, positionals: [cmd = 'help', ...rest] } = parseArgs({ allowPositionals: true, options: {
  config: { type: 'string', default: 'outcome-factory.json' }, every: { type: 'string', default: '30' }, json: { type: 'boolean' }, param: { type: 'string', multiple: true }, schema: { type: 'string' },
  dir: { type: 'string' }, 'no-service': { type: 'boolean' },
  old: { type: 'string' }, since: { type: 'string', default: '7d' }, out: { type: 'string' }, k: { type: 'string', default: '10' } } });

async function boot() {
  const cfg = loadConfig(o.config);
  mkdirSync(dirname(cfg.db), { recursive: true });
  const db = open(cfg.db);
  const a = cfg.adapters;
  // adapters.accounts: the pool agent runs draw from (see adapters/accounts). None: the agent CLI's own login.
  const pool = a.accounts?.length ? accountPool({ accounts: a.accounts, db }) : null;
  const adapters = {
    tracker: a.tracker?.kind === 'linear' ? linear({ cursorFile: join(dirname(cfg.db), 'linear-cursor.json'), ...a.tracker }) : null,
    github: github(a.github ?? {}),
    agent: cliAgent({ ...(a.agent ?? {}), ...(pool && { env: pool.env }) }),
    chat: chat(a.chat ?? {}),
  };
  const { code, waits } = await allSteps(cfg, adapters);
  const ctl = createController(db, { lanes: controlLanes(cfg.lanes), slots: cfg.slots, runbooks: cfg.runbooks, code, waits, adapters,
    guard: () => platform.busy(cfg.raw.guard), awake: platform.awake, log: m => console.log(new Date().toISOString(), m) });
  return { cfg, db, adapters, ctl };
}

// Built-in steps, the workflow filing step, then the config's own module, which may override.
async function allSteps(cfg, adapters) {
  const b = builtins(adapters);
  const own = await loadCodeSteps(cfg, adapters);
  return { code: { ...b.code, ...workflowSteps(adapters, cfg), ...own.code }, waits: { ...b.waits, ...own.waits } };
}

async function pullAndTick({ cfg, db, adapters, ctl }) {
  if (cfg.paused) return 0; // paused: read and serve only, start no job
  if (adapters.tracker) for (const ev of await adapters.tracker.pull()) db.addEvent(ev);
  const started = await ctl.tick();
  if (adapters.tracker?.push) await adapters.tracker.push(db); // stage changes and questions back to the tracker
  if (shadowLanes(cfg.lanes).length) recordSnapshot(db, cfg.lanes); // what the shadow lanes would start now
  return started;
}

const commands = {
  help() { console.log('outcome-factory init <dir> | install <git url or folder> [--dir d] [--no-service] | doctor | serve | tick | status | event <json> | shadow <old-order.json> | shadow record | shadow report --old <file> [--since 7d] [--out report.md] [--k 10] | service [install|start|stop|status|uninstall] | schema check <file...> [--schema id] | runbook check | workflow plan <id> [--param k=v]'); },
  init([dir = '.']) {
    const target = resolve(dir);
    if (existsSync(join(target, 'outcome-factory.json'))) return console.log(`config exists in ${target}`);
    cpSync(join(root, 'template'), target, { recursive: true });
    console.log(`config written to ${target}`);
  },
  async install([src]) {
    if (!src) return console.log('usage: outcome-factory install <git url or folder> [--dir <where to clone>] [--no-service]');
    const r = await install(src, { dir: o.dir && resolve(o.dir), service: !o['no-service'] });
    console.log(`config ${r.config}`);
    for (const l of r.links) console.log(`${l.ok ? 'PASS' : 'FAIL'} link ${l.to}: ${l.state}${l.fix ? ` (fix: ${l.fix})` : ''}`);
    for (const t of r.tools) console.log(`${t.ok ? 'PASS' : 'FAIL'} tool ${t.name}${t.fix ? ` (fix: ${t.fix})` : ''}`);
    if (r.service) console.log(`service file ${r.service.path}; start it with: ${r.service.start.join(' ')}`);
    const d = await doctor(r.config);
    for (const l of d.lines) console.log(format(l));
    process.exitCode = r.ok && d.ok ? 0 : 1;
  },
  async doctor() {
    const d = await doctor(o.config);
    for (const l of d.lines) console.log(format(l));
    process.exitCode = d.ok ? 0 : 1;
  },
  async tick() { const b = await boot(); console.log(`started ${await pullAndTick(b)}`); },
  async serve() {
    const b = await boot();
    const api = createApi(b.db, { lanes: b.cfg.lanes, slots: b.cfg.slots, web: b.cfg.web, cors: b.cfg.cors });
    api.listen(b.cfg.port, '127.0.0.1', () => console.log(`api on http://127.0.0.1:${b.cfg.port}`));
    let busy = false;
    const loop = async () => { if (busy) return; busy = true; try { platform.rotateLog(); await pullAndTick(b); } catch (e) { console.error(e.message); } finally { busy = false; } };
    loop();
    setInterval(loop, Number(o.every) * 1000);
  },
  async status() {
    const { cfg, db } = await boot();
    const t = db.tickets();
    const by = {};
    for (const x of t) by[x.stage] = (by[x.stage] ?? 0) + 1;
    const next = plan(db, cfg.lanes, cfg.slots).map(p => `${p.ticket.id}@${p.lane}`);
    console.log(o.json ? JSON.stringify({ stages: by, next }) : `tickets ${t.length} ${JSON.stringify(by)}\nnext ${next.join(' ') || '-'}`);
  },
  async event([text]) { const { db } = await boot(); console.log(db.addEvent(JSON.parse(text)) ? 'added' : 'already there'); },
  async shadow([sub, file]) {
    const { cfg, db } = await boot();
    const load = f => readOrder(JSON.parse(readFileSync(f, 'utf8')));
    if (sub === 'record') return console.log(`recorded ${recordSnapshot(db, cfg.lanes).length}`);
    if (sub === 'report') {
      if (!o.old) throw new Error('shadow report needs --old <order-export.json>');
      const md = report(db, load(o.old), { since: parseSince(o.since), k: Number(o.k) });
      return o.out ? (writeFileSync(o.out, md), console.log(`report written to ${o.out}`)) : console.log(md);
    }
    const only = shadowLanes(cfg.lanes);
    console.log(JSON.stringify(compare(load(sub), engineOrder(db, cfg.lanes, only.length ? { lanes: only } : {}), { k: Number(o.k) }), null, 2));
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
};

await (commands[cmd] ?? commands.help)(rest);
