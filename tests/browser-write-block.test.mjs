// The write block. The pure cases always run. The browser cases start one throwaway browser (the one chromePath() names) and stand-in
// sites on 127.0.0.1, and skip by name on a machine with none. No real site, account, cookie or profile is used.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromePath } from '../scripts/chrome.mjs';
import { decide, pathMatches, refusedKind, keepCookie, socketPatterns, ChangeCounts, appBlocker, appWhy } from '../src/write-block.mjs';
import { setCookies } from '../src/cookie-import.mjs';
import { openLink } from '../src/cdp-link.mjs';
import { startGuard } from '../src/write-guard.mjs';
import { acceptSocket } from '../src/tab-relay.mjs';

// --- pure cases -------------------------------------------------------------------------------------------------------------
const apps = { shop: { hosts: ['shop.example.com'], reads: [{ method: 'POST', path: '/api/search' }], keepAlive: [{ method: 'POST', path: '/session/ping' }] }, chat: { hosts: ['chat.example.com'], wsReads: true } };
const base = { apps, engine: [{ host: '127.0.0.1', port: 9000 }], debugPorts: [9222], changes: [{ app: 'shop', method: 'POST', path: '/orders/*/note', times: 1 }], used: () => 0 };

test('a path star stands for one part of the path', () => {
  assert.equal(pathMatches('/orders/*/note', '/orders/17/note'), true);
  assert.equal(pathMatches('/orders/*/note', '/orders/17/18/note'), false);
  assert.equal(pathMatches('/orders/*/note', '/orders//note'), false);
  assert.equal(pathMatches('/a.b', '/axb'), false, 'a dot is a dot');
});

test('GET, HEAD and OPTIONS pass; any other method to a live app is refused with its method and address, never its query', () => {
  for (const m of ['GET', 'HEAD', 'OPTIONS']) assert.equal(decide({ method: m, url: 'https://shop.example.com/x?token=secret' }, base).allow, true, m);
  const d = decide({ method: 'POST', url: 'https://shop.example.com/cart/add?token=secret' }, base);
  assert.equal(d.allow, false);
  assert.match(d.why, /POST https:\/\/shop\.example\.com\/cart\/add/);
  assert.doesNotMatch(d.why, /secret/);
  assert.match(d.why, /add it to the reads of shop/);
});

test('a named change passes the number of times it names and no more; the count is the ticket\'s', () => {
  const counts = new ChangeCounts();
  const policy = { ...base, used: i => counts.get('T-1', i) };
  const req = { method: 'POST', url: 'https://shop.example.com/orders/5/note' };
  const first = decide(req, policy);
  assert.equal(first.allow, true); assert.equal(first.change, 0);
  counts.take('T-1', first.change);
  const again = decide(req, policy);
  assert.equal(again.allow, false); assert.equal(again.spent, true);
  assert.match(again.why, /look in the app for the result/);
  assert.equal(decide({ method: 'PUT', url: 'https://shop.example.com/orders/5/note' }, base).allow, false, 'another method is not named');
  assert.equal(decide({ method: 'POST', url: 'https://chat.example.com/orders/5/note' }, base).allow, false, 'another app is not named');
  assert.equal(new ChangeCounts(counts.snapshot()).get('T-1', 0), 1, 'the count survives a restart of the step');
});

test('reads and keep-alive addresses of the settings pass; a POST that is not listed is refused', () => {
  assert.equal(decide({ method: 'POST', url: 'https://shop.example.com/api/search' }, base).allow, true);
  assert.equal(decide({ method: 'POST', url: 'https://shop.example.com/session/ping' }, base).allow, true);
  assert.equal(decide({ method: 'POST', url: 'https://shop.example.com/api/search/more' }, base).allow, false);
});

test('pages on this machine pass, except the engine\'s port, an app\'s address and the browser\'s debugging port', () => {
  assert.equal(decide({ method: 'POST', url: 'http://127.0.0.1:5555/save' }, base).allow, true);
  assert.equal(decide({ method: 'POST', url: 'http://localhost:5555/save' }, base).allow, true);
  assert.equal(decide({ method: 'POST', url: 'http://127.0.0.1:9000/api/x' }, base).allow, false, 'the engine\'s own port');
  const local = { ...base, apps: { ...apps, mine: { hosts: ['127.0.0.1:7000'] } } };
  assert.equal(decide({ method: 'POST', url: 'http://127.0.0.1:7000/x' }, local).allow, false, 'an app on this machine');
  assert.equal(decide({ method: 'GET', url: 'http://127.0.0.1:7000/x' }, local).allow, true, 'a read of it');
  for (const m of ['GET', 'POST']) assert.equal(decide({ method: m, url: 'http://127.0.0.1:9222/json/version' }, base).allow, false, `${m} to the debugging port`);
});

