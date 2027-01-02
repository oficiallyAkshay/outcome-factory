// The client of the live-board load test (tests/fixtures/load-board.mjs), run as a process of its own so that its timings never
// share an event loop with the engine or the jobs. It makes what the app window makes while passes run: a tiny read every 100 ms
// (the read that showed the freeze live, 2026-12-25: 46 of 117 tiny reads waited over 200 ms), the whole-board refresh every 3 s
// (tickets in pages of 500, lanes, next, runs, stats, open questions), the by-id reads of the cards, and a save every second.
// Arguments: the engine's address, the window in ms, the ids of the cards. It prints one JSON line: every request as
// [route, start ms, wait ms], the start counted from the first request.
import { Agent, request } from 'node:http';

const [base, windowMs, cardList] = process.argv.slice(2);
const cards = cardList.split(',');
const agent = new Agent({ keepAlive: true, maxSockets: 8 });
const headers = { authorization: 'Bearer t', 'content-type': 'application/json' };
// The app has made every read of the window before the window it measures: one untimed pass of each read (the pages, the other
// whole-board reads and the cards) stands for the reads the app made before. Without it the first call of a route that runs once
// every 3 s was timed cold: GET /api/runs?limit=200 took 107 ms on its first call and 5 to 12 ms after, and with 4 calls in the
// window that cold call was its slowest 1 in 100 (on the CI Mac 125 to 355 ms over a 100 ms limit, 2026-12-28).
const get = path => new Promise(ok => { const q = request(base + path, { agent, headers }, r => { r.resume(); r.on('end', () => ok(Number(r.headers['x-total-count'] ?? 0))); r.on('error', () => ok(0)); }); q.on('error', () => ok(0)); q.end(); });
const warm = async () => {
  for (let off = 0; ; off += 500) { const total = await get(`/api/tickets?limit=500&offset=${off}`); if (!total || off + 500 >= total) break; }
  await Promise.all(['/api/throughput', '/api/notes', '/api/statuses', '/api/integrations', '/api/roles', '/api/lanes', '/api/next', '/api/runs?limit=200', '/api/stats', '/api/meters', '/api/cells', '/api/questions?state=open&limit=1000', ...cards.map(id => `/api/tickets/${id}`)].map(get));
};
await warm();
await new Promise(r => setTimeout(r, 1500));
const t0 = performance.now();
const samples = [];
// The open questions the window could answer (each once, by text): the ticket of each, read before the window starts.
const asked = await new Promise(ok => { const q = request(base + '/api/questions?state=open&limit=1000', { agent, headers }, r => { const p = []; r.on('data', c => p.push(c)); r.on('end', () => { try { const b = JSON.parse(Buffer.concat(p).toString()); ok((Array.isArray(b) ? b : b.questions ?? b.items ?? []).map(x => x.ticket ?? x.id).filter(Boolean)); } catch { ok([]); } }); r.on('error', () => ok([])); }); q.on('error', () => ok([])); q.end(); });

const call = (route, method, path, body) => new Promise(ok => {
  const start = performance.now();
  let by = '';
  const done = r => { samples.push([route, Math.round(start - t0), Math.round((performance.now() - start) * 10) / 10, by]); ok(r); };
  // A browser page sends an Origin header on every save (a same-origin PUT, DELETE or POST has one), as the app window does.
  const q = request(base + path, { agent, method, headers: method === 'GET' ? headers : { ...headers, origin: new URL(base).origin } }, r => {
    by = r.headers['x-read-by'] ?? '';
    r.resume();
    r.on('end', () => done(Number(r.headers['x-total-count'] ?? 0)));
    r.on('error', () => done(0));
  });
  q.on('error', () => done(0));
  q.end(body);
});

const stopAt = t0 + Number(windowMs);
// Each loop starts at its own moment (at, in ms) after the first: the app's loops are not in step, and with every loop firing at once at the
// window's start (the 4 pages, the 31 cards, a cold read and the saves) the first 2 tiny reads waited behind that burst, 170 to 190 ms in each
// of 3 windows in a row on Linux, 3 times in 7 days: the second slowest of the 100 reads, over the limit every time.
const every = (ms, fn, at = 0) => { const run = async () => { if (performance.now() < stopAt) await fn(); }; setTimeout(() => { const t = setInterval(run, ms); setTimeout(() => clearInterval(t), Math.max(0, Number(windowMs) - at)); run(); }, at); };
let saves = 0;

