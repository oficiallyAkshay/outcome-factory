// The planted press runs against a test engine and a real Chrome: a start record and an end record exist, the tab title and address match
// the recorded ones, the press with the page server stopped ends in the page, and a press that opens a dead tab resets the count.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { chromePath } from '../scripts/chrome.mjs';
import { driveBrowser } from '../src/page-planted-drive.mjs';
import { PLANTED_TICKET, ensurePlanted, plantedPress } from '../src/page-planted.mjs';
import { endPress, pressReport, pressesOf, startPress } from '../src/page-press.mjs';
import { chromeLoad } from '../src/page-chrome.mjs';

const chrome = chromePath();
const APP = `<!doctype html><title>app</title><div data-ticket="${PLANTED_TICKET}"><a data-open-page id="b" href="#">Open page</a></div><script src="/late.js"></script><script>
document.getElementById('b').onclick = async e => { e.preventDefault();
  const post = (p, b) => fetch(p, { method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(r => r.json());
  const r = await post('/api/tickets/${PLANTED_TICKET}/page/press', { round: 1, url: '' });
  await new Promise(ok => setTimeout(ok, 700)); // the app opens the tab, then reports: the browser must stay open until it does
  if (r.ok) await post('/api/tickets/${PLANTED_TICKET}/page/press/end', { press: r.press, loaded: true });
};</script>`;

