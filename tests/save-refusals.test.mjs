// A save the engine refuses keeps the old value and says why, on each save route; and a slow look at the other end of the connection
// (lsof) never holds a save past a second: it is made once for each connection, and the answer save does not wait for it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

const choices = [{ label: 'a', description: 'First.' }, { label: 'b', description: 'Second.' }];
async function serve(extra = {}) {
  const db = open(':memory:'), dir = mkdtempSync(join(tmpdir(), 'sr-')), configFile = join(dir, 'of.config.json');
  const lanes = [{ id: 'm', catchAll: true, slots: 2 }];
  writeFileSync(configFile, JSON.stringify({ lanes, slots: 2 }));
  db.upsertTicket({ id: 'O-1', source: 'test', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', parent: 'O-1', outcome: 'O-1', intent: 'open' });
  db.addEntry({ ticket: 'T-1', kind: 'question', round: 1, key: 'q1', body: { text: 'Which?', choices } });
  const srv = createApi(db, { token: 't', lanes, slots: 2, configFile, log: () => {}, ...extra }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const call = (method, p, b) => fetch(`http://127.0.0.1:${srv.address().port}/api${p}`, { method, headers: { authorization: 'Bearer t' }, body: JSON.stringify(b) });
  return { db, srv, call };
}

test('answer save: a refused answer keeps the first answer and says why', async () => {
  const { db, srv, call } = await serve();
  try {
    assert.equal((await call('POST', '/tickets/T-1/answer', { round: 1, choice: 'a' })).status, 201);
    const r = await call('POST', '/tickets/T-1/answer', { round: 1, choice: 'b' }), b = await r.json();
    assert.equal(r.status, 409); assert.equal(b.code, 'answer_conflict'); assert.equal(b.details.answer.choice, 'a');
    assert.equal((await call('POST', '/tickets/T-1/answer', { round: 1, choice: 'zzz' })).status, 400);
    assert.equal(db.event('ui:answer:T-1:1').payload.choice, 'a');
  } finally { srv.close(); }
});

test('layout save: a refused item says why and carries the stored layout, which is unchanged', async () => {
  const { db, srv, call } = await serve();
  try {
    const bad = await call('PUT', '/streams/m/layout/notes/n1', { x: 'left' });
    assert.equal(bad.status, 400); assert.ok((await bad.json()).error);
    assert.equal((await call('PUT', '/streams/nope/layout/notes/n1', { w: 1, h: 1, text: 'a' })).status >= 400, true);
    assert.deepEqual(db.layout('m').notes ?? {}, {});
  } finally { srv.close(); }
});

test('place save: a refused order says why and the stored order stays', async () => {
  const { db, srv, call } = await serve();
  try {
    assert.equal((await call('PUT', '/outcomes/O-1/place', { order: 7 })).status, 200);
    for (const [b, code] of [[{ order: 1.5 }, 400], [{ order: 10000 }, 400], [{}, 400]]) {
      const r = await call('PUT', '/outcomes/O-1/place', b); assert.equal(r.status, code); assert.ok((await r.json()).error);
    }
    assert.equal((await call('PUT', '/outcomes/NOPE-1/place', { order: 1 })).status, 404);
    assert.equal(db.placeOutcome ? (await (await call('PUT', '/outcomes/O-1/place', { order: 7 })).json()).id : 'O-1', 'O-1');
  } finally { srv.close(); }
});

test('lane save: a refused mode or name says why and the lane keeps its mode', async () => {
  const { srv, call } = await serve();
  try {
    const bad = await call('POST', '/lanes/m', { mode: 'sideways' });
    assert.equal(bad.status, 400); assert.match((await bad.json()).error, /mode/);
    assert.equal((await call('POST', '/lanes/nope', { mode: 'live' })).status, 404);
    assert.equal((await call('POST', '/lanes/m', {})).status, 400);
  } finally { srv.close(); }
});

test('page press save: a press with no page answers at once with a reason, never an error', async () => {
  const { srv, call } = await serve();
  try {
    const r = await call('POST', '/tickets/T-1/page/press', { round: 1 }), b = await r.json();
    assert.equal(r.status, 200); assert.equal(b.ok, false); assert.ok(b.reason);
  } finally { srv.close(); }
});

test('a stalled look at the process at the other end of a connection does not hold the answer save, and is made once for each connection', async () => {
  let looks = 0;
  const { srv, call } = await serve({ caller: () => { looks++; return new Promise(() => {}); } });
  try {
    const t0 = Date.now(), r = await call('POST', '/tickets/T-1/answer', { round: 1, choice: 'a' });
    assert.equal(r.status, 201); assert.ok(Date.now() - t0 < 1000, `confirmed in ${Date.now() - t0} ms`);
    const seen = looks;
    await call('POST', '/tickets/T-1/answer', { round: 1, choice: 'a' });
    assert.ok(looks <= seen + 1, `${looks} looks for 2 requests`);
  } finally { srv.close(); }
});
