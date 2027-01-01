// The ticket reader of the front process (src/front.mjs): a thread of its own that answers a read of one ticket (GET /api/tickets/:id)
// from the database alone. It is the API of src/api.mjs on its own connection, with no engine memory (the layout, the pause and the
// previews come from the record of src/engine-facts.mjs), so the read never waits for a pass, a sum or a lock the engine's thread
// holds: a read of a ticket the front has not kept, and one right after a save, are answered here, by the board as the database
// holds it now. It writes nothing: a read of the API never writes.
import { parentPort, workerData } from 'node:worker_threads';
import { open } from './db.mjs';
import { createApi } from './api.mjs';
import { fileToken } from './claim.mjs';
import { request } from 'node:http';

const { db: file, token, socket, api: given = {}, warmOffset = 0 } = workerData;
const reads = new Set([`Bearer ${token}`, ...(token ? [`Bearer ${fileToken(token)}`] : [])]); // the owner's token and the app's (engine.json): both open every read
let db = null, server = null, twinBuilding = false;
// A database lock when the thread starts (the engine restarts and holds the write lock) is waited out, never a failed thread that leaves its reads to the engine.
const locked = e => /database is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(`${e?.code ?? ''} ${e?.errstr ?? ''} ${e?.message ?? ''}`);
const openWaiting = () => {
  for (let i = 0; ; i++) {
    try { return open(file, { job: true, log: () => {} }); }
    catch (e) { if (!locked(e) || i >= 40) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250); }
  }
};
try {
  db = openWaiting();
  server = createApi(db, { token, log: () => {}, ...given });
  server.keepAliveTimeout = 120_000; // the front keeps its sockets to this thread: one that this side closed first would reset the next read
  server.once('error', e => parentPort.postMessage({ type: 'failed', error: e.message }));
  server.listen(socket, () => parentPort.postMessage({ type: 'up' }));
} catch (e) { parentPort.postMessage({ type: 'failed', error: e.message }); }

