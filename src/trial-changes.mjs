// The trial of the "changes" change: the window stream sends only the tickets a change touched (src/held-rows.mjs). The trial runs on a
// copy of the board (guard.trial): it opens the copy's database, serves the real API on it with the switch forced on, opens a window
// (the full read, then each stream message applied the way a client does) and makes one real change of each kind: a new ticket, a stage
// move, a comment, a closed ticket, a removed ticket, and moves that change the lane, explain, order or progress of other tickets.
// After each change it compares the window with a full read of GET /api/tickets: one check for each change, one mismatch for each
// ticket that differs. The trial record passes only with at least one check and no mismatch; then the guard may switch the change on.
import { open } from './db.mjs';
import { createApi } from './api.mjs';
import { join, basename } from 'node:path';

const T = (id, o = {}) => ({ id, source: 'trial', title: id, job: 'build', ...o });

// One day of changes on a copy that holds its own trial tickets. Each step moves at least one ticket other than the one it names.
export const STEPS = [
  ['a new ticket', ({ db }) => db.upsertTicket(T('TRIAL-A3', { parent: 'TRIAL-G1', outcome: 'TRIAL-G1', line: 1 }))],
  ['a stage move', ({ db }) => db.upsertTicket(T('TRIAL-A3', { parent: 'TRIAL-G1', outcome: 'TRIAL-G1', line: 1, intent: 'held' }))],
  ['a comment', ({ db }) => db.addEntry({ ticket: 'TRIAL-A1', kind: 'note', body: { text: 'A note.' } })],
  ['a blocker closed', ({ db }) => db.upsertTicket(T('TRIAL-A2', { parent: 'TRIAL-G1', outcome: 'TRIAL-G1', line: 2, intent: 'closed' }))],
  ['a parent moved', ({ db }) => db.upsertTicket(T('TRIAL-A3', { parent: 'TRIAL-G2', outcome: 'TRIAL-G2' }))],
  ['a run started', ({ db }) => db.startRun({ id: 'TRIAL-A1#1', ticket: 'TRIAL-A1', job: 'build', lane: 'main' })],
  ['a proof', ({ db }) => db.judgeLines('TRIAL-G1', 'TRIAL-A1#1', [{ line: 1, state: 'met', value: '1', evidence: 'seen once' }])],
  ['a removed ticket', ({ db }) => { db.upsertTicket(T('TRIAL-A4', { parent: 'TRIAL-G2', outcome: 'TRIAL-G2' })); db.upsertTicket(T('TRIAL-A5', { parent: 'TRIAL-G2', outcome: 'TRIAL-G2' })); db.renumber('TRIAL-A4', 'TRIAL-A5'); }],
];

function seed(db) {
  db.upsertTicket(T('TRIAL-G1', { job: 'review', body: 'First outcome.\n\n## Done when\n\n- The first thing is seen\n- The second thing is counted' }));
  db.upsertTicket(T('TRIAL-G2', { job: 'review' }));
  db.readLines('TRIAL-G1', ['The first thing is seen', 'The second thing is counted']);
  db.upsertTicket(T('TRIAL-A1', { parent: 'TRIAL-G1', outcome: 'TRIAL-G1', line: 1, blockers: ['TRIAL-A2'] }));
  db.upsertTicket(T('TRIAL-A2', { parent: 'TRIAL-G1', outcome: 'TRIAL-G1', line: 2 }));
  db.upsertTicket(T('TRIAL-B1', { parent: 'TRIAL-G2', outcome: 'TRIAL-G2' }));
}

// A window: the full read, then every stream message applied to it. `ticket` sets a row; `board` and `reset` read the list again.
async function openWindow(base, full) {
  const held = new Map((await full()).map(r => [r.id, r]));
  const ac = new AbortController(), w = { held, ticketMessages: 0, rereads: 0, close: () => ac.abort() };
  const r = await fetch(`${base}/api/stream`, { signal: ac.signal, headers: { authorization: 'Bearer trial' } });
  const reader = r.body.getReader();
  let buf = '';
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buf += new TextDecoder().decode(value);
        const parts = buf.split('\n\n'); buf = parts.pop();
        for (const p of parts) {
          const event = /^event: (.+)$/m.exec(p)?.[1], data = /^data: (.+)$/m.exec(p)?.[1];
          if (event === 'ticket') { const d = JSON.parse(data); held.set(d.id, d); w.ticketMessages++; }
          else if (event === 'board' || event === 'reset') { w.rereads++; const rows = await full(); held.clear(); rows.forEach(x => held.set(x.id, x)); }
        }
      }
    } catch { /* closed */ }
  })();
  return w;
}

// How many tickets differ between the window and a full read; waits up to `wait` ms for the stream to arrive.
export async function differences(w, full, wait = 2000) {
  let want, n = Infinity;
  for (const until = Date.now() + wait; ; await new Promise(r => setTimeout(r, 20))) {
    want = await full();
    const ids = new Set(want.map(r => r.id));
    n = want.filter(r => JSON.stringify(r) !== JSON.stringify(w.held.get(r.id))).length + [...w.held.keys()].filter(id => !ids.has(id)).length;
    if (n === 0 || Date.now() >= until) return n;
  }
}

// `serve(copyDir)` returns { db, srv, base, close } for the copy's database; the default opens the copy's own file.
async function serveCopy(copy, dbFile, lanes) {
  const db = open(join(copy, basename(dbFile)), { log: () => {} });
  seed(db);
  const srv = createApi(db, { lanes, slots: 2, stream: { catchupMs: 50 }, changes: { on: () => true }, token: 'trial' }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  return { db, srv, base, close: async () => { await new Promise(r => srv.close(r)); try { db.close(); } catch { /* the server closed it */ } } };
}

export async function runChangesTrial({ guard, boardDir, dbFile, lanes = [{ id: 'main', catchAll: true, slots: 1 }], steps = STEPS, serve = serveCopy, switchOn = true, now = Date.now }) {
  const result = await guard.trial(boardDir, async copy => {
    const s = await serve(copy, dbFile, lanes);
    const full = async () => (await fetch(`${s.base}/api/tickets?limit=1000`, { headers: { authorization: 'Bearer trial' } })).json();
    const w = await openWindow(s.base, full);
    const log = [];
    let checks = 0, mismatches = 0;
    try {
      await new Promise(r => setTimeout(r, 100));
      for (const [name, change] of steps) {
        const sent = w.ticketMessages;
        try { await change(s); } catch (e) { log.push({ step: name, error: String(e?.message ?? e) }); checks++; mismatches++; continue; }
        const d = await differences(w, full);
        checks++; mismatches += d;
        log.push({ step: name, differences: d, sent: w.ticketMessages - sent });
      }
    } finally { w.close(); await s.close(); }
    return { checks, mismatches, log };
  });
  const { checks, mismatches, log } = result;
  const record = guard.record('changes', { checks, mismatches, steps: log, at: now() });
  guard.reading('changes', { ok: mismatches === 0 && checks > 0, detail: `${mismatches} difference(s) between the held board and a full read` });
  let on = false;
  if (switchOn && record.result === 'passed') { guard.turnOn('changes'); on = true; }
  return { record, on };
}
