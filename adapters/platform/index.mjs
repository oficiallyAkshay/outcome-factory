// The platform adapter: the login service, its log, a load guard and sleep prevention.
// macOS (launchd, caffeinate) and Linux (systemd --user, systemd-inhibit). Windows is a stub that says so.
// Every OS call goes through `run` (a command runner) or `spawnImpl`, so tests pass fakes and a temp home.
import { writeFileSync, mkdirSync, rmSync, existsSync, statSync, copyFileSync, renameSync, truncateSync } from 'node:fs';
import { join, dirname } from 'node:path';
import * as nodeOs from 'node:os';
import { spawn } from 'node:child_process';
import { exec } from '../exec.mjs';

const LABEL = 'dev.outcome-factory';
const UNIT = 'outcome-factory';
const KEYCHAIN_SERVICE = 'outcome-factory';
const windowsStub = () => new Error('Windows is not supported yet: the platform adapter covers macOS and Linux');

const logPathFor = home => join(home, '.outcome-factory/serve.log');

export function serviceFile({ node = process.execPath, bin, config, home = nodeOs.homedir(), os = nodeOs.platform() }) {
  const log = logPathFor(home);
  if (os === 'darwin') {
    const path = join(home, `Library/LaunchAgents/${LABEL}.plist`);
    const body = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array><string>${node}</string><string>${bin}</string><string>serve</string><string>--config</string><string>${config}</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>AbandonProcessGroup</key><true/>
<key>EnvironmentVariables</key><dict><key>OF_SUPERVISED</key><string>1</string></dict>
<key>StandardOutPath</key><string>${log}</string>
<key>StandardErrorPath</key><string>${log}</string>
</dict></plist>
`;
    return { path, body, start: ['launchctl', 'load', '-w', path] };
  }
  if (os === 'linux') {
    const path = join(home, `.config/systemd/user/${UNIT}.service`);
    const body = `[Unit]\nDescription=Outcome Factory\n[Service]\nExecStart=${node} ${bin} serve --config ${config}\nRestart=always\nKillMode=process\nEnvironment=OF_SUPERVISED=1\n` +
      `StandardOutput=append:${log}\nStandardError=append:${log}\n[Install]\nWantedBy=default.target\n`;
    return { path, body, start: ['systemctl', '--user', 'enable', '--now', UNIT] };
  }
  if (os === 'win32') throw windowsStub();
  throw new Error(`no platform adapter for ${os} yet`);
}

export function writeService(opts) {
  const f = serviceFile(opts);
  mkdirSync(dirname(f.path), { recursive: true });
  mkdirSync(dirname(logPathFor(opts.home ?? nodeOs.homedir())), { recursive: true });
  writeFileSync(f.path, f.body);
  return f;
}

export const envNames = name => {
  const up = name.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  return [...new Set([name, `OF_${up}`, up])];
};

// The load guard's one rule, also read by the machine meters: load is per core, freeRatio is free memory of the total.
export function busyReason({ load, freeRatio }, { maxLoad = 1.75, minFree = 0.05 } = {}) {
  return load > maxLoad ? `cpu load ${load.toFixed(2)} per core > ${maxLoad}`
    : freeRatio !== null && freeRatio < minFree ? `free memory ${(freeRatio * 100).toFixed(1)}% < ${minFree * 100}%` : null;
}

export function createPlatform({
  os = nodeOs.platform(), home = nodeOs.homedir(), run = exec, env = process.env, spawnImpl = spawn,
  sys = nodeOs, uid = nodeOs.userInfo().uid, pid = process.pid,
} = {}) {
  const logPath = logPathFor(home);
  const quiet = p => p.then(() => true, () => false);

  async function secret(name) {
    if (os === 'win32') throw windowsStub();
    if (os === 'darwin') {
      try {
        const v = (await run('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', name, '-w'], { timeout: 10_000 })).trim();
        if (v) return v;
      } catch { /* not in the Keychain: try env */ }
    }
    for (const k of envNames(name)) if (env[k]) return env[k];
    const where = os === 'darwin' ? `the Keychain (service ${KEYCHAIN_SERVICE}, account ${name}) or env ` : 'env ';
    throw new Error(`no secret ${name}: set it in ${where}${envNames(name).slice(1).join(' or ')}`);
  }

  // Puts a secret into env under its own name when env has none, so the code that reads env (the Linear tracker, and
  // every job process, which inherits it) finds a key that only the Keychain holds: the Mac app stores the Linear key there.
  async function envSecret(name) {
    if (env[name]) return true;
    try { env[name] = await secret(name); return true; } catch { return false; }
  }

  const launchd = {
    target: `gui/${uid}`,
    async start(path) { await run('launchctl', ['bootstrap', this.target, path]); },
    async stop() { await run('launchctl', ['bootout', `${this.target}/${LABEL}`]); },
    async status() {
      let out;
      try { out = await run('launchctl', ['print', `${this.target}/${LABEL}`]); } catch { return null; }
      const pidM = out.match(/\bpid = (\d+)/);
      return { running: /\bstate = running\b/.test(out), pid: pidM ? Number(pidM[1]) : null };
    },
  };
  const systemd = {
    async start() { await run('systemctl', ['--user', 'enable', '--now', UNIT]); },
    async stop() { await run('systemctl', ['--user', 'stop', UNIT]); },
    async status() {
      let out;
      try { out = await run('systemctl', ['--user', 'show', UNIT, '-p', 'ActiveState', '-p', 'MainPID']); } catch { return null; }
      const kv = Object.fromEntries(out.trim().split('\n').map(l => l.split('=')));
      const p = Number(kv.MainPID);
      return { running: kv.ActiveState === 'active', pid: p > 0 ? p : null };
    },
  };
  const backend = () => {
    if (os === 'darwin') return launchd;
    if (os === 'linux') return systemd;
    if (os === 'win32') throw windowsStub();
    throw new Error(`no platform adapter for ${os} yet`);
  };
  const filePath = () => serviceFile({ bin: '', config: '', home, os }).path;

  const service = {
    async install(opts) {
      backend();
      const f = writeService({ ...opts, home, os });
      if (os === 'linux') await run('systemctl', ['--user', 'daemon-reload']);
      return f;
    },
    async start() { await backend().start(filePath()); },
    async stop() { await backend().stop(); },
    async status() {
      const s = await backend().status();
      const installed = existsSync(filePath());
      return s ? { installed: installed || s.running, running: s.running, pid: s.pid } : { installed, running: false, pid: null };
    },
    async uninstall() {
      const b = backend();
      if (os === 'linux') await quiet(run('systemctl', ['--user', 'disable', '--now', UNIT]));
      else await quiet(b.stop());
      rmSync(filePath(), { force: true });
      if (os === 'linux') await quiet(run('systemctl', ['--user', 'daemon-reload']));
    },
  };

  // Copy-then-truncate, so the service keeps writing to the same open file.
  function rotateLog({ path = logPath, maxBytes = 10 * 1024 * 1024, keep = 5 } = {}) {
    if (!existsSync(path) || statSync(path).size <= maxBytes) return false;
    rmSync(`${path}.${keep}`, { force: true });
    for (let i = keep - 1; i >= 1; i--) if (existsSync(`${path}.${i}`)) renameSync(`${path}.${i}`, `${path}.${i + 1}`);
    copyFileSync(path, `${path}.1`);
    truncateSync(path, 0);
    return true;
  }

  // macOS counts only untouched pages as free; inactive and speculative pages are free to take too.
  async function freeBytes() {
    if (os !== 'darwin') return sys.freemem();
    try {
      const out = await run('vm_stat', [], { timeout: 5000 });
      const page = Number(out.match(/page size of (\d+)/)?.[1] ?? 4096);
      const n = k => Number(out.match(new RegExp(`Pages ${k}:\\s+(\\d+)`))?.[1] ?? 0);
      return (n('free') + n('inactive') + n('speculative')) * page;
    } catch { return null; } // sys.freemem() counts only untouched pages, 1 or 2% of a healthy Mac: it held every start
  }

  // maxLoad 1.75 per CPU: a Mac in normal use stays under it. minFree is a share of the total memory.
  async function busy(limits) {
    const load = sys.loadavg()[0] / Math.max(1, sys.cpus().length);
    const free = await freeBytes(), freeRatio = free === null ? null : free / sys.totalmem(); // null: not read, so not low
    const reason = busyReason({ load, freeRatio }, limits);
    return { busy: !!reason, reason, load, freeRatio };
  }

  // One sleep blocker held while any job runs. It also watches this process, so it ends if the service dies.
  let holds = 0, child = null;
  const awakeCmd = () => {
    if (os === 'darwin') return ['caffeinate', ['-i', '-w', String(pid)]];
    if (os === 'linux') return ['systemd-inhibit', ['--what=idle:sleep', '--who=outcome-factory', '--why=jobs running',
      'sh', '-c', `while kill -0 ${pid} 2>/dev/null; do sleep 30; done`]];
    return null;
  };
  const awake = {
    acquire() {
      if (holds++ > 0 || child) return holds;
      const c = awakeCmd();
      if (c) {
        try { child = spawnImpl(c[0], c[1], { stdio: 'ignore' }); child.on?.('error', () => { child = null; }); child.unref?.(); }
        catch { child = null; }
      }
      return holds;
    },
    release() {
      holds = Math.max(0, holds - 1);
      if (holds === 0 && child) { child.kill(); child = null; }
      return holds;
    },
    get holds() { return holds; },
  };

  return { os, logPath, secret, envSecret, service, rotateLog, busy, freeBytes, awake };
}
