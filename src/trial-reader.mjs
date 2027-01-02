// The trial of the "reader" change: the front process (src/front.mjs) answers the lists from the last ready answer. The trial opens it
// on a copy of the work database (withCopy), serves the real API on the copy behind it and replays recorded kinds of change, at least
// up to 5,000 of them: a new ticket, a reopened one, a removed one, a moved parent, a proof that turns red, a wait that ends by the clock,
// a pause and a changed config. After each change it compares every answer of the front process (tickets, questions, runs, lanes,
// stats, throughput) with a full read made straight on the engine at the same change number: one check for each change, one mismatch
// for each answer that differs.
//
// The trial stays out of the way: one at a time (a lock file), at low priority for the processor and the disk, waiting between changes
// while the engine holds back new jobs for heat or load, at most MAX_RSS of memory (then it stops, and a stopped trial is no pass), and
// it checks the free disk before it copies the board. The copy is removed at its end; a copy a crash left is removed at the engine's start.
import { open, openReader } from './db.mjs';
import { createApi } from './api.mjs';
import { createFront } from './front.mjs';
import { withCopy } from './trial-changes.mjs';
import { request } from 'node:http';
import { spawn as spawnProc, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, statfsSync, statSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setPriority } from 'node:os';
import { sleep } from './time.mjs';
import { isLock } from './trial.mjs';
import { alive } from './proc-start.mjs';

export const REPLAY = 5000;
// A big board takes seconds for each change (500 took 25 minutes on a 2 GB one), and an update restarts the engine well before 5,000 are done,
// so the reader never came back on. The replay ends after REPLAY_MS of its own work, once it has made at least MIN_REPLAY changes.
export const REPLAY_MS = 10 * 60_000, MIN_REPLAY = 100;
export const HOLD_MAX_MS = 10 * 60_000; // the most a trial waits in all while the engine holds back new jobs
export const TRIAL_MAX_MS = 3 * 60 * 60_000; // the most a trial process may run: then it is ended and the trial is tried again after its rest
export const MAX_RSS = 1024 ** 3; // 1 GB
// The memory of the replay grows with the board (the front process and the engine's lists of it are in the trial's process). A board whose file is over
// 512 MB gets the room it holds over that, at most 3 GB in all: a replay of the live board peaked at 1.54 GB and was stopped at a flat 1 GB at each try, so the reader never switched on.
export const GROWTH_FROM = 512 * 1024 ** 2, MAX_RSS_CAP = 3 * 1024 ** 3;
export function limitFor(dbFile) {
  try { return Math.min(MAX_RSS_CAP, MAX_RSS + Math.max(0, statSync(resolve(dbFile)).size - GROWTH_FROM)); } catch { return MAX_RSS; }
}
export const ROUTES = ['/api/tickets', '/api/questions', '/api/runs', '/api/lanes', '/api/stats', '/api/throughput', '/api/cells', '/api/meters', '/api/next', '/api/config', '/api/tickets/TRIAL-A1'];
const T = (db, id, o = {}) => ({ id, source: db.tracker() ?? 'trial', title: id, job: 'build', ...o });

// The one trial at a time: a lock file beside the database holds the process of the trial that runs. A lock of a dead process is taken over.
export function lockTrial(dbFile) {
  const file = `${resolve(dbFile)}.reader-trial.lock`;
  for (let tries = 0; tries < 2; tries++) {
    try { const fd = openSync(file, 'wx'); writeSync(fd, String(process.pid)); closeSync(fd); return () => rmSync(file, { force: true }); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(readFileSync(file, 'utf8'));
      if (pid && alive(pid)) throw new Error(`a reader trial already runs (process ${pid}); one trial runs at a time`);
      rmSync(file, { force: true });
    }
  }
  throw new Error('the reader trial lock could not be taken');
}

