// A ticket-answer save is confirmed within 1 s while a job holds the database's write lock, lands once the lock frees, and an answer
// sent again meets the queued one: the same is a replay, another is a 409.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

test('an answer save is confirmed within 1 s while another process holds the write lock', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-answer-lock-')), path = join(dir, 'work.db');
  const db = open(path, { log: () => {} });
  db.upsertTicket({ id: 'T-1', source: 'test', title: 'ticket', job: 'build', intent: 'open' });
  db.addEntry({ ticket: 'T-1', kind: 'question', key: 'q1', round: 1, body: { text: 'ok?', choices: [{ label: 'Yes' }, { label: 'No' }] } });
  const srv = createApi(db, { token: 't', lanes: [{ id: 'm', catchAll: true, slots: 4 }], slots: 4, log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const send = b => fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/T-1/answer`, { method: 'POST', headers: { authorization: 'Bearer t' }, body: JSON.stringify(b) });
  const other = new DatabaseSync(path);
  try {
    other.exec('BEGIN IMMEDIATE'); // a job in the middle of its write
    const t0 = performance.now();
    const r = await send({ round: 1, choice: 'Yes' });
    const ms = performance.now() - t0;
    assert.equal(r.status, 201);
    assert.ok(ms < 1000, `the save took ${ms.toFixed(0)} ms`);
    assert.equal((await send({ round: 1, choice: 'Yes' })).status, 200, 'the same answer again is a replay');
    assert.equal((await send({ round: 1, choice: 'No' })).status, 409, 'another answer is a conflict');
    assert.equal(db.event('ui:answer:T-1:1'), undefined, 'not written while the lock is held');
    other.exec('COMMIT');
    for (let i = 0; i < 40 && !db.event('ui:answer:T-1:1'); i++) await new Promise(r => setTimeout(r, 100));
    assert.equal(db.event('ui:answer:T-1:1').payload.choice, 'Yes', 'written once the lock freed');
  } finally { try { other.exec('ROLLBACK'); } catch {} other.close(); srv.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('100 of 100 answer saves confirm within 1 s on a board of 6,400 tickets with a job holding the lock', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-answer-load-')), path = join(dir, 'work.db');
  const db = open(path, { log: () => {} });
  db.tx(() => {
    for (let i = 0; i < 6400; i++) db.upsertTicket({ id: `B-${i}`, source: 'test', title: `ticket ${i}`, job: 'build', intent: 'open' });
    for (let i = 0; i < 100; i++) db.addEntry({ ticket: `B-${i}`, kind: 'question', key: `q${i}`, round: 1, body: { text: 'ok?', choices: [{ label: 'Yes' }] } });
  });
  const srv = createApi(db, { token: 't', lanes: [{ id: 'm', catchAll: true, slots: 8 }], slots: 8, log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const other = new DatabaseSync(path);
  const times = [];
  try {
    for (let i = 0; i < 100; i++) {
      const held = i % 2 === 0; // every other save meets a job in the middle of its write
      if (held) other.exec('BEGIN IMMEDIATE');
      const t0 = performance.now();
      const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/B-${i}/answer`, { method: 'POST', headers: { authorization: 'Bearer t' }, body: JSON.stringify({ round: 1, choice: 'Yes' }) });
      times.push(performance.now() - t0);
      assert.equal(r.status, 201);
      if (held) other.exec('COMMIT');
    }
    const sorted = [...times].sort((a, b) => a - b), at = p => sorted[Math.ceil(p * sorted.length) - 1].toFixed(0);
    console.log(`| saves | within 1 s | median ms | p95 ms | max ms |\n|---|---|---|---|---|\n| 100 | ${times.filter(t => t < 1000).length} | ${at(0.5)} | ${at(0.95)} | ${at(1)} |`);
    assert.equal(times.filter(t => t < 1000).length, 100);
    for (let i = 0; i < 40 && db.entries('B-98', 'answer').length + (db.event('ui:answer:B-98:1') ? 1 : 0) === 0; i++) await new Promise(r => setTimeout(r, 100));
    assert.ok(db.event('ui:answer:B-98:1'), 'a queued answer landed');
  } finally { try { other.exec('ROLLBACK'); } catch {} other.close(); srv.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});
