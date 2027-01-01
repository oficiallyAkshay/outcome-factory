// A stall of the front's own thread (no turn for 100 ms or more) is told to the engine as a slow row of its own, so a read that waits before the front sees it
// (the window's 2 to 15 s waits on many routes at the same moment, 2026-12-31) has a cause on record. The list read is answered in 100 ms around a quiet front.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'loop-token';
const wait = ms => new Promise(r => setTimeout(r, ms));

test('a front thread that gives no turn for 300 ms leaves a front-loop slow row', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-loop-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db'), times = join(dir, 'state', 'window-times.jsonl');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 2 }], slots: 2, windowTimes: times });
  const wrapped = createServer((req, res) => api.emit('request', req, res));
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  try {
    await wait(200);
    for (const end = Date.now() + 300; Date.now() < end;); // this process is the front's: its thread gives no turn
    let rows = [];
    for (let i = 0; i < 60 && !rows.length; i++) { await wait(100); if (existsSync(times)) rows = readFileSync(times, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => r.what === 'front-loop'); }
    // A loaded runner can stall the thread again on its own: more than one stall row is fine, and the longest one is the 300 ms hold.
    assert.ok(rows.length >= 1, 'a row: the stall');
    const longest = rows.reduce((a, b) => (b.ms > a.ms ? b : a));
    assert.equal(longest.kind, 'slow'); assert.equal(longest.why, 'front-loop'); assert.ok(longest.ms >= 200, `ms ${longest.ms}`);
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
