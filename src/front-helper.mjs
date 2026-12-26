// The helper thread of the front process (src/front.mjs). It works out the next answers after a change and hands each over whole; the
// thread that answers never waits for it.
//
// It has its own read-only connection to the database. It finds a change with `PRAGMA data_version`, asked at least every `everyMs`
// (250 by default) and at once on a `wake`, never by the engine's in-process events or the wake file. Each ask is one short read, so
// no read transaction stays open and the write-ahead file can shrink. After a change it asks the engine for each kept read again, one
// at a time, and sends each answer as it comes with the change number the engine gave it.
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { request } from 'node:http';
import { sleep } from './time.mjs';

const { db: dbPath, socket, token, everyMs = 250, minGapMs = 250 } = workerData;
let db = null, version = null, wanted = new Map(), running = false, again = false, timer = null, lastRound = 0;

const version$ = () => {
  try {
    db ??= new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout=250');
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
      for (const [key, path] of [...wanted]) {
        const r = await ask(path);
        if (r && r.status === 200) parentPort.postMessage({ type: 'ready', key, status: r.status, headers: r.headers, body: r.body, change: Number(r.headers['x-change']) || 0 });
      }
    } while (again);
  } finally { running = false; }
}

function look() {
  const v = version$();
  if (v !== null && v !== version) { const first = version === null; version = v; if (!first && wanted.size) round(); }
  timer = setTimeout(look, everyMs);
}

parentPort.on('message', m => {
  if (m.type === 'want') { wanted.set(m.key, m.path); if (wanted.size > 40) wanted.delete(wanted.keys().next().value); round(); }
  else if (m.type === 'drop') wanted.delete(m.key);
  else if (m.type === 'wake') round();
  else if (m.type === 'stop') { clearTimeout(timer); try { db?.close(); } catch {} process.exit(0); }
});
look();
parentPort.postMessage({ type: 'up' });