// OF_LOAD_LAYOUT_SAVES=n: only n layout saves, one after the other (120 ms apart, as a hand moves a card), while the engine runs its passes
// and the jobs write (tests/layout-saves-live-load.test.mjs).
const only = Number(process.env.OF_LOAD_LAYOUT_SAVES || 0);
if (only) {
  for (let i = 0; i < only; i++) {
    await call('PUT /api/streams/:id/layout/:kind/:item', 'PUT', '/api/streams/m/layout/notes/n1', JSON.stringify({ w: 200 + (i % 40), h: 80, text: 'a note' }));
    await new Promise(r => setTimeout(r, 120));
  }
  console.log(JSON.stringify(samples)); agent.destroy(); process.exit(0);
}

// OF_LOAD_ALL_SAVES=n: n rounds of the four save routes of the window (an answer, a layout card, a lane, the settings), one after the other, while the engine
// runs its passes and the jobs write (tests/all-saves-live-load.test.mjs).
const rounds = Number(process.env.OF_LOAD_ALL_SAVES || 0);
if (rounds) {
  const lane = await new Promise(ok => { const q = request(base + '/api/lanes', { agent, headers }, r => { const p = []; r.on('data', c => p.push(c)); r.on('end', () => { try { const b = JSON.parse(Buffer.concat(p).toString()); ok((b.lanes ?? [])[0]?.id ?? 'main'); } catch { ok('main'); } }); r.on('error', () => ok('main')); }); q.on('error', () => ok('main')); q.end(); });
  const pause = () => new Promise(r => setTimeout(r, 120));
  for (let i = 0; i < rounds; i++) {
    if (asked[i]) await call('POST /api/tickets/:id/answer', 'POST', `/api/tickets/${asked[i]}/answer`, JSON.stringify({ round: 1, text: `answer ${i}` }));
    await pause();
    await call('PUT /api/streams/:id/layout/:kind/:item', 'PUT', '/api/streams/m/layout/notes/n1', JSON.stringify({ w: 200 + (i % 40), h: 80, text: 'a note' }));
    await pause();
    await call('POST /api/lanes/:id', 'POST', `/api/lanes/${encodeURIComponent(lane)}`, JSON.stringify({ mode: 'live' }));
    await pause();
    await call('POST /api/config', 'POST', '/api/config', JSON.stringify({ paused: false }));
    await pause();
  }
  console.log(JSON.stringify(samples)); agent.destroy(); process.exit(0);
}

every(100, () => call('GET /api/version', 'GET', '/api/version'));
every(3000, async () => {
  const pages = (async () => { for (let off = 0; ; off += 500) { const total = await call('GET /api/tickets (500)', 'GET', `/api/tickets?limit=500&offset=${off}`); if (!total || off + 500 >= total) break; } })();
  await Promise.all([pages,
    call('GET /api/lanes', 'GET', '/api/lanes'), call('GET /api/next', 'GET', '/api/next'), call('GET /api/runs (200)', 'GET', '/api/runs?limit=200'),
    call('GET /api/stats', 'GET', '/api/stats'), call('GET /api/questions (open)', 'GET', '/api/questions?state=open&limit=1000'),
    call('GET /api/meters', 'GET', '/api/meters'), call('GET /api/cells', 'GET', '/api/cells'), call('GET /api/runs (50)', 'GET', '/api/runs?limit=50&offset=50')]);
}, 450);
// The other reads the window makes (the settings and detail pages, the menu bar): each on its own clock, so a route the window reads
// at 4 or more jobs is timed here and not only the lists.
const EXTRA = [['GET /api/config', '/api/config'], ['GET /api/lessons', '/api/lessons'], ['GET /api/metrics', '/api/metrics'], ['GET /api/throughput', '/api/throughput'],
  ['GET /api/notes', '/api/notes'], ['GET /api/statuses', '/api/statuses'], ['GET /api/integrations', '/api/integrations'], ['GET /api/roles', '/api/roles'], ['GET /api/alive', '/api/alive'],
  ['GET /api/waiting', '/api/waiting'], ['GET /api/tickets (open)', '/api/tickets?state=open&limit=100'], ['GET /api/tickets (whole)', '/api/tickets?closed=short&all=1'], ['GET /api/runs/:id', '/api/runs/K-1-1%231'], ['GET /api/streams/:id/layout', '/api/streams/OF-System/layout']];
