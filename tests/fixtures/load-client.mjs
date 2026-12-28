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
// The app has read the pages of the board before the window it measures: the front process holds each page it has been asked for, so
// one untimed pass of the pages stands for the reads the app made before.
const warm = async () => { for (let off = 0; ; off += 500) { const total = await new Promise(ok => { const q = request(base + `/api/tickets?limit=500&offset=${off}`, { agent, headers }, r => { r.resume(); r.on('end', () => ok(Number(r.headers['x-total-count'] ?? 0))); }); q.on('error', () => ok(0)); q.end(); }); if (!total || off + 500 >= total) break; } };
await warm();
await new Promise(r => setTimeout(r, 1500));
const t0 = performance.now();
const samples = [];

const call = (route, method, path, body) => new Promise(ok => {
  const start = performance.now();
  const done = r => { samples.push([route, Math.round(start - t0), Math.round((performance.now() - start) * 10) / 10]); ok(r); };
  const q = request(base + path, { agent, method, headers }, r => {
    r.resume();
    r.on('end', () => done(Number(r.headers['x-total-count'] ?? 0)));
    r.on('error', () => done(0));
  });
  q.on('error', () => done(0));
  q.end(body);
});

const stopAt = t0 + Number(windowMs);
const every = (ms, fn) => { const run = async () => { if (performance.now() < stopAt) await fn(); }; const t = setInterval(run, ms); setTimeout(() => clearInterval(t), Number(windowMs)); run(); };
let saves = 0;

every(100, () => call('GET /api/version', 'GET', '/api/version'));
every(3000, async () => {
  const pages = (async () => { for (let off = 0; ; off += 500) { const total = await call('GET /api/tickets (500)', 'GET', `/api/tickets?limit=500&offset=${off}`); if (!total || off + 500 >= total) break; } })();
  await Promise.all([pages,
    call('GET /api/lanes', 'GET', '/api/lanes'), call('GET /api/next', 'GET', '/api/next'), call('GET /api/runs (200)', 'GET', '/api/runs?limit=200'),
    call('GET /api/stats', 'GET', '/api/stats'), call('GET /api/questions (open)', 'GET', '/api/questions?state=open&limit=1000')]);
});
every(3000, () => Promise.all(cards.map(id => call('GET /api/tickets/:id', 'GET', `/api/tickets/${id}`))));
every(1000, () => call('POST /api/tickets/:id/notes', 'POST', `/api/tickets/${cards[saves % cards.length]}/notes`, JSON.stringify({ text: 'A note saved from the window.', key: `load:${saves++}` })));

setTimeout(() => { console.log(JSON.stringify(samples)); agent.destroy(); process.exit(0); }, Number(windowMs) + 1000);