// A test engine, and a small app in front of it that sends its /api calls to the engine as the engine's own port.
async function rig() {
  const db = open(':memory:');
  ensurePlanted(db);
  const api = createApi(db, { token: 't' }).listen(0, '127.0.0.1');
  await new Promise(r => api.once('listening', r));
  const app = createServer((req, res) => {
    if (req.url === '/late.js') return void setTimeout(() => { res.setHeader('content-type', 'text/javascript'); res.end(''); }, 1500); // the button exists well before the page's script has run
    if (!req.url.startsWith('/api/')) { res.setHeader('content-type', 'text/html'); return res.end(APP); }
    const { origin, referer, ...headers } = req.headers; // the engine takes the call as its own page's
    const up = request({ host: '127.0.0.1', port: api.address().port, path: req.url, method: req.method, headers: { ...headers, host: `127.0.0.1:${api.address().port}` } }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    req.pipe(up);
  }).listen(0, '127.0.0.1');
  await new Promise(r => app.once('listening', r));
  return { db, api, app, appUrl: `http://127.0.0.1:${app.address().port}`, port: api.address().port, close: () => { api.close(); app.close(); } };
}

test('a planted press clicks Open page in a real Chrome and leaves a start record and an end record that match the page', { skip: !chrome && 'no Chrome here' }, async () => {
  const w = await rig();
  try {
    const places = { needs: '/', graph: '/', sheet: '/' };
    const r = await plantedPress(w.db, { drive: a => driveBrowser(a, { appUrl: w.appUrl, places, chrome, timeoutMs: 15_000 }) });
    assert.equal(r.presses, 1);
    const p = pressesOf(w.db).at(-1);
    assert.equal(p.drive, undefined, JSON.stringify(pressesOf(w.db)));
    assert.deepEqual([p.planted, p.place, p.answer, p.result], [true, 'needs', 'ok', 'loaded']);
    assert.ok(p.started && p.ended && p.ended - p.started >= 700, 'the browser stayed open until the end call');
    assert.deepEqual([p.tabTitle, p.tabUrl], ['Press test page', p.recordedUrl]);
  } finally { w.close(); }
});

test('the press with the page server stopped ends in the page within 10 seconds', { skip: !chrome && 'no Chrome here' }, async () => {
  const w = await rig();
  try {
    let up = false, started = 0; // the page server answers only once it has been started again
    const probe = async () => (up ? { ok: true, status: 200 } : { ok: false });
    const r = await plantedPress(w.db, {
      drive: async () => assert.fail('the stopped press is not driven by the app'),
      stopServer: async () => { up = false; },
      pressStopped: async ({ place, ticket, round }) => {
        const s = await startPress(w.db, { ticket, round, place, planted: true, port: w.port, up: probe, startServer: async () => { started++; up = true; } });
        assert.equal(s.ok, true);
        const got = await chromeLoad(chrome)('data:text/html,<title>Press test page</title>', {});
        endPress(w.db, s.press, { result: 'loaded', title: got.title, url: s.url });
      },
    });
    assert.equal(r.stopped, true);
    const p = pressesOf(w.db).at(-1);
    assert.deepEqual([started, p.stoppedServer, p.result, p.ms <= 10_000], [1, true, 'loaded', true]);
    assert.equal(p.tabTitle, 'Press test page');
  } finally { w.close(); }
});

test('a press whose tab is dead resets the count', () => {
  const db = open(':memory:');
  ensurePlanted(db);
  const mk = async () => startPress(db, { ticket: PLANTED_TICKET, round: 1, place: 'needs', planted: true, port: 1, up: async () => ({ ok: true, status: 200 }) });
  return (async () => {
    const a = await mk(); endPress(db, a.press, { result: 'loaded', title: 'Press test page', url: a.url });
    const b = await mk(); endPress(db, b.press, { result: 'loaded', title: 'about:blank', url: 'about:blank' }); // a dead tab
    assert.equal(pressesOf(db).at(-1).result, 'failed');
    assert.match(pressReport(db).rows[0], /failed/);
    assert.equal(pressReport(db).count, 0);
  })();
});

test('a Chrome that dies at its first start is started again and the press goes on', { skip: (!chrome || process.platform === 'win32') && 'no Chrome here' }, async () => {
  const w = await rig(), dir = mkdtempSync(join(tmpdir(), 'of-press-wrap-')), mark = join(dir, 'tried');
  const wrap = join(dir, 'chrome.sh');
  writeFileSync(wrap, `#!/bin/sh\nif [ ! -e '${mark}' ]; then : > '${mark}'; exit 1; fi\nexec '${chrome}' "$@"\n`);
  chmodSync(wrap, 0o755);
  try {
    const r = await plantedPress(w.db, { drive: a => driveBrowser(a, { appUrl: w.appUrl, places: { needs: '/', graph: '/', sheet: '/' }, chrome: wrap, timeoutMs: 15_000 }) });
    assert.ok(existsSync(mark));
    assert.equal(r.presses, 1);
    const p = pressesOf(w.db).at(-1);
    assert.deepEqual([p.drive, p.result], [undefined, 'loaded']);
  } finally { w.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a planted press at the graph opens the question box before it finds the Open page control', { skip: !chrome && 'no Chrome here' }, async () => {
  const w = await rig();
  const html = APP.replace(`<div data-ticket="${PLANTED_TICKET}"><a data-open-page id="b" href="#">Open page</a></div>`,
    `<div id="box"></div><span data-node="${PLANTED_TICKET}" id="n">node</span><script>document.getElementById('n').onclick = () => { document.getElementById('box').innerHTML = '<div data-ticket="${PLANTED_TICKET}"><a data-open-page id="b" href="#">Open page</a></div>'; document.getElementById('b').onclick = window.press; };</script>`)
    .replace("document.getElementById('b').onclick = async e =>", "window.press = async e =>");
  const app = createServer((req, res) => {
    if (req.url === '/late.js') { res.setHeader('content-type', 'text/javascript'); return res.end(''); }
    if (!req.url.startsWith('/api/')) { res.setHeader('content-type', 'text/html'); return res.end(html); }
    const { origin, referer, ...headers } = req.headers;
    const up = request({ host: '127.0.0.1', port: w.port, path: req.url, method: req.method, headers: { ...headers, host: `127.0.0.1:${w.port}` } }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    req.pipe(up);
  }).listen(0, '127.0.0.1');
  await new Promise(r => app.once('listening', r));
  try {
    const appUrl = `http://127.0.0.1:${app.address().port}`;
    const r = await plantedPress(w.db, { drive: a => driveBrowser({ ...a, place: 'graph' }, { appUrl, places: { needs: '/', graph: '/', sheet: '/' }, chrome, timeoutMs: 15_000 }) });
    assert.equal(r.presses, 1);
    assert.equal(pressesOf(w.db).at(-1).result, 'loaded', JSON.stringify(pressesOf(w.db)));
  } finally { w.close(); app.close(); }
});
