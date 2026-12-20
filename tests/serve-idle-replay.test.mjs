// A replay of the live board with one job running: the engine is idle at least 90 percent of 10 seconds. The board is the size of
// the live one (600 tickets, 22 waiting runs, 120 open questions). Three of the waiting runs wait on a failure question the owner's
// tracker move closed with no answer, as on the live Mac (2026-12-20): the engine relaunched each one about every 1.3 s, and each
// job only read that no answer had come. One run is running: its job (this process, on its own database connection, as a job
// process does) writes what its agent does every 1.5 s and a step every 5 s, and the app polls the ticket list, the work streams
// and the stats every second with the change stream open. The engine runs in a child process, so its CPU time is its own.
// Raise the bar by environment variable to see the test fail: OF_REPLAY_IDLE_MIN=1 node --test tests/serve-idle-replay.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';
import { serial } from '../src/intake.mjs';
import { runbooks, waits } from './fixtures/replay-engine.mjs';

const IDLE_MIN = Number(process.env.OF_REPLAY_IDLE_MIN ?? 0.9);
const WINDOW_MS = 10_000;
const DAY = 86_400_000;
const RUNNING = 'K-0-0#1';
const JOB_ENGINE = fileURLToPath(new URL('./fixtures/replay-engine.mjs', import.meta.url));

// 30 outcomes with 19 tickets under each: 600 tickets. 19 runs wait a day on their retry time; three wait on a failure question
// that was closed with no answer: two done-report runs of a cancelled outcome and one build of a ticket closed in the tracker.
// The board was written an hour ago, as the live questions were, so each wait's recheck time has passed.
function board(path) {
  const db = open(path, { now: () => Date.now() - 3_600_000, log: () => {} });
  const tickets = [];
  db.tx(() => {
    for (let g = 0; g < 30; g++) {
      db.upsertTicket({ id: `G-${g}`, source: 'test', title: `outcome ${g}`, job: 'review', intent: g < 2 ? 'cancelled' : 'open', blockers: g % 3 ? [`G-${g - 1}`] : [] });
      for (let k = 0; k < 19; k++) {
        const id = `K-${g}-${k}`;
        db.upsertTicket({ id, source: 'test', title: `ticket ${g}.${k}`, job: 'build', parent: `G-${g}`, outcome: `G-${g}`, intent: id === 'K-29-0' ? 'closed' : 'open', rank: g * 100 + k });
        tickets.push(id);
      }
    }
    db.startRun({ id: RUNNING, ticket: tickets[0], job: 'build', lane: 'm', ttl: DAY, owner: 'job' });
    db.setStep(RUNNING, 'build/merged', 'running');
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
  });
  return db;
}

// The engine: the serve loop of bin/of.mjs (one tick at a time, woken by an event and by the timer of its next deadline) with the
// API on a free port. Each job runs in its own process, as on the live Mac. It reports its CPU time over the window the parent names.
async function engine(path) {
  const db = open(path, { log: () => {} });
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, ttl: DAY, log: () => {}, runbooks, waits, code: {}, process: { db: path, engine: JOB_ENGINE } });
  const api = createApi(db, { token: 't', lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, log: () => {} });
  await new Promise(r => api.listen(0, '127.0.0.1', r));
  const one = serial(() => {});
  let timer = null;
  const arm = () => { clearTimeout(timer); const ms = ctl.nextDue(); if (ms != null) timer = setTimeout(() => wake(), Math.min(Math.max(ms + 5, 1000), 2 ** 31 - 1)); };
  const wake = one(async () => { try { await ctl.tick(); } finally { arm(); } });
  db.on('event', wake);
  await wake();
  const tick = ctl.tick;
  process.on('message', async m => {
    if (m.measure) {
      const c0 = process.cpuUsage(), t0 = performance.now();
      let n = 0;
      ctl.tick = (...a) => (n++, tick(...a));
      await new Promise(r => setTimeout(r, m.measure));
      const c = process.cpuUsage(c0), wall = performance.now() - t0;
      process.send({ busy: (c.user + c.system) / 1000 / wall, ticks: n });
    }
    if (m.stop) { clearTimeout(timer); api.closeAllConnections?.(); api.close(); await ctl.shutdown({ grace: 10 }); db.close(); process.exit(0); }
  });
  process.send({ port: api.address().port });
}

if (process.env.OF_REPLAY_ENGINE) await engine(process.env.OF_REPLAY_ENGINE);
else {
test(`a replay of the live board with one job running leaves the engine idle at least ${IDLE_MIN * 100} percent of ${WINDOW_MS / 1000} s`, { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-replay-'));
  const path = join(dir, 'work.db');
  board(path).close();
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(import.meta.url)], { env: { ...process.env, OF_REPLAY_ENGINE: path }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const reply = () => new Promise((ok, no) => { child.once('message', ok); child.once('exit', c => no(new Error(`the engine exited ${c}`))); });
  const job = open(path, { log: () => {} });
  const timers = [];
  let stream;
  try {
    const { port } = await reply();
    const base = `http://127.0.0.1:${port}`, headers = { authorization: 'Bearer t' };
    // Settle: the first ticks write the stages and sweep marks; the window measures the steady state.
    await new Promise(r => setTimeout(r, 2000));
    stream = new AbortController();
    fetch(`${base}/api/stream`, { headers, signal: stream.signal }).then(r => r.body.pipeTo(new WritableStream())).catch(() => {});
    let n = 0;
    timers.push(setInterval(() => job.noteAct(RUNNING, `Running step ${n++}`), 1500));
    timers.push(setInterval(() => job.setStep(RUNNING, 'build/merged', 'running', { act: `step ${n}` }), 5000));
    const poll = async u => { try { await (await fetch(base + u, { headers })).arrayBuffer(); } catch {} };
    timers.push(setInterval(() => { for (const u of ['/api/tickets', '/api/lanes', '/api/stats']) poll(u); }, 1000));
    // An engine too busy to answer within 5 s of the window's end counts as busy the whole window.
    const measured = Promise.race([reply(), new Promise(ok => setTimeout(ok, WINDOW_MS + 5000, { busy: 1, ticks: 'unknown' }))]);
    child.send({ measure: WINDOW_MS });
    const { busy, ticks } = await measured;
    const idle = 1 - busy;
    console.log(`engine idle ${(idle * 100).toFixed(1)} percent of ${WINDOW_MS / 1000} s (${(busy * WINDOW_MS / 1000).toFixed(2)} CPU s, ${ticks} ticks); bar ${IDLE_MIN * 100} percent`);
    assert.equal(job.raw.prepare(`SELECT count(*) n FROM runs WHERE state='waiting'`).get().n + job.raw.prepare(`SELECT count(*) n FROM runs WHERE state='running' AND id<>?`).get(RUNNING).n, 22, 'the 22 runs still wait');
    assert.ok(idle >= IDLE_MIN, `the engine was busy ${(busy * 100).toFixed(1)} percent of the window (${ticks} ticks): idle under ${IDLE_MIN * 100} percent`);
  } finally {
    for (const t of timers) clearInterval(t);
    stream?.abort();
    if (child.exitCode === null) {
      const gone = new Promise(r => child.once('exit', r));
      child.send({ stop: true });
      const kill = setTimeout(() => child.kill('SIGKILL'), 3000);
      await gone; clearTimeout(kill);
    }
    job.close();
    rmSync(dir, { recursive: true, force: true });
  }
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
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, ttl: DAY, log: () => {}, runbooks, waits, code: {} });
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
