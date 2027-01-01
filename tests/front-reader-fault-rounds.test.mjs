// 50 rounds of faults (a killed reader thread, a hung reader, a restarted engine, a killed helper): the window's reads are answered in every round.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'round-token';
const call = (opts, path) => new Promise((ok, no) => {
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, body: Buffer.concat(p).toString() })); });
  req.setTimeout(5000, () => req.destroy(new Error('no answer')));
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));
const lanes = [{ id: 'main', catchAll: true, slots: 2 }];

test('50 rounds of a killed reader, a hung reader, a restarted engine and a killed helper keep the reads answered', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-frr-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file);
  let api = createApi(db, { token: TOKEN, lanes, slots: 2 }), wrapped;
  const serve = async () => { wrapped = createServer((req, res) => { api.emit('request', req, res); }); await new Promise(ok => wrapped.listen(socket, ok)); };
  await serve();
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readerOn: () => true, readMs: 800, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  const fro = { port: front.address().port };
  try {
    db.upsertTicket({ id: 'F-1', source: 't', title: 'round', job: 'build' });
    for (let round = 0; round < 50; round++) {
      const fault = round % 4;
      if (fault === 0) await front.killTicketReader();
      else if (fault === 1) front.holdReader(round % 4, 150);
      else if (fault === 2) { const shut = new Promise(ok => wrapped.close(ok)); wrapped.closeAllConnections(); await shut; await serve(); } // a restart cuts the open calls: a close alone waits for them for ever
      else await front.killHelper();
      for (const path of ['/api/stats', '/api/runs', '/api/tickets/F-1']) {
        const a = await call(fro, path);
        assert.equal(a.status, 200, `round ${round} ${path}`);
      }
      assert.equal(JSON.parse((await call(fro, '/api/tickets/F-1')).body).id, 'F-1', `round ${round}`);
    }
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
