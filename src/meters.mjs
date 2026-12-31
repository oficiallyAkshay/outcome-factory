// The machine meters (GET /api/meters): processor, load, memory and disk of the machine the engine runs on, whether it
// is hot or cool, and, when the config names a source, the subscription units, the API credit left and the same
// machine numbers of the other machine that takes remote slots.
// Nothing runs on a timer: a value is read when someone asks and then kept for its period, so no reader means no work.
// A source is a command or a file the owner names in `meters`. Only whitelisted numbers and short labels of what it
// prints leave this module, and a failure is told in a fixed sentence: a command's own words may hold a key or an address.
import * as nodeOs from 'node:os';
import { readFileSync, statfsSync, statSync } from 'node:fs';
import { resolve, basename } from 'node:path';
import { exec } from '../adapters/exec.mjs';
import { createPlatform, busyReason } from '../adapters/platform/index.mjs';
import { cswapUnits } from '../adapters/accounts/cswap.mjs';
import { sleep as realSleep } from './time.mjs';

const MACHINE_MS = 900;       // processor, memory and disk are read at most this often: a page that asks each second gets a new value
const PROCS_MS = 15_000;      // the list of programs
const EVERY = { thermal: 10, units: 120, credit: 600, remote: 15 }; // seconds between reads of a source, unless it says
const RETRY_SEC = 60;         // a failed read is tried again after this, or after its period when that is shorter
const WAIT_MS = 1500;         // how long one answer waits for a source before it says "reading"
const WATCH_GAP_MS = 60_000;  // with no reader this long, a change of hot or cool may have been missed
const IDLE_MS = 30_000;       // a streaming source with no reader this long is stopped
const STALE_MS = 10_000;      // a streamed reading older than this is told as old
const RESTART_MS = 5000;      // a streaming command that ended is started again after this
const STREAM_MAX_MS = 24 * 3600_000; // and started anew after a day
const KEEP_ROWS = 24;
const TOP = 5;

const fault = why => Object.assign(new Error(why), { plain: true });
const finite = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const timeOf = v => { const t = typeof v === 'number' ? v : Date.parse(v ?? ''); return Number.isFinite(t) ? t : null; };
const word = (v, other) => (typeof v === 'string' && v.trim() && !v.includes('@') ? v.trim().slice(0, 24) : other);
const json = text => { try { const v = JSON.parse(text); if (v && typeof v === 'object') return v; } catch {} throw fault('the output is not JSON'); };

function readThermal(text) {
  const t = text.trim().toLowerCase();
  if (t === 'hot' || t === 'cool') return { state: t };
  const v = json(text);
  if (v.state !== 'hot' && v.state !== 'cool') throw fault('the output says neither hot nor cool');
  return { state: v.state, since: timeOf(v.since), forSec: finite(v.forSec) };
}

function readUnits(text, now) {
  const v = json(text);
  if (Array.isArray(v.accounts) && v.accounts.some(a => a && 'usageStatus' in a)) return cswapUnits(v, now);
  const left = finite(v.left), total = finite(v.total);
  if (left === null || total === null) throw fault('the output has no units');
  const rows = list => (Array.isArray(list) ? list.slice(0, KEEP_ROWS) : []);
  return {
    total, left, unread: finite(v.unread) ?? 0, used: finite(v.used) ?? Math.max(0, total - left - (finite(v.unread) ?? 0)),
    accounts: rows(v.accounts).map((a, i) => ({ label: word(a?.label, String(i + 1)), left: finite(a?.left), resetsAt: timeOf(a?.resetsAt) })),
    out: rows(v.out).map((a, i) => ({ label: word(a?.label, String(i + 1)), why: word(a?.why, 'not counted') })),
  };
}