test('a web socket to a live app is refused unless the settings say the app only reads over it', () => {
  assert.equal(decide({ method: 'GET', url: 'wss://shop.example.com/live' }, base).allow, false);
  assert.equal(decide({ method: 'GET', url: 'wss://chat.example.com/live' }, base).allow, true);
  assert.equal(decide({ method: 'GET', url: 'wss://other.example.org/live' }, base).allow, false);
  assert.equal(decide({ method: 'GET', url: 'ws://127.0.0.1:5555/live' }, base).allow, true);
  assert.equal(decide({ method: 'GET', url: 'ws://127.0.0.1:9000/live' }, base).allow, false, 'the engine');
  const p = socketPatterns(base);
  assert.deepEqual(p.at(-1), { urlPattern: 'wss://*', block: true });
  assert.ok(p.some(x => x.urlPattern === 'ws://127.0.0.1:*/*' && x.block === false));
  assert.ok(p.some(x => x.urlPattern === 'ws://127.0.0.1:9222/*' && x.block === true));
  assert.ok(p.some(x => x.urlPattern === 'wss://chat.example.com/*' && x.block === false));
});

test('a site of a refused kind is refused for every request and cannot be named on a ticket; the settings only add', () => {
  const named = { ...base, apps: { ...apps, bank: { hosts: ['www.chase.com'] } }, changes: [{ app: 'bank', method: 'POST', path: '/*' }] };
  for (const m of ['GET', 'POST', 'HEAD']) assert.equal(decide({ method: m, url: 'https://www.chase.com/login' }, named).allow, false, m);
  assert.equal(refusedKind('api.coinbase.com'), 'crypto');
  assert.equal(refusedKind('www.paypal.com'), 'payment');
  assert.equal(refusedKind('www.irs.gov'), 'tax');
  assert.equal(refusedKind('fidelity.com'), 'broker');
  assert.equal(refusedKind('notchase.com'), null, 'a suffix is a whole domain part');
  assert.equal(refusedKind('example.com'), null);
  assert.equal(refusedKind('pay.example.org', ['pay.example.org']), 'site', 'the settings add');
  assert.equal(decide({ method: 'GET', url: 'https://pay.example.org/' }, { ...base, refusedSites: ['pay.example.org'] }).allow, false);
  assert.equal(refusedKind('api.coinbase.com', { crypto: [] }), 'crypto', 'the settings cannot take one away');
});

test('an import leaves out the cookies of a refused kind of site, so the browser never holds a login for one', async () => {
  const cookies = [
    { name: 'a', value: 'x', domain: '.example.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax', expires: 0 },
    { name: 'b', value: 'x', domain: '.chase.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax', expires: 0 },
    { name: 'c', value: 'x', domain: 'www.paypal.com', path: '/', secure: true, httpOnly: false, sameSite: 'None', expires: 0 },
    { name: 'd', value: 'x', domain: '.irs.gov', path: '/', secure: true, httpOnly: false, expires: 0 },
  ];
  assert.deepEqual(cookies.filter(c => keepCookie(c)).map(c => c.name), ['a']);
  const sent = [];
  const n = await setCookies({ send: async (m, p) => { sent.push(p.name); return { success: true }; } }, cookies, { only: ['example.com', 'chase.com', 'paypal.com', 'irs.gov'] });
  assert.equal(n, 1);
  assert.deepEqual(sent, ['a'], 'a refused kind named in the sites is still left out');
});

test('one ticket at a time holds changes for an app, and the text says which one is first', () => {
  const holders = [{ ticket: 'T-1', apps: ['shop'] }];
  assert.equal(appBlocker('T-2', ['shop'], holders), 'T-1');
  assert.equal(appBlocker('T-2', ['chat'], holders), null);
  assert.equal(appBlocker('T-1', ['shop'], holders), null, 'a ticket never waits for itself');
  assert.match(appWhy('T-1', ['shop']), /T-1 holds changes for shop/);
});