// The sums that take the longest (stats, cells, next, lanes) are kept by the number of the board (`version`): a read when nothing changed since the kept
// answer gets it, and a read after a change waits for a sum worked out after that change (one sum for all the reads that wait, never one
// each). While the sum is being read the thread works the next one out at once after each change, so a read mostly meets a ready answer
// or one that is half done. Never an answer older than the change the read came after.
// Each of these routes is kept by its whole address, query included: the window asks for its lists with a limit or a state, and a read kept only by
// the bare path never met one of them (questions and runs at 6,400 tickets were worked out again for each read, about 2 s; meters hold machine readings that move with no change in the board, so they are never kept).
// A kept sum no older than STALE_MS is sent at once while a newer one is worked out: with 8 jobs saving, the board changes every few hundred ms and a read that
// waited for a sum worked out after the last change waited for a whole sum each time (about 2 s live), then ran past the front's limit and went to the engine.
// The front sends its own newest save number (x-saved): a sum older than that save is never sent.
const STALE_MS = 1000, REBUILD_MS = 3000, LIST = /^\/api\/tickets(\?|$)/, LIST_WARM_MS = 5 * 60_000, LIST_EVERY_MS = 1000, LIST_LOOK_MS = 50;
let listRead = 0;
const SUMS = /^\/api\/(stats|cells|next|lanes|questions|runs)(\?|$)/, MAX_SUMS = 32, WARM_MS = 10_000, WARM_EVERY_MS = 250, NOTES_MS = 2000, sums = new Map(), working = new Map(), lastRead = new Map();
// The meters hold readings of the machine that move with no change in the board, so they are kept by the clock, not by the change counter:
// a kept reading no older than STALE_MS is sent at once, and a newer one is worked out in the thread, never for each read.
const METERS = /^\/api\/meters(\?|$)/;
// The number of the board as the sums read it. It moves with each write of a board table and each save (the change number), and at most once in
// NOTES_MS for the engine's own notes (the tables of NOTES: the marks of its passes, its clocks, its settings): of 101 writes in 40 s on a live
// board 94 held such notes and about 10 moved the board, and each one had the sums worked out again (2026-12-30).
const NOTES = new Set(['intake', 'meta', 'limiter_log']);
let seen = null, boardNow = '', noted = 0, notes = '', number = 0;
const version = () => {
  const v = db.raw.prepare('PRAGMA data_version').get().data_version, at = Date.now();
  if (v !== seen) {
    seen = v;
    const rows = db.raw.prepare('SELECT tbl, n FROM stamps ORDER BY tbl').all(), text = f => rows.filter(r => NOTES.has(r.tbl) === f).map(r => `${r.tbl}:${r.n}`).join();
    const b = `${text(false)}|${db.meta('change')}`;
    notes = text(true);
    if (b !== boardNow) { boardNow = b; noted = at; number++; version.notes = notes; return number; }
  }
  if (notes !== version.notes && at - noted >= NOTES_MS) { noted = at; version.notes = notes; number++; }
  return number;
};
if (server) {
  const orig = server.listeners('request');
  server.removeAllListeners('request');
  // Works the sum out through the API itself, on its own socket; gives its entry, started at the change counter `v`.
  const work = path => {
    const v = version(), at = Date.now();
    const run = new Promise(ok => {
      const up = request({ socketPath: socket, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${token}`, 'x-sum-refresh': '1', 'accept-encoding': 'identity' } }, a => {
        const parts = [];
        a.on('data', c => parts.push(c));
        a.on('end', () => { const e = a.statusCode === 200 ? { v, at, headers: a.headers, body: Buffer.concat(parts) } : null; if (e) { sums.set(path, e); for (const k of sums.keys()) { if (sums.size <= MAX_SUMS) break; if (k !== path) sums.delete(k); } } ok(e); });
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
    const w = working.get(path);
    if (w && w.v >= v) return w.run;
    if (w) await w.run;
    const n = sums.get(path);
    return n && n.v >= v ? n : (working.get(path)?.v >= v ? working.get(path).run : work(path));
  };
  // A sum is worked out again when a change came after it and it is older than half of STALE_MS (a meter: when it is that old): a board that
  // changes every few hundred ms with 8 jobs saving never has its sums worked out at each change. At each change the stats, cells, next and
  // lanes sums (170 to 270 ms each at 6,400 tickets) took 90 s of CPU in a 45 s trial, and the threads that answered starved on the machine's cores.
  const due = (path, v) => { const e = sums.get(path), age = Date.now() - (e?.at ?? 0); return METERS.test(path) ? age > STALE_MS / 2 : (e?.v ?? -1) < v && age > STALE_MS / 2; };
  // The memo of the board that a read of one ticket takes is built here, on this clock, not for a read: a read of a ticket (it names x-held-ok)
  // takes the memo up to HELD_MS old, so the whole board build a write of a job made necessary never holds one. It is a build only when the board moved.
  // A thread that builds the list on the clock below has the memo from that build. The front is told of a build, so a read of a ticket goes to a thread that is not building.
  const rebuild = setInterval(() => {
    if (Date.now() - listRead < LIST_WARM_MS) return;
    parentPort.postMessage({ type: 'building', on: true });
    try { server.placeCtx(); } catch { /* the next turn */ } finally { parentPort.postMessage({ type: 'building', on: false }); }
  }, REBUILD_MS);
  // The list of the board is built on this clock too, while a window has read a ticket list in the last LIST_WARM_MS: a read of a page takes that list as it is
  // (x-held-ok) and never waits for the build a job's write made necessary. A board nobody reads the list of is never worked out.
  // The front is told when the build starts and ends, so a read of a page goes to the other list reader while this one builds (two readers hold the
  // list, their builds half a turn apart): a thread that builds answers nothing until it is done.
  // One of the two builds at a time: a build that takes longer than half a turn (a slow machine) makes the other wait, so one of them always answers.
  let built = Date.now() - LIST_EVERY_MS + warmOffset;
  const warmList = () => {
    if (twinBuilding || Date.now() - built < LIST_EVERY_MS || Date.now() - listRead >= LIST_WARM_MS) return;
    built = Date.now();
    parentPort.postMessage({ type: 'building', on: true });
    try { server.warmList(); } catch { /* the next turn */ } finally { parentPort.postMessage({ type: 'building', on: false }); }
  };
  setInterval(warmList, LIST_LOOK_MS).unref();
  rebuild.unref();
  const timer = setInterval(() => {
    try { const v = version(); for (const [path, t] of lastRead) { if (Date.now() - t > WARM_MS) lastRead.delete(path); else if (due(path, v) && !working.has(path)) work(path); } } catch { /* the next turn */ }
  }, WARM_EVERY_MS);
  timer.unref();
  server.on('request', async (req, res) => {
    const path = req.url;
    if (req.method === 'GET' && LIST.test(path)) listRead = Date.now();
    if (req.method === 'GET' && (SUMS.test(path) || METERS.test(path)) && !req.headers['x-sum-refresh'] && reads.has(String(req.headers.authorization))) {
      const judged = server.proxyJudge(req);
      // A request that a proxy's rules refuse goes to the API, which refuses it: the kept sum is never its answer.
      if (!judged.refusal) try {
        lastRead.set(path, Date.now());
        const saved = Number(req.headers['x-saved']) || 0, held = sums.get(path);
        const timed = METERS.test(path);
        const recent = held && Date.now() - held.at <= STALE_MS && (timed || Number(held.headers['x-change'] ?? 0) >= saved);
        if (recent && due(path, version()) && !working.has(path)) work(path);
        const e = recent ? held : timed ? (working.get(path)?.run ?? await work(path)) : await ready(path, version());
        if (e && !res.destroyed) {
          const h = Object.fromEntries(Object.entries(e.headers).filter(([k]) => !['content-length', 'transfer-encoding', 'connection', 'keep-alive', 'date'].includes(k)));
          res.writeHead(200, { ...h, 'x-sum-kept': '1', ...(e === held && e.v < version() && { 'x-sum-stale': '1' }), ...(judged.origin && { 'access-control-allow-origin': judged.origin, vary: 'origin', 'access-control-expose-headers': 'x-total-count, x-change' }), 'content-length': e.body.length });
          return void res.end(e.body);
        }
      } catch { /* the sum is worked out at the call */ }
    }
    for (const l of orig) l.call(server, req, res);
  });
}

parentPort.on('message', m => {
  if (m.type === 'twin') { twinBuilding = m.on; return; } // the other list reader builds the list now, or has ended
  if (m.type === 'hold') { const end = Date.now() + m.ms; if (m.building) parentPort.postMessage({ type: 'building', on: true }); while (Date.now() < end); if (m.building) parentPort.postMessage({ type: 'building', on: false }); return; } // the test of a busy thread (front.holdReader)
  if (m.type !== 'stop') return;
  try { server?.close(); } catch {}
  try { db?.close(); } catch {}
  process.exit(0);
});
