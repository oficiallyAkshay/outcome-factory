// The ticket reader of the front process (src/front.mjs): a thread of its own that answers a read of one ticket (GET /api/tickets/:id)
// from the database alone. It is the API of src/api.mjs on its own connection, with no engine memory (the layout, the pause and the
// previews come from the record of src/engine-facts.mjs), so the read never waits for a pass, a sum or a lock the engine's thread
// holds: a read of a ticket the front has not kept, and one right after a save, are answered here, by the board as the database
// holds it now. It writes nothing: a read of the API never writes.
import { parentPort, workerData } from 'node:worker_threads';
import { open } from './db.mjs';
import { createApi } from './api.mjs';
import { request } from 'node:http';

const { db: file, token, socket, api: given = {}, sumStaleMs = 1500 } = workerData;
let db = null, server = null;
try {
  db = open(file, { job: true, log: () => {} });
  server = createApi(db, { token, log: () => {}, ...given });
  server.once('error', e => parentPort.postMessage({ type: 'failed', error: e.message }));
  server.listen(socket, () => parentPort.postMessage({ type: 'up' }));
} catch (e) { parentPort.postMessage({ type: 'failed', error: e.message }); }

// A sum is worked out on this thread, and a read that comes while it is worked out waits for it: one is started at most once in SUM_GAP_MS.
// The sums that take the longest (stats, cells, next, lanes) are kept by the database's change counter: a read when nothing changed since the kept
// answer gets it, and a read after a change waits for a sum worked out after that change (one sum for all the reads that wait, never one
// each). While the sum is being read the thread works the next one out at once after each change, so a read mostly meets a ready answer
// or one that is half done. Never an answer older than the change the read came after.
const SUMS = new Set(['/api/stats', '/api/cells', '/api/next', '/api/lanes']), WARM_MS = 10_000, WARM_EVERY_MS = 250, SUM_GAP_MS = 400, sums = new Map(), working = new Map(), lastRead = new Map();
const version = () => db.raw.prepare('PRAGMA data_version').get().data_version;
if (server) {
  const orig = server.listeners('request');
  server.removeAllListeners('request');
  // Works the sum out through the API itself, on its own socket; gives its entry, started at the change counter `v`.
  const work = path => {
    const v = version();
    const run = new Promise(ok => {
      const up = request({ socketPath: socket, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${token}`, 'x-sum-refresh': '1', 'accept-encoding': 'identity' } }, a => {
        const parts = [];
        a.on('data', c => parts.push(c));
        a.on('end', () => { const e = a.statusCode === 200 ? { v, at: Date.now(), headers: a.headers, body: Buffer.concat(parts) } : null; if (e) sums.set(path, e); ok(e); });
        a.on('error', () => ok(null));
      });
      up.on('error', () => ok(null));
      up.end();
    }).finally(() => { if (working.get(path)?.run === run) working.delete(path); });
    working.set(path, { v, run });
    return run;
  };
  const ready = async (path, v) => {
    const e = sums.get(path);
    if (e && e.v >= v) return e;
    // A board that jobs write to all the time moves the change counter faster than a sum is worked out, so a read that insisted on a sum
    // newer than the counter waited for one or two whole sums (2 to 7 s live at 4 or more jobs). A sum that is at most sumStaleMs old is
    // given as it is, with its own change number (x-change): the window sees how old it is. The next sum is worked out beside the read.
    if (e && Date.now() - e.at <= sumStaleMs) { if (!working.has(path) && Date.now() - e.at >= SUM_GAP_MS) work(path); return e; }
    const w = working.get(path);
    if (w && w.v >= v) return w.run;
    if (w) await w.run;
    const n = sums.get(path);
    return n && n.v >= v ? n : (working.get(path)?.v >= v ? working.get(path).run : work(path));
  };
  const timer = setInterval(() => {
    try { const v = version(); for (const [path, t] of lastRead) { if (Date.now() - t > WARM_MS) lastRead.delete(path); else if ((sums.get(path)?.v ?? -1) < v && !working.has(path) && Date.now() - (sums.get(path)?.at ?? 0) >= SUM_GAP_MS) work(path); } } catch { /* the next turn */ }
  }, WARM_EVERY_MS);
  timer.unref();
  server.on('request', async (req, res) => {
    const path = req.url;
    if (req.method === 'GET' && SUMS.has(path) && !req.headers['x-sum-refresh'] && String(req.headers.authorization) === `Bearer ${token}`) {
      try {
        lastRead.set(path, Date.now());
        const e = await ready(path, version());
        if (e && !res.destroyed) {
          const h = Object.fromEntries(Object.entries(e.headers).filter(([k]) => !['content-length', 'transfer-encoding', 'connection', 'keep-alive', 'date'].includes(k)));
          res.writeHead(200, { ...h, 'content-length': e.body.length });
          return void res.end(e.body);
        }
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
