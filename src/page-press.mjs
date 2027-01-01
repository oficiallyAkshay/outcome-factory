// A press of Open page: the app asks the engine to check the page before it opens a tab (start record), and says how the tab went
// (end record). `questions check presses` counts the newest presses in a row that loaded (docs/reference/questions.md).
// Records are kept in the intake table under `press:`, one JSON value each, so the store needs no new table.
import { request } from 'node:http';
import { pageName, pageUrl } from './pages.mjs';
import { sleep as timeSleep } from './time.mjs';

export const PLACES = ['needs', 'graph', 'sheet'];
export const PLACE_HINT = 'press-place'; // the place the planted press is driving now, for an app that does not say where it was pressed
export const SLOW_MS = 3000, STOPPED_MS = 10_000, NO_END_MS = 15_000;
const KEY = 'press:';
const keyOf = n => `${KEY}${String(n).padStart(9, '0')}`;

export const REASONS = {
  removed: 'The page was removed, so it cannot open.',
  server: 'The page server did not start, so the page cannot open.',
  stopping: 'The engine is stopping, so the page cannot open.',
};

// Every press, oldest first. Plain SQL on the intake table, so the read-only store of `questions check presses` (a bare handle with no
// key helpers) reads it as well as the engine's own.
export const pressesOf = db => (db.raw ?? db).prepare('SELECT value FROM intake WHERE substr(name,1,?)=? ORDER BY name').all(KEY.length, KEY)
  .map(r => { try { return JSON.parse(r.value); } catch { return null; } }).filter(Boolean);
const read = (db, k) => { try { return db.kvJson(k); } catch { return null; } };
const save = (db, p) => db.kvJson(keyOf(p.n), p);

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
export async function startPress(db, { ticket, round, place = null, planted = false, stoppedFirst = false, sent = null, port, up = probe, startServer = null, stopping = () => false, now = Date.now, sleep = timeSleep, answerMs = null }) {
  const n = (Number(db.kvKeys(KEY).at(-1)?.slice(KEY.length)) || 0) + 1;
  const p = { n, ticket, round: Number(round), place: PLACES.includes(place) ? place : null, planted: !!planted, started: now(), stoppedServer: !!stoppedFirst, answer: null, ...(sent && { sent: String(sent) }) };
  const q = db.entries(ticket, 'question').find(e => String(e.round) === String(round))?.body;
  const page = q?.page?.id ? q.page : null;
  const finish = (ok, extra) => { p.answer = ok ? 'ok' : extra.why; if (ok) p.url = extra.url; save(db, p); return ok ? { ok: true, url: extra.url, press: n } : { ok: false, reason: REASONS[extra.why], press: n }; };
  save(db, p);
  if (stopping()) return finish(false, { why: 'stopping' });
  if (!page) return finish(false, { why: 'removed' });
  const name = pageName(db, ticket, page), path = `/${page.entry.split('/').map(encodeURIComponent).join('/')}`, host = `${name}.page.localhost:${port}`;
  p.url = pageUrl(page, port, name); p.title = page.title;
  // A busy engine answers its own probe late. With `answerMs` set, a probe that has not answered by then is taken as served (the engine is busy, the
  // server is not stopped: a stopped server refuses at once), so the press is confirmed in time; the end record still fails a tab that did not load the page.
  let timer, seen;
  // A probe or a server start that throws still ends the start record with an answer, so the press is never left with a start and nothing else.
  try { return await probeAndFinish(); } catch (e) { p.drive = String(e?.message ?? e).slice(0, 200); return finish(false, { why: 'server' }); }
  async function probeAndFinish() {
  try { seen = await (answerMs ? Promise.race([up({ port, host, path }), new Promise(r => { timer = setTimeout(() => r({ ok: true, late: true }), answerMs); })]) : up({ port, host, path })); } finally { clearTimeout(timer); }
  if (!seen.ok && seen.status === undefined) { // nothing answered: the page server is not listening
    p.stoppedServer = true; save(db, p);
    try { await startServer?.(); } catch { /* the wait below says it did not start */ }
    for (const end = now() + STOPPED_MS; !seen.ok && now() < end; ) { await sleep(100); seen = await up({ port, host, path }); }
    if (!seen.ok) return finish(false, { why: 'server' });
  } else if (!seen.ok) return finish(false, { why: seen.status === 404 ? 'removed' : 'server' });
  return finish(true, { url: p.url });
  }
}

