// The trial of the "changes" change: the window stream sends only the tickets a change touched (src/held-rows.mjs). The trial runs on a
// copy of the work database (withCopy): it serves the real API on the copy with the switch forced on, opens a window (the full read, then
// each stream message applied the way a client does) and makes one real change of each kind: a new ticket, a stage move, a comment, a
// closed ticket, a removed ticket, and moves that change the lane, explain, order or progress of other tickets.
// After each change it compares the window with a full read of GET /api/tickets: one check for each change, one mismatch for each
// ticket that differs. The trial record passes only with at least one check and no mismatch; then the guard may switch the change on.
import { open, openReader } from './db.mjs';
import { createApi } from './api.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { sleep } from './time.mjs';
import { isLock } from './trial.mjs';
import { alive } from './proc-start.mjs';

const PAGE = 1000; // the most tickets one read of the list gives

// The file is copied by `cp`, which shares the blocks of the first file where the disk can (APFS, Btrfs, XFS), so the copy takes almost
// no time and no room; else it is copied in small pieces. Never by this process: a process that closes a file of its own open database
// drops SQLite's locks on it.
const copyFile = (from, to) => promisify(execFile)('cp', [process.platform === 'darwin' ? '-c' : '--reflink=auto', from, to]);

// Runs `run(copy)` on a copy of the work database, then removes the copy. The copy lies beside the database, never in the temp folder,
// which can be memory. The log file is copied last, while a read holds it: every page the copy of the database caught half
// written is whole in the log. The stored files, the snapshots and the settings are not copied: the ticket list reads none of them.
export async function withCopy(dbFile, run, { copy = copyFile, before = null } = {}) {
  const file = resolve(dbFile), name = `${basename(file)}.trial-`;
  cleanTrialCopies(file);
  before?.(file); // the disk check of a trial: it throws, and nothing is copied
  const dir = mkdtempSync(join(dirname(file), `${name}${process.pid}-`)), to = join(dir, basename(file));
  try {
    const live = openReader(file, 5000);
    try {
      live.exec('BEGIN'); live.prepare('SELECT count(*) FROM sqlite_master').get();
      await copy(file, to);
      if (existsSync(`${file}-wal`)) await copy(`${file}-wal`, `${to}-wal`);
    } finally { live.close(); }
    return await run(to);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
// The copy of a trial that was killed: its folder lies beside the database, named after the process that made it. The engine removes
// each one whose process is gone at its start, and every trial does the same before it copies.
export function cleanTrialCopies(dbFile) {
  const file = resolve(dbFile), name = `${basename(file)}.trial-`;
  for (const f of readdirSync(dirname(file))) {
    const pid = f.startsWith(name) && /^(\d+)-/.exec(f.slice(name.length))?.[1];
    if (pid && !alive(Number(pid))) rmSync(join(dirname(file), f), { recursive: true, force: true });
  }
}

// A trial ticket. With a connected tracker the database takes only its tickets, so the trial's own carry its name on the copy.
const T = (db, id, o = {}) => ({ id, source: db.tracker() ?? 'trial', title: id, job: 'build', ...o });

// One day of changes on a copy that holds its own trial tickets. Each step moves at least one ticket other than the one it names.
export const STEPS = [
  ['a new ticket', ({ db }) => db.upsertTicket(T(db, 'TRIAL-A3', { parent: 'TRIAL-G1', outcome: 'TRIAL-G1', line: 1 }))],
  ['a stage move', ({ db }) => db.upsertTicket(T(db, 'TRIAL-A3', { parent: 'TRIAL-G1', outcome: 'TRIAL-G1', line: 1, intent: 'held' }))],
  ['a comment', ({ db }) => db.addEntry({ ticket: 'TRIAL-A1', kind: 'note', body: { text: 'A note.' } })],
  ['a blocker closed', ({ db }) => db.upsertTicket(T(db, 'TRIAL-A2', { parent: 'TRIAL-G1', outcome: 'TRIAL-G1', line: 2, intent: 'closed' }))],
  ['a parent moved', ({ db }) => db.upsertTicket(T(db, 'TRIAL-A3', { parent: 'TRIAL-G2', outcome: 'TRIAL-G2' }))],
  ['a run started', ({ db }) => db.startRun({ id: 'TRIAL-A1#1', ticket: 'TRIAL-A1', job: 'build', lane: 'main' })],
  ['a proof', ({ db }) => db.judgeLines('TRIAL-G1', 'TRIAL-A1#1', [{ line: 1, state: 'met', value: '1', evidence: 'seen once' }])],
  ['two tickets for one', ({ db }) => { for (const id of ['TRIAL-A4', 'TRIAL-A5']) db.upsertTicket(T(db, id, { parent: 'TRIAL-G2', outcome: 'TRIAL-G2' })); }],
  ['a removed ticket', ({ db }) => db.renumber('TRIAL-A4', 'TRIAL-A5')], // the window held it, so `board` makes it read the list again
];

function seed(db) {
  db.upsertTicket(T(db, 'TRIAL-G1', { job: 'review', body: 'First outcome.\n\n## Done when\n\n- The first thing is seen\n- The second thing is counted' }));
  db.upsertTicket(T(db, 'TRIAL-G2', { job: 'review' }));
  db.readLines('TRIAL-G1', ['The first thing is seen', 'The second thing is counted']);
  db.upsertTicket(T(db, 'TRIAL-A1', { parent: 'TRIAL-G1', outcome: 'TRIAL-G1', line: 1, blockers: ['TRIAL-A2'] }));
  db.upsertTicket(T(db, 'TRIAL-A2', { parent: 'TRIAL-G1', outcome: 'TRIAL-G1', line: 2 }));
  db.upsertTicket(T(db, 'TRIAL-B1', { parent: 'TRIAL-G2', outcome: 'TRIAL-G2' }));
}

// Every ticket, page by page, as a window reads the list.
export const readAll = async (base, token = 'trial') => {
  const out = [];
  for (;;) {
    const page = await (await fetch(`${base}/api/tickets?limit=${PAGE}&offset=${out.length}`, { headers: { authorization: `Bearer ${token}` } })).json();
    out.push(...page);
    if (page.length < PAGE) return out;
  }
};

// A window: the stream, then the full read, then every stream message applied to it. `ticket` sets a row; `board` and `reset` read the
// list again.
async function openWindow(base, full) {
  const held = new Map(), ac = new AbortController(), w = { held, ticketMessages: 0, rereads: 0, close: () => ac.abort() };
  const fill = async () => { const rows = await full(); held.clear(); rows.forEach(x => held.set(x.id, x)); };
  const r = await fetch(`${base}/api/stream`, { signal: ac.signal, headers: { authorization: 'Bearer trial' } });
  await fill();
  const reader = r.body.getReader(), text = new TextDecoder();
  let buf = '';
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buf += text.decode(value, { stream: true });
        const parts = buf.split('\n\n'); buf = parts.pop();
        for (const p of parts) {
          const event = /^event: (.+)$/m.exec(p)?.[1], data = /^data: (.+)$/m.exec(p)?.[1];
          if (event === 'ticket') { const d = JSON.parse(data); held.set(d.id, d); w.ticketMessages++; }
          else if (event === 'board' || event === 'reset') { w.rereads++; await fill(); }
        }
      }
    } catch { /* closed */ }
  })();
  return w;
}

