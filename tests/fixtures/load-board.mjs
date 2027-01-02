// The load test of the live board's size (tests/load-live-board.test.mjs). The replay tests (serve-idle.mjs) hold 600 tickets and
// measure how busy the engine is; this one measures how long the window waits. The board is made by code, with no private data: the
// 6,422 tickets of the live board on 2026-12-25 as 6,400 (320 outcomes with 19 tickets each), 88 percent of them closed, 120 open
// questions, and 8 jobs that write acts, steps and entries as live jobs do. The engine is the child of serve-idle.mjs; the client
// is a process of its own (load-client.mjs). Each request's wait is printed in one table, with a fixed loop of the same machine as
// its yardstick, so a slow CI Mac does not fail it by itself.
import { spawn, fork } from 'node:child_process';
import { trialGuard, trialFile } from '../../src/trial.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../../src/db.mjs';

const ENGINE = fileURLToPath(new URL('./serve-idle.mjs', import.meta.url));
const FRONT = fileURLToPath(new URL('../../src/front-main.mjs', import.meta.url));
const CLIENT = fileURLToPath(new URL('./load-client.mjs', import.meta.url));
export const OUTCOMES = 320, PER_OUTCOME = 19, JOBS = Number(process.env.OF_LOAD_JOBS) || 8, QUESTIONS = 120, CLOSED_SHARE = 0.88;
export const WINDOW_MS = Number(process.env.OF_LOAD_WINDOW_MS) || 10_000;
const DAY = 86_400_000;
// The loop is taken as at least this long: a quick CI runner earns no tighter yardstick. It is 30 ms, inside the live Mac's 28 to 50 ms:
// at 20 ms (a limit of 100 ms) the tiny read GET /api/version failed 3 times in 7 days on Linux runners, each time with its slowest
// 1 in 100 at 109 ms against a middle of 7 ms, a stall of the shared runner that the CPU-time loop cannot see.
const CALIB_MIN_MS = 30;
// A route is slow when its slowest 1 in 100 waits more than this many loops. On the live Mac (loop 28 to 50 ms) the tiny reads that
// waited over 200 ms waited about 5 loops or more.
export const SLOW_LOOPS = 5;
// The reads of the window that the front process answers from the reader (lists, questions, runs, stats, lanes, next): 99 of 100 of each
// are answered within 100 ms. On a runner as quick as the floor loop the limit of these routes is that 100 ms, not 5 loops (150 ms); a
// slower runner keeps the loops, because its stalls are no fault of the reader. The test tries 3 windows before it fails a route.
export const WINDOW_LIMIT_MS = 100;
export const WINDOW_ROUTES = new Set(['GET /api/tickets (500)', 'GET /api/tickets (whole)', 'GET /api/questions (open)', 'GET /api/runs (200)', 'GET /api/runs (50)', 'GET /api/stats', 'GET /api/lanes', 'GET /api/next', 'GET /api/cells', 'GET /api/meters', 'GET /api/waiting', 'GET /api/tickets/:id/ci', 'GET /api/tickets/:id/proofs']);
// The reads of one ticket are not in this set: they share a reader thread with the list builds, and on a loaded runner two of 100 passed 100 ms in 3 windows in a row (3 times in 7 days, 144 to 266 ms), so they keep the 5 loops of the yardstick.

const BODY = 'The ticket text of a live board, as long as the mean one with its lines. '.repeat(36);
const DETAIL = 'How the line is measured, where its reading comes from and what counts as met, as a live line says it. '.repeat(7);
// An outcome holds the two Done-when lines each of its tickets serves, of the size of a live one (0.8 KB each).
const OUTCOME_BODY = `${BODY}\n\n## Done when\n- The window answers within 200 ms while jobs run. ${DETAIL}\n- Each save is kept. ${DETAIL}\n`;