// End record: result is `loaded` (with the title and address the new tab showed), `reason` (the app showed the reason) or `failed`.
// A tab that shows another title or address than the recorded ones did not load the page.
export function endPress(db, n, { result, title = null, url = null }, { now = Date.now } = {}) {
  const p = read(db, keyOf(n));
  if (!p) return null;
  if (p.ended) return p;
  if (!['loaded', 'reason', 'failed'].includes(result)) throw Object.assign(new Error('result must be loaded, reason or failed'), { status: 400 });
  p.ended = now();
  p.tabTitle = title; p.tabUrl = url; p.recordedUrl = p.url ?? null; // what the new tab showed, and the address the engine recorded for the page
  p.ms = p.ended - p.started;
  p.result = result === 'loaded' && !(p.answer === 'ok' && title === p.title && url === p.url) ? 'failed' : result;
  // A reason is true when the start record gave one; shown over a page that answered, it is false.
  if (p.result === 'reason') p.trueReason = p.answer !== 'ok';
  save(db, p);
  return p;
}

// A start record still open after NO_END_MS is closed with a failed end record: a closed tab, a reload, an engine restart or a thrown error
// leaves no end call, and one lost press must not hold the count at 0 for ever. Returns the presses it closed.
// `all`: the engine is stopping, so every open press is closed now, whatever its age: a stopped server leaves no end call.
export function closeLostPresses(db, { now = Date.now, all = false } = {}) {
  const t = now(), closed = [];
  for (const p of pressesOf(db)) {
    if (p.ended || (!all && t - p.started <= NO_END_MS)) continue;
    // The engine's own record of the press: the page answered (loaded, as the start record says it showed), the start gave a reason (that
    // reason), or the start never finished (failed). It is never left with no record.
    p.ended = t; p.ms = t - p.started; p.closedBy = 'engine';
    if (p.answer === 'ok') { p.result = 'loaded'; p.tabTitle = p.title ?? null; p.tabUrl = p.url ?? null; p.recordedUrl = p.url ?? null; }
    else if (p.answer) { p.result = 'reason'; p.trueReason = true; }
    else { p.result = 'failed'; p.drive = p.drive ?? `no end record after ${NO_END_MS / 1000} s, closed by the engine`; }
    save(db, p); closed.push(p.n);
  }
  return closed;
}

// One verdict per press, newest first: why it counted, added nothing or reset the count. `stop` marks the press that ended the run.
function judge(p, now) {
  if (!p.ended) return now - p.started > NO_END_MS ? { how: 'reset', why: `no end record after ${NO_END_MS / 1000} s` } : { how: 'nothing', why: 'no end record yet, still within 15 s' };
  if (p.result === 'failed') return { how: 'reset', why: `failed${p.drive ? `: ${p.drive}` : p.answer && p.answer !== 'ok' ? `: ${p.answer}` : ' (the tab showed another title or address, or the app reported a failure)'}` };
  if (p.result === 'reason') return p.trueReason ? { how: 'nothing', why: `true reason: ${p.answer}` } : { how: 'reset', why: 'the app showed a reason while the page answered' };
  const limit = p.stoppedServer ? STOPPED_MS : SLOW_MS;
  return p.ms <= limit ? { how: 'counted', why: `loaded in ${p.ms} ms` } : { how: 'nothing', why: `loaded in ${p.ms} ms, over ${limit} ms` };
}
export function pressReport(db, now = Date.now()) {
  const all = pressesOf(db), loaded = all.filter(p => p.result === 'loaded');
  const missing = [];
  if (!all.length) missing.push('no press is recorded: the app never called the press route, or no planted press has run');
  else {
    if (!loaded.some(p => p.stoppedServer)) missing.push('no loaded press with the page server stopped');
    for (const pl of PLACES) if (!loaded.some(p => p.planted && p.place === pl)) missing.push(`no loaded planted press from ${pl}`);
  }
  let count = 0, run = true;
  const rows = [...all].reverse().map(p => {
    const j = judge(p, now);
    if (run && j.how === 'counted') count++;
    else if (run && j.how === 'reset') run = false;
    return `#${p.n}\t${new Date(p.started).toISOString()}\t${p.ended ? new Date(p.ended).toISOString() : 'no end'}\t${p.planted ? 'planted' : 'real'} ${p.place ?? '-'}${p.stoppedServer ? ' server-stopped' : ''}\t${p.result ?? 'open'}\t${j.how}: ${j.why}`;
  });
  const testFaults = db.kvKeys ? db.kvKeys('press-fault:').map(k => read(db, k)).filter(Boolean) : [];
  return { count: missing.length ? 0 : count, missing, rows, testFaults };
}
// The number `questions check presses` prints (see the rules in docs/reference/questions.md).
export const pressCount = (db, now = Date.now()) => pressReport(db, now).count;
