// A save is confirmed inside a second even when board work (the tracker write) is slow or refused, and one save is one row.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi, SAVE_WAIT_MS } from '../src/api.mjs';
import { record } from '../src/window-times.mjs';

const lines = f => readFileSync(f, 'utf8').trim().split('\n').map(l => JSON.parse(l));
async function serve(db, tracker) {
  const srv = createApi(db, { tracker, log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  return { srv, put: (id, b) => fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/${id}/sign`, { method: 'PUT', body: JSON.stringify(b) }) };
}
const outcome = db => { db.upsertTicket({ id: 'O-1', source: 'linear', job: 'review', intent: 'open' }); db.upsertTicket({ id: 'O-2', source: 'linear', job: 'build', parent: 'O-1', outcome: 'O-1' }); };

test('a save made while the tracker is slow is confirmed with room to spare under 1 s', async () => {
  const db = open(':memory:'); outcome(db);
  const { srv, put } = await serve(db, { name: 'linear', moveTo: () => new Promise(() => {}) });
  try {
    const t0 = Date.now(), r = await put('O-1', { signed: true });
    assert.equal(r.status, 200); assert.ok(SAVE_WAIT_MS <= 300 && Date.now() - t0 < 600, `confirmed in ${Date.now() - t0} ms, the wait is ${SAVE_WAIT_MS} ms`);
  } finally { srv.close(); }
});

test('a save made while the tracker is slow is confirmed within 1 s, and a refusal after that puts the old sign back', async () => {
  const db = open(':memory:'); outcome(db);
  let refuse; const slow = new Promise((_, rej) => { refuse = rej; });
  const { srv, put } = await serve(db, { name: 'linear', moveTo: () => slow });
  try {
    const t0 = Date.now(), r = await put('O-1', { signed: true });
    assert.equal(r.status, 200); assert.ok(Date.now() - t0 < 1000, `confirmed in ${Date.now() - t0} ms`);
    assert.equal(db.ticket('O-1').signed, true);
    refuse(new Error('tracker down'));
    for (let i = 0; i < 50 && db.ticket('O-1').signed; i++) await new Promise(r => setTimeout(r, 20));
    assert.ok(!db.ticket('O-1').signed, 'the old value is back'); assert.equal(db.ticket('O-1').intent, 'open');
  } finally { srv.close(); }
});

test('a save the tracker refuses at once answers 502 and keeps the old sign; a quick good one stays', async () => {
  const db = open(':memory:'); outcome(db);
  let ok = false;
  const { srv, put } = await serve(db, { name: 'linear', moveTo: async () => { if (!ok) throw new Error('no'); return true; } });
  try {
    assert.equal((await put('O-1', { signed: true })).status, 502);
    assert.equal(db.ticket('O-1').signed ?? false, false);
    ok = true;
    assert.equal((await put('O-1', { signed: true })).status, 200); assert.equal(db.ticket('O-1').signed, true);
  } finally { srv.close(); }
});

test('one save writes exactly one row, however many listeners send it', () => {
  const f = join(mkdtempSync(join(tmpdir(), 'sv-')), 'w.jsonl');
  const row = { at: 1798432401502, kind: 'save', ms: 125694, ok: true, what: 'PUT tickets/{id}/sign' };
  assert.deepEqual(record(f, [row, row, { ...row }]), { saved: 1, leftOut: 0, why: {}, repeated: 2 });
  assert.equal(record(f, [row]).saved, 0);
  record(f, [{ ...row, at: 2, ok: false }]);
  assert.deepEqual(lines(f).map(r => [r.at, r.ok]), [[1798432401502, true], [2, false]]);
});

const blockerSetup = db => { db.upsertTicket({ id: 'B-1', source: 'linear', job: 'build' }); db.upsertTicket({ id: 'B-2', source: 'linear', job: 'build' }); };
async function putBlockers(srv, id, b) { return fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/${id}/blockers`, { method: 'PUT', body: JSON.stringify(b) }); }

test('a blockers save made while the tracker is slow is confirmed within 1 s, and a refusal after that puts the old blockers back', async () => {
  const db = open(':memory:'); blockerSetup(db);
  let refuse; const slow = new Promise((_, rej) => { refuse = rej; });
  const srv = createApi(db, { tracker: { name: 'linear', block: () => slow, unblock: () => slow }, log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  try {
    const t0 = Date.now(), r = await putBlockers(srv, 'B-2', { add: ['B-1'] });
    assert.equal(r.status, 200); assert.ok(Date.now() - t0 < 1000, `confirmed in ${Date.now() - t0} ms`);
    assert.deepEqual(db.ticket('B-2').blockers, ['B-1']);
    refuse(new Error('tracker down'));
    for (let i = 0; i < 50 && db.ticket('B-2').blockers?.length; i++) await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(db.ticket('B-2').blockers ?? [], [], 'the old blockers are back');
  } finally { srv.close(); }
});

test('a blockers save the tracker refuses at once answers 502 and keeps the old blockers', async () => {
  const db = open(':memory:'); blockerSetup(db);
  const srv = createApi(db, { tracker: { name: 'linear', block: async () => { throw new Error('no'); } }, log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  try {
    assert.equal((await putBlockers(srv, 'B-2', { add: ['B-1'] })).status, 502);
    assert.deepEqual(db.ticket('B-2').blockers ?? [], []);
  } finally { srv.close(); }
});