// Whether the engine holds back new jobs: a hot machine, a guard reason or a capacity hold, read from the board's own meta rows.
export function readerHoldBack(dbFile) {
  return () => {
    let db;
    try {
      db = openReader(resolve(dbFile), 1000);
      const m = k => db.prepare('SELECT value FROM meta WHERE key=?').get(k)?.value ?? null;
      return !!(JSON.parse(m('heat') ?? 'null')?.machines?.length || m('guard_reason') || Number(m('capacity_until') ?? 0) > Date.now());
    } catch { return false; } finally { try { db?.close(); } catch { /* closed */ } }
  };
}

// The disk check before the copy: where the disk cannot share blocks the copy takes as much room as the database, so ask for that and a margin.
export function checkDisk(dbFile, free = dir => { const s = statfsSync(dir); return s.bavail * s.bsize; }) {
  const file = resolve(dbFile), need = Math.ceil((statSync(file).size + (existsSync(`${file}-wal`) ? statSync(`${file}-wal`).size : 0)) * 1.2) + 64 * 1024 * 1024;
  const have = free(dirname(file));
  if (have < need) throw new Error(`the reader trial stopped before it copied the board: ${have} bytes of disk are free and it needs ${need}`);
}

// One kind of change each, cycled. Each moves a row the lists show.
export const KINDS = [
  ['a new ticket', (db, i) => db.upsertTicket(T(db, `TRIAL-N${i}`, { parent: 'TRIAL-G1', outcome: 'TRIAL-G1', line: 1 }))],
  ['a ticket closed', (db, i) => db.upsertTicket(T(db, 'TRIAL-A2', { parent: 'TRIAL-G1', outcome: 'TRIAL-G1', line: 2, intent: 'closed' }))],
  ['a ticket reopened', (db, i) => db.upsertTicket(T(db, 'TRIAL-A2', { parent: 'TRIAL-G1', outcome: 'TRIAL-G1', line: 2, intent: 'open' }))],
  ['a comment', (db, i) => db.addEntry({ ticket: 'TRIAL-A1', kind: 'note', body: { text: `Note ${i}.` } })],
  ['a parent moved', (db, i) => db.upsertTicket(T(db, 'TRIAL-A3', { parent: i % 2 ? 'TRIAL-G2' : 'TRIAL-G1', outcome: i % 2 ? 'TRIAL-G2' : 'TRIAL-G1' }))],
  ['a run started', (db, i) => db.startRun({ id: `TRIAL-A1#${i}`, ticket: 'TRIAL-A1', job: 'build', lane: 'main' })],
  ['a proof met', (db, i) => db.judgeLines('TRIAL-G1', `TRIAL-A1#${i}`, [{ line: 1, state: 'met', value: '1', evidence: 'seen once' }])],
  ['a proof turns red', (db, i) => db.judgeLines('TRIAL-G1', `TRIAL-A1#${i}`, [{ line: 1, state: 'not met', value: '0', evidence: 'seen no more' }])],
  ['a wait ends by the clock', (db, i) => { db.judgeLines('TRIAL-G2', `TRIAL-B1#${i}`, [{ line: 1, state: 'wait', value: '', evidence: 'waits for a time', next: 'a later look' }]); db.watchLines('TRIAL-G2', [1], { due: Date.now() - 1000 }); }],
  ['a ticket removed', (db, i) => { for (const id of [`TRIAL-X${i}a`, `TRIAL-X${i}b`]) db.upsertTicket(T(db, id, { parent: 'TRIAL-G2', outcome: 'TRIAL-G2' })); db.renumber(`TRIAL-X${i}a`, `TRIAL-X${i}b`); }],
  ['a pause', (db, i) => db.setGuardReason(i % 2 ? 'trial pause' : null)],
  ['a step runs', (db, i) => { db.upsertTicket(T(db, 'TRIAL-A3', { parent: 'TRIAL-G1', outcome: 'TRIAL-G1' })); db.startRun({ id: `TRIAL-A3#${i}`, ticket: 'TRIAL-A3', job: 'build', lane: 'main' }); db.setStep(`TRIAL-A3#${i}`, 'make', 'running'); }],
  ['a step waits', (db, i) => { const run = `TRIAL-A3#${i - 1}`; if (db.run?.(run)) db.setStep(run, 'make', 'done', { text: `Done ${i}.` }); }],
  ['a blocker added', (db, i) => db.upsertTicket(T(db, 'TRIAL-B1', { parent: 'TRIAL-G2', outcome: 'TRIAL-G2', blockers: i % 2 ? ['TRIAL-A3'] : [] }))],
  ['a title changed', (db, i) => db.retitle('TRIAL-A1', `Title ${i}`)],
  ['a body changed', (db, i) => db.rebody('TRIAL-A2', `Body ${i}.`)],
  ['a pull request set', (db, i) => db.setPr('TRIAL-A1', { number: 1 + (i % 50), state: i % 2 ? 'open' : 'merged' })],
  ['a heat reading', (db, i) => db.setHeat(i % 2 ? { machines: ['trial'] } : null)],
  ['a capacity wait', (db, i) => db.setCapacityUntil(i % 2 ? Date.now() + 60_000 : null)],
  ['an alarm on a ticket', (db, i) => db.alarm({ key: `trial:${i % 5}`, ticket: 'TRIAL-A3', text: `Trial alarm ${i}.` })],
  // A config change is no row of the board: the replay also touches a ticket so the change number moves and the engine's kept board and the front both read the new slots at once, not when the engine's memo ages out.
  ['a changed config', (db, i, s) => { s.lanes[0].slots = 1 + (i % 3); db.retitle('TRIAL-B1', `Config ${i}`); }],
];

