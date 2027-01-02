// A database lock never switches the reader or the changes stream off; only a real difference from a full read does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer, request } from 'node:http';
import { trialGuard, isLock } from '../src/trial.mjs';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const on = (guard, ...names) => { guard.register(); for (const n of names) { guard.record(n, { checks: 10, mismatches: 0 }); guard.turnOn(n); } };

const TOKEN = 'lock-token';
const get = (port, path) => new Promise((ok, no) => {
  const req = request({ port, host: '127.0.0.1', path, headers: { authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, body: Buffer.concat(p).toString() })); });
  req.setTimeout(5000, () => req.destroy(new Error('no answer'))); req.on('error', no); req.end();
});

test('rounds of a held write lock, with changes landing, keep the reader and the stream on and the reads answered', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-lock-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), guard = trialGuard({ file: join(dir, 'trial.json'), root: dir });
  on(guard, 'changes');
  const changes = { on: () => guard.active('changes'), fault: e => guard.fault('changes', e), reading: r => guard.reading('changes', r) };
  const api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 2 }], slots: 2, changes, stream: { catchupMs: 20 } });
  const srv = createServer((req, res) => { api.emit('request', req, res); });
  await new Promise(ok => srv.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 800, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  const port = front.address().port, other = new DatabaseSync(file);
  try {
    db.upsertTicket({ id: 'L-1', source: 't', title: 'lock', job: 'build' });
    for (let round = 0; round < 50; round++) {
      other.exec('BEGIN IMMEDIATE');
      try { db.busyFor(0, () => db.upsertTicket({ id: 'L-1', source: 't', title: `lock ${round}`, job: 'build' })); } catch (e) { assert.ok(isLock(e), String(e)); }
      await new Promise(r => setTimeout(r, 30));
      other.exec('ROLLBACK');
      const a = await get(port, '/api/tickets/L-1');
      assert.equal(a.status, 200, `round ${round}`);
      assert.equal(guard.active('changes'), true, `round ${round}: changes on`);
    }
  } finally {
    const closed = new Promise(ok => front.close(ok)); srv.close(); api.close(); front.closeAllConnections?.(); srv.closeAllConnections?.(); await closed; other.close(); db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
