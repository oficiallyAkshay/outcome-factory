// The Sign in with Google parts that a stand-in driver hid (AST-4936): a real Chrome for Testing, two local sites on two hosts, the real tab
// driver and the real keeper. Skipped where no Chrome for Testing is installed. Made-up values only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer as createTlsServer } from 'node:https';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tabDriver } from '../src/google-tab.mjs';
import { startKeeper, keeperOrder, KEEPER_VERSION } from '../src/keeper.mjs';
import { browserGoogle, proveTakeOut, GOOGLE_SITES } from '../src/sign-in-live.mjs';
import { ensureKeeper, recordFile } from '../src/signed-in-browser.mjs';
import { chromeFor, startChrome, startSites } from './helpers-real-chrome.mjs';

const chrome = chromeFor();
const real = { skip: chrome ? false : 'no Chrome for Testing here' };
let port = 19400 + (process.pid % 300);

test('a sign-in that moves to another site and back works in a real Chrome', real, async () => {
  const c = await startChrome(chrome, port++), s = await startSites();
  try {
    const settings = { address: s.address, hosts: ['127.0.0.1', 'localhost'], signedIn: 'APP-IN' };
    const tab = await tabDriver(c.http, settings, { ms: 40_000 });
    await tab.driver.open(s.address);
    assert.equal(await tab.driver.press('google'), true);
    await tab.driver.wait(1500);
    assert.match((await tab.driver.snapshot()).url, /localhost/);
    assert.equal(await tab.driver.press('allow'), true);
    await tab.driver.wait(1500);
    assert.match((await tab.driver.snapshot()).text, /APP-IN/);
    await tab.close();
  } finally { await c.stop(); s.close(); }
});

