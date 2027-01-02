// The reader's own sampler (src/front-sample.mjs) fed by the real stream of a real API with the `changes` change on, through a long seeded
// walk of the writes a busy board sees: tickets, runs, a step's act, questions, proofs that turn red or wait on a clock, a pause, and
// the clock. After each batch its sample must find no row that differs from a full read, as the reader trial judges it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createSampler, readConsistent, streamParser } from '../src/front-sample.mjs';

const LANES = [{ id: 'main', catchAll: true, slots: 4 }];
const T = (id, o = {}) => ({ id, source: 't', title: id, job: 'build', ...o });
const rng = seed => () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;

test('the held board equals a full read after 5000 replayed changes of every kind the trial replays', async () => {
  let t = 1_000_000; const realNow = Date.now; Date.now = () => t;
  const db = open(':memory:', { now: () => t, log: () => {} });
  const rand = rng(11), pick = a => a[Math.floor(rand() * a.length)];
  const goals = ['G-1', 'G-2', 'G-3'];
  for (const g of goals) { db.upsertTicket(T(g, { job: 'review', body: 'Goal.\n\n## Done when\n\n- one thing\n- two things' })); db.readLines(g, ['one thing', 'two things']); }
  const srv = createApi(db, { lanes: LANES, slots: 4, stream: { catchupMs: 50 }, changes: { on: () => true }, log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const fresh = async path => { const r = await fetch(base + path); return { change: Number(r.headers.get('x-change')) || 0, body: await r.text() }; };
  const read = () => readConsistent(async () => { const a = await fresh('/api/tickets?all=1'); return { change: a.change, rows: JSON.parse(a.body) }; }, Infinity);
  const sampler = createSampler({ read, peek: async () => (await fresh('/api/tickets?limit=1')).change, settleMs: 3000, settleStepMs: 50, pollMs: 20 });
  await sampler.fill();
  const ac = new AbortController();
  const stream = (async () => {
    try {
      const res = await fetch(`${base}/api/stream`, { signal: ac.signal });
      const feed = streamParser((id, ev, d) => sampler.apply(id, ev, d)), dec = new TextDecoder();
      sampler.reconnected().catch(() => {});
      for await (const c of res.body) feed(dec.decode(c, { stream: true }));
    } catch { /* aborted */ }
  })();
  const ids = [], runs = [];
  let i0 = 0;
  const ops = [
    () => { const id = `A-${ids.length + 1}`; ids.push(id); const g = pick(goals); db.upsertTicket(T(id, { parent: g, outcome: g, line: 1 + Math.floor(rand() * 2), blockers: ids.length > 1 && rand() < 0.4 ? [pick(ids)] : [] })); },
    () => { if (ids.length) { const id = pick(ids), g = pick(goals); db.upsertTicket(T(id, { parent: g, outcome: g, line: 1, ...(rand() < 0.5 ? { intent: 'closed' } : {}) })); } },
    () => { if (ids.length) { const id = pick(ids), run = `${id}#${runs.length}`; if (db.startRun({ id: run, ticket: id, job: 'build', lane: 'main' })) runs.push(run); } },
    () => { if (runs.length) db.moveRun(pick(runs), ['running'], pick(['waiting', 'done', 'failed']), {}); },
    () => { if (runs.length) db.noteAct(pick(runs), `Bash: step ${Math.floor(rand() * 1e6)}`); },
    () => { if (ids.length) db.addEntry({ ticket: pick(ids), kind: 'question', round: Math.floor(rand() * 5), body: { text: `q${Math.floor(rand() * 1e6)}`, choices: [{ label: 'a' }] } }); },
    () => { const g = pick(goals); db.judgeLines(g, `${g}#${Math.floor(rand() * 50)}`, [{ line: 1, state: pick(['met', 'not met']), value: String(Math.floor(rand() * 9)), evidence: 'seen' }]); },
    () => { const g = pick(goals); db.judgeLines(g, `${g}#w${Math.floor(rand() * 50)}`, [{ line: 2, state: 'wait', value: '', evidence: 'waits for a time', next: 'a later look' }]); db.watchLines(g, [2], { due: t + Math.floor(rand() * 60_000) }); },
    () => { t += Math.floor(rand() * 90_000); },
    () => db.setCapacityUntil(rand() < 0.5 ? null : t + Math.floor(rand() * 120_000)),
    () => db.setGuardReason(rand() < 0.5 ? null : 'a pause'),
    () => { if (ids.length) db.retitle(pick(ids), `Title ${Math.floor(rand() * 1e6)}`); },
    () => { if (ids.length) db.rebody(pick(ids), `Body ${Math.floor(rand() * 1e6)}.`); },
    () => { if (ids.length) db.setPr(pick(ids), { number: 1 + Math.floor(rand() * 50), state: pick(['open', 'merged']) }); },
    () => db.setHeat(rand() < 0.5 ? null : { machines: ['trial'] }),
    () => { if (ids.length) db.alarm({ key: `trial:${Math.floor(rand() * 5)}`, ticket: pick(ids), text: `Alarm ${Math.floor(rand() * 1e6)}.` }); },
    () => { if (runs.length) db.setStep(pick(runs), 'make', pick(['running', 'done']), { text: `Done ${Math.floor(rand() * 1e6)}.` }); },
    () => { if (ids.length) db.addEntry({ ticket: pick(ids), kind: 'note', body: { text: `Note ${Math.floor(rand() * 1e6)}.` } }); },
    () => { const a = `X-${i0++}`, b = `X-${i0++}`; for (const id of [a, b]) db.upsertTicket(T(id, { parent: pick(goals), outcome: 'G-1' })); db.renumber(a, b); },
  ];
  const errs = {};
  let judged = 0;
  try {
    for (let i = 1; i <= 5000; i++) {
      try { pick(ops)(); } catch (e) { errs[e.message.slice(0, 60)] = (errs[e.message.slice(0, 60)] ?? 0) + 1; }
      if (i % 100) continue;
      await new Promise(r => setTimeout(r, 60));
      const r = await sampler.sample();
      if (r) { judged++; assert.equal(r.differences, 0, `after change ${i}: ${r.detail}`); assert.equal(r.healed, undefined, `after change ${i}: ${r.detail}`); }
    }
    assert.ok(judged >= 40, `${judged} samples judged`);
  } finally { ac.abort(); await stream; await new Promise(r => srv.close(r)); Date.now = realNow; }
});
