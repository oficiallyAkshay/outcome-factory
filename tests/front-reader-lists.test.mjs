// Stats, runs, questions, meters and cells are answered by the front process's reader thread, never by the engine thread, and the
// reader's answer is the engine's after each kind of change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'list-token';
const call = (opts, path) => new Promise((ok, no) => {
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));
const lanes = [{ id: 'main', catchAll: true, slots: 2 }];
const ROUTES = ['/api/stats', '/api/runs', '/api/runs?limit=3&offset=1', '/api/questions?state=open', '/api/questions?state=all&limit=5', '/api/meters', '/api/cells', '/api/lanes', '/api/next', '/api/next?limit=2'];
const norm = b => { const j = JSON.parse(b); if (j && !Array.isArray(j)) delete j.at; return JSON.stringify(j); };

async function rig({ hang = () => false, agent = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'of-frl-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes, slots: 2, ...(agent && { agent }) });
  const wrapped = createServer((req, res) => { if (hang(req)) return; api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  const eng = { socketPath: socket };
  await call(eng, '/api/version');
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 800, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  return { db, front, eng, fro: { port: front.address().port }, async stop() {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  } };
}

test('all the window reads are answered by the reader while the engine does not answer', async () => {
  let silent = false;
  const r = await rig({ hang: req => silent && req.url.startsWith('/api/') });
  try {
    silent = true;
    for (const path of ROUTES) {
      const t = Date.now(), a = await call(r.fro, path);
      assert.equal(a.status, 200, path);
      assert.equal(a.headers['x-read-by'], 'reader', path);
      assert.ok(Date.now() - t < 300, `${path} took ${Date.now() - t} ms`);
    }
  } finally { await r.stop(); }
});

test('the reader answers as the engine does after each kind of change', async () => {
  const r = await rig();
  try {
    r.db.upsertTicket({ id: 'G-1', source: 't', title: 'outcome', job: 'review', body: 'Goal.\n\n## Done when\n\n- It is seen' });
    r.db.readLines('G-1', ['It is seen']);
    r.db.upsertTicket({ id: 'W-1', source: 't', title: 'work', job: 'build', parent: 'G-1', outcome: 'G-1', line: 1 });
    for (let i = 0; i < 12; i++) {
      for (const path of ROUTES) {
        // the engine reads its meters at the call and keeps them: the reader gives that kept reading. The two sums (stats, cells) may be
        // never older than the change they came after.
        let a, b;
        for (const until = Date.now() + 3000; ; await wait(25)) {
          b = await call(r.eng, path); a = await call(r.fro, path);
          if (a.status === b.status && norm(a.body) === norm(b.body) && a.headers['x-total-count'] === b.headers['x-total-count']) break; // a kept sum may be up to 1 s old
          if (Date.now() > until) break;
        }
        assert.equal(a.status, b.status, path);
        assert.equal(norm(a.body), norm(b.body), `${path} differs at step ${i}`);
        assert.equal(a.headers['x-total-count'], b.headers['x-total-count'], path);
      }
      if (i % 3 === 0) r.db.startRun({ id: `W-1#${i}`, ticket: 'W-1', job: 'build', lane: 'main', ttl: 1e9, owner: 'o' });
      else if (i % 3 === 1) r.db.addEntry({ ticket: 'W-1', kind: 'question', round: i, key: `q${i}`, body: { text: `Which ${i}?`, choices: [{ label: 'a' }] } });
      else r.db.upsertTicket({ id: `W-${i}`, source: 't', title: 'more', job: 'build', parent: 'G-1', outcome: 'G-1' });
    }
  } finally { await r.stop(); }
});

test('cells with remote slots: the reader gives the engine\'s answer, and a guard on the other machine is answered by the reader from the meter the engine kept', async () => {
  for (const remoteSlots of [{ slots: 2 }, { slots: 2, guard: { cpu: 90 } }]) {
    const r = await rig({ agent: { remoteSlots, burst: { cells: 1, maxCells: 2 } } });
    try {
      const b = await call(r.eng, '/api/cells'), a = await call(r.fro, '/api/cells');
      assert.equal(a.status, 200);
      assert.equal(a.headers['x-read-by'], 'reader', JSON.stringify(remoteSlots));
      assert.equal(norm(a.body), norm(b.body));
    } finally { await r.stop(); }
  }
});
