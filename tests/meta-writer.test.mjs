import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { answer, takeNote } from '../src/questions.mjs';
import { raise } from '../src/questions.mjs';

async function readUntil(base, headers, done, act) {
  const ac = new AbortController();
  const r = await fetch(`${base}/api/stream`, { signal: ac.signal, headers });
  const reader = r.body.getReader();
  if (act) setTimeout(act, 50);
  let text = '';
  while (!done(text)) {
    const { value, done: end } = await reader.read();
    if (end) break;
    text += new TextDecoder().decode(value);
  }
  ac.abort();
  return text;
}

test('a reconnect with the number of the last config frame gets no reset when nothing changed since', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-metawriter-'));
  const file = join(dir, 'outcome-factory.json');
  writeFileSync(file, JSON.stringify({ slots: 1, lanes: [{ id: 'rest', catchAll: true, slots: 1 }] }));
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 't' });
  const srv = createApi(db, { lanes: [{ id: 'rest', catchAll: true, slots: 1 }], slots: 1, configFile: file }).listen(0);
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const first = await readUntil(base, {}, t => t.includes('event: board'),
      () => fetch(`${base}/api/config`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ paused: true }) }));
    const n = first.match(/id: (\d+)\nevent: config/)[1];
    const ac = new AbortController();
    const r = await fetch(`${base}/api/stream`, { signal: ac.signal, headers: { 'last-event-id': n } });
    const reader = r.body.getReader();
    let again = '';
    const timer = setTimeout(() => ac.abort(), 400);
    try { for (;;) { const { value, done } = await reader.read(); if (done) break; again += new TextDecoder().decode(value); } } catch { /* aborted */ }
    clearTimeout(timer);
    assert.ok(!again.includes('event: reset'), again);
  } finally { srv.closeAllConnections?.(); srv.close(); }
});

test('db.bumpChange takes the next number of the one change counter', () => {
  const db = open();
  const a = db.bumpChange();
  assert.equal(db.bumpChange(), a + 1);
  assert.equal(Number(db.meta('change')), a + 1);
});

test('a typed note that answers a question goes through answer(): one writer for the answer entry', async () => {
  const db = open();
  db.upsertTicket({ id: 'a', source: 'tracker', job: 'build', outcome: 'o' });
  await raise(db, 'a', { need: { kind: 'ticket' }, text: 'Which?', choices: ['x', 'y'], suggestion: 'x', evidence: 'e' }, {});
  const r = await takeNote(db, 'a', { id: 'n1', text: 'x' });
  assert.equal(r.round, 1);
  const e = db.entries('a', 'answer');
  assert.equal(e.length, 1);
  assert.equal(e[0].key, 'a:a:1');
  assert.deepEqual(e[0].body, { choice: 'x', text: 'x', note: 'x' });
  assert.equal(answer(db, 'a', { round: 1, choice: 'y' }), false);
});
