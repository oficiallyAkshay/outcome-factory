// `of memory`: the resident memory of the engine's process tree, by part. The parts are the serve process, the app window and its
// web view, and for each job its wrapper (job-process.mjs), the wrapper's helpers (the group watcher), its agent (claude), each tool
// server under the agent and the agent's commands. Resident memory (RSS) counts a shared page in each process that maps it, so the
// total is an upper bound.
import { execFileSync, execFile } from 'node:child_process';
import { basename } from 'node:path';

const MB = 1024;
const RUNTIMES = new Set(['node', 'python', 'python3', 'uv', 'uvx', 'npx', 'npm', 'bun', 'bunx', 'deno', 'pnpm']);
const SKIP = new Set(['tool', 'run', 'x', 'exec', 'dlx']);
const SHELL = /^(\/bin\/|\/usr\/bin\/)?(zsh|bash|sh|dash|fish) -c /;

// `ps -axo pid=,ppid=,rss=,command=` lines, rss in KiB.
export function parsePs(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    if (m) out.push({ pid: +m[1], ppid: +m[2], rss: +m[3], command: m[4] });
  }
  return out;
}

// The web view of a macOS app runs as WebKit XPC services that launchd starts (their parent is pid 1); `launchctl print pid/<app>`
// lists them, with their pids, under the app.
export function parseXpc(text) {
  return [...text.matchAll(/^\s*(\d+)\s+\S+\s+com\.apple\.WebKit\.\S+/gm)].map(m => +m[1]).filter(Boolean);
}

// A short name for a process: the script or package a runtime runs, else the program's own name.
const WATCHER_SH = /\bof-group-watcher (\d+)\b/; // the job's own watcher, a shell (adapters/group-track.mjs)
export function nameOf(command) {
  if (WATCHER_SH.test(command)) return 'group watcher';
  if (/\bof-remote-guard \d+\b/.test(command)) return 'remote guard';
  if (SHELL.test(command)) return 'command';
  const words = command.split(/\s+/);
  const exe = basename(words[0]);
  if (!RUNTIMES.has(exe)) return exe;
  for (const w of words.slice(1)) {
    if (w === '-e' || w === '--eval') return /const job = Number\(process\.argv\[1\]\)/.test(command) ? 'group watcher' : `${exe} -e`;
    if (w.startsWith('-') || SKIP.has(w) || RUNTIMES.has(basename(w))) continue;
    return basename(w).replace(/\.(m?js|cjs|ts|py)$/, '');
  }
  return exe;
}

// The program path may hold a space ("Application Support"), so it is read up to the first flag.
const isAgent = p => /(^|\/)(claude|codex|gemini)(\s+\w+)?$/.test(p.command.split(/\s+-/)[0].trim());
const isJob = p => /job-process\.mjs(\s|$)/.test(p.command);

// Group a process list into parts. `serve` is the serve pid; `app` the app pid (default: serve's parent, unless that is launchd);
// `web` the pids of the app's web view. Returns { parts, jobs, total } in KiB, each part { part, pids, rss }.
export function groupMemory(procs, { serve, app, web = [] } = {}) {
  const by = new Map(procs.map(p => [p.pid, p]));
  const kids = new Map();
  for (const p of procs) (kids.get(p.ppid) ?? kids.set(p.ppid, []).get(p.ppid)).push(p);
  const tree = pid => { const p = by.get(pid); return p ? [p, ...(kids.get(pid) ?? []).flatMap(c => tree(c.pid))] : []; };
  const sum = ps => ps.reduce((a, p) => a + p.rss, 0);
  const part = (name, ps) => ({ part: name, pids: ps.map(p => p.pid), rss: sum(ps) });
  const seen = new Set();
  const take = ps => ps.filter(p => !seen.has(p.pid) && seen.add(p.pid));

  if (app === undefined) { const s = by.get(serve); app = s && s.ppid > 1 ? s.ppid : null; }
  const jobs = [];
  for (const j of procs.filter(isJob)) {
    if (procs.some(o => o !== j && isJob(o) && tree(o.pid).includes(j))) continue; // a job inside a job's tree belongs to that one
    const run = j.command.match(/--run\s+(\S+)/)?.[1] ?? String(j.pid);
    const rows = [part('wrapper', take([j]))];
    const helpers = [], tools = new Map(), commands = [];
    // An agent may start under a wrapper (an account's launcher) or be a second one in the job (a review beside a build), and may be
    // codex or gemini: each of these is the agent's, never a wrapper helper. What sits between the wrapper and an agent counts with it.
    const agentProcs = [], tops = [];
    for (const c of kids.get(j.pid) ?? []) {
      const t = tree(c.pid), ags = t.filter(isAgent);
      if (!ags.length) { helpers.push(...t); continue; }
      const top = ags.filter(a => !ags.some(o => o !== a && tree(a.pid).includes(o))); // the innermost: a launcher above it counts with it
      tops.push(...top);
      const below = new Set(top.flatMap(a => tree(a.pid).filter(x => x !== a).map(x => x.pid)));
      agentProcs.push(...t.filter(x => !below.has(x.pid)));
    }
    if (tops.length) {
      rows.push(part('agent (claude)', take(agentProcs)));
      for (const a of tops) for (const c of kids.get(a.pid) ?? []) {
        const n = nameOf(c.command);
        if (n === 'command') commands.push(...tree(c.pid));
        else (tools.get(n) ?? tools.set(n, []).get(n)).push(...tree(c.pid));
      }
      for (const [n, ps] of tools) rows.push(part(`tool server ${n}`, take(ps)));
      if (commands.length) rows.push(part('agent commands', take(commands)));
    }
    if (helpers.length) rows.push(part(`wrapper helpers (${[...new Set(helpers.map(h => nameOf(h.command)))].join(', ')})`, take(helpers)));
    jobs.push({ run, pid: j.pid, parts: rows, rss: sum(rows) });
  }
  // A group watcher outlives its spawn: it may sit at pid 1 with the job pid in its arguments.
  for (const w of procs.filter(p => !seen.has(p.pid) && (/const job = Number\(process\.argv\[1\]\)/.test(p.command) || WATCHER_SH.test(p.command)))) {
    const pid = +(w.command.match(WATCHER_SH)?.[1] ?? w.command.match(/\s(\d+)\s*$/)?.[1] ?? 0), job = jobs.find(x => x.pid === pid);
    if (!job) continue;
    const r = part('wrapper helpers (group watcher)', take([w])), h = job.parts.find(x => x.part.startsWith('wrapper helpers'));
    if (!h) job.parts.push(r);
    else { h.pids.push(...r.pids); h.rss += r.rss; if (!h.part.includes('group watcher')) h.part = h.part.replace(')', ', group watcher)'); }
    job.rss += r.rss;
  }
  const parts = [];
  const s = by.get(serve);
  if (s) parts.push(part('serve', take([s])));
  if (s) { const other = take((kids.get(serve) ?? []).flatMap(c => tree(c.pid))); if (other.length) parts.push(part('serve children', other)); }
  if (app && by.get(app)) parts.push(part('app window', take([by.get(app)])));
  const view = take(web.map(p => by.get(p)).filter(Boolean));
  if (view.length) parts.push(part('app web view', view));
  const total = sum(parts) + jobs.reduce((a, j) => a + j.rss, 0);
  return { parts, jobs, total };
}

