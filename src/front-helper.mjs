// The helper thread of the front process (src/front.mjs). It works out the next answers after a change and hands each over whole; the
// thread that answers never waits for it.
//
// It has its own read-only connection to the database. It finds a change with `PRAGMA data_version`, asked at least every `everyMs`
// (250 by default) and at once on a `wake`, never by the engine's in-process events or the wake file. Each ask is one short read, so
// no read transaction stays open and the write-ahead file can shrink. After a change it asks the engine for each kept read again, one
// at a time, and sends each answer as it comes with the change number the engine gave it.
import { parentPort, workerData } from 'node:worker_threads';
import { openReader } from './db.mjs';
import { request } from 'node:http';
import { sleep } from './time.mjs';
import { createSampler, readConsistent, streamParser } from './front-sample.mjs';

const { db: dbPath, socket, token, everyMs = 250, minGapMs = 250, sampleMs = 60_000, slowGapMs = 5000 } = workerData;
// A kept read that no change moves (a clock, a meter) is asked again at least every TIMED_MS.
const ONE = /^\/api\/tickets\/[^/]+$/, TIMED_MS = 10_000, SLOW = /^\/api\/(meters|cells)(\?|$)/, asked = new Map();
// A page of the ticket list is asked again when the engine's stream said that a row moved, not after each write: most writes are the engine's
// own notes, which move no row (live 2026-12-30: 94 of 101 writes in 40 s). With no stream each write asks again, and TIMED_MS bounds both.
const LIST = /^\/api\/tickets(\?|$)/, MOVES = new Set(['ticket', 'board', 'config', 'layout', 'reset']), listAsked = new Map();
let streaming = false, moves = 0;
const listStands = key => { const a = listAsked.get(key); return streaming && !!a && a.moves === moves && Date.now() - a.at < TIMED_MS; };
let db = null, version = null, wanted = new Map(), running = false, again = false, timer = null, lastRound = 0;

const version$ = () => {
  try {
    db ??= openReader(dbPath, 250);
    return db.prepare('PRAGMA data_version').get().data_version;
  } catch { try { db?.close(); } catch {} db = null; return null; }
};

const ask = path => new Promise(ok => {
  const req = request({ socketPath: socket, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${token}`, 'accept-encoding': 'identity' }, timeout: 60_000 }, res => {
    const parts = [];
    res.on('data', c => parts.push(c));
    res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    res.on('error', () => ok(null));
  });
  req.on('timeout', () => req.destroy());
  req.on('error', () => ok(null));
  req.end();
});

// One round: every kept read, one after the other. A change that comes during a round starts the next one.
async function round() {
  if (running) { again = true; return; }
  running = true;
  try {
    do {
      again = false;
      const wait = lastRound + minGapMs - Date.now();
      if (wait > 0) await sleep(wait);
      lastRound = Date.now();
      // A ticket by its id first: it is quick to work out and a window waits on it; the lists and the slow reads follow.
      for (const [key, path] of [...wanted].sort((a, b) => ONE.test(b[1].split('?')[0]) - ONE.test(a[1].split('?')[0]))) {
        // A read that is slow and moves with the clock (meters, cells) is asked again at most every `slowGapMs`, so a busy board does not keep the engine on it.
        if (SLOW.test(path) && Date.now() - (asked.get(key) ?? 0) < slowGapMs) continue;
        if (LIST.test(path) && listStands(key)) continue;
        asked.set(key, Date.now());
        if (LIST.test(path)) listAsked.set(key, { moves, at: Date.now() });
        const r = await ask(path);
        if (r?.status !== 200) listAsked.delete(key);
        if (r && r.status === 200) parentPort.postMessage({ type: 'ready', key, status: r.status, headers: r.headers, body: r.body, change: Number(r.headers['x-change']) || 0 });
      }
    } while (again);
  } finally { running = false; }
}

function look() {
  const v = version$();
  if (v !== null && v !== version) { const first = version === null; version = v; if (!first && wanted.size) round(); }
  else if (wanted.size && !running && Date.now() - lastRound >= TIMED_MS) round(); // no change came, but a clock moves some answers
  timer = setTimeout(look, everyMs);
}

parentPort.on('message', m => {
  if (m.type === 'want') { wanted.set(m.key, m.path); if (wanted.size > 64) wanted.delete(wanted.keys().next().value); round(); }
  else if (m.type === 'drop') { wanted.delete(m.key); asked.delete(m.key); listAsked.delete(m.key); }
  else if (m.type === 'wake') round();
  else if (m.type === 'stop') { clearTimeout(timer); try { db?.close(); } catch {} process.exit(0); }
});
look();
parentPort.postMessage({ type: 'up' });

// The live sample of the `reader` change (src/front-sample.mjs): the stream applied to a held board, compared with a full read on a
// fresh connection at most once in `sampleMs`. Each reading goes to the front, which gives it to the engine's trial guard.
const fresh = path => new Promise((ok, no) => {
  const req = request({ socketPath: socket, path, method: 'GET', agent: false, headers: { host: '127.0.0.1', authorization: `Bearer ${token}`, connection: 'close', 'accept-encoding': 'identity' }, timeout: 60_000 }, res => {
    const parts = [];
    res.on('data', c => parts.push(c));
    res.on('end', () => res.statusCode === 200 ? ok({ change: Number(res.headers['x-change']) || 0, body: Buffer.concat(parts).toString() }) : no(new Error(`the engine answered ${res.statusCode}: no reading`))); // a locked or busy answer is no list to compare
    res.on('error', no);
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', no);
  req.end();
});
// One response for the whole list (`all=1`): a read made of pages is torn by a board that moves between two requests.
const readAll = () => readConsistent(async () => { const a = await fresh('/api/tickets?all=1'); return { change: a.change, rows: JSON.parse(a.body) }; }, Infinity);
if (sampleMs > 0) {
  const sampler = createSampler({ read: readAll, peek: async () => (await fresh('/api/tickets?limit=1')).change });
  const listen = () => {
    const req = request({ socketPath: socket, path: '/api/stream', method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${token}` } }, res => {
      const feed = streamParser((id, event, data) => { if (MOVES.has(event)) { moves++; if (wanted.size) round(); } sampler.apply(id, event, data); });
      streaming = true; moves++;
      sampler.reconnected().catch(() => {});
      res.setEncoding('utf8');
      res.on('data', feed);
      res.on('close', () => { streaming = false; setTimeout(listen, 1000).unref(); });
      res.on('error', () => {});
    });
    req.on('error', () => setTimeout(listen, 1000).unref());
    req.end();
  };
  (async () => { try { await sampler.fill(); } catch {} listen(); })();
  // A sample on a big board can outlast `sampleMs`: the next one waits for it, so two samples never share the held board's marks.
  let sampling = false;
  setInterval(async () => {
    if (sampling) return;
    sampling = true;
    try { const r = await sampler.sample(); if (r) parentPort.postMessage({ type: 'reading', ...r }); } catch { /* a busy engine is no fault of the front */ } finally { sampling = false; }
  }, sampleMs).unref();
}