// How many tickets differ between the window and a full read; waits up to `wait` ms for the stream to arrive.
export async function differences(w, full, wait = 30_000) {
  let want, n = Infinity;
  for (const until = Date.now() + wait; ; await sleep(20)) {
    want = await full();
    const ids = new Set(want.map(r => r.id));
    n = want.filter(r => JSON.stringify(r) !== JSON.stringify(w.held.get(r.id))).length + [...w.held.keys()].filter(id => !ids.has(id)).length;
    if (n === 0 || Date.now() >= until) return n;
  }
}

// `serve(copyFile, lanes)` returns { db, srv, base, close } for the copy; the default serves the real API on it.
export async function serveCopy(file, lanes) {
  const db = open(file, { log: () => {} });
  seed(db);
  const srv = createApi(db, { lanes, slots: 2, stream: { catchupMs: 50 }, changes: { on: () => true }, token: 'trial' }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  return { db, srv, base, close: async () => { await new Promise(r => srv.close(r)); try { db.close(); } catch { /* the server closed it */ } } };
}

export async function runChangesTrial({ guard, dbFile, lanes = [{ id: 'main', catchAll: true, slots: 1 }], steps = STEPS, serve = serveCopy, switchOn = true, wait, lockTries = 5, lockWaitMs = 500, now = Date.now }) {
  const { checks, mismatches, log, tickets, locked } = await withCopy(dbFile, async copy => {
    const s = await serve(copy, lanes), full = () => readAll(s.base), log = [];
    let checks = 0, mismatches = 0, w = null, locked = false;
    try {
      w = await openWindow(s.base, full);
      for (const [name, change] of steps) {
        const sent = w.ticketMessages, reads = w.rereads;
        // A lock is a held write, gone in moments: the step is tried again (bounded); one that stays is a skipped step, never a mismatch.
        let failed = null;
        for (let t = 0; t < lockTries; t++) {
          try { await change(s); failed = null; break; } catch (e) { failed = e; if (!isLock(e)) break; await sleep(lockWaitMs); }
        }
        if (failed && isLock(failed)) { locked = true; log.push({ step: name, lock: true, error: String(failed?.message ?? failed) }); continue; }
        if (failed) { log.push({ step: name, error: String(failed?.message ?? failed) }); checks++; mismatches++; continue; }
        const d = await differences(w, full, wait);
        checks++; mismatches += d;
        log.push({ step: name, differences: d, sent: w.ticketMessages - sent, reads: w.rereads - reads });
      }
    } finally { w?.close(); await s.close(); }
    return { checks, mismatches, log, tickets: w.held.size, locked };
  });
  const record = guard.record('changes', { checks, mismatches, tickets, steps: log, at: now(), ...(locked && { lock: true }) });
  if (checks > 0 || !locked) guard.reading('changes', { ok: mismatches === 0 && checks > 0, detail: `${mismatches} difference(s) between the held board and a full read` });
  let on = false;
  if (switchOn && record.result === 'passed') { guard.turnOn('changes'); on = true; }
  return { record, on };
}