// The 3 biggest parts, a job's parts summed over every job by part name ("agent (claude)" over 5 jobs is one row).
export function biggest(g, n = 3) {
  const by = new Map(g.parts.map(p => [p.part, { part: p.part, rss: p.rss, n: 1 }]));
  for (const j of g.jobs) for (const p of j.parts) {
    const k = p.part.startsWith('wrapper helpers') ? 'wrapper helpers' : p.part;
    const r = by.get(k) ?? by.set(k, { part: k, rss: 0, n: 0 }).get(k);
    r.rss += p.rss; r.n++;
  }
  return [...by.values()].sort((a, b) => b.rss - a.rss).slice(0, n);
}

const mb = kib => (kib / MB).toFixed(1).padStart(8);
export function formatMemory(g) {
  const out = ['part                                         MB'];
  for (const p of g.parts) out.push(`${p.part.padEnd(40)}${mb(p.rss)}`);
  for (const j of g.jobs) {
    out.push(`job ${j.run} (pid ${j.pid})`.padEnd(40) + mb(j.rss));
    for (const p of j.parts) out.push(`  ${p.part}`.padEnd(40) + mb(p.rss));
  }
  out.push(`${`total (${g.jobs.length} job${g.jobs.length === 1 ? '' : 's'})`.padEnd(40)}${mb(g.total)}`);
  out.push(`biggest: ${biggest(g).map(b => `${b.part}${b.n > 1 ? ` x${b.n}` : ''} ${(b.rss / MB).toFixed(0)} MB`).join(', ')}`);
  return out.join('\n');
}

// Read the live tree. `serve` is the claimed engine's pid; with none, the first `of.mjs serve` process.
const MAX_BUFFER = 64 * 1024 * 1024;
const treeOf = (ps, serve) => {
  const procs = parsePs(ps);
  serve ??= procs.find(p => /of\.mjs\s+serve(\s|$)/.test(p.command))?.pid;
  const s = procs.find(p => p.pid === serve);
  return { procs, serve, app: s && s.ppid > 1 ? s.ppid : null };
};
export function readMemory({ serve, run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: MAX_BUFFER }) } = {}) {
  const t = treeOf(run('ps', ['-axo', 'pid=,ppid=,rss=,command=']), serve);
  let web = [];
  if (t.app && process.platform === 'darwin') { try { web = parseXpc(run('launchctl', ['print', `pid/${t.app}`])); } catch {} }
  return groupMemory(t.procs, { serve: t.serve, app: t.app, web });
}

// The same read for the engine's own timer: `ps` and `launchctl` run beside the engine's one thread and each ends at `timeout`, so a hot
// machine with many jobs never holds the API, the tick or the front process's socket while they run (the 5 minute memory log called
// them with execFileSync and no limit, and a slow `ps` held the engine until its watchdog ended it).
export const READ_MS = 10_000;
export const runBeside = (cmd, args, timeout = READ_MS) => new Promise((ok, no) => execFile(cmd, args, { encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: MAX_BUFFER }, (e, out) => (e ? no(e) : ok(out))));
export async function readMemoryBeside({ serve, run = runBeside } = {}) {
  const t = treeOf(await run('ps', ['-axo', 'pid=,ppid=,rss=,command=']), serve);
  let web = [];
  if (t.app && process.platform === 'darwin') { try { web = parseXpc(await run('launchctl', ['print', `pid/${t.app}`])); } catch {} }
  return groupMemory(t.procs, { serve: t.serve, app: t.app, web });
}