function readCredit(text, now) {
  const v = json(text);
  const keys = (Array.isArray(v.keys) ? v.keys.slice(0, KEEP_ROWS) : []).map((k, i) => ({ label: word(k?.label, String(i + 1)), usd: finite(k?.usd), nextAt: timeOf(k?.nextAt) > now ? timeOf(k.nextAt) : null, expiresAt: timeOf(k?.expiresAt) })); // a passed day is no next grant; expiresAt: when the grant in hand ends, when the source knows it
  const known = keys.filter(k => k.usd !== null);
  const usd = finite(v.usd) ?? (known.length ? known.reduce((s, k) => s + k.usd, 0) : null);
  if (usd === null) throw fault('the output has no dollar figure');
  return { usd: Math.round(usd * 100) / 100, keys, at: timeOf(v.at) };
}

// The other machine: the numbers its own command prints, { cores, load, busy, memory: { total, free } }, and when it gives them
// its disk { total, free }, 'hot' or 'cool', the 5 and 15 minute load and the name the owner calls it. Nothing else leaves.
function readRemote(text) {
  const v = json(text);
  const cores = finite(v.cores), one = finite(v.load), total = finite(v.memory?.total), free = finite(v.memory?.free);
  if (cores === null || cores < 1 || one === null || total === null || free === null) throw fault('the output has no machine numbers');
  const busy = finite(v.busy);
  const five = finite(v.load5), fifteen = finite(v.load15), diskTotal = finite(v.disk?.total), diskFree = finite(v.disk?.free), name = word(v.name, null);
  return {
    ...(name && { name }), host: { cores }, cpu: busy === null ? null : { busy: Math.max(0, Math.min(100, Math.round(busy))) },
    load: { one, ...(five !== null && { five }), ...(fifteen !== null && { fifteen }) }, memory: { total, free },
    ...(diskTotal > 0 && diskFree !== null && { disk: { total: diskTotal, free: diskFree } }),
    ...((v.thermal === 'hot' || v.thermal === 'cool') && { thermal: { state: v.thermal } }),
  };
}

const READ = { thermal: readThermal, units: readUnits, credit: readCredit, remote: readRemote };

