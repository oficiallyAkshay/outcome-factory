// Set up an install: `install` takes a config repository (a git url or a folder),
// checks the tools it lists and writes the service; `doctor` checks that the machine can run the engine.
import { existsSync, readFileSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve, dirname, isAbsolute, basename } from 'node:path';
import { homedir } from 'node:os';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { SHIPPED } from './instructions.mjs';
import { checkBrowser, browserLine, NO_BROWSER } from './signed-in-browser.mjs';
import { exec } from '../adapters/exec.mjs';
import { PRESETS } from '../adapters/agent/cli.mjs';
import { ghToken, READY_LABEL } from '../adapters/tracker/github-issues.mjs';
import { trackerOf } from '../adapters/tracker/index.mjs';
import { claudeStatus } from '../adapters/agent/claude-env.mjs';
import * as platform from '../adapters/platform/index.mjs';
import { loadConfig, DEFAULTS } from './config.mjs';
import { checkConfig } from './workflows.mjs';
import { screenState } from './screen.mjs';
import { spillproofOn, SPILLPROOF_LINE } from './spillproof.mjs';
import { DatabaseSync } from 'node:sqlite';
import { createKernel } from './github-kernel.mjs';

// The reason the last boot failed (a bad migration, a bad runbook, a port in use) sits in a file beside the database, where
// the database itself may be what failed. A boot that works removes it. Doctor and status read it, with the engine's alarms.
const bootFile = db => join(dirname(db), 'boot-failed.txt');
export const bootFailed = (db, e) => { try { writeFileSync(bootFile(db), `${new Date().toISOString()} ${e?.message ?? e}\n`); } catch {} };
export const bootWorked = db => rmSync(bootFile(db), { force: true });
export function engineFaults(dbPath) {
  const out = [];
  try { out.push(`boot failed ${readFileSync(bootFile(dbPath), 'utf8').trim()}`); } catch {}
  if (existsSync(dbPath)) {
    let db;
    // A reader never writes: open() would migrate the database of an engine that still runs the old version.
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      out.push(...db.prepare(`SELECT text, count FROM alarms WHERE key NOT LIKE 'tracker:%' AND count>0 AND text<>'' ORDER BY last DESC, key`).all().map(a => `${a.text} (x${a.count})`));
      // The disk and load guard's reason is in the API only: nothing clears it when the engine stops.
      const meta = k => db.prepare('SELECT value FROM meta WHERE key=?').get(k)?.value;
      if (Number(meta('capacity_until')) > Date.now()) out.push(`new runs wait until ${new Date(Number(meta('capacity_until'))).toISOString()}: every account is at its limit`);
    } catch (e) { if (!/no such table/.test(e.message)) out.push(`the work database does not open: ${e.message}`); } // no such table: a v0.3.0 database the engine migrates at its next start
    finally { try { db?.close(); } catch {} }
  }
  return out;
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const isUrl = s => /^(\w+:\/\/|git@)/.test(s) || s.endsWith('.git');

async function fetchConfig(src, { dir, home, run }) {
  if (!isUrl(src)) return resolve(src);
  const target = dir ?? join(home, '.outcome-factory/config');
  if (existsSync(join(target, '.git'))) await run('git', ['-C', target, 'pull', '--ff-only']);
  else { mkdirSync(dirname(target), { recursive: true }); await run('git', ['clone', src, target]); }
  return target;
}

// "optional": true never fails the install; "os" keeps a tool to one platform.
async function checkTools(list, run) {
  const out = [];
  for (const t of list.filter(x => !x.os || x.os === process.platform)) {
    const [cmd, ...args] = t.check ?? [t.name, '--version'];
    try { await run(cmd, args); out.push({ name: t.name, ok: true }); }
    catch {
      const fix = t.install ? `install it: ${t.install}` : `install ${t.name}`;
      out.push(t.optional ? { name: t.name, ok: true, missing: true, fix } : { name: t.name, ok: false, fix });
    }
  }
  return out;
}

export async function install(src, { dir, home = homedir(), run = exec, os, service = true, bin = join(root, 'bin/of.mjs') } = {}) {
  const at = await fetchConfig(src, { dir, home, run });
  const configPath = join(at, 'outcome-factory.json');
  const cfg = loadConfig(configPath);
  const toolsFile = cfg.tools && join(at, cfg.tools);
  const tools = toolsFile && existsSync(toolsFile) ? await checkTools(JSON.parse(readFileSync(toolsFile, 'utf8')), run) : [];
  const svc = service ? platform.writeService({ bin, config: configPath, home, ...(os ? { os } : {}) }) : null;
  return { dir: at, config: configPath, tools, service: svc, ok: tools.every(x => x.ok) };
}

