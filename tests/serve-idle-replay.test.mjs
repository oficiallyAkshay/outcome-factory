// A replay of the live board with one job running: the engine is idle at least 90 percent of 10 seconds. The board is the size of
// the live one (600 tickets, 22 waiting runs, 120 open questions). Three of the waiting runs wait on a failure question the owner's
// tracker move closed with no answer, as on the live Mac (2026-12-20): the engine relaunched each one about every 1.3 s, and each
// job only read that no answer had come. One run, or three, is running: each job (this process, on its own database connection, as
// a job process does) writes what its agent does every few seconds and a step now and then, and the app reads the board. The engine
// runs in a child process, so its CPU time is its own. Besides the idle bar, the live load has a budget that does not depend on the
// machine: an act write, or the write of a running step, never builds the ticket list again (live 0.47.1 with 3 jobs: built again by
// most reads, 15 percent busy; main after pull request 427: built again by each step write, 10.6 percent busy with one job on CI).
// Raise the bar by environment variable to see the test fail: OF_REPLAY_IDLE_MIN=1 node --test tests/serve-idle-replay.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { Agent, request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';
import { serial } from '../src/intake.mjs';
import { runbooks, waits } from './fixtures/replay-engine.mjs';
import { DONE_KEY } from '../src/proof-audit.mjs';

const IDLE_MIN = Number(process.env.OF_REPLAY_IDLE_MIN ?? 0.9);
const WINDOW_MS = 10_000;
const DAY = 86_400_000;
const RUNNING = 'K-0-0#1';
// The runs whose jobs run, the first `jobs` of these: three on the live Mac of 2026-12-20 09:39 UTC.
const RUNNERS = [RUNNING, 'K-0-1#1', 'K-0-2#1'];
const JOB_ENGINE = fileURLToPath(new URL('./fixtures/replay-engine.mjs', import.meta.url));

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
        db.upsertTicket({ id, source: 'test', title: `ticket ${g}.${k}`, body: BODY, job: 'build', parent: `G-${g}`, outcome: `G-${g}`, intent: id === 'K-29-0' ? 'closed' : 'open', rank: g * 100 + k });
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
      db.setStep(id, 'build/merged', 'waiting', { retryAt: Date.now() + DAY });
      db.moveRun(id, ['running'], 'waiting');
    }
    for (const [ticket, job, sid] of [['G-0', 'report', 'report/report'], ['G-1', 'report', 'report/report'], ['K-29-0', 'build', 'build/merged']]) {
      const id = `${ticket}#held`;
      db.startRun({ id, ticket, job, lane: 'm', ttl: DAY, owner: 'me' });
      db.addEntry({ ticket, kind: 'question', round: 1, key: `q:${ticket}:1`, body: { text: 'This step keeps breaking. Try again, or drop it?', choices: [{ label: 'Try again' }, { label: 'Drop it' }] } });
      db.setStep(id, sid, 'waiting', { failure: { error: 'repository not found', kind: 'fatal', class: 'other' }, asked: 1 });
      db.moveRun(id, ['running'], 'waiting');
      db.addEntry({ ticket, kind: 'note', round: 1, key: `settled:${ticket}:1`, body: { text: 'Question 1 is closed with no answer needed: the ticket was cancelled in the tracker.' } });
    }
    for (let i = 0; i < 120; i++) db.addEntry({ ticket: tickets[i * 4 + 3], kind: 'question', round: 1, key: `q:${i}`, body: { text: 'Which one?' } });
    if (live) liveBoard(db, tickets);
  });
  return db;
}

// The live board of 2026-12-20 besides its tickets: 3,156 runs (all but the running and waiting ones ended), 28,000 entries (about
// eight a ticket), and one outcome whose Proof row the producer pass filled on every tick. Its source named two ended tickets first,
// so the rule still found no producer after the fill ("produced by" its open child): each tick wrote the row again, and the tracker
// read on the next tick put the tracker's own text back (the live outcome's text went 33,434, 33,456 and 33,478 bytes and back, its
// ticket and line written 16 and 28 times in 30 s). The proof audit is done, so the producer pass runs, as on the live Mac.
const LOOP = 'MV-0', LOOP_BODY = `${BODY}\n\n## Done when\n- The move plan is reviewed\n      Proof: Happen >= 1 owner review of the move plan; Linear state and comments of MV-1 and MV-2; Clock every 1 hours\n`;
function liveBoard(db, tickets) {
  db.upsertTicket({ id: LOOP, source: 'test', title: 'The move', job: 'review', intent: 'open', body: LOOP_BODY });
  for (const id of ['MV-1', 'MV-2']) db.upsertTicket({ id, source: 'test', title: id, job: 'build', parent: LOOP, intent: 'closed', body: BODY });
  db.upsertTicket({ id: 'MV-3', source: 'test', title: 'Review the move plan', job: 'build', parent: LOOP, intent: 'open', body: '## Done when\n- The owner review of the move plan is recorded in Linear state and comments' });
  db.addEntry({ ticket: LOOP, kind: 'question', round: 1, key: `q:${LOOP}:1`, body: { text: 'Which one?' } });
  db.kv(DONE_KEY, 'audited');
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
async function engine(path) {
  const db = open(path, { log: () => {} });
  const slots = Number(process.env.OF_REPLAY_JOBS ?? 1); // a slot for each running job, so the engine stops none of them
  const adapters = process.env.OF_REPLAY_LIVE ? { tracker: liveTracker(() => wake()) } : {};
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots }], slots, ttl: DAY, log: () => {}, runbooks, waits, code: {}, adapters, process: { db: path, engine: JOB_ENGINE } });
  const api = createApi(db, { token: 't', lanes: [{ id: 'm', catchAll: true, slots }], slots, log: () => {} });
  await new Promise(r => api.listen(0, '127.0.0.1', r));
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
      process.send({ busy: (c.user + c.system) / 1000 / wall, ticks: n, builds, writes: stamp() - w0 });
    }
    if (m.stop) { clearTimeout(timer); clearInterval(beat); api.closeAllConnections?.(); api.close(); await ctl.shutdown({ grace: 10 }); db.close(); process.exit(0); }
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