function seed(db) {
  db.upsertTicket(T(db, 'TRIAL-G1', { job: 'review', body: 'First outcome.\n\n## Done when\n\n- The first thing is seen\n- The second thing is counted' }));
  db.upsertTicket(T(db, 'TRIAL-G2', { job: 'review', body: 'Second outcome.\n\n## Done when\n\n- A wait ends' }));
  db.readLines('TRIAL-G1', ['The first thing is seen', 'The second thing is counted']);
  db.readLines('TRIAL-G2', ['A wait ends']);
  db.upsertTicket(T(db, 'TRIAL-A1', { parent: 'TRIAL-G1', outcome: 'TRIAL-G1', line: 1, blockers: ['TRIAL-A2'] }));
  db.upsertTicket(T(db, 'TRIAL-A2', { parent: 'TRIAL-G1', outcome: 'TRIAL-G1', line: 2 }));
  db.upsertTicket(T(db, 'TRIAL-A3', { parent: 'TRIAL-G1', outcome: 'TRIAL-G1' }));
  db.upsertTicket(T(db, 'TRIAL-B1', { parent: 'TRIAL-G2', outcome: 'TRIAL-G2' }));
}

// The machine's own readings (processor, free memory, programs) change between two reads: the replay holds them still, so the meters route compares what the board says and not the weather of the machine.
const STILL_MACHINE = { read: async () => ({ host: { cores: 1 }, cpu: { busy: 0 }, load: { one: 0, five: 0, fifteen: 0 }, memory: { total: 1, free: 1 }, disk: null }), remote: async () => null, configure() {} };

const get = (opts, path) => new Promise((ok, no) => {
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: 'Bearer trial', 'accept-encoding': 'identity' } }, res => {
    const parts = [];
    res.on('data', c => parts.push(c));
    res.on('end', () => ok({ status: res.statusCode, change: Number(res.headers['x-change']) || 0, by: res.headers['x-answered-by'], body: Buffer.concat(parts).toString() }));
    res.on('error', no);
  });
  req.on('error', no); req.end();
});

// `serve(copyFile, lanes)` gives { db, sock, port, lanes, close }: the real API on a socket and the front process in front of it.
export async function serveCopy(file, lanes) {
  const db = open(file, { log: () => {} });
  db.raw.exec('PRAGMA mmap_size=0'); // the copy is read through the page cache: a mapped file would count its pages in the 1 GB the trial may hold
  seed(db);
  // a socket path must stay under 104 bytes on a Mac, so it sits in a short folder
  const sockDir = mkdtempSync('/tmp/oftr-'), sock = join(sockDir, 's'), api = createApi(db, { lanes, slots: 2, stream: { catchupMs: 50 }, token: 'trial', machine: STILL_MACHINE, windowTimes: join(sockDir, 'window-times.jsonl'), log: () => {} });
  await new Promise(r => api.listen(sock, r));
  const front = createFront({ socket: sock, token: 'trial', db: file, everyMs: 20, minGapMs: 0, sampleMs: 0, slowGapMs: 0, log: () => {} });
  await new Promise(r => front.listen(0, '127.0.0.1', r));
  front.start();
  return { db, lanes, sock, port: front.address().port, close: async () => { await new Promise(r => front.close(r)); await new Promise(r => api.close(r)); rmSync(sockDir, { recursive: true, force: true }); try { db.close(); } catch { /* the server closed it */ } } };
}