EXTRA.forEach(([route, path], i) => every(2500, () => call(route, 'GET', path), 100 + i * 37));
every(3000, () => Promise.all(cards.slice(0, 8).map(id => call('GET /api/tickets/:id/ci', 'GET', `/api/tickets/${id}/ci`))), 950);
every(3000, () => Promise.all(cards.slice(0, 8).map(id => call('GET /api/tickets/:id/proofs', 'GET', `/api/tickets/${id}/proofs`))), 1000);
every(3000, () => Promise.all(cards.slice(0, 8).map(id => call('GET /api/tickets/:id/why', 'GET', `/api/tickets/${id}/why`))), 900);
every(3000, () => Promise.all(cards.map(id => call('GET /api/tickets/:id', 'GET', `/api/tickets/${id}`))), 1250);
// A ticket the window has not read before (the app opens any card of the board, not only the few it keeps): each read is of an id
// no earlier read named, so the front process holds no answer for it and the read must be answered with no pass of the board.
// About 110 reads in the window, so the slowest 1 in 100 is the second slowest, never one stalled read.
let cold = 0;
every(90, () => { const n = (cold++ * 7919 + 13) % 6080, id = `K-${Math.floor(n / 19)}-${n % 19}`; return call('GET /api/tickets/:id (cold)', 'GET', `/api/tickets/${id}`); }, 35);
every(1000, () => call('POST /api/tickets/:id/notes', 'POST', `/api/tickets/${cards[saves % cards.length]}/notes`, JSON.stringify({ text: 'A note saved from the window.', key: `load:${saves++}` })), 700);

// The saves of the window besides a note, each on a tracker that answers after 3 s: a stop sign on and off, a blockers link added and
// taken off, an outcome's place and a Done-when line. Each must be confirmed inside a second.
let flip = 0;
const json = o => JSON.stringify(o);
every(1500, () => { const g = `G-${100 + (flip % 2)}`, on = flip++ % 4 < 2; return call('PUT /api/tickets/:id/sign', 'PUT', `/api/tickets/${g}/sign`, json({ signed: on })); }, 300);
every(2000, async () => { await call('PUT /api/tickets/:id/blockers', 'PUT', '/api/tickets/K-200-1/blockers', json({ add: ['K-200-0'] })); await call('PUT /api/tickets/:id/blockers', 'PUT', '/api/tickets/K-200-1/blockers', json({ remove: ['K-200-0'] })); }, 1100);
every(2000, () => call('PUT /api/outcomes/:id/place', 'PUT', '/api/outcomes/G-5/place', json({ order: 10 + (saves % 5) })), 1700);
let answered = 0;
every(1000, () => { const id = asked[answered++]; return id ? call('POST /api/tickets/:id/answer', 'POST', `/api/tickets/${id}/answer`, json({ round: 1, text: 'Go on.' })) : null; }, 450);
every(1000, () => call('PUT /api/streams/:id/layout/:kind/:item', 'PUT', '/api/streams/m/layout/notes/n1', json({ w: 200 + (saves % 40), h: 80, text: 'a note' })), 550);
every(2000, () => call('POST /api/lanes/:id', 'POST', '/api/lanes/m', json({ mode: flip++ % 2 ? 'live' : 'off' })), 1300);
every(2000, () => call('POST /api/config', 'POST', '/api/config', json({ paused: false })), 1900);
every(2000, () => call('PUT /api/tickets/:id/line', 'PUT', `/api/tickets/${cards[0]}/line`, json({ line: 1 + (saves % 2) })), 800);

setTimeout(() => { console.log(JSON.stringify(samples)); agent.destroy(); process.exit(0); }, Number(windowMs) + 1000);
