// The ticket reader of the front process (src/front.mjs): a thread of its own that answers a read of one ticket (GET /api/tickets/:id)
// from the database alone. It is the API of src/api.mjs on its own connection, with no engine memory (the layout, the pause and the
// previews come from the record of src/engine-facts.mjs), so the read never waits for a pass, a sum or a lock the engine's thread
// holds: a read of a ticket the front has not kept, and one right after a save, are answered here, by the board as the database
// holds it now. It writes nothing: a read of the API never writes.
import { parentPort, workerData } from 'node:worker_threads';
import { open } from './db.mjs';
import { createApi } from './api.mjs';
import { request } from 'node:http';

const { db: file, token, socket, api: given = {} } = workerData;
let db = null, server = null;
try {
  db = open(file, { job: true, log: () => {} });
  server = createApi(db, { token, log: () => {}, ...given });
  server.once('error', e => parentPort.postMessage({ type: 'failed', error: e.message }));
  server.listen(socket, () => parentPort.postMessage({ type: 'up' }));
} catch (e) { parentPort.postMessage({ type: 'failed', error: e.message }); }

// The two sums that take the longest (stats, cells) are kept by the database's change counter: a read after no change gets the kept answer,
// and a read after a change gets the last one at once (not older than STALE_MS) while the next is worked out, so a stream of writes from
// the jobs never makes the window wait for a sum. A kept answer carries the change number it was worked out at (x-change).
const SUMS = new Set(['/api/stats', '/api/cells']), STALE_MS = 2000, sums = new Map(), working = new Set();
const version = () => db.raw.prepare('PRAGMA data_version').get().data_version;
if (server) {
  const orig = server.listeners('request');
  server.removeAllListeners('request');
  const refresh = path => {
    if (working.has(path)) return;
    working.add(path);
    const v = version(), at = Date.now();
    const up = request({ socketPath: socket, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${token}`, 'x-sum-refresh': '1', 'accept-encoding': 'identity' } }, a => {
      const parts = [];
      a.on('data', c => parts.push(c));
      a.on('end', () => { working.delete(path); if (a.statusCode === 200) sums.set(path, { v, at, headers: a.headers, body: Buffer.concat(parts) }); });
      a.on('error', () => working.delete(path));
    });
    up.on('error', () => working.delete(path));
    up.end();
  };
  server.on('request', (req, res) => {
    const path = req.url;
    if (req.method === 'GET' && SUMS.has(path) && !req.headers['x-sum-refresh']) {
      try {
        const e = sums.get(path), v = version();
        if (e && (e.v === v || Date.now() - e.at < STALE_MS) && String(req.headers.authorization) === `Bearer ${token}`) {
          if (e.v !== v) refresh(path);
          const h = Object.fromEntries(Object.entries(e.headers).filter(([k]) => !['content-length', 'transfer-encoding', 'connection', 'keep-alive', 'date'].includes(k)));
          res.writeHead(200, { ...h, 'content-length': e.body.length });
          return void res.end(e.body);
        }
        refresh(path);
      } catch { /* the sum is worked out at the call */ }
    }
    for (const l of orig) l.call(server, req, res);
  });
}

parentPort.on('message', m => {
  if (m.type !== 'stop') return;
  try { server?.close(); } catch {}
  try { db?.close(); } catch {}
  process.exit(0);
});