if (process.env.OF_REPLAY_ENGINE) await engine(process.env.OF_REPLAY_ENGINE);
else {
// Start the engine on the replay board, let it settle, start the load, and measure the engine's CPU over the window. `load` gets the
// API's base address and the job's own database handle, and returns its stop function.
async function replay(load, outcomes, jobs = 1, live = false) {
  const dir = mkdtempSync(join(tmpdir(), 'of-replay-'));
  const path = join(dir, 'work.db');
  board(path, outcomes, jobs, live).close();
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(import.meta.url)], { env: { ...process.env, OF_REPLAY_ENGINE: path, OF_REPLAY_JOBS: String(jobs), ...(live && { OF_REPLAY_LIVE: '1' }) }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const reply = () => new Promise((ok, no) => { child.once('message', ok); child.once('exit', c => no(new Error(`the engine exited ${c}`))); });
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
    const measured = Promise.race([reply(), new Promise(ok => setTimeout(ok, WINDOW_MS + 5000, { busy: 1, ticks: 'unknown', builds: Infinity }))]);
    child.send({ measure: WINDOW_MS });
    const { busy, ticks, builds, writes } = await measured;
    const waiting = job.raw.prepare(`SELECT count(*) n FROM runs WHERE state='waiting'`).get().n + job.raw.prepare(`SELECT count(*) n FROM runs WHERE state='running'`).get().n - jobs;
    return { idle: 1 - busy, busy, ticks, waiting, builds, steps, writes };
  } finally {
    for (const t of timers) { clearInterval(t); clearTimeout(t); }
    stop();
    if (child.exitCode === null) {
      const gone = new Promise(r => child.once('exit', r));
      child.send({ stop: true });
      const kill = setTimeout(() => child.kill('SIGKILL'), 3000);
      await gone; clearTimeout(kill);
    }
    job.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const report = ({ idle, busy, ticks }, what) => console.log(`${what}: engine idle ${(idle * 100).toFixed(1)} percent of ${WINDOW_MS / 1000} s (${(busy * WINDOW_MS / 1000).toFixed(2)} CPU s, ${ticks} ticks); bar ${IDLE_MIN * 100} percent`);
const headers = { authorization: 'Bearer t' };

test(`a replay of the live board with one job running leaves the engine idle at least ${IDLE_MIN * 100} percent of ${WINDOW_MS / 1000} s`, { timeout: 60_000 }, async () => {
  const r = await replay(base => {
    const stream = new AbortController();
    fetch(`${base}/api/stream`, { headers, signal: stream.signal }).then(r => r.body.pipeTo(new WritableStream())).catch(() => {});
    const poll = async u => { try { await (await fetch(base + u, { headers })).arrayBuffer(); } catch {} };
    const t = setInterval(() => { for (const u of ['/api/tickets', '/api/lanes', '/api/stats']) poll(u); }, 1000);
    return () => { clearInterval(t); stream.abort(); };
  });
  report(r, 'one app polling each second');
  assert.equal(r.waiting, 22, 'the 22 runs still wait');
  assert.ok(r.idle >= IDLE_MIN, `the engine was busy ${(r.busy * 100).toFixed(1)} percent of the window (${r.ticks} ticks): idle under ${IDLE_MIN * 100} percent`);
});

// The live client load of 2026-12-20: 18 connections to the engine, 12 from the Mac app (two windows) and 6 from a third page of
// the app open in another program. Each page is the app's page (outcome-factory-web, web/core/live.js and web/ctl/load.js): one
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

for (const jobs of [1, 3]) test(`the live client load (18 connections, 3 change streams) with ${jobs} job${jobs > 1 ? 's' : ''} running leaves the engine idle at least ${IDLE_MIN * 100} percent of ${WINDOW_MS / 1000} s`, { timeout: 60_000 }, async () => {
  let pages = [];
  const r = await replay(base => { pages = [page(base), page(base), page(base)]; return () => { for (const p of pages) p.stop(); }; }, LIVE_OUTCOMES, jobs);
  const reads = pages.reduce((n, p) => n + p.reads(), 0);
  report(r, `${jobs} job(s), 3 pages, ${reads} whole-board reads, ${r.builds} list builds, ${r.steps} step writes`);
  assert.equal(r.waiting, 22, 'the 22 runs still wait');
  assert.ok(reads >= 3, `each page read the board (${reads} reads)`);
  // The budget that does not depend on the machine: an act write, and a step write that leaves every waiting step and every run that
  // only re-checks a wait as it was, change no reason, lane or order, so only the first read builds the ticket list; the acts and
  // steps of all the jobs reuse it (live 2026-12-20: built again by most reads; on main after pull request 427, built again by each
  // running step write, two builds a window and 10.6 percent busy with one job on the CI Mac).
  assert.ok(r.steps >= 1, 'a job wrote a step in the window');
  assert.ok(r.builds <= 1, `the ticket list was built ${r.builds} times for ${r.steps} step writes in the window: an act or a running step write built it again`);
  assert.ok(r.idle >= IDLE_MIN, `the engine was busy ${(r.busy * 100).toFixed(1)} percent of the window (${r.ticks} ticks, ${reads} whole-board reads): idle under ${IDLE_MIN * 100} percent`);
});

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

test(`the live board and app of 2026-12-20 with one job running leave the engine idle at least ${IDLE_MIN * 100} percent of ${WINDOW_MS / 1000} s`, { timeout: 120_000 }, async () => {
  let app;
  const cards = Array.from({ length: CARDS }, (_, i) => `K-${i * 5}-0`);
  const r = await replay(base => { app = poller(base, cards); return app.stop; }, LIVE_OUTCOMES, 1, true);
  report(r, `the live board, one app window reading every 5 s (${app.reads()} reads), ${r.writes} ticket writes, ${r.builds} list builds`);
  assert.equal(r.waiting, 22, 'the 22 runs still wait');
  assert.ok(app.reads() >= 2, `the app read the board (${app.reads()} reads)`);
  // The budget that does not depend on the machine: the outcome its producer pass filled once is not written again.
  assert.equal(r.writes, 0, `the engine wrote tickets ${r.writes} times in the window with nothing new to write`);
  assert.ok(r.builds <= 1, `the ticket list was built ${r.builds} times in the window`);
  assert.ok(r.idle >= IDLE_MIN, `the engine was busy ${(r.busy * 100).toFixed(1)} percent of the window (${r.ticks} ticks): idle under ${IDLE_MIN * 100} percent`);
});

// The same hold, in one process: a run whose failure question closed with no answer arms no timer and starts no job; one whose
// question gets its answer goes on at the next tick.
test('a run held on its own failure question goes on only when that question has its answer', async () => {
  let t = Date.now();
  const db = open(':memory:', { now: () => t, log: () => {} });
  for (const id of ['A', 'B']) {
    db.upsertTicket({ id, source: 'test', title: id, job: 'build', intent: id === 'A' ? 'closed' : 'open' });
    db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'm', ttl: DAY, owner: 'me' });
    db.addEntry({ ticket: id, kind: 'question', round: 1, key: `q:${id}:1`, body: { text: 'Try again, or drop it?', choices: [{ label: 'Try again' }, { label: 'Drop it' }] } });
    db.setStep(`${id}#1`, 'build/merged', 'waiting', { failure: { error: 'conflict', kind: 'fatal', class: 'other' }, asked: 1 });
    db.moveRun(`${id}#1`, ['running'], 'waiting');
  }
  db.addEntry({ ticket: 'A', kind: 'note', round: 1, key: 'settled:A:1', body: { text: 'Question 1 is closed with no answer needed: the ticket was closed in the tracker.' } });
  t += 3_600_000; // an hour later: each wait's recheck time has passed
  const slots = Number(process.env.OF_REPLAY_JOBS ?? 1); // a slot for each running job, so the engine stops none of them
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots }], slots, ttl: DAY, log: () => {}, runbooks, waits, code: {} });
  try {
    await ctl.tick(); await ctl.settle();
    assert.equal(db.run('A#1').epoch, 0, 'the run of the closed question starts no job');
    assert.equal(db.run('B#1').epoch, 0, 'the run of the open question starts no job');
    assert.equal(ctl.nextDue(), null, 'no wait arms a timer');
    db.addEntry({ ticket: 'B', kind: 'answer', round: 1, key: 'a:B:1', body: { choice: 'Try again' } });
    await ctl.tick(); await ctl.settle();
    assert.equal(db.run('A#1').epoch, 0);
    assert.equal(db.step('B#1', 'build/merged').output?.failure, undefined, 'the answered run went on and checked its wait again');
    assert.equal(db.run('B#1').state, 'waiting');
  } finally { await ctl.shutdown({ grace: 10 }); db.close(); }
});
}