const portFree = port => new Promise(res => {
  const s = createServer().once('error', () => res(false)).listen(port, '127.0.0.1', () => s.close(() => res(true)));
});

// An index file the board lacks is fine when the engine ships one of that name in an index folder: the step reads the shipped file.
function missingIndexFiles(cfg) {
  const paths = Object.values(cfg.runbooks).flatMap(rb => rb.steps.filter(s => s.kind === 'agent' && s.index)
    .map(s => (isAbsolute(s.index) ? s.index : join(cfg.base, s.index))));
  return [...new Set(paths)].filter(p => !existsSync(p) && !(basename(dirname(p)) === 'index' && existsSync(join(SHIPPED, basename(p)))));
}

export async function doctor(configPath, { run = exec, env = process.env, node = process.versions.node, home = homedir(), exists = existsSync, live = false, tokenOf = ghToken } = {}) {
  const lines = [];
  const line = (name, ok, detail, fix) => lines.push({ name, ok, detail, ...(ok ? {} : { fix }) });
  const skip = (name, detail) => lines.push({ name, ok: true, skip: true, detail });
  const [maj, min] = node.split('.').map(Number);
  line('node', maj > 22 || (maj === 22 && min >= 13), `v${node}`, 'install Node 22.13 or newer');
  try { await import('node:sqlite'); line('node:sqlite', true, 'loads'); }
  catch (e) { line('node:sqlite', false, e.message, 'use Node 22.13 or newer (node:sqlite ships with it)'); }
  try { await run('gh', ['auth', 'status']); line('gh auth', true, 'signed in'); }
  catch { line('gh auth', false, 'gh is missing or not signed in', 'install the GitHub CLI, then run: gh auth login'); }

  let cfg = null, cfgError = null, cfgMissing = false;
  try { cfg = loadConfig(configPath); } catch (e) { cfgError = e.message; cfgMissing = e.code === 'ENOENT'; }
  const agent = cfg?.adapters.agent ?? {};
  const agentCmd = agent.cmd ?? PRESETS[agent.preset ?? 'claude-code']?.cmd ?? 'claude';
  if (!agent.cmd && (agent.preset ?? 'claude-code') === 'claude-code') {
    // Claude Code: the same answer as `outcome-factory claude`, so the CLI and the login each get a line and a fix.
    const c = await claudeStatus({ env, run, home, exists, check: live, model: agent.models?.plan ?? agent.model ?? null });
    // An old CLI with no `auth` is still a claude: its login is unknown, not out, and runs work meanwhile if it is signed in.
    line('agent cli', c.found, c.found ? `claude ${c.version ?? ''} at ${c.path}`.replace('  ', ' ') : 'claude not found', c.fix);
    if (c.found && !c.auth) line('agent login', true, `cannot tell: this Claude Code has no \`auth\` command. ${c.fix}`);
    else if (c.found) line('agent login', c.loggedIn && c.works !== false, !c.loggedIn ? 'not signed in' : c.works === false ? `signed in, but a real call failed: ${c.error}` : `signed in with ${c.how}${c.works ? ' (a real call worked)' : ''}`, c.fix);
  } else {
    try { await run(agentCmd, ['--version']); line('agent cli', true, agentCmd); }
    catch { line('agent cli', false, `${agentCmd} not found`, `install ${agentCmd}, or set adapters.agent.cmd to your agent CLI`); }
  }

  const tracker = cfg?.adapters.tracker;
  if (!tracker || tracker.kind === 'local') line('tracker key', true, 'local board: tickets live in the work database');
  else {
    const found = trackerOf(tracker.kind), name = found?.keyEnv ?? `${tracker.kind.toUpperCase()}_API_KEY`;
    const key = tracker.apiKey || env[name];
    if (!found?.signIn) line('tracker key', !!key, key ? `${name} found` : `${name} not found`, `export ${name}`);
    else {
      // GitHub Issues: with no key the adapter uses the gh sign-in. The issues hold the work, so the repository must be private.
      const gh = key ? '' : tokenOf();
      line('tracker key', !!(key || gh), key ? `${name} found` : gh ? `${name} not set: the gh sign-in is used` : `${name} not found and gh is not signed in`, `run: gh auth login, or export ${name}`);
      let seen = null;
      const hub = createKernel({ run }); // a check run by hand: its reads go through a kernel of its own, with the login
      try { seen = JSON.parse(await hub.gh(['repo', 'view', tracker.repo, '--json', 'visibility'])).visibility; } catch {}
      line('tracker repo', seen === 'PRIVATE', !seen ? `${tracker.repo} cannot be reached` : `${tracker.repo} is ${seen.toLowerCase()}`,
        !seen ? `check the name in adapters.tracker.repo and that the gh sign-in can read it` : `make ${tracker.repo} private: its issues hold your work`);
      // A renamed or deleted label parks every held ticket at the next full read, with nothing on the board to say why.
      const label = tracker.readyLabel ?? READY_LABEL;
      if (seen) {
        let has = true;
        try { await hub.gh(['api', `repos/${tracker.repo}/labels/${encodeURIComponent(label)}`, '-q', '.name']); } catch { has = false; }
        line('tracker label', has, has ? `${tracker.repo} has the ${label} label` : `${tracker.repo} has no ${label} label: no issue starts, and the held tickets are parked`,
          `make the label again: gh label create ${label} --repo ${tracker.repo}`);
      }
    }
  }

  if (cfgError) line('config', false, cfgError, cfgMissing ? 'run: outcome-factory init' : `fix ${configPath}; the README next to it explains each field`);
  else {
    const missing = missingIndexFiles(cfg);
    const gone = Object.entries(cfg.adapters.repos ?? {}).filter(([, r]) => !existsSync(r.path)).map(([n]) => n);
    // Each repo's origin must push to the repository its pull requests open in, or the work never reaches them.
    const elsewhere = [];
    for (const [n, r] of Object.entries(cfg.adapters.repos ?? {})) {
      if (gone.includes(n)) continue;
      let url = '';
      try { url = String(await run('git', ['-C', r.path, 'remote', 'get-url', '--push', 'origin'])).trim(); } catch {}
      const to = url.replace(/^.*github\.com[:/]/, '').replace(/\.git$/, '');
      if (to && to !== r.github) elsewhere.push(`${n} pushes to ${to}, not ${r.github}`);
    }
    let bound = []; // a missing index file gets its own list below, so checkConfig's line for it is left out
    try { bound = checkConfig(cfg, await (await import('./engine.mjs')).allSteps(cfg, {})).filter(m => !/: no index file: /.test(m)); } catch (e) { bound = [e.message]; }
    const problems = [bound.length && `runbooks: ${bound.join('; ')}`, missing.length && `missing index files:\n${missing.map(m => `  ${m}`).join('\n')}`, gone.length && `missing repo paths: ${gone.join(', ')}`, ...elsewhere].filter(Boolean);
    line('config', !problems.length, problems.length ? problems.join('; ') : `${cfg.lanes.length} lanes, ${Object.keys(cfg.runbooks).length} runbooks`,
      'add the index files and clone the repos, or fix the "index" of those agent steps and the paths in adapters.repos');
  }
  if (cfg) { const st = screenState(cfg.screen); line('outbound screen', st.ok, st.detail, 'fix screen.wordsFile in the config: the list is a file of one pattern a line'); }
  // With no setting the line passes (a browser is optional) and says the same words a run gets in OF_BROWSER_ERROR.
  if (cfg?.adapters.agent?.browser) {
    const set = cfg.adapters.agent.browser, b = await checkBrowser(set);
    const idle = !b.ok && set.app && /^no Chrome answers on port/.test(b.reason); // the engine starts it before the first run that needs it
    line('signed-in browser', b.ok || idle, b.ok ? `Chrome on its own profile folder at ${b.cdpUrl}` : idle ? `not running; the engine starts ${set.app} on its own profile folder before the first run that needs it` : b.reason, set.app ? 'check that app, port and profileDir are right, and that the profile is signed in' : 'set "app" (the program that made the profile) so the engine starts the browser itself');
  }
  else if (cfg) skip('signed-in browser', NO_BROWSER);
  if (cfg) line('browser logins', true, browserLine(dirname(cfg.db)));
  // Spillproof guards the switch to public. On by default; off means no line at all. Missing, setup offers it and installs nothing.
  if (cfg && spillproofOn(cfg.spillproof)) {
    const cmd = cfg.spillproof?.command || 'spillproof';
    let has = true;
    try { await run(cmd, ['--help']); } catch { has = false; }
    if (has) line('spillproof', true, `${cmd} is installed. ${SPILLPROOF_LINE}`);
    else skip('spillproof', `${cmd} is not installed. ${SPILLPROOF_LINE}`);
  }
  if (cfg) { const faults = engineFaults(cfg.db); line('engine faults', !faults.length, faults.join('; ') || 'none recorded', 'fix what the line says, then restart the engine'); }
  const port = cfg?.port ?? DEFAULTS.port;
  line('port', await portFree(port), `127.0.0.1:${port}`, `stop what holds port ${port}, or set "port" to a free one`);
  return { ok: lines.every(l => l.ok), lines };
}

export const format = l => `${l.skip ? 'SKIP' : l.ok ? 'PASS' : 'FAIL'} ${l.name}: ${l.detail}${l.ok ? '' : ` (fix: ${l.fix})`}`;