// The stamp of the moment an answer was made is no part of what it says.
const norm = body => { try { const j = JSON.parse(body); if (j && !Array.isArray(j) && 'at' in j) delete j.at; return JSON.stringify(j); } catch { return body; } };

// Every route, front against the engine, at the same change number; waits up to `wait` ms for the front's last ready answer to catch up
// (a limit only: it returns at once when every route agrees. The trial runs at the lowest priority, so on a busy machine, such as a CI
// runner that runs other test files at the same time, the front can be some seconds behind; 10 s failed one route there now and then).
// A tickets list is read page by page. Gives how many routes differ.
export async function compare(s, wait = 45_000) {
  const eng = { socketPath: s.sock }, fro = { host: '127.0.0.1', port: s.port };
  let differing = ROUTES;
  // The wait between looks grows (10 ms to 200 ms): a front that is a little behind is not read three times in 10 ms, which kept a
  // full list of strings alive for each read.
  let gap = 10;
  for (const until = Date.now() + wait; ; await sleep(gap), gap = Math.min(200, gap * 2)) {
    const next = [];
    for (const r of differing) {
      const path = r === '/api/tickets' ? '/api/tickets?limit=1000&offset=0' : r;
      const a = await get(fro, path), b = await get(eng, path);
      // A read a held write answered with 'database is locked' on either side is no list to compare: never a difference.
      if ((a.status >= 500 && isLock(a.body)) || (b.status >= 500 && isLock(b.body))) { compare.locked = true; continue; }
      let same = a.status === b.status && (a.change === b.change || a.by !== 'front') && norm(a.body) === norm(b.body);
      // a read that shows a new change number between two engine reads is no stable full read: look again (read only when the rest agrees)
      if (same) same = (await get(eng, path)).change === b.change;
      if (!same) next.push(r);
    }
    differing = next;
    if (!differing.length || Date.now() >= until) { if (differing.length) compare.last = differing; return differing.length; }
  }
}

