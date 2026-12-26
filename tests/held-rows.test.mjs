// The `changes` memory change: the stream sends each ticket a change moved, with its worked-out facts, and no `board` signal, so a
// window that holds the full read and applies the messages still holds the full read. Off, the stream works as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

const LANES = [{ id: 'main', catchAll: true, slots: 1 }];
const T = (id, o = {}) => ({ id, source: 't', title: id, job: 'build', ...o });

async function serve({ on = true } = {}) {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t, log: () => {} });
  db.upsertTicket(T('G-1', { job: 'review', body: 'First outcome.\n\n## Done when\n\n- The first thing is seen\n- The second thing is counted' }));
  db.upsertTicket(T('G-2', { job: 'review' }));
  db.readLines('G-1', ['The first thing is seen', 'The second thing is counted']);
  db.upsertTicket(T('A-1', { parent: 'G-1', outcome: 'G-1', line: 1, blockers: ['A-2'] }));
  db.upsertTicket(T('A-2', { parent: 'G-1', outcome: 'G-1', line: 2 }));
  db.upsertTicket(T('B-1', { parent: 'G-2', outcome: 'G-2' }));
  const srv = createApi(db, { lanes: LANES, slots: 2, stream: { catchupMs: 50 }, changes: on ? { on: () => true } : null }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const full = async () => (await fetch(`${base}/api/tickets?limit=1000`)).json();
  return { db, srv, base, full, clock: { get: () => t, set: v => (t = v) } };
}

// A window: the full read, then every message of the stream applied to it.
async function window(base, full) {
  const held = new Map((await full()).map(r => [r.id, r]));
  const ac = new AbortController(), seen = [];
  const r = await fetch(`${base}/api/stream`, { signal: ac.signal });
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
          if (!event) continue;
          const d = JSON.parse(data);
          seen.push({ event, id: d.id });
          if (event === 'ticket') held.set(d.id, d);
        }
      }
    } catch { /* aborted */ }
  })();
  return { held, seen, close: () => ac.abort() };
}

// The held rows equal a full read, field by field: waits for the stream, up to two seconds.
async function same(w, full, step) {
  let want;
  for (const until = Date.now() + 2000; Date.now() < until;) {
    want = await full();
    if (want.length === w.held.size && want.every(r => JSON.stringify(r) === JSON.stringify(w.held.get(r.id)))) return want;
    await new Promise(r => setTimeout(r, 20));
  }
  for (const r of want) assert.deepEqual(w.held.get(r.id), r, `after ${step}: the held row of ${r.id} is the full read's`);
  assert.equal(w.held.size, want.length, `after ${step}: the window holds every ticket of the full read`);
}

// One day of changes, each of a kind that moves other tickets' facts.
const DAY = [
  ['a new ticket', ({ db }) => db.upsertTicket(T('A-3', { parent: 'G-1', outcome: 'G-1', line: 1 }))],
  ['a blocker closed', ({ db }) => db.upsertTicket(T('A-2', { parent: 'G-1', outcome: 'G-1', line: 2, intent: 'closed' }))],
  ['a parent moved', ({ db }) => db.upsertTicket(T('A-3', { parent: 'G-2', outcome: 'G-2' }))],
  ['a lane setting', ({ srv }) => srv.configure({ lanes: [{ id: 'main', catchAll: true, slots: 2 }], slots: 3 })],
  ['a slot taken', ({ db }) => db.startRun({ id: 'A-1#1', ticket: 'A-1', job: 'build', lane: 'main' })],
  ['a proof', ({ db }) => db.judgeLines('G-1', 'A-1#1', [{ line: 1, state: 'met', value: '1', evidence: 'seen once' }])],
  ['a capacity wait', ({ db, clock }) => db.setCapacityUntil(clock.get() + 60_000)],
  ['a clock time that falls due', ({ clock }) => clock.set(clock.get() + 61_000)],
];

test('held-rows: after each change of a day, the rows the stream sent equal a full read, with no board signal', async () => {
  const s = await serve();
  const w = await window(s.base, s.full);
  try {
    await new Promise(r => setTimeout(r, 100));
    for (const [step, change] of DAY) {
      const before = await s.full(), sent = w.seen.length;
      change(s);
      const after = await same(w, s.full, step);
      const moved = after.filter(r => JSON.stringify(r) !== JSON.stringify(before.find(b => b.id === r.id))).map(r => r.id);
      assert.ok(moved.length > 0, `${step} moves at least one ticket`);
      const got = new Set(w.seen.slice(sent).filter(e => e.event === 'ticket').map(e => e.id));
      for (const id of moved) assert.ok(got.has(id), `${step} sends ${id}, whose facts it moved`);
    }
    assert.deepEqual(w.seen.filter(e => ['board', 'reset'].includes(e.event)), [], 'no change asked for a full read');
  } finally { w.close(); await new Promise(r => s.srv.close(r)); }
});