// The ticket ids of the board: the outcome G-<g>, its tickets K-<g>-<k>. The first 31 open ones are the cards the window shows.
export function board(path) {
  const db = open(path, { now: () => Date.now() - 3_600_000, log: () => {} });
  const tickets = [], cards = [];
  db.tx(() => {
    for (let g = 0; g < OUTCOMES; g++) {
      // The outcomes of the live board were made before every line got its own proof (src/line-proof.mjs): old data, so their lines hold none. `created: 0` says so.
      db.upsertTicket({ id: `G-${g}`, source: 'test', title: `outcome ${g}`, job: 'review', intent: 'open', created: 0, body: OUTCOME_BODY });
      for (let k = 0; k < PER_OUTCOME; k++) {
        const id = `K-${g}-${k}`, n = g * PER_OUTCOME + k;
        const closed = (n % 100) / 100 < CLOSED_SHARE;
        db.upsertTicket({ id, source: 'test', title: `ticket ${g}.${k}`, job: 'build', parent: `G-${g}`, outcome: `G-${g}`, intent: closed ? 'closed' : 'open', rank: n });
        tickets.push({ id, closed });
        if (!closed && cards.length < 31) cards.push(id);
      }
    }
    // The ticket text, as long as a live one (2.7 KB), is written in one statement: a write of the text through the ticket reads the
    // outcome's Done-when lines again, and that took 12 ms a ticket (129 s for the board).
    db.raw.prepare(`UPDATE tickets SET body=? WHERE id LIKE 'K-%'`).run(BODY);
    const open_ = tickets.filter(t => !t.closed).map(t => t.id);
    for (let i = 0; i < QUESTIONS; i++) db.addEntry({ ticket: open_[i % open_.length], kind: 'question', round: 1, key: `q:${i}`, body: { text: 'Which one?' } });
    for (let j = 0; j < JOBS; j++) {
      db.startRun({ id: `${open_[j]}#1`, ticket: open_[j], job: 'build', lane: 'm', ttl: DAY, owner: 'job' });
      db.setStep(`${open_[j]}#1`, 'build/merged', 'running');
    }
    // The ended runs and entries of a board that has run for weeks: one run for each four tickets, 1.5 entries a ticket; the live board's 28,000 entries are not needed to show the wait.
    for (let i = 0; i < 1_600; i++) {
      const id = `${tickets[i].id}#e${i}`;
      db.startRun({ id, ticket: tickets[i].id, job: 'build', lane: 'm', ttl: DAY, owner: 'me' });
      db.setStep(id, 'build/merged', 'done');
      db.moveRun(id, ['running'], i % 3 ? 'done' : 'cancelled');
    }
    for (let i = 0; i < 10_000; i++) db.addEntry({ ticket: tickets[i % tickets.length].id, kind: 'note', round: 1, key: `n:${i}`, body: { text: 'What the run did, as a live note says it.' } });
  });
  return { db, cards, running: tickets.filter(t => !t.closed).slice(0, JOBS).map(t => `${t.id}#1`) };
}

// The yardstick: a fixed loop of the engine's own kind of work, the median CPU time of five runs, in ms (as serve-idle.mjs).
let sink = 0;
export function calibrate() {
  const row = { id: 'K-1-1', title: 'ticket', body: 'The ticket text of a live board. '.repeat(40), lines: Array.from({ length: 4 }, (_, i) => ({ i, text: 'line '.repeat(20) })) };
  const runs = [];
  for (let r = 0; r < 5; r++) {
    const c0 = process.cpuUsage();
    let n = 0;
    for (let i = 0; i < 4000; i++) { const s = JSON.stringify({ ...row, i }); n += JSON.parse(s).body.length + s.indexOf('line') + (i * 2654435761) % 7; }
    const c = process.cpuUsage(c0);
    sink = n;
    runs.push((c.user + c.system) / 1000);
  }
  return runs.sort((a, b) => a - b)[2];
}

