import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

const TOKEN = 'idem-test-token';
const send = async (port, path, key, body) => {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', ...(key && { 'idempotency-key': key }) }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json(), replayed: r.headers.get('x-replayed') };
};
const rig = async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-idem-')), file = join(dir, 'board.db'), db = open(file), api = createApi(db, { token: TOKEN });
  await new Promise(ok => api.listen(0, '127.0.0.1', ok));
  return { db, api, port: api.address().port, async stop() { api.close(); api.closeAllConnections?.(); db.close(); rmSync(dir, { recursive: true, force: true }); } };
};
const landed = (db, key) => !!db.event(`goal:key:${key}`);

test('a save sent again with the same idempotency-key lands once and gets the first answer', async () => {
  const r = await rig();
  try {
    const a = await send(r.port, '/api/goals', 'k-one', { text: 'Make the board calm' });
    const b = await send(r.port, '/api/goals', 'k-one', { text: 'Make the board calm' });
    assert.equal(a.status, 201); assert.equal(b.status, 200);
    assert.equal(b.replayed, 'true'); assert.deepEqual(b.body, a.body);
    assert.ok(landed(r.db, 'k-one'));
    const c = await send(r.port, '/api/goals', 'k-two', { text: 'Another goal' });
    assert.notEqual(c.body.id, a.body.id);
  } finally { await r.stop(); }
});

test('an engine killed between storing a save and answering it stores that save once', async () => {
  const r = await rig();
  try {
    // The save runs, then the engine stops before its answer is written: the key is stored, the answer is not.
    r.db.addEvent({ key: 'idem:POST /api/goals:k-lost', source: 'ui', type: 'idempotency', payload: {} }, { handled: true });
    r.db.addEvent({ key: 'goal:key:k-lost', source: 'ui', type: 'goal', ticket: null, payload: { text: 'x' } }, { handled: true });
    const again = await send(r.port, '/api/goals', 'k-lost', { text: 'Make the board calm' });
    assert.equal(again.status, 409); assert.equal(again.body.applied, 'unknown');
    assert.ok(!r.db.event('goal:k-lost'), 'the save is not run a second time');
  } finally { await r.stop(); }
});

test('the alive route says the engine is alive and how old its last pass is', async () => {
  const r = await rig();
  try {
    const get = async () => (await fetch(`http://127.0.0.1:${r.port}/api/alive`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    const first = await get();
    assert.equal(first.alive, true); assert.equal(first.passAgeMs, null);
    r.api.publish();
    const next = await get();
    assert.ok(next.passAgeMs >= 0 && next.passAgeMs < 5000);
  } finally { await r.stop(); }
});