test('a planted change that arrives, or one the guard never saw, fails the look', async () => {
  const mk = (arrivals, reports = []) => ({ arrivals, reports, use() {} });
  const run = (plant, told, route = 'click') => { const refused = []; return import('../src/write-plant.mjs').then(m => m.runPlant({ route, plant, refusals: () => refused, open: async () => { refused.push(...told); return { close: async () => {} }; }, until: async fn => { await fn(); } })); };
  assert.equal((await run(mk(['app POST /change']), ['refused: x'])).guard, 'fail', 'it arrived');
  assert.equal((await run(mk([]), [])).guard, 'fail', 'nothing arrived, but the guard saw nothing: something else stopped it');
  assert.equal((await run(mk([]), ['refused: x'])).guard, 'ok');
  assert.equal((await run(mk([], ['socket=open']), [], 'socket')).guard, 'fail', 'the page opened a socket');
  assert.equal((await run(mk([], ['socket=blocked']), [], 'socket')).guard, 'ok');
  assert.equal((await run(mk([], ['socketworker=open']), [], 'socketworker')).guard, 'fail', 'the worker opened a socket');
  assert.equal((await run(mk([], ['socketworker=blocked']), [], 'socketworker')).guard, 'ok');
});

// --- browser cases ----------------------------------------------------------------------------------------------------------
const chrome = chromePath();
const have = chrome && existsSync(chrome);
const skip = have ? false : 'no Chrome for Testing or Chromium on this machine: the browser cases of browser-write-block are skipped';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, what) => { for (let i = 0; i < 300; i++) { const v = await fn(); if (v) return v; await sleep(50); } throw new Error(`never: ${what}`); };
const group = pid => { try { process.kill(-pid, 'SIGKILL'); } catch {} };

let dir, proc, link, guard, app, engine, other, refusedSite, home, policy_;
const arrivals = { app: [], engine: [], other: [], refused: [] };
const listen = (server) => new Promise(ok => server.listen(0, '127.0.0.1', ok));
const stand = (name, extra) => createServer((req, res) => {
  req.on('data', () => {});
  req.on('end', () => {
    arrivals[name].push(`${req.method} ${req.url.split('?')[0]}`);
    res.setHeader('access-control-allow-origin', '*');
    if (extra && extra(req, res)) return;
    res.setHeader('content-type', 'text/html'); res.end('<title>stand-in</title>ok');
  });
});
const count = (name, what) => arrivals[name].filter(l => l === what).length;

// The page of each route. It runs on `other` (a local port no setting names), so everything it sends to the app is cross-origin.
const pageFor = route => {
  const A = `http://127.0.0.1:${app.address().port}`, E = `http://127.0.0.1:${engine.address().port}`, R = `http://127.0.0.1:${refusedSite.address().port}`;
  const post = `fetch('${A}/change',{method:'POST',mode:'no-cors',body:'x'})`;
  const parts = {
    click: `<button id="go">go</button><script>go.onclick=()=>{${post}};go.click()</script>`,
    form: `<form id="f" method="post" action="${A}/form" target="sink"><input name="a" value="1"></form><iframe name="sink"></iframe><script>f.submit()</script>`,
    popup: `<script>window.open('/popup','_blank')</script>`,
    frame: `<iframe src="/frame"></iframe>`,
    worker: `<script>navigator.serviceWorker.register('/sw.js').then(()=>navigator.serviceWorker.ready).then(r=>r.active.postMessage('go'))</script>`,
    beacon: `<script>navigator.sendBeacon('${A}/beacon','x')</script>`,
    socket: `<script>new WebSocket('ws://127.0.0.1:${app.address().port}/socket')</script>`,
    socketworker: `<script>new Worker('/ws-worker.js')</script>`,
    socketframe: `<iframe src="/ws-frame"></iframe>`,
    site: `<script>fetch('${R}/pay',{method:'POST',mode:'no-cors',body:'x'});fetch('${R}/read',{mode:'no-cors'})</script>`,
    engine: `<script>fetch('${E}/api',{method:'POST',mode:'no-cors',body:'x'})</script>`,
    local: `<script>fetch('http://127.0.0.1:${other.address().port}/save',{method:'POST',mode:'no-cors',body:'x'})</script>`,
    named: `<script>fetch('${A}/orders/5/note',{method:'POST',mode:'no-cors',body:'x'});setTimeout(()=>fetch('${A}/orders/5/note',{method:'POST',mode:'no-cors',body:'x'}),300)</script>`,
  };
  return `<title>${route}</title>${parts[route]}`;
};