// The replay on a copy of the board, with the trial's own memory watched. Gives { out, state }; throws when the copy cannot be made or served.
export async function replayReader({ dbFile, lanes = [{ id: 'main', catchAll: true, slots: 1 }], replay = Number(process.env.OF_READER_REPLAY) || REPLAY, kinds = KINDS, serve = serveCopy,
  replayMs = REPLAY_MS, minChecks = MIN_REPLAY,
  holdBack = () => false, holdPollMs = 1000, holdMaxMs = HOLD_MAX_MS, gc = globalThis.gc, lockWaitMs = 500, lockTries = 5, maxRss = MAX_RSS, rss = () => process.memoryUsage().rss, free, wait, lowPriority = true, timePass = true, now = Date.now }) {
  const state = { peak: 0, stopped: null, held: 0 };
  if (lowPriority) { try { setPriority(0, 19); } catch { /* the normal priority */ } if (process.platform === 'linux') try { spawnSync('ionice', ['-c', '3', '-p', String(process.pid)], { stdio: 'ignore' }); } catch { /* no ionice */ } }
  // Memory the process has not collected yet is no hold: over the limit it collects once, then counts what is left.
  const watch = setInterval(() => { let r = rss(); if (r > maxRss && !state.stopped && gc) { try { gc(); } catch { /* counted as it is */ } r = rss(); } if (r > state.peak) state.peak = r; if (r > maxRss && !state.stopped) state.stopped = `the reader trial stopped: it holds ${r} bytes of memory, over the limit of ${maxRss}`; }, 100);
  let out;
  try {
    out = await withCopy(dbFile, async copy => {
      const s = await serve(copy, lanes);
      let checks = 0, mismatches = 0, passMs = null, locked = false;
      const log = [];
      try {
        await sleep(100);
        const pass = async () => { const t = now(); await get({ socketPath: s.sock }, '/api/tickets?limit=1000&offset=0'); return now() - t; };
        const without = timePass ? await pass() : null;
        await compare(s, wait); // the first read of each list goes to the engine and is kept
        let withTrial = null;
        const began = now();
        for (let i = 0; i < replay && !state.stopped; i++) {
          if (i >= minChecks && now() - began - state.held * holdPollMs >= replayMs) break;
          // the engine holds back new jobs: so does the trial, but for HOLD_MAX_MS in all: a hold that never ended once kept one trial (and its lock) for good
          while (state.held * holdPollMs < holdMaxMs && holdBack() && !state.stopped) { state.held++; await sleep(holdPollMs); }
          const [name, change] = kinds[i % kinds.length];
          // A lock is a held write, gone in moments: the step is tried again, and a lock that stays is no difference from a full read.
          let failed = null;
          for (let t = 0; t < lockTries; t++) {
            try { await change(s.db, i, s); failed = null; break; } catch (e) { failed = e; if (!isLock(e)) break; await sleep(lockWaitMs); }
          }
          if (failed && isLock(failed)) { locked = true; log.push({ step: name, lock: true, error: String(failed?.message ?? failed) }); continue; }
          if (failed) { log.push({ step: name, error: String(failed?.message ?? failed) }); checks++; mismatches++; continue; }
          compare.locked = false;
          const d = await compare(s, wait);
          if (compare.locked) locked = true;
          checks++; mismatches += d;
          if (d) log.push({ step: name, differences: d, at: i, routes: compare.last });
          if (timePass && i === Math.floor(Math.min(replay, minChecks) / 2)) withTrial = await pass();
        }
        passMs = { without, with: withTrial };
      } finally { await s.close(); }
      return { checks, mismatches, log: log.slice(0, 50), passMs, ...(locked && { locked }) };
    }, { before: f => checkDisk(f, free) });
  } finally { clearInterval(watch); }
  return { out, state };
}

// The replay in a process of its own: the memory it holds is its own, never the engine's (the engine holds the live board, its lists and
// its jobs, which a trial on a copy of the same board must not be charged for). Its limit is MAX_RSS of that process.
export function replayInChild({ dbFile, lanes, replay, maxRss = MAX_RSS, spawn = spawnChild, maxMs = TRIAL_MAX_MS }) {
  return new Promise((ok, no) => {
    const child = spawn({ dbFile, lanes, replay, maxRss });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } no(Object.assign(new Error(`the reader trial stopped: its process ran over ${Math.round(maxMs / 60_000)} minutes and was ended`), { timedOut: true })); }, maxMs);
    let text = '', err = '';
    child.stdout.on('data', c => { text += c; });
    child.stderr.on('data', c => { err += c; });
    child.on('error', e => { clearTimeout(timer); no(e); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const line = text.trim().split('\n').at(-1) ?? '';
      try { ok(JSON.parse(line)); } catch { no(new Error(`the reader trial process ended with code ${code}${signal ? ` (signal ${signal})` : ''} and no answer${err ? `: ${err.trim().slice(-200)}` : ''}`)); }
    });
    child.stdin.end(JSON.stringify({ dbFile, lanes, replay, maxRss }));
  });
}
// Its main thread stands for the engine, so it gets the room for new objects that Node 22 gives, not the four times as much of Node 24.
const spawnChild = () => spawnProc(process.execPath, ['--max-semi-space-size=16', '--expose-gc', fileURLToPath(new URL('./trial-reader-child.mjs', import.meta.url))], { stdio: ['pipe', 'pipe', 'pipe'] });

