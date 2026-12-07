#!/usr/bin/env node
// outcome-factory: init | serve | tick | status | event | shadow | service | schema check
import { parseArgs } from 'node:util';
import { mkdirSync, writeFileSync, existsSync, readFileSync, cpSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { loadConfig } from '../src/config.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';
import { plan } from '../src/router.mjs';
import { compare } from '../src/shadow.mjs';
import { builtins } from '../src/steps.mjs';
import { checkFile, formatErrors } from '../src/schema.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { github } from '../adapters/github.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { accountPool } from '../adapters/accounts/index.mjs';
import { chat } from '../adapters/chat.mjs';
import { writeService } from '../adapters/platform/index.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { values: o, positionals: [cmd = 'help', ...rest] } = parseArgs({ allowPositionals: true, options: {
  config: { type: 'string', default: 'outcome-factory.json' }, every: { type: 'string', default: '30' }, json: { type: 'boolean' }, schema: { type: 'string' } } });

function boot() {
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
  const { code, waits } = builtins(adapters);
  const ctl = createController(db, { lanes: cfg.lanes, slots: cfg.slots, runbooks: cfg.runbooks, code, waits, adapters, log: m => console.log(new Date().toISOString(), m) });
  return { cfg, db, adapters, ctl };
}

async function pullAndTick({ cfg, db, adapters, ctl }) {
  if (cfg.paused) return 0; // paused: read and serve only, start no job
  if (adapters.tracker) for (const ev of await adapters.tracker.pull()) db.addEvent(ev);
  const started = await ctl.tick();
  if (adapters.tracker?.push) await adapters.tracker.push(db); // stage changes and questions back to the tracker
  return started;
}

const commands = {
  help() { console.log('outcome-factory init <dir> | serve | tick | status | event <json> | shadow <old-order.json> | service | schema check <file...> [--schema id]'); },
  init([dir = '.']) {
    const target = resolve(dir);
    if (existsSync(join(target, 'outcome-factory.json'))) return console.log(`config exists in ${target}`);
    cpSync(join(root, 'template'), target, { recursive: true });
    console.log(`config written to ${target}`);
  },
  async tick() { const b = boot(); console.log(`started ${await pullAndTick(b)}`); },
  async serve() {
    const b = boot();
    const api = createApi(b.db, { lanes: b.cfg.lanes, slots: b.cfg.slots, web: b.cfg.web, cors: b.cfg.cors });
    api.listen(b.cfg.port, '127.0.0.1', () => console.log(`api on http://127.0.0.1:${b.cfg.port}`));
    let busy = false;
    const loop = async () => { if (busy) return; busy = true; try { await pullAndTick(b); } catch (e) { console.error(e.message); } finally { busy = false; } };
    loop();
    setInterval(loop, Number(o.every) * 1000);
  },
  status() {
    const { cfg, db } = boot();
    const t = db.tickets();
    const by = {};
    for (const x of t) by[x.stage] = (by[x.stage] ?? 0) + 1;
    const next = plan(db, cfg.lanes, cfg.slots).map(p => `${p.ticket.id}@${p.lane}`);
    console.log(o.json ? JSON.stringify({ stages: by, next }) : `tickets ${t.length} ${JSON.stringify(by)}\nnext ${next.join(' ') || '-'}`);
  },
  event([text]) { const { db } = boot(); console.log(db.addEvent(JSON.parse(text)) ? 'added' : 'already there'); },
  shadow([file]) {
    const { cfg, db } = boot();
    const old = JSON.parse(readFileSync(file, 'utf8'));
    const oldOrder = Array.isArray(old) ? old.map(x => x.id ?? x) : (old.order ?? old.queue ?? []).map(x => x.id ?? x);
    const ours = plan(db, cfg.lanes, 1000).map(p => p.ticket.id);
    console.log(JSON.stringify(compare(oldOrder, ours), null, 2));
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
  service() {
    const f = writeService({ bin: join(root, 'bin/of.mjs'), config: resolve(o.config) });
    console.log(`service file ${f.path}; start it with: ${f.start.join(' ')}`);
  },
};

await (commands[cmd] ?? commands.help)(rest);
