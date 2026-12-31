// The checks read of a ticket answers from the front's kept copy, and the engine sends its last good answer when GitHub is slow.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { createFront } from '../src/front.mjs';

const TOKEN = 'ci-kept-token';
const call = (port, path) => new Promise((ok, no) => {
  const at = performance.now();
  const req = request({ port, host: '127.0.0.1', path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString(), ms: performance.now() - at })); });
  req.on('error', no); req.end();
});

test('the checks read of a ticket is kept by the front and answers at once while the engine is slow', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-ci-')), socket = join(dir, 'e.sock');
  let delay = 0;
  const engine = createServer((req, res) => { setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ pr: 7, url: req.url, ci: 'pass', checks: [] })); }, delay); });
  await new Promise(ok => engine.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: null, ticketReader: false, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  const port = front.address().port;
  try {
    assert.equal((await call(port, '/api/tickets/T-1/ci')).status, 200);
    delay = 500;
    const second = await call(port, '/api/tickets/T-1/ci');
    assert.equal(second.headers['x-read-by'], 'kept');
    assert.ok(second.ms < 100, `took ${second.ms.toFixed(0)} ms`);
    const other = await call(port, '/api/tickets/T-2/ci');
    assert.match(JSON.parse(other.body).url, /T-2/, 'one copy for each ticket');
  } finally {
    const closed = new Promise(ok => front.close(ok)); engine.close(); front.closeAllConnections?.(); engine.closeAllConnections?.(); await closed; rmSync(dir, { recursive: true, force: true });
  }
});
