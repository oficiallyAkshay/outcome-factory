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

test('a lock error is a lock however it is worded', () => {
  assert.ok(isLock(new Error('database is locked')));
  assert.ok(isLock({ code: 'SQLITE_BUSY' }));
  assert.ok(isLock({ message: 'x', errstr: 'database is locked' }));
  assert.ok(!isLock(new Error('3 difference(s) between the held board and a full read')));
});

test('a fault that is a lock leaves the change on; a real fault switches it off and a clean reading brings it back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-lock-')), alarms = [];
  try {
    let t = 1000;
    const guard = trialGuard({ file: join(dir, 'trial.json'), root: dir, now: () => t, alarm: a => alarms.push(a) });
    on(guard, 'changes', 'reader'); t += 10;
    for (let i = 0; i < 50; i++) assert.equal(guard.fault('changes', new Error('database is locked')), false);
    assert.equal(guard.active('changes'), true);
    assert.equal(alarms.length, 0);
    assert.equal(guard.fault('changes', new Error('boom')), true);
    assert.equal(guard.active('changes'), false);
    assert.equal(guard.mayTurnOn('changes'), true, 'no difference stands: a clean reading may switch it on');
    guard.differ('reader');
    assert.equal(guard.mayTurnOn('reader'), false, 'a real difference waits for a newer passed trial');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const TOKEN = 'lock-token';
const get = (port, path) => new Promise((ok, no) => {
  const req = request({ port, host: '127.0.0.1', path, headers: { authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, body: Buffer.concat(p).toString() })); });
  req.setTimeout(5000, () => req.destroy(new Error('no answer'))); req.on('error', no); req.end();
});

test('rounds of a held write lock, with changes landing, keep the reader and the stream on and the reads answered', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-lock-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), guard = trialGuard({ file: join(dir, 'trial.json'), root: dir });
  on(guard, 'changes', 'reader');
  const changes = { on: () => guard.active('changes'), fault: e => guard.fault('changes', e), reading: r => guard.reading('changes', r) };
  const api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 2 }], slots: 2, changes, stream: { catchupMs: 20 } });
  const srv = createServer((req, res) => { api.emit('request', req, res); });
  await new Promise(ok => srv.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readerOn: () => guard.active('reader'), readMs: 800, log: () => {} });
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
      assert.equal(guard.active('reader'), true, `round ${round}: reader on`);
    }
  } finally {
    const closed = new Promise(ok => front.close(ok)); srv.close(); api.close(); front.closeAllConnections?.(); srv.closeAllConnections?.(); await closed; other.close(); db.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('a change a fault switched off comes back by itself, and a real difference keeps it off', async () => {
  const { reviveOff } = await import('../src/front-watch.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'of-lock-')), cleared = [];
  try {
    const guard = trialGuard({ file: join(dir, 'trial.json'), root: dir });
    on(guard, 'changes', 'reader');
    guard.fault('changes', new Error('boom')); guard.turnOff('reader');
    assert.deepEqual(reviveOff({ guard, clear: k => cleared.push(k) }), ['changes', 'reader']);
    assert.ok(guard.active('changes') && guard.active('reader'));
    assert.deepEqual(cleared, ['trial:changes', 'trial:reader']);
    guard.differ('reader');
    assert.deepEqual(reviveOff({ guard }), []);
    assert.equal(guard.active('reader'), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a difference no later clean reading repeats ends by itself; an owner off and a fresh difference stay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-lock-'));
  try {
    let t = 1000;
    const guard = trialGuard({ file: join(dir, 'trial.json'), root: dir, now: () => t });
    on(guard, 'reader'); t += 10;
    guard.differ('reader'); t += 1000;
    guard.reading('reader', { ok: true, detail: 'clean', each: true });
    assert.equal(guard.settle('reader'), false, 'a reading right after the difference is not enough');
    t += 40_000; guard.reading('reader', { ok: false, detail: 'again', each: true });
    assert.equal(guard.settle('reader'), false, 'a reading that differs keeps it off');
    t += 1000; guard.reading('reader', { ok: true, detail: 'clean', each: true });
    assert.equal(guard.settle('reader'), true);
    assert.equal(guard.active('reader'), true);
    guard.differ('reader'); guard.override('reader', 'off'); t += 60_000; guard.reading('reader', { ok: true, detail: 'clean', each: true });
    assert.equal(guard.settle('reader'), false, 'the owner off stays');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
