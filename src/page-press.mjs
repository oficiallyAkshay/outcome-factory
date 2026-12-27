// A press of Open page: the app asks the engine to check the page before it opens a tab (start record), and says how the tab went
// (end record). `questions check presses` counts the newest presses in a row that loaded (docs/reference/questions.md).
// Records are kept in the intake table under `press:`, one JSON value each, so the store needs no new table.
import { request } from 'node:http';
import { pageName, pageUrl } from './pages.mjs';
import { sleep as timeSleep } from './time.mjs';

export const PLACES = ['needs', 'graph', 'sheet'];
export const SLOW_MS = 3000, STOPPED_MS = 10_000, NO_END_MS = 15_000;
const KEY = 'press:';
const keyOf = n => `${KEY}${String(n).padStart(9, '0')}`;

export const REASONS = {
  removed: 'The page was removed, so it cannot open.',
  server: 'The page server did not start, so the page cannot open.',
  stopping: 'The engine is stopping, so the page cannot open.',
};

const read = (db, k) => { try { return JSON.parse(db.kv(k)); } catch { return null; } };
// Every press, oldest first.
export const pressesOf = db => db.kvKeys(KEY).map(k => read(db, k)).filter(Boolean);
const save = (db, p) => db.kv(keyOf(p.n), JSON.stringify(p));

// One real request for the page's own host name, to the engine's own port: { ok, status } or { ok: false } when nothing answers.
export function probe({ port, host, path, timeoutMs = 2000 }) {
  return new Promise(done => {
    const r = request({ host: '127.0.0.1', port, path, method: 'HEAD', headers: { host }, timeout: timeoutMs }, res => { res.resume(); done({ ok: res.statusCode === 200, status: res.statusCode }); });
    r.on('timeout', () => { r.destroy(); done({ ok: false }); });
    r.on('error', () => done({ ok: false }));
    r.end();
  });
}

// Start record + check. `at` is the port the page answers on; `up` answers whether the page is served (a real request), `startServer`
// starts the page server when it is not listening and `stopping` says the engine is closing. Waits up to STOPPED_MS for the server.
export async function startPress(db, { ticket, round, place = null, planted = false, port, up = probe, startServer = null, stopping = () => false, now = Date.now, sleep = timeSleep }) {
  const n = (Number(db.kvKeys(KEY).at(-1)?.slice(KEY.length)) || 0) + 1;
  const p = { n, ticket, round: Number(round), place: PLACES.includes(place) ? place : null, planted: !!planted, started: now(), stoppedServer: false, answer: null };
  const q = db.entries(ticket, 'question').find(e => String(e.round) === String(round))?.body;
  const page = q?.page?.id ? q.page : null;
  const finish = (ok, extra) => { p.answer = ok ? 'ok' : extra.why; if (ok) p.url = extra.url; save(db, p); return ok ? { ok: true, url: extra.url, press: n } : { ok: false, reason: REASONS[extra.why], press: n }; };
  save(db, p);
  if (stopping()) return finish(false, { why: 'stopping' });
  if (!page) return finish(false, { why: 'removed' });
  const name = pageName(db, ticket, page), path = `/${page.entry.split('/').map(encodeURIComponent).join('/')}`, host = `${name}.page.localhost:${port}`;
  p.url = pageUrl(page, port, name); p.title = page.title;
  let seen = await up({ port, host, path });
  if (!seen.ok && seen.status === undefined) { // nothing answered: the page server is not listening
    p.stoppedServer = true; save(db, p);
    try { await startServer?.(); } catch { /* the wait below says it did not start */ }
    for (const end = now() + STOPPED_MS; !seen.ok && now() < end; ) { await sleep(100); seen = await up({ port, host, path }); }
    if (!seen.ok) return finish(false, { why: 'server' });
  } else if (!seen.ok) return finish(false, { why: seen.status === 404 ? 'removed' : 'server' });
  return finish(true, { url: p.url });
}

// End record: result is `loaded` (with the title and address the new tab showed), `reason` (the app showed the reason) or `failed`.
// A tab that shows another title or address than the recorded ones did not load the page.
export function endPress(db, n, { result, title = null, url = null }, { now = Date.now } = {}) {
  const p = read(db, keyOf(n));
  if (!p) return null;
  if (p.ended) return p;
  if (!['loaded', 'reason', 'failed'].includes(result)) throw Object.assign(new Error('result must be loaded, reason or failed'), { status: 400 });
  p.ended = now();
  p.ms = p.ended - p.started;
  p.result = result === 'loaded' && !(p.answer === 'ok' && title === p.title && url === p.url) ? 'failed' : result;
  // A reason is true when the start record gave one; shown over a page that answered, it is false.
  if (p.result === 'reason') p.trueReason = p.answer !== 'ok';
  save(db, p);
  return p;
}

// The number `questions check presses` prints (see the rules in docs/reference/questions.md).
export function pressCount(db, now = Date.now()) {
  const all = pressesOf(db);
  const loaded = all.filter(p => p.result === 'loaded');
  if (!loaded.some(p => p.stoppedServer) || !PLACES.every(pl => loaded.some(p => p.planted && p.place === pl))) return 0;
  let n = 0;
  for (const p of [...all].reverse()) {
    if (!p.ended) { if (now - p.started > NO_END_MS) return n; continue; } // an end that may still come adds nothing
    if (p.result === 'failed') return n;
    if (p.result === 'reason') { if (p.trueReason) continue; return n; }
    if (p.stoppedServer ? p.ms <= STOPPED_MS : p.ms <= SLOW_MS) n++;
  }
  return n;
}
