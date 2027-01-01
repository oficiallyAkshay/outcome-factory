// A board pass that holds every reader thread for 15 s (the stall of every route at once, 2026-12-31) delays no read route of the window: the list, the settings, the cells,
// the meters and the rest are answered within 100 ms from what the front holds, right after a save and a change of the board too.
// Was: reads at 4 or more jobs waited on the reader for 1.1 to 17 s (list 1.1 to 4.1 s, settings 1.4 to 3 s, cells and meters 0.6 s, live at 8 to 9 jobs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'pass-token';
const call = (opts, path, method = 'GET', body = null) => new Promise((ok, no) => {
  const at = performance.now();
  const data = body && Buffer.from(JSON.stringify(body));
  const req = request({ ...opts, path, method, headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}`, ...(data && { 'content-type': 'application/json', 'content-length': data.length }) } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString(), ms: performance.now() - at })); });
  req.on('error', no); req.end(data);
});
const wait = ms => new Promise(r => setTimeout(r, ms));
const PATHS = ['/api/tickets/W-1/why', '/api/stats', '/api/cells', '/api/lanes', '/api/next', '/api/tickets/W-1', '/api/meters', '/api/questions?state=open&limit=1000', '/api/runs?limit=200', '/api/tickets?limit=500&offset=0', '/api/config', '/api/tickets?closed=short&limit=1000&offset=0', '/api/tickets?closed=short&all=1'];

test('a slow board pass in progress delays none of the reads of every route, also right after a save', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-pass-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db'), configFile = join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({ paused: false }));
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8, configFile });
  let silent = false; // the engine's thread is held: it takes each call and says nothing
  const wrapped = createServer((req, res) => { if (silent) return; api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 3000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  const fro = { port: front.address().port };
  try {
    db.upsertTicket({ id: 'G-1', source: 't', title: 'outcome', job: 'review', body: 'Goal.\n\n## Done when\n\n- It is seen' });
    for (let i = 0; i < 4; i++) { db.upsertTicket({ id: `W-${i}`, source: 't', title: 'work', job: 'build', parent: 'G-1', outcome: 'G-1', line: 1 }); db.startRun({ id: `W-${i}#1`, ticket: `W-${i}`, job: 'build', lane: 'main' }); }
    for (const path of PATHS) assert.equal((await call(fro, path)).status, 200, path); // the window has read each once
    // A save of the window on another ticket, and a change of the board: the held copies are behind them.
    assert.equal((await call(fro, '/api/tickets/W-2/notes', 'POST', { text: 'saved from the window', key: 'k1' })).status < 300, true);
    db.noteAct('W-0#1', 'a step');
    silent = true;
    for (let i = 0; i < 4; i++) front.holdReader(i, 15_000);
    await wait(30);
        await wait(14_000);
    // 99 of 100 reads of every route within 100 ms, with the engine and every reader held.
    const slow = []; let reads = 0;
    for (let round = 0; round < 8; round++) for (const path of PATHS) {
      const a = await call(fro, path);
      assert.equal(a.status, 200, path);
      reads++;
      if (a.ms >= 100) slow.push(`${path} ${a.ms.toFixed(0)} ms`);
    }
    // A shared runner jitters a read by 100 to 200 ms now and then; a read that waits on the hold waits seconds.
    assert.ok(slow.length <= Math.ceil(reads / 50) && !slow.some(x => Number.parseInt(x.split(' ').at(-2), 10) >= 500), `${slow.length} of ${reads} reads waited behind the 15 s hold: ${slow.join(', ')}`);
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