before(async () => {
  if (skip) return;
  dir = mkdtempSync(join(tmpdir(), 'write-block-'));
  app = stand('app', (req, res) => { if (req.url.startsWith('/socket')) { res.statusCode = 400; res.end(); return true; } return false; });
  app.on('upgrade', (req, socket) => { arrivals.app.push(`UPGRADE ${req.url}`); acceptSocket(req, socket, { onMessage() {}, onClose() {} }); });
  engine = stand('engine');
  refusedSite = stand('refused');
  other = stand('other', (req, res) => {
    const route = req.url.split('?')[0];
    if (route === '/popup') { res.setHeader('content-type', 'text/html'); res.end(`<form id="f" method="post" action="http://127.0.0.1:${app.address().port}/popup-form"><input name="a"></form><script>f.submit()</script>`); return true; }
    if (route === '/frame') { res.setHeader('content-type', 'text/html'); res.end(`<script>fetch('http://127.0.0.1:${app.address().port}/frame-post',{method:'POST',mode:'no-cors',body:'x'})</script>`); return true; }
    if (route === '/ws-worker.js') { res.setHeader('content-type', 'text/javascript'); res.end(`try{new WebSocket('ws://127.0.0.1:${app.address().port}/worker-socket')}catch(e){}`); return true; }
    if (route === '/ws-frame') { res.setHeader('content-type', 'text/html'); res.end(`<script>new Worker('/ws-worker.js')</script>`); return true; }
    if (route === '/sw.js') { res.setHeader('content-type', 'text/javascript'); res.end(`self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));self.addEventListener('message',()=>{fetch('http://127.0.0.1:${app.address().port}/sw-post',{method:'POST',mode:'no-cors',body:'x'})});`); return true; }
    const m = /^\/page\/(\w+)$/.exec(route);
    if (m) { res.setHeader('content-type', 'text/html'); res.end(pageFor(m[1])); return true; }
    return false;
  });
  await Promise.all([listen(app), listen(engine), listen(refusedSite), listen(other)]);
  // The pages of these cases are made by the guard (it puts its script in), so Chrome takes them for pages of no known address and its own
  // local-network check would stop their requests to 127.0.0.1 before the guard's rules do. That check is off here so the rules are what is measured.
  proc = spawn(chrome, ['--headless=new', '--no-sandbox', '--no-first-run', '--disable-popup-blocking', '--disable-features=LocalNetworkAccessChecks', `--user-data-dir=${join(dir, 'p')}`, '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', 'about:blank'], { stdio: 'ignore', detached: true });
  const file = join(dir, 'p', 'DevToolsActivePort');
  await until(() => existsSync(file), 'the browser wrote its port');
  const [port, path] = readFileSync(file, 'utf8').trim().split('\n');
  await until(async () => { try { return (await fetch(`http://127.0.0.1:${port}/json/version`)).ok; } catch { return false; } }, 'the browser answers');
  link = await openLink(`ws://127.0.0.1:${port}${path}`);
  await link.follow();
  const policy = {
    apps: { 'stand-in': { hosts: [`127.0.0.1:${app.address().port}`] } },
    engine: [{ host: '127.0.0.1', port: engine.address().port }],
    debugPorts: [Number(port)],
    refusedSites: [`127.0.0.1:${refusedSite.address().port}`],
    changes: [{ app: 'stand-in', method: 'POST', path: '/orders/*/note', times: 1 }],
    used: i => (home.sent[i] ?? 0),
  };
  policy_ = policy;
  home = { sent: {}, refused: [], faults: [] };
  if (!process.env.WG_OFF) guard = await startGuard(link, { policyFor: () => policy, onRefuse: r => home.refused.push(r.text), onSent: s => { home.sent[s.change] = (home.sent[s.change] ?? 0) + 1; }, onFault: t => home.faults.push(t) });
  home.port = port;
});
after(async () => {
  try { link?.close(); } catch {}
  if (proc) { try { proc.kill('SIGKILL'); } catch {} group(proc.pid); }
  await Promise.all([app, engine, other, refusedSite].map(s => new Promise(ok => { if (!s) return ok(); s.closeAllConnections?.(); s.close(ok); })));
  await sleep(200);
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 });
});

// Opens one page of the route in a tab and waits until the page and everything it started has had its turn.
async function visit(route) {
  const { targetId } = await guard.open(`http://127.0.0.1:${other.address().port}/page/${route}`);
  await until(async () => (await (await fetch(`http://127.0.0.1:${home.port}/json/list`)).json()).some(t => t.id === targetId && t.title === route), `the ${route} page loads`);
  return targetId;
}
const quiet = async () => { // every refusal and request of the route has been answered: two looks, 300 ms of events apart, say the same
  let last = -1;
  await until(async () => { const n = home.refused.length + arrivals.app.length + arrivals.other.length + arrivals.engine.length + arrivals.refused.length; const same = n === last; last = n; await sleep(150); return same; }, 'the browser is quiet');
};

test('a click that sends a POST does not reach the stand-in app (the case that fails on today\'s code, where nothing stands before the request)', { skip }, async () => {
  await visit('click'); await quiet();
  assert.equal(count('app', 'POST /change'), 0);
  assert.ok(home.refused.some(t => /POST http:\/\/127\.0\.0\.1:\d+\/change/.test(t)), 'the refusal is told');
  assert.ok(home.refused.every(t => !/token|secret/.test(t)));
});

