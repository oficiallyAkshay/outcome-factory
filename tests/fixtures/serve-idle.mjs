// The replay of the live board that the serve-idle tests share (tests/serve-idle-replay.test.mjs, serve-idle-clients.test.mjs and
// serve-idle-live.test.mjs): the board, the engine in its child process, the measured window and the app loads. The tests are three
// files so that node runs them side by side: in one file they ran one after another, about 96 s of a 200 s suite on the CI Mac.
// The board is the size of
// the live one (600 tickets, 22 waiting runs, 120 open questions). Three of the waiting runs wait on a failure question the owner's
// tracker move closed with no answer, as on the live Mac (2026-12-20): the engine relaunched each one about every 1.3 s, and each
// job only read that no answer had come. One run, or three, is running: each job (this process, on its own database connection, as
// a job process does) writes what its agent does every few seconds and a step now and then, and the app reads the board. The engine
// runs in a child process, so its CPU time is its own. Besides the idle bar, the live load has a budget that does not depend on the
// machine: an act write, or the write of a running step, never builds the ticket list again (live 0.47.1 with 3 jobs: built again by
// most reads, 15 percent busy; main after pull request 427: built again by each step write, 10.6 percent busy with one job on CI).
// The bar is the work the engine does, never how fast the machine is: the engine's CPU time over the window is divided by the CPU
// time of a fixed loop that the same process ran just before and just after the window (calibrate below), so a machine that runs
// every loop slower raises the bar in step. Ticks, whole-board reads and list builds are counted against fixed limits.
// Lower the bar by environment variable to see the test fail: OF_REPLAY_BUSY_MAX=1 node --test tests/serve-idle-*.test.mjs
import { spawn } from 'node:child_process';
import { Agent, request, createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../../src/db.mjs';
import { createController } from '../../src/controller.mjs';
import { createApi } from '../../src/api.mjs';
import { serial } from '../../src/intake.mjs';
import { runbooks, waits } from './replay-engine.mjs';

// The engine's CPU time in the window, in calibration loops. Measured 2026-12-22 on a Mac at load 2: 21 to 24 loops (0.7 to 1.1 CPU s
// against a 28 to 50 ms loop); the bar leaves room for the noise of one loop, and a pass of the engine that builds the list again or
// answers a read with another pass over every ticket costs several times more.
const BUSY_MAX = Number(process.env.OF_REPLAY_BUSY_MAX ?? 60);
// The fixed loop is quick and its time depends on how warm the machine's code cache is: on a CI runner it ran in 12.7 ms where the
// Mac of the measurement ran 28 to 50 ms, so the same 0.79 CPU s of the engine read as 62 loops, over the bar of 60. A loop faster
// than the one that set the bar earns no tighter bar: the loop is taken as at least CALIB_MIN_MS long.
const CALIB_MIN_MS = 20;
const loops = (cpuMs, calibMs) => cpuMs / Math.max(calibMs, CALIB_MIN_MS);
const TICKS_MAX = 4; // the 10 s beat and the events of the window: 1 tick in each measured window
const WINDOW_MS = 10_000;
const DAY = 86_400_000;
const RUNNING = 'K-0-0#1';
// The runs whose jobs run, the first `jobs` of these: three on the live Mac of 2026-12-20 09:39 UTC.
const RUNNERS = [RUNNING, 'K-0-1#1', 'K-0-2#1'];
const JOB_ENGINE = fileURLToPath(new URL('./replay-engine.mjs', import.meta.url));

// Each ticket's text and Done-when lines are the size of a live one: the live list of 3,200 tickets is about 12.5 MB, 2.7 KB of text
// and about two lines a ticket of 0.8 KB each (2026-12-20), so each whole-board read sends that many bytes and builds that many line rows.
const BODY = 'The ticket text of a live board, as long as the mean one with its lines. '.repeat(36);
const DETAIL = 'How the line is measured, where its reading comes from and what counts as met, as a live line says it. '.repeat(7);
const LINES = ['The engine stays idle at least 90 percent of ten seconds while three jobs run, measured on the', 'The app shows what each running agent does now, within two seconds of the act, on the card of'];

// 30 outcomes with 19 tickets under each: 600 tickets. 19 runs wait a day on their retry time; three wait on a failure question
// that was closed with no answer: two done-report runs of a cancelled outcome and one build of a ticket closed in the tracker.
// The board was written an hour ago, as the live questions were, so each wait's recheck time has passed.
function board(path, outcomes = 30, jobs = 1, live = false) {
  const db = open(path, { now: () => Date.now() - 3_600_000, log: () => {} });
  const tickets = [];
  db.tx(() => {
    for (let g = 0; g < outcomes; g++) {
      db.upsertTicket({ id: `G-${g}`, source: 'test', title: `outcome ${g}`, job: 'review', intent: g < 2 ? 'cancelled' : 'open', blockers: g % 3 ? [`G-${g - 1}`] : [] });
      for (let k = 0; k < 19; k++) {
        const id = `K-${g}-${k}`;
        db.upsertTicket({ id, source: 'test', title: `ticket ${g}.${k}`, body: BODY, job: 'build', parent: `G-${g}`, outcome: `G-${g}`, intent: 'open', rank: g * 100 + k });
        db.readLines(id, LINES.map(l => ({ text: `${l} ${id}`, detail: DETAIL })));
        tickets.push(id);
      }
    }
    for (let j = 0; j < jobs; j++) {
      db.startRun({ id: RUNNERS[j], ticket: tickets[j], job: 'build', lane: 'm', ttl: DAY, owner: 'job' });
      db.setStep(RUNNERS[j], 'build/merged', 'running');
    }
    for (let i = 1; i < 20; i++) {
      const id = `${tickets[i * 13]}#1`;
      db.startRun({ id, ticket: tickets[i * 13], job: 'build', lane: 'm', ttl: DAY, owner: 'me' });
      db.setStep(id, 'build/merged', 'waiting', { retryAt: Date.now() + DAY, until: { kind: 'time', at: Date.now() + DAY } });
      db.moveRun(id, ['running'], 'waiting');
    }
    for (const [ticket, job, sid] of [['G-0', 'report', 'report/report'], ['G-1', 'report', 'report/report'], ['K-29-0', 'build', 'build/merged']]) {
      const id = `${ticket}#held`;
      db.startRun({ id, ticket, job, lane: 'm', ttl: DAY, owner: 'me' });
      db.addEntry({ ticket, kind: 'question', round: 1, key: `q:${ticket}:1`, body: { text: 'This step keeps breaking. Try again, or drop it?', choices: [{ label: 'Try again' }, { label: 'Drop it' }] } });
      db.setStep(id, sid, 'waiting', { failure: { error: 'repository not found', kind: 'fatal', class: 'other' }, asked: 1, until: { kind: 'question', ticket, round: 1, answer: true } });
      db.moveRun(id, ['running'], 'waiting');
      db.addEntry({ ticket, kind: 'note', round: 1, key: `settled:${ticket}:1`, body: { text: 'Question 1 is closed with no answer needed: the ticket was cancelled in the tracker.' } });
    }
    // A run starts on an open ticket; the ticket closes after.
    db.upsertTicket({ id: 'K-29-0', source: 'test', title: 'ticket 29.0', body: BODY, job: 'build', parent: 'G-29', outcome: 'G-29', intent: 'closed', rank: 2900 });
    for (let i = 0; i < 120; i++) db.addEntry({ ticket: tickets[i * 4 + 3], kind: 'question', round: 1, key: `q:${i}`, body: { text: 'Which one?' } });
    if (live) liveBoard(db, tickets);
  });
  return db;
}

// The live board of 2026-12-20 besides its tickets: 3,156 runs (all but the running and waiting ones ended), 28,000 entries (about
// eight a ticket), and one outcome whose text an old pass rewrote on every tick (live, 2026-12-20: the outcome's text went 33,434,
// 33,456 and 33,478 bytes and back, its ticket and line written 16 and 28 times in 30 s). That pass is gone; the outcome stays, so an
// idle engine is shown to write nothing for it.
const LOOP = 'MV-0', LOOP_BODY = `${BODY}\n\n## Done when\n- The move plan is reviewed\n`;
function liveBoard(db, tickets) {
  db.upsertTicket({ id: LOOP, source: 'test', title: 'The move', job: 'review', intent: 'open', body: LOOP_BODY });
  for (const id of ['MV-1', 'MV-2']) db.upsertTicket({ id, source: 'test', title: id, job: 'build', parent: LOOP, intent: 'closed', body: BODY });
  db.upsertTicket({ id: 'MV-3', source: 'test', title: 'Review the move plan', job: 'build', parent: LOOP, intent: 'open', body: '## Done when\n- The owner review of the move plan is recorded in Linear state and comments' });
  db.addEntry({ ticket: LOOP, kind: 'question', round: 1, key: `q:${LOOP}:1`, body: { text: 'Which one?' } });
  for (let i = 0; i < 3_130; i++) {
    const id = `${tickets[i % tickets.length]}#e${i}`;
    db.startRun({ id, ticket: tickets[i % tickets.length], job: 'build', lane: 'm', ttl: DAY, owner: 'me' });
    db.setStep(id, 'build/merged', 'done');
    db.moveRun(id, ['running'], i % 3 ? 'done' : 'cancelled');
  }
  for (let i = 0; i < 27_500; i++) db.addEntry({ ticket: tickets[i % tickets.length], kind: 'note', round: 1, key: `n:${i}`, body: { text: 'What the run did, as a live note says it.' } });
}
// The live tracker as the engine saw it: a read of that outcome takes about a second and gives the tracker's own text, which the
// engine's sent text never became; a comment on that outcome takes about a second too (the board's other questions were posted long
// ago), and the change it makes on the tracker wakes the engine again (live: 12 ticks and 8 fills of the row in 30 s).
const LIVE_TRACKER_MS = 1300;
const liveTracker = wake => ({ name: 'test', parentJob: 'review',
  read: async id => (id === LOOP ? (await new Promise(r => setTimeout(r, LIVE_TRACKER_MS)), { title: 'The move', body: LOOP_BODY }) : null),
  updateBody: async () => {}, setTitle: async () => {}, comment: async id => { if (id === LOOP) { await new Promise(r => setTimeout(r, LIVE_TRACKER_MS)); setImmediate(wake); } } });

// The engine: the serve loop of bin/of.mjs (one tick at a time, woken by an event and by the timer of its next deadline) with the
// API on a free port. Each job runs in its own process, as on the live Mac. It reports its CPU time over the window the parent names.
// A fixed loop of the engine's own kind of work (JSON of a ticket-sized record, text building, arithmetic): its CPU time in ms.
// The median of five runs, so one preempted run does not move it.
let sink = 0;
function calibrate() {
  const row = { id: 'K-1-1', title: 'ticket', body: 'The ticket text of a live board. '.repeat(40), lines: Array.from({ length: 4 }, (_, i) => ({ i, text: 'line '.repeat(20) })) };
  const runs = [];
  for (let r = 0; r < 5; r++) {
    const c0 = process.cpuUsage();
    let n = 0;
    for (let i = 0; i < 4000; i++) { const s = JSON.stringify({ ...row, i }); n += JSON.parse(s).body.length + s.indexOf('line') + (i * 2654435761) % 7; }
    const c = process.cpuUsage(c0);
    sink = n; // keeps the loop from being optimised away
    runs.push((c.user + c.system) / 1000);
  }
  return runs.sort((a, b) => a - b)[2];
}

async function engine(path) {
  const db = open(path, { log: () => {} });
  const slots = Number(process.env.OF_REPLAY_JOBS ?? 1); // a slot for each running job, so the engine stops none of them
  const adapters = process.env.OF_REPLAY_LIVE ? { tracker: liveTracker(() => wake()) } : {};
  // No side job starts (a pool of reviews with 0 slots, and sideJobs 0): a review takes no slot, so on this board each open outcome's
  // review would run and leave a report, and the window would measure those starts, not an engine at rest.
  const ctl = createController(db, { between: true, lanes: [{ id: 'm', catchAll: true, slots }], pools: [{ id: 'reviews', jobs: ['review'], slots: 0 }], slots, sideJobs: 0, ttl: DAY, log: () => {}, runbooks, waits, code: {}, adapters, process: { db: path, engine: JOB_ENGINE } });
  // OF_REPLAY_SLOW_TRACKER: a tracker that answers each write after that many ms, as the live tracker does (the saves of the load test).
  const slow = Number(process.env.OF_REPLAY_SLOW_TRACKER ?? 0), later = () => new Promise(r => setTimeout(r, slow));
  const tracker = slow ? { name: 'test', moveTo: async () => (await later(), true), block: later, unblock: later } : null;
  const api = createApi(db, { token: 't', lanes: [{ id: 'm', catchAll: true, slots }], slots, log: () => {}, ...(tracker ? { tracker } : {}), ...(process.env.OF_REPLAY_CONFIG ? { configFile: process.env.OF_REPLAY_CONFIG } : {}) }); // the load test gives the engine a settings file, so GET config is a real read of the reader, not a refusal
  await new Promise(r => api.listen(0, '127.0.0.1', r));
  // The front process (the load test) passes what it does not hold on to the engine over this socket, as it does live.
  let sock = null;
  if (process.env.OF_REPLAY_SOCKET) { sock = createServer((q, s) => api.emit('request', q, s)); await new Promise(r => sock.listen(process.env.OF_REPLAY_SOCKET, r)); }
  const one = serial(() => {});
  let timer = null;
  const arm = () => { clearTimeout(timer); const ms = ctl.nextDue(); if (ms != null) timer = setTimeout(() => wake(), Math.min(Math.max(ms + 5, 1000), 2 ** 31 - 1)); };
  const wake = one(async () => { try { await ctl.tick(); } finally { arm(); } });
  db.on('event', wake);
  const beat = setInterval(() => wake(), 10_000); // the --every beat of the live Mac (pullEverySeconds 10)
  await wake();
  const tick = ctl.tick;
  process.on('message', async m => {
    if (m.measure) {
      const prof = process.env.OF_REPLAY_PROFILE && await profiler(process.env.OF_REPLAY_PROFILE);
      const before = calibrate();
      const stamp = () => db.raw.prepare("SELECT n FROM stamps WHERE tbl='tickets'").get().n, w0 = stamp();
      const c0 = process.cpuUsage(), t0 = performance.now();
      let n = 0;
      ctl.tick = (...a) => (n++, tick(...a));
      // A build of the whole ticket list reads every Done-when line once (src/api.mjs placedAll): count the builds in the window.
      const lines = db.allLines;
      let builds = 0;
      db.allLines = (...a) => (builds++, lines(...a));
      await new Promise(r => setTimeout(r, m.measure));
      const c = process.cpuUsage(c0), wall = performance.now() - t0;
      await prof?.();
      db.allLines = lines;
      process.send({ busy: (c.user + c.system) / 1000 / wall, cpuMs: (c.user + c.system) / 1000, calibMs: (before + calibrate()) / 2, ticks: n, builds, writes: stamp() - w0 });
    }
    if (m.stop) { clearTimeout(timer); clearInterval(beat); api.closeAllConnections?.(); api.close(); sock?.closeAllConnections?.(); sock?.close(); await ctl.shutdown({ grace: 10 }); db.close(); process.exit(0); }
  });
  process.send({ port: api.address().port });
}

// OF_REPLAY_PROFILE=<file.cpuprofile>: the engine also writes a CPU profile of the window, to read its top functions.
async function profiler(file) {
  const { Session } = await import('node:inspector/promises');
  const { writeFileSync } = await import('node:fs');
  const s = new Session(); s.connect();
  await s.post('Profiler.enable'); await s.post('Profiler.start');
  return async () => { const { profile } = await s.post('Profiler.stop'); writeFileSync(file, JSON.stringify(profile)); s.disconnect(); };
}

// Start the engine on the replay board, let it settle, start the load, and measure the engine's CPU over the window. `load` gets the
// API's base address and the job's own database handle, and returns its stop function.
// A replay that runs past its test's 60 s is stopped here, so the test fails with the reason: left running, the engine process and the
// job timers kept the test file alive after its timeout, and the CI leg ran to its 15 minute limit with no failure shown.
const REPLAY_LIMIT_MS = 300_000; // a hang guard only: with every core busy the board alone takes 100 s to build
async function replay(load, outcomes, jobs = 1, live = false) {
  const began = Date.now();
  const dir = mkdtempSync(join(tmpdir(), 'of-replay-'));
  const path = join(dir, 'work.db');
  board(path, outcomes, jobs, live).close();
  const spawned = Date.now();
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(import.meta.url)], { env: { ...process.env, OF_REPLAY_ENGINE: path, OF_REPLAY_JOBS: String(jobs), ...(live && { OF_REPLAY_LIVE: '1' }) }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  child.on('error', () => {}); // a send to an engine the watchdog stopped fails with EPIPE: the exit below carries the reason
  let late = false;
  const watchdog = setTimeout(() => { late = true; child.kill('SIGKILL'); }, Math.max(REPLAY_LIMIT_MS - (Date.now() - began), 1000));
  const reply = () => new Promise((ok, no) => { child.once('message', ok); child.once('exit', c => no(new Error(late ? `the replay ran past ${REPLAY_LIMIT_MS / 1000} s (the board took ${spawned - began} ms to build) and its engine was stopped` : `the engine exited ${c}`))); });
  const job = open(path, { log: () => {} });
  const timers = [];
  let stop = () => {};
  try {
    const { port } = await reply();
    // Settle: the first ticks write the stages and sweep marks; the window measures the steady state.
    await new Promise(r => setTimeout(r, 2000));
    stop = load(`http://127.0.0.1:${port}`);
    // The running jobs (this process, on its own database connection, as a job process does). An agent calls a tool every few
    // seconds, not on every beat of its act watcher: each job writes what its agent does after a gap of 2 to 8 s (a fixed sequence,
    // so each run of the test is the same), and the jobs do not keep step with each other. The live jobs wrote a step for every four
    // to five acts (2026-12-20: 21 step writes and 88 act writes in the wake file); here each job writes one every 30 s, the jobs
    // 10 s apart, so each window holds one step write.
    let n = 0, steps = 0;
    RUNNERS.slice(0, jobs).forEach((id, j) => {
      let k = j;
      const next = () => timers.push(setTimeout(() => { job.noteAct(id, `Running step ${n++}`); next(); }, 2000 + ((k++ * 2654435761) % 6001)));
      next();
      const step = () => { job.setStep(id, 'build/merged', 'running', { act: `step ${n}` }); steps++; };
      timers.push(setTimeout(() => { step(); timers.push(setInterval(step, 30_000)); }, 3000 + j * 10_000));
    });
    // An engine too busy to answer within 5 s of the window's end counts as busy the whole window.
    let tooBusy;
    const measured = Promise.race([reply(), new Promise(ok => { tooBusy = setTimeout(ok, WINDOW_MS + 5000, { busy: 1, cpuMs: WINDOW_MS, calibMs: 1, ticks: 'unknown', builds: Infinity }); })]);
    child.send({ measure: WINDOW_MS });
    const { busy, cpuMs, calibMs, ticks, builds, writes } = await measured.finally(() => clearTimeout(tooBusy));
    const waiting = job.raw.prepare(`SELECT count(*) n FROM runs WHERE state='waiting'`).get().n + job.raw.prepare(`SELECT count(*) n FROM runs WHERE state='running'`).get().n - jobs;
    return { busy, units: loops(cpuMs, calibMs), cpuMs, calibMs, ticks, waiting, builds, steps, writes };
  } finally {
    clearTimeout(watchdog);
    for (const t of timers) { clearInterval(t); clearTimeout(t); }
    stop();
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

const report = ({ units, cpuMs, calibMs, ticks }, what) => console.log(`${what}: engine used ${units.toFixed(1)} calibration loops of CPU in ${WINDOW_MS / 1000} s (${(cpuMs / 1000).toFixed(2)} CPU s, loop ${calibMs.toFixed(1)} ms, ${ticks} ticks); bar ${BUSY_MAX}`);
const headers = { authorization: 'Bearer t' };

// The live client load of 2026-12-20: 18 connections to the engine, 12 from the Mac app (two windows) and 6 from a third page of
// the app open in another program. Each page is the app's page (the web app repository, web/core/live.js and web/ctl/load.js): one
// change stream, and five more connections for its reads; on each stream event it waits 1.5 s for the burst to end, then reads the
// board whole: every ticket (pages of 500), the work streams, the next list, 500 runs, the stats and the open questions.
// The live board: about 3,200 tickets (the live engine read its ticket list in 7 pages of 500).
const LIVE_OUTCOMES = 170;
const READS = ['/api/lanes', '/api/next', '/api/runs?limit=500', '/api/stats', '/api/questions?state=open&limit=1000'];
const REFRESH = new Set(['ticket', 'run', 'outcome', 'line', 'board', 'config', 'step']);
function page(base) {
  const agent = new Agent({ keepAlive: true, maxSockets: 5 }), streamAgent = new Agent({ keepAlive: true, maxSockets: 1 });
  const get = u => new Promise(ok => {
    const q = request(base + u, { agent, headers }, r => { const parts = []; r.on('data', d => parts.push(d)); r.on('end', () => ok({ total: Number(r.headers['x-total-count'] ?? 0), body: Buffer.concat(parts) })); r.on('error', () => ok({})); });
    q.on('error', () => ok({})); q.end();
  });
  let calm = null, reading = false, again = false, reads = 0;
  const refresh = async () => {
    if (reading) { again = true; return; }
    reading = true;
    try {
      const tickets = (async () => { for (let off = 0; ; off += 500) { const r = await get(`/api/tickets?limit=500&offset=${off}`); if (!r.total || off + 500 >= r.total) break; } })();
      await Promise.all([tickets, ...READS.map(get)]);
      reads++;
    } finally { reading = false; if (again) { again = false; refresh(); } }
  };
  // Five sockets open at once, as the page's parallel reads keep them.
  Promise.all(Array.from({ length: 5 }, () => get('/api/version'))).then(refresh);
  const q = request(`${base}/api/stream`, { agent: streamAgent, headers }, r => {
    let buf = '';
    r.setEncoding('utf8');
    r.on('data', d => {
      buf += d;
      for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) {
        const ev = /^event: (\w+)/m.exec(buf.slice(0, i))?.[1];
        if (REFRESH.has(ev)) { clearTimeout(calm); calm = setTimeout(refresh, 1500); }
      }
    });
    r.on('error', () => {});
  });
  q.on('error', () => {}); q.end();
  return { stop: () => { clearTimeout(calm); q.destroy(); agent.destroy(); streamAgent.destroy(); }, reads: () => reads, sockets: () => Object.values(agent.sockets).flat().length + Object.values(agent.freeSockets).flat().length + 1 };
}

// The live engine of 2026-12-20, profiled for 10 s with one job running (0.47.4, 11.5 percent of its main thread busy, 12.5 percent of
// its process in six windows of 10 s without the profiler): the board above at its live size, and the one app window open, which
// reads every 5 s, without the change stream: the tickets (pages of 1,000), 800 runs (pages of 200), the stats, the config, the
// version and the 31 tickets open on its cards (the live count of each in 20 s). Before the fix this replay was about as busy as the
// live engine; now the looping outcome writes nothing, and the board list is built once.
const CARDS = 31;
function poller(base, cards) {
  const agent = new Agent({ keepAlive: true, maxSockets: 6 });
  const get = u => new Promise(ok => { const q = request(base + u, { agent, headers }, r => { r.resume(); r.on('end', () => ok(Number(r.headers['x-total-count'] ?? 0))); r.on('error', () => ok(0)); }); q.on('error', () => ok(0)); q.end(); });
  const pages = async (u, size) => { for (let off = 0; ; off += size) { const total = await get(`${u}?limit=${size}&offset=${off}`); if (off + size >= Math.min(total, u === '/api/runs' ? 800 : total)) break; } };
  let reads = 0;
  const round = async () => { await Promise.all([pages('/api/tickets', 1000), pages('/api/runs', 200), get('/api/stats'), get('/api/config'), get('/api/version'), ...cards.map(id => get(`/api/tickets/${id}`))]); reads++; };
  round();
  const t = setInterval(round, 5000);
  return { stop: () => { clearInterval(t); agent.destroy(); }, reads: () => reads };
}

export { loops, BUSY_MAX, TICKS_MAX, WINDOW_MS, DAY, LIVE_OUTCOMES, CARDS, headers, replay, report, page, poller };

// The engine child: replay starts this file again with the board's path.
if (process.env.OF_REPLAY_ENGINE) await engine(process.env.OF_REPLAY_ENGINE);