test('held-rows: a reconnect that missed a change, or one from before a restart, gets a reset', async () => {
  const s = await serve();
  const first = await window(s.base, s.full);
  try {
    await new Promise(r => setTimeout(r, 100));
    s.db.upsertTicket(T('A-4', { parent: 'G-1', outcome: 'G-1', line: 1 }));
    await same(first, s.full, 'a new ticket');
    const latest = Number(s.db.meta('change'));
    const ask = async since => {
      const ac = new AbortController(), r = await fetch(`${s.base}/api/stream?since=${since}`, { signal: ac.signal });
      const reader = r.body.getReader();
      let text = '';
      const until = Date.now() + 500;
      while (Date.now() < until && !/event: (reset|ticket)/.test(text)) {
        const { value } = await Promise.race([reader.read(), new Promise(ok => setTimeout(() => ok({ value: new Uint8Array() }), 100))]);
        text += new TextDecoder().decode(value);
      }
      ac.abort();
      return /event: reset/.test(text);
    };
    assert.equal(await ask(latest - 1), true, 'a gap asks for a full read');
    assert.equal(await ask(latest + 100), true, 'a number from before a restart asks for a full read');
    assert.equal(await ask(latest), false, 'a reconnect that missed nothing gets no reset');
  } finally { first.close(); await new Promise(r => s.srv.close(r)); }
});

// Does a client that comes back with this change number get a `reset`?
async function resetAt(base, since) {
  const ac = new AbortController(), r = await fetch(`${base}/api/stream?since=${since}`, { signal: ac.signal }), reader = r.body.getReader();
  let text = '';
  for (const until = Date.now() + 500; Date.now() < until && !text.includes('event: reset');) {
    const { value } = await Promise.race([reader.read(), new Promise(ok => setTimeout(() => ok({ value: new Uint8Array() }), 100))]);
    text += new TextDecoder().decode(value);
  }
  ac.abort();
  return text.includes('event: reset');
}

test('held-rows: after a restart, each client that comes back with the newest number gets a reset', async () => {
  const s = await serve();
  try {
    const latest = Number(s.db.meta('change')); // no change since: only the settings, which carry no number, may be new
    assert.equal(await resetAt(s.base, latest), true, 'the first one');
    const other = await window(s.base, s.full);
    assert.equal(await resetAt(s.base, latest), true, 'one that comes back after another client');
    other.close();
  } finally { await new Promise(r => s.srv.close(r)); }
});

test('held-rows: a client that was away while a clock time moved rows gets a reset, though no number is new', async () => {
  const s = await serve(), w = await window(s.base, s.full);
  try {
    await new Promise(r => setTimeout(r, 100));
    s.db.setCapacityUntil(s.clock.get() + 60_000);
    s.db.upsertTicket(T('A-5', { parent: 'G-1', outcome: 'G-1', line: 1 }));
    await same(w, s.full, 'a capacity wait');
    const latest = Number(s.db.meta('change'));
    assert.equal(await resetAt(s.base, latest), false, 'nothing moved since');
    s.clock.set(s.clock.get() + 61_000);
    await same(w, s.full, 'the wait ended');
    assert.equal(Number(s.db.meta('change')), latest);
    assert.equal(await resetAt(s.base, latest), true);
  } finally { w.close(); await new Promise(r => s.srv.close(r)); }
});

test('held-rows: off, a change still sends a board signal and no moved row of another ticket', async () => {
  const s = await serve({ on: false });
  const w = await window(s.base, s.full);
  try {
    await new Promise(r => setTimeout(r, 100));
    s.db.upsertTicket(T('A-2', { parent: 'G-1', outcome: 'G-1', line: 2, intent: 'closed' }));
    for (const until = Date.now() + 2000; Date.now() < until && !w.seen.some(e => e.event === 'board');) await new Promise(r => setTimeout(r, 20));
    assert.ok(w.seen.some(e => e.event === 'board'), 'the board signal asks for a full read');
    assert.ok(!w.seen.some(e => e.event === 'ticket' && e.id === 'A-1'), 'the blocked ticket is not sent');
  } finally { w.close(); await new Promise(r => s.srv.close(r)); }
});

test('a busy database during a stream read does not switch the changes change off; another fault still does', async () => {
  for (const [message, faults] of [['database is locked', false], ['table is corrupt', true]]) {
    const db = open(':memory:', { now: () => 1_000_000, log: () => {} });
    db.upsertTicket(T('Z-1'));
    const seen = [];
    const srv = createApi(db, { lanes: LANES, slots: 2, stream: { catchupMs: 50 }, log: () => {}, changes: { on: () => true, fault: e => seen.push(e.message) } }).listen(0, '127.0.0.1');
    await new Promise(r => srv.once('listening', r));
    const ac = new AbortController();
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/stream`, { signal: ac.signal });
    const reader = r.body.getReader();
    await reader.read();
    const top = db.topChange;
    db.topChange = () => { throw new Error(message); };
    db.upsertTicket(T('Z-2'));
    await new Promise(r => setTimeout(r, 200));
    db.topChange = top;
    ac.abort();
    srv.close();
    assert.equal(seen.length > 0, faults, message);
  }
});