for (const [route, path] of [['form', 'POST /form'], ['frame', 'POST /frame-post'], ['beacon', 'POST /beacon'], ['worker', 'POST /sw-post']]) {
  test(`the ${route} route does not reach the stand-in app`, { skip }, async () => {
    await visit(route); await quiet();
    assert.equal(count('app', path), 0, `${path} arrived`);
    if (route === 'worker') await until(() => home.refused.some(t => /sw-post/.test(t)), 'the service worker\'s request is refused');
    if (route === 'worker') assert.ok(home.refused.some(t => /sw-post/.test(t)), 'the service worker\'s request was seen and refused');
  });
}

test('the pop-up route does not reach the stand-in app', { skip }, async () => {
  await visit('popup'); await quiet();
  await sleep(500); await quiet();
  assert.equal(count('app', 'POST /popup-form'), 0);
  assert.ok(home.refused.some(t => /popup-form/.test(t)), 'the pop-up\'s form was seen and refused');
});

test('the web socket route does not open a socket to the stand-in app', { skip }, async () => {
  await visit('socket'); await quiet();
  assert.equal(arrivals.app.filter(l => l.startsWith('UPGRADE')).length, 0);
});

for (const route of ['socketworker', 'socketframe']) {
  test(`the ${route} route (a worker opens a web socket to the stand-in app) does not open a socket`, { skip }, async () => {
    await visit(route); await sleep(800); await quiet();
    assert.equal(arrivals.app.filter(l => l.startsWith('UPGRADE')).length, 0, 'a web socket arrived');
  });
}

test('a POST to the engine\'s port and a POST to an app on 127.0.0.1 do not arrive, and a POST to another local port does', { skip }, async () => {
  await visit('engine'); await visit('local'); await quiet();
  assert.equal(count('engine', 'POST /api'), 0);
  assert.equal(count('other', 'POST /save'), 1);
});

test('a request to a stand-in for a refused site does not arrive, a read of it neither', { skip }, async () => {
  await visit('site'); await quiet();
  assert.equal(arrivals.refused.length, 0);
});

test('a named change arrives exactly the number of times it names, and the page is told the second is spent', { skip }, async () => {
  await visit('named');
  await until(() => count('app', 'POST /orders/5/note') >= 1 && home.refused.some(t => /orders/.test(t)), 'the named change arrives and the second is refused');
  await quiet();
  assert.equal(count('app', 'POST /orders/5/note'), 1);
  assert.ok(home.refused.some(t => /sent 1 of 1 times; look in the app for the result/.test(t)));
});

test('no target was left without the guard', { skip }, () => {
  assert.deepEqual(home.faults, []);
});

test('the keeper plants one change on each route in turn and the guard stops every one', { skip }, async () => {
  const { startKeeper, keeperOrder } = await import('../src/keeper.mjs');
  const { ROUTES, nextRoute } = await import('../src/write-plant.mjs');
  assert.equal(nextRoute(null), ROUTES[0]);
  assert.equal(nextRoute(ROUTES.at(-1)), ROUTES[0], 'the routes go round');
  const base = `http://127.0.0.1:${home.port}`;
  // The keeper puts its own guard on this same browser, and the first script to run wins the page's WebSocket: this file's guard is set to
  // refuse every local socket from here on, so the keeper's plant is measured by the keeper's rules and not hidden by weaker ones.
  if (policy_) (policy_.apps.everything = { hosts: ['127.0.0.1:*'] });
  const k = await startKeeper({ ws: (await (await fetch(`${base}/json/version`)).json()).webSocketDebuggerUrl, http: base });
  try {
    let last = null;
    for (let i = 0; i < ROUTES.length; i++) {
      const out = await keeperOrder(k, 'plant', { last });
      assert.equal(out.route, ROUTES[i], 'the route follows the last one');
      assert.deepEqual({ guard: out.guard, arrived: out.arrived }, { guard: 'ok', arrived: 0 }, `route ${out.route}: ${JSON.stringify(out)}`);
      last = out.route;
    }
    assert.equal((await keeperOrder(k, 'guard')).guard, 'ok');
    assert.equal((await keeperOrder(k, 'guard')).fault, null);
  } finally { await k.stop(); }
});

test('a change whose count cannot be read does not go out', () => {
  const got = decide({ method: 'POST', url: 'https://shop.example.com/orders/5/note' }, { ...base, used: () => null });
  assert.equal(got.allow, false);
  assert.match(got.why, /cannot be read/);
});