test('a page that gives no answer ends the sign-in with its reason, not after the whole limit', real, async () => {
  const c = await startChrome(chrome, port++);
  const hung = createServer((_q, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<body>hi<script>setTimeout(() => { for (;;) {} }, 200)</script></body>'); });
  await new Promise(ok => hung.listen(0, '127.0.0.1', ok));
  try {
    const address = `http://127.0.0.1:${hung.address().port}/`;
    const tab = await tabDriver(c.http, { address }, { ms: 60_000, callMs: 1500, firstMs: 500 });
    await tab.driver.open(address);
    const t0 = Date.now();
    await assert.rejects(() => tab.driver.snapshot(), /gave no answer/);
    assert.ok(Date.now() - t0 < 15_000, `ended after ${Date.now() - t0} ms`);
    await tab.close();
  } finally { hung.closeAllConnections?.(); hung.close(); await c.stop(); }
});

test('the real keeper takes a Google cookie out, and proves it with one harmless cookie first', real, async () => {
  const c = await startChrome(chrome, port++);
  const ws = (await (await fetch(`${c.http}/json/version`)).json()).webSocketDebuggerUrl;
  const keeper = await startKeeper({ ws, http: c.http });
  try {
    const order = (k, name, body) => keeperOrder(k, name, body);
    const exp = Math.floor(Date.now() / 1000) + 600;
    await order(keeper, 'cookies', { cookies: [{ name: 'SID', value: 'made-up', domain: '.google.com', path: '/', secure: true, expires: exp }, { name: 'sess', value: 'made-up', domain: '127.0.0.1', path: '/', expires: exp }] });
    const out = await order(keeper, 'dropCookies', { sites: GOOGLE_SITES });
    assert.deepEqual([out.left, out.dropped], [0, 1]);
    assert.deepEqual(await proveTakeOut(keeper, order), { ok: true });
    // The app's own cookie stays.
    const again = await order(keeper, 'dropCookies', { sites: ['127.0.0.1'] });
    assert.equal(again.dropped, 1);
  } finally { await keeper.stop(); await c.stop(); }
});

test('a keeper that cannot take the probe cookie out loads no Google login', async () => {
  const calls = [];
  const order = async (_k, name) => { calls.push(name); if (name === 'dropCookies') throw new Error('no such order'); return {}; };
  let read = 0;
  const r = await browserGoogle({ apps: { a: { address: 'https://app.example/' } } }, 'a', {
    start: async () => ({ ok: true, cdpUrl: 'x' }), keeper: async () => ({}), order, read: async () => { read++; return []; }, drive: async () => { throw new Error('never opened'); },
  });
  assert.equal(r.ok, false); assert.match(r.reason, /cannot take a Google login out/);
  assert.equal(read, 0, 'the Google login was never read');
  assert.ok(!calls.slice(0, 1).includes('dropCookies') && calls.filter(n => n === 'cookies').length === 1, 'only the probe cookie was loaded');
});

test('a keeper that answers left 0 with nothing dropped is not proof', async () => {
  const order = async (_k, name) => (name === 'dropCookies' ? { left: 0 } : {});
  assert.equal((await proveTakeOut({}, order)).ok, false);
});

test('a Google login that cannot be taken out ends the browser before the answer returns', async () => {
  const seen = [];
  const order = async (_k, name, body) => { seen.push(name); if (name === 'dropCookies') { return body.sites && seen.filter(n => n === 'dropCookies').length === 1 ? { left: 0, dropped: 1 } : { left: 3, dropped: 0 }; } return {}; };
  const ended = [];
  const driver = { open: async () => {}, wait: async () => {}, snapshot: async () => ({ url: 'https://app.example/', text: 'MARK', accounts: [], permissions: [] }), press: async () => true };
  const r = await browserGoogle({ apps: { a: { address: 'https://app.example/', signedIn: 'MARK' } } }, 'a', {
    start: async () => ({ ok: true, cdpUrl: 'x' }), keeper: async () => ({}), order,
    read: async () => [{ name: 'SID', domain: '.google.com' }], drive: async () => ({ driver, close: async () => { ended.push('tab'); } }),
    end: b => { ended.push('browser'); assert.ok(b.apps); return true; }, waitMs: 0,
  });
  assert.equal(r.stuck, true);
  assert.deepEqual(ended, ['tab', 'browser']);
});

test('a keeper of another version is replaced once no run uses it, and kept while one does', async () => {
  const home = mkdtempSync(join(tmpdir(), 'of-keeper-version-'));
  const old = spawn('sleep', ['30']);
  try {
    const browser = { port: 9999, profileDir: join(home, 'b', 'profile') };
    mkdirSync(join(home, 'b'), { recursive: true });
    const file = recordFile(browser, home);
    writeFileSync(file, JSON.stringify({ pid: process.pid, keeper: { pid: old.pid, control: 1, token: 't', version: 'older' } }));
    const fetchImpl = async () => ({ json: async () => ({ webSocketDebuggerUrl: 'ws://x' }) });
    const base = { home, fetchImpl, ps: () => 'node keeper.mjs', stepMs: 10, kill: (pid, sig) => process.kill(pid, sig) };
    const started = [];
    const startKeeper = a => { started.push(a); writeFileSync(file, JSON.stringify({ pid: process.pid, keeper: { pid: process.pid, control: 2, token: 'u', version: KEEPER_VERSION } })); };
    // In use: kept.
    const kept = await ensureKeeper(browser, { ...base, startKeeper, order: async () => ({ runs: 1 }) });
    assert.equal(kept.version, 'older'); assert.equal(started.length, 0);
    // An older keeper with no `busy` order and a tab it owns: kept.
    assert.equal((await ensureKeeper(browser, { ...base, startKeeper, order: async (_k, n) => { if (n === 'busy') throw new Error('no such order'); return { owned: ['t1'] }; } })).version, 'older');
    // The oldest keeper answers `owned` with true: it is judged by the notes in the runs folder, kept while one is there.
    const oldest = async (_k, n) => { if (n === 'busy') throw new Error('no such order'); return { owned: true }; };
    mkdirSync(join(home, 'b', 'runs'), { recursive: true }); writeFileSync(join(home, 'b', 'runs', 'r1.json'), JSON.stringify({ run: 'r1' }));
    assert.equal((await ensureKeeper(browser, { ...base, startKeeper, order: oldest })).version, 'older'); assert.equal(started.length, 0);
    rmSync(join(home, 'b', 'runs'), { recursive: true });
    // Free: replaced, and the old process is gone.
    const fresh = await ensureKeeper(browser, { ...base, startKeeper, order: oldest });
    assert.equal(fresh.version, KEEPER_VERSION); assert.equal(started.length, 1);
    assert.notEqual(old.exitCode === null && old.signalCode === null, true);
    // The same version: kept with no start.
    assert.equal((await ensureKeeper(browser, { ...base, startKeeper, order: async () => { throw new Error('not asked'); } })).version, KEEPER_VERSION);
    assert.equal(started.length, 1);
    assert.ok(readFileSync(file, 'utf8').includes(KEEPER_VERSION));
  } finally { try { old.kill('SIGKILL'); } catch {} rmSync(home, { recursive: true, force: true }); }
});

// A response whose page moved on is cancelled by the browser: the guard must not end the browser for it, and a real fault still does.
async function responseFault(message) {
  const handlers = new Map(), faults = [];
  const link = { on: (n, f) => handlers.set(n, f), send: async m => { if (m === 'Fetch.getResponseBody') throw new Error(message); return {}; } };
  const { startGuard } = await import('../src/write-guard.mjs');
  await startGuard(link, { policyFor: () => ({}), onFault: t => faults.push(t) });
  await handlers.get('Fetch.requestPaused')({ requestId: 'r', resourceType: 'Document', responseStatusCode: 200, responseHeaders: [{ name: 'content-type', value: 'text/html' }], request: { url: 'http://127.0.0.1/', method: 'GET' } }, 's');
  return faults;
}
test('a response of a page that moved on is no guard fault, and a real fault still is', async () => {
  assert.deepEqual(await responseFault('Invalid InterceptionId.'), []);
  assert.equal((await responseFault('boom')).length, 1);
});

test('a page that redirects at once does not end the real browser', real, async () => {
  const c = await startChrome(chrome, port++), s = await startSites();
  const ws = (await (await fetch(`${c.http}/json/version`)).json()).webSocketDebuggerUrl;
  const keeper = await startKeeper({ ws, http: c.http, chromePid: c.pid, dir: c.dir });
  const fast = createServer((q, res) => { if (q.url === '/') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<body><script>location.replace('http://localhost:${s.appPort}/home')</script></body>`); } else { res.writeHead(302, { location: `http://localhost:${s.appPort}/home` }); res.end(); } });
  await new Promise(ok => fast.listen(0, '127.0.0.1', ok));
  try {
    for (let i = 0; i < 5; i++) {
      const { id } = await keeperOrder(keeper, 'register', { runId: `r${i}` }).then(() => ({ id: i }));
      const tab = await tabDriver(`http://127.0.0.1:${keeper.relay}/${(await keeperOrder(keeper, 'register', { runId: `r${i}` })).key}`, { address: `http://127.0.0.1:${fast.address().port}/` }, { ms: 20_000 }).catch(() => null);
      await tab?.driver.open(`http://127.0.0.1:${fast.address().port}/`).catch(() => {});
      await tab?.close();
      void id;
    }
    assert.equal((await keeperOrder(keeper, 'guard')).fault, null);
    assert.ok((await fetch(`${c.http}/json/version`)).ok, 'the browser stays up');
  } finally { fast.closeAllConnections?.(); fast.close(); s.close(); await keeper.stop(); await c.stop(); }
});

// A live host holds its posts (the keeper's write block). Google's account chooser and consent are posts, as is an answer an app takes as a
// post: a made-up certificate and names that this Chrome alone sends to 127.0.0.1 stand for them. No other name resolves.
test('real Chrome: the posts of the Google chooser, the consent and the app\'s own sign-in go out during the sign-in, and never before or after it', real, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'of-google-posts-'));
  const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=stand-in'], { stdio: 'ignore' });
  const posts = [];
  let at = '';
  const server = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    const host = String(req.headers.host).split(':')[0], path = req.url.split('?')[0];
    if (req.method === 'POST') posts.push(`${host}${path}`);
    const page = html => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<!doctype html><body>${html}</body>`); };
    const move = (to, head = {}) => { res.writeHead(303, { location: to, ...head }); res.end(); };
    const form = (action, inner) => `<form method="post" action="${action}">${inner}</form>`;
    if (host === 'accounts.google.com') {
      if (path === '/chooser') return req.method === 'POST' ? move('/consent') : page(`Choose an account ${form('/chooser', '<button data-identifier="person-0">person-0</button>')}`);
      if (path === '/consent') return req.method === 'POST' ? move(`${at}/callback`) : page(`shop wants to access your Google Account<ul><li>See your primary Google Account email address</li></ul>${form('/consent', '<button>Continue</button>')}`);
    }
    if (path === '/session') return move('/home', { 'set-cookie': 'in=1; Path=/; Secure' });
    if (path === '/callback') return page(`${form('/session', '')}<script>document.forms[0].submit()</script>`);
    if (/(?:^|; )in=1/.test(req.headers.cookie ?? '')) return page('hello APP-IN');
    page(`Sign in <button onclick="location.href='https://accounts.google.com:${server.address().port}/chooser'">Sign in with Google</button>`);
  });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  at = `https://shop.example:${server.address().port}`;
  const c = await startChrome(chrome, port++, ['--ignore-certificate-errors', '--host-resolver-rules=MAP accounts.google.com 127.0.0.1, MAP shop.example 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']);
  const ws = (await (await fetch(`${c.http}/json/version`)).json()).webSocketDebuggerUrl;
  const keeper = await startKeeper({ ws, http: c.http });
  t.after(async () => { await keeper.stop(); await c.stop(); server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }); });
  const app = { address: `${at}/`, signedIn: 'APP-IN' };
  const r = await browserGoogle({ profileDir: join(dir, 'profile'), apps: { shop: app } }, 'shop', {
    stateDir: dir, start: async () => ({ ok: true, cdpUrl: c.http }), keeper: async () => keeper, order: keeperOrder,
    read: async () => [{ name: 'SID', value: 'made-up', domain: '.google.com', path: '/', secure: true, expires: Math.floor(Date.now() / 1000) + 600 }],
  });
  assert.deepEqual(r, { ok: true }, `posts seen: ${posts.join(', ')}`);
  assert.deepEqual(posts, ['accounts.google.com/chooser', 'accounts.google.com/consent', 'shop.example/session']);
  // Closed again: a tab of the engine may post no more.
  posts.length = 0;
  const tab = await tabDriver(c.http, { address: 'https://accounts.google.com/', hosts: ['shop.example'] }, { ms: 30_000 });
  await tab.driver.open(`https://accounts.google.com:${server.address().port}/chooser`);
  await tab.driver.press('account', 'person-0');
  await tab.driver.wait(800);
  assert.match((await tab.driver.snapshot()).text, /refused/);
  await tab.close();
  assert.deepEqual(posts, []);
});
