// A long replay of changes (a seeded walk over ticket writes, runs, entries, a capacity wait and the clock): after each batch the rows a
// window holds from the stream equal a full read, with no row left different.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

const LANES = [{ id: 'main', catchAll: true, slots: 2 }];
const T = (id, o = {}) => ({ id, source: 't', title: id, job: 'build', ...o });
const rng = seed => () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;

test('held-rows: after 5000 replayed changes, the rows the stream sent equal a full read', async () => {
  let t = 1_000_000; const realNow = Date.now; Date.now = () => t;
  const db = open(':memory:', { now: () => t, log: () => {} });
  const rand = rng(7), pick = a => a[Math.floor(rand() * a.length)];
  const goals = ['G-1', 'G-2', 'G-3'];
  for (const g of goals) { db.upsertTicket(T(g, { job: 'review', body: 'Goal.\n\n## Done when\n\n- one thing\n- two things' })); db.readLines(g, ['one thing', 'two things']); }
  const srv = createApi(db, { lanes: LANES, slots: 2, stream: { catchupMs: 50 }, changes: { on: () => true } }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const full = async () => (await fetch(`${base}/api/tickets?limit=1000`)).json();
  const held = new Map((await full()).map(r => [r.id, r]));
  const ac = new AbortController();
  const reader = (await fetch(`${base}/api/stream`, { signal: ac.signal })).body.getReader();
  let buf = '', resets = 0;
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buf += new TextDecoder().decode(value);
        const parts = buf.split('\n\n'); buf = parts.pop();
        for (const p of parts) {
          const event = /^event: (.+)$/m.exec(p)?.[1], data = /^data: (.+)$/m.exec(p)?.[1];
          if (event === 'ticket') { const d = JSON.parse(data); held.set(d.id, d); }
          else if (event === 'board' || event === 'reset') { resets++; for (const r of await full()) held.set(r.id, r); }
        }
      }
    } catch { /* aborted */ }
  })();
  const ids = [], runs = [];
  const ops = [
    () => { const id = `A-${ids.length + 1}`; ids.push(id); const g = pick(goals); db.upsertTicket(T(id, { parent: g, outcome: g, line: 1 + Math.floor(rand() * 2), blockers: ids.length > 1 && rand() < 0.4 ? [pick(ids)] : [] })); },
    () => { if (ids.length) { const id = pick(ids), g = pick(goals); db.upsertTicket(T(id, { parent: g, outcome: g, line: 1, ...(rand() < 0.5 ? { intent: 'closed' } : {}) })); } },
    () => { if (ids.length) { const id = pick(ids), run = `${id}#${runs.length}`; if (db.startRun({ id: run, ticket: id, job: 'build', lane: 'main' })) runs.push(run); } },
    () => { if (runs.length) db.moveRun(pick(runs), ['running'], pick(['waiting', 'done', 'failed']), {}); },
    () => { if (ids.length) db.addEntry({ ticket: pick(ids), kind: 'question', round: Math.floor(rand() * 5), body: { text: `q${Math.floor(rand() * 1e6)}`, choices: [{ label: 'a' }] } }); },
    () => { t += Math.floor(rand() * 90_000); },
    () => db.setCapacityUntil(rand() < 0.5 ? null : t + Math.floor(rand() * 120_000)),
  ];
  let bad = 0; const errs = {};
  try {
    for (let i = 1; i <= 5000; i++) {
      try { pick(ops)(); } catch (e) { errs[e.message.slice(0, 60)] = (errs[e.message.slice(0, 60)] ?? 0) + 1; }
      if (i % 50) continue;
      let want, diff = 0;
      const rn = realNow; for (const until = rn() + 3000; rn() < until;) {
        want = await full();
        diff = want.filter(r => JSON.stringify(r) !== JSON.stringify(held.get(r.id))).length + (held.size - want.length > 0 ? held.size - want.length : 0);
        if (!diff) break;
        await new Promise(r => setTimeout(r, 20));
      }
      bad += diff;
      if (diff) assert.fail(`after change ${i}: ${diff} row(s) differ from a full read, e.g. ${want.filter(r => JSON.stringify(r) !== JSON.stringify(held.get(r.id))).slice(0, 2).map(r => r.id)}`);
    }
    console.log(JSON.stringify({ errs, resets, ids: ids.length, runs: runs.length, size: held.size }));
    assert.equal(bad, 0);
  } finally { ac.abort(); await pump; await new Promise(r => srv.close(r)); Date.now = realNow; }
});