// Every process a run starts (engine, front, client). A test that fails or times out never reaches the finally of run(), so
// endAll() ends them from an after hook; without it the shard waits on them until the job limit cancels it.
const started = new Set();
const track = p => { started.add(p); p.once('exit', () => started.delete(p)); return p; };
export const alive = () => [...started].filter(p => p.exitCode === null && p.signalCode === null);
export async function endAll() {
  const left = alive();
  const gone = left.map(p => new Promise(r => p.once('exit', r)));
  // The front process is asked to end first (it removes the folder of its reader thread); what is still there after 2 s is killed.
  for (const p of left) p.kill('SIGTERM');
  const hard = setTimeout(() => { for (const p of left) if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL'); }, 2000);
  await Promise.all(gone);
  clearTimeout(hard);
}

// A start step that does not answer within ms fails with a named, retryable error: a stuck start of the engine or the front (seen on CI
// as a test that ended at its 240 s limit with no output, 3 times in 7 days, and passed on a rerun) never holds the whole test.
export const within = (p, ms, what) => new Promise((ok, no) => {
  const t = setTimeout(() => no(Object.assign(new Error(`${what} did not answer within ${ms / 1000} s`), { startStuck: true })), ms);
  p.then(v => { clearTimeout(t); ok(v); }, e => { clearTimeout(t); no(e); });
});
// The window is run again once when its start was stuck; a slow read or a failed assert is never run again here.
export async function run() {
  try { return await runOnce(); } catch (e) { if (!e?.startStuck) throw e; console.log(`load window start stuck (${e.message}); it runs once more`); return runOnce(); }
}

// Start the engine on the board, run the 8 jobs and the client for the window, and give back every request's wait.
async function runOnce() {
  const began = Date.now();
  const dir = mkdtempSync(join(tmpdir(), 'of-load-'));
  const path = join(dir, 'work.db');
  const { db: made, cards, running } = board(path);
  made.close();
  const built = Date.now() - began;
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ paused: false }));
  const child = track(spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ENGINE], { env: { ...process.env, OF_REPLAY_ENGINE: path, OF_REPLAY_JOBS: String(JOBS), OF_REPLAY_SLOW_TRACKER: '3000', OF_REPLAY_SOCKET: join(dir, 'engine.sock'), OF_REPLAY_CONFIG: join(dir, 'config.json') }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }));
  child.on('error', () => {});
  const job = open(path, { log: () => {} });
  const timers = [];
  let client, front = null;
  try {
    const port = await within(new Promise((ok, no) => { child.once('message', m => ok(m.port)); child.once('exit', c => no(new Error(`the engine exited ${c}`))); }), 40_000, 'the engine');
    await new Promise(r => setTimeout(r, 1000)); // the engine's first tick has run before it names its port
    // The window reads through the front process, as the app does live: the real src/front-main.mjs on the engine's socket. The reader answers
    // only while the trial file has it on (a passed trial), as on the live board: this board's file says so.
    { const g = trialGuard({ file: trialFile(path), root: join(dirname(fileURLToPath(import.meta.url)), '../..') }); g.register(); g.record('reader', { checks: 1, mismatches: 0 }); g.turnOn('reader'); }
    front = track(fork(FRONT, [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }));
    front.on('error', () => {});
    const frontPort = await within(new Promise((ok, no) => { front.once('message', m => (m.bound ? ok(m.bound) : no(new Error(m.failed ?? 'the front refused')))); front.once('exit', c => no(new Error(`the front exited ${c}`))); front.send({ socket: join(dir, 'engine.sock'), token: 't', db: path, web: null, port: 0 }); }), 40_000, 'the front');
    await new Promise(r => setTimeout(r, 1500)); // the front's first ready answers
    const calibBefore = calibrate();
    // Each job (this process, on its own connection, as a job process does) writes what its agent does after 2 to 8 s, a step every
    // 30 s and an entry every 10 s, the jobs not in step with each other.
    let n = 0;
    running.forEach((id, j) => {
      let k = j;
      const next = () => timers.push(setTimeout(() => { job.noteAct(id, `Running step ${n++}`); next(); }, 2000 + ((k++ * 2654435761) % 6001)));
      next();
      timers.push(setTimeout(() => { job.setStep(id, 'build/merged', 'running', { act: `step ${n}` }); timers.push(setInterval(() => job.setStep(id, 'build/merged', 'running', { act: `step ${n}` }), 30_000)); }, 3000 + j * 1000));
      timers.push(setInterval(() => job.addEntry({ ticket: id.slice(0, -2), kind: 'note', round: 1, key: `job:${id}:${n++}`, body: { text: 'What the job did.' } }), 10_000 + j * 700));
    });
    client = track(spawn(process.execPath, [CLIENT, `http://127.0.0.1:${frontPort}`, String(WINDOW_MS), cards.join(',')], { stdio: ['ignore', 'pipe', 'inherit'] }));
    let out = '';
    client.stdout.on('data', d => { out += d; });
    await within(new Promise((ok, no) => { client.once('exit', ok); client.once('error', no); }), WINDOW_MS + 60_000, 'the client');
    const calibAfter = calibrate();
    return { samples: JSON.parse(out), calibMs: (calibBefore + calibAfter) / 2, built, jobs: running.length, cards: cards.length, tickets: OUTCOMES * (PER_OUTCOME + 1) };
  } finally {
    for (const t of timers) { clearInterval(t); clearTimeout(t); }
    if (client && client.exitCode === null) client.kill('SIGKILL');
    if (front && front.exitCode === null) { const ended = new Promise(r => front.once('exit', r)); front.kill('SIGTERM'); const hard = setTimeout(() => front.kill('SIGKILL'), 2000); await ended; clearTimeout(hard); } // SIGTERM: the front removes the folder of its reader thread
    if (child.exitCode === null && child.signalCode === null) {
      const gone = new Promise(r => child.once('exit', r));
      child.send({ stop: true });
      const kill = setTimeout(() => child.kill('SIGKILL'), 3000);
      await gone; clearTimeout(kill);
    }
    job.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// The table: route, middle, slowest 1 in 100, longest, in ms, and the routes whose slowest 1 in 100 passes SLOW_LOOPS loops.
export function table(samples, calibMs) {
  const byRoute = new Map();
  for (const [route, , ms] of samples) byRoute.set(route, [...(byRoute.get(route) ?? []), ms]);
  // Each read route by the process that answered it (x-read-by: reader, kept or engine; none when the engine's own path answered with no name), and the share answered within 100 ms.
  const parts = new Map();
  for (const [route, , ms, by] of samples) { if (!route.startsWith('GET ')) continue; const k = `${route}\t${by || 'engine'}`, p = parts.get(k) ?? { n: 0, fast: 0 }; p.n++; if (ms <= WINDOW_LIMIT_MS) p.fast++; parts.set(k, p); }
  const split = [`${'window read'.padEnd(32)} ${'answered by'.padEnd(10)} ${'n'.padStart(5)} ${'within 100 ms'.padStart(14)}`, ...[...parts].sort(([a], [b]) => a.localeCompare(b)).map(([k, p]) => { const [route, by] = k.split('\t'); return `${route.padEnd(32)} ${by.padEnd(10)} ${String(p.n).padStart(5)} ${`${p.fast} (${Math.round(100 * p.fast / p.n)}%)`.padStart(14)}`; })].join('\n');
  const at = (a, q) => a[Math.min(a.length - 1, Math.ceil(a.length * q) - 1)];
  // Fewer than 100 reads cannot show a slowest 1 in 100: the longest of 4 stats reads is 1 in 4. One stall of a shared runner then fails a
  // route (GET /api/stats, 4 reads, middle 14 ms, one at 177 ms, on main 2026-12-30), so a route of fewer than 100 reads is slow when its
  // second longest read is over the limit: a stall of one read is not, two slow reads still are.
  const top = a => a.length >= 100 || a.length < 2 ? at(a, 0.99) : a[a.length - 2];
  const loop = Math.max(calibMs, CALIB_MIN_MS), limit = SLOW_LOOPS * loop;
  const rows = [...byRoute].sort(([a], [b]) => a.localeCompare(b)).map(([route, all]) => {
    const a = all.sort((x, y) => x - y);
    const cap = WINDOW_ROUTES.has(route) && loop <= CALIB_MIN_MS ? Math.min(limit, WINDOW_LIMIT_MS) : limit;
    return { route, n: a.length, middle: at(a, 0.5), p99: top(a), longest: a[a.length - 1], slow: top(a) > cap };
  });
  const tiny = byRoute.get('GET /api/version') ?? [];
  const text = [`${'route'.padEnd(32)} ${'n'.padStart(5)} ${'middle'.padStart(8)} ${'1 in 100'.padStart(9)} ${'longest'.padStart(8)}  (ms; slow above ${limit.toFixed(0)} ms = ${SLOW_LOOPS} loops of ${loop.toFixed(1)} ms)`,
    ...rows.map(r => `${r.route.padEnd(32)} ${String(r.n).padStart(5)} ${r.middle.toFixed(1).padStart(8)} ${r.p99.toFixed(1).padStart(9)} ${r.longest.toFixed(1).padStart(8)}${r.slow ? '  SLOW' : ''}`),
    `tiny reads over 200 ms: ${tiny.filter(ms => ms > 200).length} of ${tiny.length}; longest freeze: ${Math.max(0, ...tiny).toFixed(1)} ms (${(Math.max(0, ...tiny) / loop).toFixed(1)} loops)`,
    `slow routes: ${rows.filter(r => r.slow).map(r => r.route).join(', ') || 'none'}`, split].join('\n');
  return { rows, text, loop, limit };
}
