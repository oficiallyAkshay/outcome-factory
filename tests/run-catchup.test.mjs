// A window reads the runs by change number and checks in with a cheap catch-up answer (live 2026-12-24: the run list was 13 percent of busy time).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

async function serve(db) {
  const srv = createApi(db).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}
const board = (db, n) => { for (let i = 0; i < n; i++) { db.upsertTicket({ id: `T-${i}`, source: 't', job: 'build', intent: 'open' }); db.startRun({ id: `T-${i}#1`, ticket: `T-${i}`, job: 'build', lane: 'm', ttl: 86_400_000, owner: 'job' }); } };
const get = async (base, path) => { const r = await fetch(base + path); return { status: r.status, change: r.headers.get('x-change'), body: await r.json() }; };

test('run-catchup: a client that applies the changed runs holds the runs of a full read, over a restart and a dropped link', async () => {
  const db = open(), { srv, base } = await serve(db);
  board(db, 6);
  const held = new Map(); let seen = 0;
  const pull = async () => { const r = await get(base, `/api/runs?since=${seen}`); for (const run of r.body) held.set(run.id, run); seen = Number(r.change); };
  const full = async () => (await get(base, '/api/runs?limit=1000')).body;
  await pull();
  db.raw.prepare("UPDATE runs SET act='working' WHERE id='T-2#1'").run();
  db.upsertTicket({ id: 'T-9', source: 't', job: 'build', intent: 'open' }); db.startRun({ id: 'T-9#1', ticket: 'T-9', job: 'build', lane: 'm', ttl: 86_400_000, owner: 'job' });
  // a dropped link: two changes happen while the client reads nothing
  db.raw.prepare("UPDATE runs SET act='again' WHERE id='T-3#1'").run();
  db.raw.prepare("UPDATE runs SET act='again' WHERE id='T-4#1'").run();
  await pull();
  assert.deepEqual([...held.values()].sort((a, b) => a.id < b.id ? -1 : 1), (await full()).sort((a, b) => a.id < b.id ? -1 : 1));
  assert.equal((await get(base, `/api/runs?since=${seen}`)).body.length, 0); // nothing changed: nothing sent
  // a restart: a new server on the same database, the client keeps its number
  srv.close(); const again = await serve(db);
  db.raw.prepare("UPDATE runs SET act='after restart' WHERE id='T-0#1'").run();
  const r = await get(again.base, `/api/runs?since=${seen}`);
  assert.deepEqual(r.body.map(x => x.id), ['T-0#1']);
  // a number newer than the engine can give: read in full
  assert.equal((await get(again.base, `/api/runs?since=${seen + 100000}`)).status, 410);
  assert.equal((await get(again.base, '/api/runs?since=abc')).status, 400);
  again.srv.close();
});

test('run-catchup: the answer gives change, count and a fingerprint that moves with a row changed behind the engine', async () => {
  const db = open(), { srv, base } = await serve(db);
  board(db, 5);
  const a = (await get(base, '/api/catchup')).body;
  assert.equal(a.runs.count, 5); assert.equal(a.tickets.count, 5);
  assert.deepEqual((await get(base, '/api/catchup')).body, a); // same rows, same answer
  db.raw.prepare("UPDATE runs SET act='sneaked' WHERE id='T-1#1'").run(); // no door of the engine
  const b = (await get(base, '/api/catchup')).body;
  assert.notEqual(b.runs.fingerprint, a.runs.fingerprint);
  assert.equal(b.tickets.fingerprint, a.tickets.fingerprint);
  assert.ok(b.change > a.change);
  db.raw.prepare("UPDATE runs SET act=NULL WHERE id='T-1#1'").run();
  db.raw.prepare("DELETE FROM runs WHERE id='T-2#1'").run();
  const c = (await get(base, '/api/catchup')).body;
  assert.equal(c.runs.count, 4);
  srv.close();
});

test('run-catchup: the answer takes under 5 ms on 5,800 tickets and 13,000 runs', async () => {
  const db = open(), { srv, base } = await serve(db);
  db.raw.exec('BEGIN');
  for (let i = 0; i < 5800; i++) db.upsertTicket({ id: `T-${i}`, source: 't', job: 'build', intent: 'open' });
  for (let i = 0; i < 13000; i++) db.startRun({ id: `T-${i % 5800}#${i}`, ticket: `T-${i % 5800}`, job: 'build', lane: 'm', ttl: 86_400_000, owner: 'job' });
  db.raw.exec('COMMIT');
  await get(base, '/api/catchup'); // the first answer builds the fingerprint
  db.raw.prepare("UPDATE runs SET act='x' WHERE id='T-5#5'").run();
  const times = [];
  for (let i = 0; i < 9; i++) { const t = performance.now(); await get(base, '/api/catchup'); times.push(performance.now() - t); }
  times.sort((x, y) => x - y);
  assert.ok(times[4] < 5, `median ${times[4].toFixed(2)} ms`);
  srv.close();
});