export function createMeters({
  config = {}, base = process.cwd(), guard = {}, sys = nodeOs, platform = createPlatform(), run = exec,
  statfs = statfsSync, now = Date.now, sleep = realSleep, waitMs = WAIT_MS,
} = {}) {
  let sources = config ?? {};
  let limits = guard ?? {};
  const cache = new Map(); // meter name -> { spec, value, goodAt, error, triedAt, pending }
  const streams = new Map(); // meter name -> its running command and newest reading
  let machine = null, machineAt = 0, machinePending = null;
  let procs = null, procsAt = 0;
  let ticks = null; // the processor counters of the last read
  const heats = new Map(); // 'here' or 'far' -> { state, since, exact, seenAt }

  const cores = () => Math.max(1, sys.cpus().length);
  const counters = () => sys.cpus().reduce((a, c) => {
    const total = Object.values(c.times).reduce((s, n) => s + n, 0);
    return { idle: a.idle + c.times.idle, total: a.total + total };
  }, { idle: 0, total: 0 });

  // Busy share between two counter reads: since the last one when it is half a second to 30 seconds old, else over a short wait.
  async function busyPct() {
    if (!ticks || now() - ticks.at > 30_000 || now() - ticks.at < 500) { ticks = { ...counters(), at: now() }; await sleep(200); }
    const next = { ...counters(), at: now() };
    const total = next.total - ticks.total, idle = next.idle - ticks.idle;
    ticks = next;
    return total > 0 ? Math.round((1 - idle / total) * 100) : null;
  }

  function disk() {
    try {
      const s = statfs(base);
      return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
    } catch { return null; }
  }

  async function readMachine() {
    const [busy, free] = await Promise.all([busyPct(), platform.freeBytes()]);
    const [one, five, fifteen] = sys.loadavg();
    return { host: { cores: cores() }, cpu: busy === null ? null : { busy }, load: { one, five, fifteen }, memory: { total: sys.totalmem(), free }, disk: disk() };
  }

  async function machineNow() {
    if (machine && now() - machineAt < MACHINE_MS) return machine;
    machinePending ??= readMachine().then(m => { machine = m; machineAt = now(); return m; }).finally(() => { machinePending = null; });
    return machinePending;
  }

  // The programs using the machine, by name only (never their arguments).
  async function programs() {
    if (procsAt && now() - procsAt < PROCS_MS) return procs;
    procsAt = now();
    try {
      const out = await run('ps', ['-Ao', 'pcpu=,rss=,comm='], { timeout: 5000 });
      const by = new Map();
      for (const line of out.split('\n')) {
        const m = line.match(/^\s*([\d.]+)\s+(\d+)\s+(.+?)\s*$/);
        if (!m) continue;
        const name = basename(m[3]).slice(0, 40);
        const g = by.get(name) ?? { name, n: 0, pct: 0, bytes: 0 };
        g.n++; g.pct += Number(m[1]); g.bytes += Number(m[2]) * 1024;
        by.set(name, g);
      }
      const all = [...by.values()];
      procs = {
        cpu: [...all].sort((a, b) => b.pct - a.pct).slice(0, TOP).map(g => ({ name: g.name, n: g.n, pct: Math.round(g.pct / cores()) })).filter(g => g.pct > 0),
        memory: [...all].sort((a, b) => b.bytes - a.bytes).slice(0, TOP).map(g => ({ name: g.name, n: g.n, bytes: g.bytes })),
      };
    } catch { procs = null; }
    return procs;
  }

  async function readSource(name, spec) {
    const at = p => resolve(base, p.startsWith('~/') ? sys.homedir() + p.slice(1) : p);
    let text;
    if (spec.file) {
      const path = at(spec.file);
      let st;
      try { st = statSync(path); } catch { throw fault('the file is not there'); }
      if (spec.maxAgeSec && now() - st.mtimeMs > spec.maxAgeSec * 1000) throw fault('the file is old');
      if (st.size > 4 * 1024 * 1024) throw fault('the file is too large');
      text = readFileSync(path, 'utf8');
    } else {
      const [cmd, ...args] = spec.command;
      try { text = await run(cmd, args, { cwd: base, timeout: 30_000, whole: true }); }
      catch { throw fault('the command failed'); }
    }
    return READ[name](text, now());
  }

  // A source with `stream: true`: its command stays running and prints one reading per line, so the newest line is the value and no
  // reading waits for a new process. It starts with the first reader and stops when none has asked for IDLE_MS.
  async function streamed(name, spec) {
    const key = JSON.stringify(spec);
    let s = streams.get(name);
    if (s && s.key !== key) { s.stop.abort(); s = null; }
    if (!s) streams.set(name, s = { key, triedAt: -Infinity });
    s.askedAt = now();
    if (!s.live && now() - s.triedAt >= RESTART_MS) {
      s.triedAt = now(); s.live = true; s.stop = new AbortController();
      const [cmd, ...args] = spec.command;
      let rest = '';
      const heard = new Promise(r => { s.heard = r; });
      s.first = heard;
      const take = d => {
        if (now() - s.askedAt > IDLE_MS) return s.stop.abort();
        const lines = (rest + d).split('\n');
        rest = lines.pop().slice(-65536);
        const line = lines.filter(l => l.trim()).at(-1);
        if (!line) return;
        try { s.value = READ[name](line, now()); s.goodAt = now(); s.error = null; } catch (e) { s.error = e.plain ? e.message : 'the source could not be read'; }
        s.heard();
      };
      run(cmd, args, { cwd: base, timeout: STREAM_MAX_MS, silent: IDLE_MS, onStdout: take, signal: s.stop.signal })
        .catch(() => {}).then(() => { s.live = false; if (now() - (s.goodAt ?? -Infinity) > STALE_MS) s.error ??= 'the command failed'; s.heard(); });
    }
    if (s.value === undefined && !s.error) await Promise.race([s.first, sleep(waitMs)]);
    const age = now() - (s.goodAt ?? -Infinity);
    if (s.value !== undefined && age <= IDLE_MS) { const { at: said, ...value } = s.value; return { ...value, asOf: said ?? s.goodAt, ...(s.error || age > STALE_MS ? { stale: true } : {}) }; }
    return s.error || s.value !== undefined ? { error: s.error ?? 'the command failed' } : { reading: true };
  }

  // The last good value of a source, read again when its period has passed. { reading } before the first answer,
  // { error } when it cannot be read; a value older than three periods is not shown.
  async function sourced(name) {
    const spec = sources[name];
    if (spec.stream && spec.command) return streamed(name, spec);
    let c = cache.get(name);
    if (!c || c.spec !== JSON.stringify(spec)) cache.set(name, c = { spec: JSON.stringify(spec) });
    const every = spec.everySec ?? EVERY[name];
    const wait = (c.error ? Math.min(every, RETRY_SEC) : every) * 1000;
    if (!c.pending && (c.triedAt === undefined || now() - c.triedAt >= wait)) {
      c.triedAt = now();
      c.pending = readSource(name, spec).then(
        v => { c.value = v; c.goodAt = now(); c.error = null; },
        e => { c.error = e.plain ? e.message : 'the source could not be read'; },
      ).finally(() => { c.pending = null; });
    }
    if (c.pending && c.value === undefined) await Promise.race([c.pending, sleep(waitMs)]);
    const kept = c.value !== undefined && (!c.error || now() - c.goodAt <= every * 3000);
    const { at: said, ...value } = c.value ?? {};
    if (kept) return { ...value, asOf: said ?? c.goodAt, ...(c.error ? { stale: true } : {}) };
    return c.error ? { error: c.error } : { reading: true };
  }

  // Since when a machine is hot or cool, from the readings seen: `t` is when this one was read. The time is exact once a change was
  // seen; a first reading, or one after a gap in which a change may have been missed, says only "at least since".
  function held(which, state, t, gap = WATCH_GAP_MS) {
    const was = heats.get(which), watched = was && t - was.seenAt <= gap;
    const next = !watched ? { state, since: t, exact: false } : was.state !== state ? { state, since: t, exact: true } : was;
    heats.set(which, { ...next, seenAt: t });
    return { since: next.since, exact: next.exact };
  }

  // Hot or cool and since when. With no source the engine's own load guard decides: hot is when it holds new runs.
  async function thermal(m) {
    const read = sources.thermal
      ? await sourced('thermal')
      : { state: busyReason({ load: m.load.one / m.host.cores, freeRatio: m.memory.free === null ? null : m.memory.free / m.memory.total }, limits) ? 'hot' : 'cool' };
    if (!read.state) return read;
    const t = now();
    const heat = held('here', read.state, t);
    const said = read.since ?? (finite(read.forSec) === null ? null : t - read.forSec * 1000);
    return { state: read.state, since: said ?? heat.since, exact: said !== null && said !== undefined ? true : heat.exact, from: sources.thermal ? 'source' : 'engine' };
  }

  // The other machine, with since when it is hot or cool. Its reading's own time counts, so an old one kept after a failed read is no new look.
  async function far() {
    const r = await sourced('remote'), every = (sources.remote.everySec ?? EVERY.remote) * 1000;
    return r.thermal ? { ...r, thermal: { ...r.thermal, ...held('far', r.thermal.state, r.asOf, Math.max(WATCH_GAP_MS, every * 3)) } } : r;
  }

  return {
    configure(next = {}, nextGuard = {}) { sources = next ?? {}; limits = nextGuard ?? {}; },
    async read() {
      const [m, p] = await Promise.all([machineNow(), programs()]);
      const [heatNow, units, credit, remote] = await Promise.all([thermal(m), ...['units', 'credit'].map(n => (sources[n] ? sourced(n) : null)), sources.remote ? far() : null]);
      return { at: now(), ...m, ...(p && { procs: p }), thermal: heatNow, ...(units && { units }), ...(credit && { credit }), ...(remote && { remote }) };
    },
    // The other machine's meter alone, as `read` gives it, with its period in seconds (the remote guard, src/place.mjs); null with no source.
    async remote() {
      return sources.remote ? { ...(await far()), everySec: sources.remote.everySec ?? EVERY.remote } : null;
    },
  };
}