export async function runReaderTrial({ guard, dbFile, isolate = false, now = Date.now, switchOn = true, replayChild = replayInChild, ...o }) {
  o.maxRss ??= limitFor(dbFile);
  const unlock = lockTrial(dbFile);
  const startedAt = now();
  let out, state;
  try {
    ({ out, state } = isolate ? await replayChild({ dbFile, lanes: o.lanes, replay: o.replay, maxRss: o.maxRss }) : await replayReader({ dbFile, now, ...o }));
  } catch (err) {
    // A trial that ran too long was stopped, no verdict on the change: it rests the short stopped rest, never a day.
    if (err?.timedOut) { const record = guard.record('reader', { checks: 0, mismatches: 0, stopped: err.message, runMs: now() - startedAt }); throw Object.assign(err, { record }); }
    // A process that ended with no answer (killed, gone) is no verdict either: it is recorded as stopped and rests the short stopped rest, so the retry that watches for stops picks it up.
    if (!err?.record && !isLock(err)) { const record = guard.record('reader', { checks: 0, mismatches: 0, stopped: String(err?.message ?? err).slice(0, 200), runMs: now() - startedAt }); throw Object.assign(err, { record }); }
    throw err;
  } finally { unlock(); }
  if (state.stopped) { // a stopped trial is no pass
    const record = guard.record('reader', { checks: 0, mismatches: out.mismatches, stopped: state.stopped, peakRssBytes: state.peak, runMs: now() - startedAt });
    throw Object.assign(new Error(state.stopped), { record });
  }
  const record = guard.record('reader', { ...(out.locked && { lock: true }), checks: out.checks, mismatches: out.mismatches, replayed: out.checks, steps: out.log, passMs: out.passMs, peakRssBytes: state.peak, runMs: now() - startedAt, waitedForHoldBack: state.held });
  // A trial a lock stopped before any check ran judged nothing: it is no bad reading.
  if (out.checks > 0 || !out.locked) guard.reading('reader', { ok: out.mismatches === 0 && out.checks > 0, detail: `${out.mismatches} difference(s) between the front process and a full read`, each: true });
  let on = false;
  if (switchOn && record.result === 'passed') { guard.turnOn('reader'); on = true; }
  return { record, on };
}

// At each engine start: the reader is on, with no trial (`trust`). Only a reader that a difference turned off, or that a trial found a
// difference in, runs its trial on a copy of the board, one at a time and at low priority, and comes back on a pass. A failed
// record stays a day before the next try; a trial that throws leaves a failed record naming the cause. An owner's off is kept. Never throws.
export async function readerTrialAtStart({ guard, run = runReaderTrial, now = Date.now, alarm = () => {}, clearAlarm = () => {}, ...o }) {
  try {
    guard.register();
    const e = guard.entry('reader');
    if (e.override === 'off') return 'old';
    if (guard.trust('reader')) { clearAlarm('trial:reader:off'); return 'new'; }
    // A passed record that is still valid switches the reader on by itself, unless its last live reading was a difference.
    if (guard.valid('reader') && e.readings.at(-1)?.ok !== false && !(e.differedAt > e.record.at)) { if (!guard.active('reader')) guard.turnOn('reader'); return 'new'; }
    if (!guard.valid('reader') && e.record && guard.rests('reader')) return 'old';
    try { await run({ guard, now, ...o }); }
    catch (err) {
      if (!err.record) guard.record('reader', { checks: 0, mismatches: 0, ...(isLock(err) ? { error: String(err?.message ?? err).slice(0, 200), lock: true } : { stopped: String(err?.message ?? err).slice(0, 200) }) });
      if (!isLock(err)) guard.reading('reader', { ok: false, detail: `the trial did not run: ${String(err?.message ?? err).slice(0, 120)}`, each: true });
    }
  } catch { /* the file cannot be written; the next start tries again */ }
  // A reader that stays off with no difference to show for it was silent: name the reason where the owner looks.
  const on = guard.active('reader');
  try { if (!on && guard.whyOff?.('reader')) alarm({ key: 'trial:reader:off', text: `the reader is off and the engine answers the window's reads: ${guard.whyOff('reader')}` }); else if (on) clearAlarm('trial:reader:off'); } catch { /* the reason is in the trial file */ }
  return on ? 'new' : 'old';
}
