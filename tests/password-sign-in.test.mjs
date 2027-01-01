// The 1Password sign-in, the last repair step (src/password-sign-in.mjs, src/sign-in-live.mjs browserPassword, the gate of src/sign-in.mjs): a
// stand-in sign-in page on 127.0.0.1 and made-up values only. The pure cases use a small driver that reads that page over HTTP; the last cases
// drive a real Chrome for Testing with the engine's own tab driver and are skipped where none is installed.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signInWithPassword, allowedHost } from '../src/password-sign-in.mjs';
import { browserPassword, browserGoogle, vaultLogin, useVaults, GOOGLE_SIGN_IN } from '../src/sign-in-live.mjs';
import { createGate, questionFor, SIGNOUTS_FILE } from '../src/sign-in.mjs';
import { decide } from '../src/write-block.mjs';
import { tabDriver } from '../src/google-tab.mjs';
import { chromeFor, startChrome } from './helpers-real-chrome.mjs';
import { startKeeper, keeperOrder } from '../src/keeper.mjs';

const roots = [];
const root = () => { const d = mkdtempSync(join(tmpdir(), 'password-sign-in-')); roots.push(d); return d; };
after(() => { for (const d of roots) rmSync(d, { recursive: true, force: true }); });

const USER = 'made-up-person', PASS = ['made', 'up', 'word', '71'].join('-'), CODE = '246810';
const VALUES = [USER, PASS, CODE];
const clean = x => { const text = JSON.stringify(x); for (const v of VALUES) assert.ok(!text.includes(v), `a value is in ${text}`); };

// The stand-in site. kind: 'one' (both fields on one page), 'two' (user, then password), 'code' (then a one-time code), 'captcha', 'away' (the
// sign-in moves to another host). `posts` holds what was sent, `good` the password it takes.
async function site(t, kind, { good = PASS } = {}) {
  const posts = [];
  const input = (name, type, extra = '') => `<input name="${name}" type="${type}" ${extra}>`;
  const form = (action, fields, button) => `<form method="post" action="${action}">${fields}<button type="submit">${button}</button></form>`;
  const USER_IN = input('username', 'text', 'autocomplete="username"'), PASS_IN = input('password', 'password');
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x'), sent = Object.fromEntries(new URLSearchParams(body)), signed = /(?:^|; )in=1/.test(req.headers.cookie ?? '');
      const page = (html, head = {}) => { res.writeHead(200, { 'content-type': 'text/html', ...head }); res.end(`<!doctype html><body>${html}</body>`); };
      const move = (to, head = {}) => { res.writeHead(303, { location: to, ...head }); res.end(); };
      if (req.method === 'POST') posts.push([url.pathname, sent]);
      const enter = () => move('/', { 'set-cookie': 'in=1; Path=/' });
      if (url.pathname === '/') return signed ? page('hello APP-IN') : move('/login');
      if (url.pathname === '/login') {
        if (kind === 'captcha') return page(`Type the text to prove you're human (captcha)${form('/session', USER_IN + PASS_IN, 'Sign in')}`);
        if (kind === 'away') return move(`http://localhost:${server.address().port}/elsewhere`);
        return page(kind === 'two' ? form('/user', USER_IN, 'Next') : form('/session', USER_IN + PASS_IN, 'Sign in'));
      }
      if (url.pathname === '/elsewhere') return page(form('/session', USER_IN + PASS_IN, 'Sign in'));
      if (url.pathname === '/user') return page(form('/session', PASS_IN, 'Sign in'));
      if (url.pathname === '/session') {
        if (sent.password !== good) return page(`Incorrect password.${form('/session', USER_IN + PASS_IN, 'Sign in')}`);
        return kind === 'code' ? page(`Enter the code from your authenticator app${form('/code', input('otp', 'text', 'autocomplete="one-time-code"'), 'Verify')}`) : enter();
      }
      if (url.pathname === '/code') return sent.otp === CODE ? enter() : page('Invalid code');
      page('not here');
    });
  });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  t.after(async () => { server.closeAllConnections(); await new Promise(ok => server.close(ok)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { posts, origin, address: `${origin}/`, settings: { address: `${origin}/`, signedIn: 'APP-IN', password: { item: `Stand-in login ${kind} ${server.address().port}`, hosts: ['127.0.0.1'] } } };
}

// A driver for the stand-in site with no browser: it reads the forms of the page and sends them over HTTP, by the rules of the real one.
function httpDriver({ onSnapshot } = {}) {
  let url = 'about:blank', html = '', cookie = '';
  const filled = {}, typed = [];
  const load = async (to, init = {}) => {
    const r = await fetch(to, { ...init, redirect: 'manual', headers: { ...init.headers, cookie } });
    cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    if (r.status === 303) return load(new URL(r.headers.get('location'), to).href);
    url = to; html = await r.text(); for (const k of Object.keys(filled)) delete filled[k];
  };
  const names = { user: 'username', password: 'password', code: 'otp' };
  const has = kind => html.includes(`name="${names[kind]}"`);
  return {
    typed,
    open: to => load(to), wait: async () => {},
    snapshot: async () => { onSnapshot?.(); return { url, text: html.replace(/<[^>]*>/g, ' '), fields: { user: has('user'), password: has('password'), code: has('code'), captcha: false } }; },
    fill: async (kind, value, hosts) => { if (!allowedHost(url, hosts) || !has(kind)) return false; filled[names[kind]] = value; typed.push(kind); return true; },
    submit: async (_kind, hosts) => {
      if (!allowedHost(url, hosts)) return false;
      const action = /action="([^"]+)"/.exec(html)[1];
      await load(new URL(action, url).href, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: String(new URLSearchParams(filled)) });
      return true;
    },
  };
}
const LOGIN = async () => ({ username: USER, password: PASS, totp: CODE, version: 2 });
const flow = (s, { driver = httpDriver(), login = LOGIN, ...over } = {}) => signInWithPassword({ app: 'example', settings: s.settings, password: s.settings.password, driver, login, signedIn: x => x.text.includes('APP-IN'), waitMs: 0, steps: 6, ...over })
  .then(r => ({ r, driver }));

test('the host rule: https on a named host, http only for 127.0.0.1, never another host', () => {
  assert.equal(allowedHost('https://sign.example/x', ['sign.example']), true);
  for (const [url, hosts] of [['http://sign.example/', ['sign.example']], ['https://a.sign.example/', ['sign.example']], ['https://sign.example.other/', ['sign.example']], ['http://localhost/', ['localhost']], ['about:blank', ['sign.example']]]) assert.equal(allowedHost(url, hosts), false, url);
  assert.equal(allowedHost('http://127.0.0.1:5/', ['127.0.0.1']), true);
});

for (const [kind, order] of [['one', ['user', 'password']], ['two', ['user', 'password']], ['code', ['user', 'password', 'code']]]) {
  test(`a ${kind === 'one' ? 'one-page form' : kind === 'two' ? 'two-page form' : 'one-time code'} is signed in, each value typed once`, async t => {
    const s = await site(t, kind);
    const { r, driver } = await flow(s);
    assert.deepEqual(r, { ok: true });
    assert.deepEqual(driver.typed, order);
    assert.equal(s.posts.length, order.length === 3 ? 2 : kind === 'two' ? 2 : 1);
  });
}

test('a wrong password is tried once and stops with a reason that holds no value', async t => {
  const s = await site(t, 'one', { good: 'another-word' });
  const { r, driver } = await flow(s);
  assert.equal(r.why, 'wrong-password');
  assert.equal(s.posts.length, 1);
  assert.deepEqual(driver.typed, ['user', 'password']);
  clean(r);
});

test('a captcha stops it and nothing is typed', async t => {
  const s = await site(t, 'captcha');
  const { r, driver } = await flow(s);
  assert.equal(r.why, 'captcha'); assert.deepEqual(driver.typed, []); assert.equal(s.posts.length, 0); clean(r);
});

test('a redirect to another host types nothing', async t => {
  const s = await site(t, 'away');
  const { r, driver } = await flow(s);
  assert.equal(r.why, 'host'); assert.match(r.reason, /localhost/);
  assert.deepEqual(driver.typed, []); assert.equal(s.posts.length, 0); clean(r);
});

test('a page that moves to another host between two looks gets nothing', async t => {
  const s = await site(t, 'one');
  const inner = httpDriver();
  let n = 0;
  const driver = { ...inner, snapshot: async () => { const x = await inner.snapshot(); return ++n > 1 ? { ...x, url: 'https://other.example/' } : x; } };
  const { r } = await flow(s, { driver });
  assert.equal(r.ok, false); assert.deepEqual(inner.typed, []); assert.equal(s.posts.length, 0);
});

test('a code sent to a phone, an item with no code, no item, no user name and an unread vault each stop with a plain reason', async t => {
  const s = await site(t, 'code');
  const none = await flow(s, { login: async () => null });
  assert.equal(none.r.why, 'no-item'); assert.match(none.r.reason, /add a Login item/);
  const bare = await flow(s, { login: async () => ({ username: '', password: PASS, totp: null }) });
  assert.equal(bare.r.why, 'no-item');
  const noCode = await flow(s, { login: async () => ({ username: USER, password: PASS, totp: null }) });
  assert.equal(noCode.r.why, 'code');
  const vault = await flow(s, { login: async () => { throw new Error(`the key server answered 401`); } });
  assert.equal(vault.r.why, 'vault'); assert.match(vault.r.reason, /answered 401/);
  const odd = await flow(s, { login: async () => { throw new SyntaxError(`unexpected token near ${PASS}`); } });
  assert.equal(odd.r.why, 'vault'); clean(odd.r);
  const sent = { open: async () => {}, wait: async () => {}, submit: async () => true, fill: async () => true, snapshot: (() => { let i = 0; return async () => (i++ < 3 ? { url: s.address, text: 'Sign in', fields: { user: true, password: true } } : { url: s.address, text: 'We sent a code to your phone', fields: { code: true } }); })() };
  const phone = await flow(s, { driver: sent });
  assert.equal(phone.r.why, 'code'); assert.match(phone.r.reason, /phone or a mail box/);
  for (const x of [none, bare, noCode, vault, phone]) clean(x.r);
});

test('a driver that fails with a value in its message leaves no value in the reason', async t => {
  const s = await site(t, 'one');
  const driver = { ...httpDriver(), fill: async (_k, value) => { throw new Error(`boom ${value}`); } };
  const { r } = await flow(s, { driver });
  assert.equal(r.why, 'failed'); clean(r);
});

// ---- the engine's own tab, the keeper's rule and the memory of a refused password ----
function rig(s, { driver = httpDriver() } = {}) {
  const orders = [], closed = [];
  const deps = {
    start: async () => ({ ok: true, cdpUrl: 'http://127.0.0.1:1' }), keeper: async () => ({}), waitMs: 0,
    order: async (_k, name, body) => { orders.push([name, body.hosts]); return { ok: true }; },
    drive: async () => ({ driver, close: async () => { closed.push(true); } }), stateDir: root(), holdStepMs: 5,
  };
  return { orders, closed, deps, browser: { profileDir: '~/x/profile', apps: { example: s.settings } } };
}

test('browserPassword signs in in a tab of its own, lets it post to the sign-in hosts only for that time, and closes it', async t => {
  const s = await site(t, 'one');
  const r = rig(s);
  assert.deepEqual(await browserPassword(r.browser, 'example', { ...r.deps, readLogin: LOGIN }), { ok: true });
  assert.deepEqual(r.orders, [['signIn', ['127.0.0.1']], ['signIn', []]]);
  assert.equal(r.closed.length, 1);
});

test('a refused password is not typed again while the item holds it, and is tried once the item changes', async t => {
  const s = await site(t, 'two');
  const driver = httpDriver(), r = rig(s, { driver });
  const old = async () => ({ username: USER, password: 'old-made-up-word', totp: null, version: 1 });
  const first = await browserPassword(r.browser, 'example', { ...r.deps, readLogin: old });
  assert.equal(first.why, 'wrong-password');
  const posts = s.posts.length;
  const second = await browserPassword(r.browser, 'example', { ...r.deps, readLogin: old });
  assert.equal(second.why, 'wrong-password'); assert.match(second.reason, /change the item/);
  assert.equal(s.posts.length, posts, 'nothing was sent again');
  clean([first, second]);
  assert.deepEqual(await browserPassword(r.browser, 'example', { ...r.deps, readLogin: LOGIN }), { ok: true });
});

// ---- the hold of an item is a file, so it holds in every process ----
// Another copy of the module stands for another process: it shares no memory, only the state folder.
const otherProcess = name => import(`../src/sign-in-live.mjs?${name}`);
const holds = dir => readdirSync(join(dir, 'sign-in-holds')).map(f => readFileSync(join(dir, 'sign-in-holds', f), 'utf8'));

test('a refused password is not typed again by another process, and the hold holds no password and no hash of it', async t => {
  const s = await site(t, 'two', { good: 'another-word' });
  const r = rig(s);
  assert.equal((await browserPassword(r.browser, 'example', { ...r.deps, readLogin: LOGIN })).why, 'wrong-password');
  const posts = s.posts.length, later = await otherProcess('later');
  const again = await later.browserPassword(r.browser, 'example', { ...r.deps, drive: rig(s).deps.drive, readLogin: LOGIN });
  assert.equal(again.why, 'wrong-password'); assert.match(again.reason, /change the item/);
  assert.equal(s.posts.length, posts, 'nothing was sent again');
  const held = holds(r.deps.stateDir).join('\n');
  assert.ok(held.includes(s.settings.password.item) && held.includes('wrong-password'), held);
  assert.equal(JSON.parse(holds(r.deps.stateDir).at(-1)).version, 2);
  for (const v of [USER, PASS, CODE, ...['sha1', 'sha256', 'md5'].map(h => createHash(h).update(PASS).digest('hex').slice(0, 12))]) assert.ok(!held.includes(v), held);
});

test('two processes never type the same password at once: the second waits and takes what the first found', async t => {
  const s = await site(t, 'two', { good: 'another-word' });
  const r = rig(s), second = await otherProcess('second');
  const both = await Promise.all([
    browserPassword(r.browser, 'example', { ...r.deps, readLogin: LOGIN }),
    second.browserPassword(r.browser, 'example', { ...r.deps, drive: rig(s).deps.drive, readLogin: LOGIN }),
  ]);
  assert.deepEqual(both.map(x => x.why), ['wrong-password', 'wrong-password']);
  assert.equal(s.posts.filter(p => p[0] === '/session').length, 1, 'the password was sent once');
});

test('a password that works is typed by the second process after the first, never beside it', async t => {
  const s = await site(t, 'one');
  const r = rig(s), second = await otherProcess('third');
  let inUse = 0, most = 0;
  const readLogin = LOGIN;
  const counting = () => ({ ...r.deps, readLogin, drive: async () => { most = Math.max(most, ++inUse); return { driver: httpDriver(), close: async () => { inUse--; } }; } });
  const both = await Promise.all([browserPassword(r.browser, 'example', counting()), second.browserPassword(r.browser, 'example', counting())]);
  assert.deepEqual(both, [{ ok: true }, { ok: true }]);
  assert.equal(most, 1);
});

test('the claim is written as in use before the password is typed; with no state folder nothing is typed', async t => {
  const s = await site(t, 'one');
  const inner = httpDriver(), r = rig(s);
  let seen = null;
  const driver = { ...inner, fill: async (...a) => { if (a[0] === 'password') seen = JSON.parse(holds(r.deps.stateDir).at(-1)); return inner.fill(...a); } };
  assert.deepEqual(await browserPassword(r.browser, 'example', { ...r.deps, drive: async () => ({ driver, close: async () => {} }), readLogin: LOGIN }), { ok: true });
  assert.deepEqual([seen.reason, seen.item, seen.version], ['in use', s.settings.password.item, 2]);
  assert.ok(seen.until > Date.now());
  const none = rig(s);
  const out = await browserPassword(none.browser, 'example', { ...none.deps, stateDir: undefined, readLogin: LOGIN });
  assert.equal(out.ok, false); assert.match(out.reason, /state folder/);
});

test('a typed password with the result "failed" holds the item for an hour; one that was never typed holds nothing', async t => {
  const s = await site(t, 'one');
  const r = rig(s);
  r.browser.apps.example = { ...s.settings, signedIn: 'NEVER-SHOWN' }; // the site takes the password and never shows the mark
  const fresh = (over = {}) => ({ ...r.deps, readLogin: LOGIN, drive: async () => ({ driver: { ...httpDriver(), ...over }, close: async () => {} }) });
  const sent = () => s.posts.filter(p => p[0] === '/session').length;
  assert.equal((await browserPassword(r.browser, 'example', fresh({ open: async () => { throw new Error('no page'); } }))).why, 'failed');
  assert.equal((await browserPassword(r.browser, 'example', fresh())).why, 'failed');
  assert.equal(sent(), 1, 'a try that typed nothing held nothing');
  const again = await browserPassword(r.browser, 'example', fresh());
  assert.equal(again.why, 'failed'); assert.match(again.reason, /after an hour/);
  assert.equal(sent(), 1, 'the password was not sent again');
  const held = holds(r.deps.stateDir).map(x => JSON.parse(x)).find(x => x.reason === 'failed');
  assert.ok(held.until - Date.now() > 3_500_000 && held.until - Date.now() <= 3_600_000, String(held.until));
});

test('a hold that does not read rests the item for an hour from when it was written, and never spins', () => {
  const dir = root(), item = 'Stand-in broken hold', folder = join(dir, 'sign-in-holds');
  const file = join(folder, `${createHash('sha1').update(item).digest('hex').slice(0, 16)}.1.json`);
  const app = { address: 'http://127.0.0.1:1', signedIn: 'x', password: { item, hosts: ['127.0.0.1'] } };
  const code = `import { browserPassword } from ${JSON.stringify(new URL('../src/sign-in-live.mjs', import.meta.url).href)};
    const r = await browserPassword({ profileDir: '~/x/profile', apps: { example: ${JSON.stringify(app)} } }, 'example', { stateDir: ${JSON.stringify(dir)}, start: async () => ({ ok: true, cdpUrl: 'x' }), keeper: async () => ({}), order: async () => ({}),
      drive: async () => { throw new Error('no tab'); }, readLogin: async () => ({ username: 'made-up', password: 'made-up', version: 1 }) });
    process.stdout.write(r.reason);`;
  // Another process, so a loop that never ends fails the test instead of holding it.
  const run = () => spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 20_000 }).stdout;
  for (const text of ['', '{"item":']) {
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder);
    writeFileSync(file, text);
    assert.match(run(), /tries it again after an hour/, JSON.stringify(text));
    const old = new Date(Date.now() - 2 * 3_600_000);
    utimesSync(file, old, old);
    assert.match(run(), /could not be opened/, `${JSON.stringify(text)}, an hour later`);
  }
});

test('an app with no item says which to add and starts no browser; an item titled like a variable name is refused', async t => {
  const start = async () => { throw new Error('never started'); };
  const none = await browserPassword({ apps: { example: { address: 'http://127.0.0.1:1' } } }, 'example', { start });
  assert.equal(none.why, 'none'); assert.match(none.reason, /apps\.example\.password/);
  const s = await site(t, 'one');
  const r = rig({ settings: { ...s.settings, password: { item: 'EXAMPLE_LOGIN', hosts: ['127.0.0.1'] } } });
  const out = await browserPassword(r.browser, 'example', { ...r.deps, readLogin: LOGIN });
  assert.equal(out.ok, false); assert.match(out.reason, /variable name/); assert.equal(s.posts.length, 0);
});

test('the sign-in rule lets a post out to its hosts alone, and never to a refused kind of site', () => {
  const policy = { debugPorts: [9], apps: { 'sign-in': { hosts: ['sign.example', 'paypal.com'], signIn: true } } };
  assert.equal(decide({ method: 'POST', url: 'https://sign.example/session' }, policy).allow, true);
  assert.equal(decide({ method: 'POST', url: 'https://other.example/session' }, policy).allow, false);
  assert.equal(decide({ method: 'POST', url: 'https://paypal.com/session' }, policy).allow, false);
  assert.equal(decide({ method: 'POST', url: 'https://sign.example/session' }, { debugPorts: [9] }).allow, false);
});

test('the login is read from the Connect of the job service, else from the engine reader, with the code of now', async () => {
  const item = { fields: [{ purpose: 'USERNAME', value: USER }, { purpose: 'PASSWORD', value: PASS }, { type: 'OTP', value: 'otpauth://made-up', totp: CODE }] };
  const env = { OP_CONNECT_HOST: 'http://127.0.0.1:1', OP_CONNECT_TOKEN: 'made-up', OP_VAULT: 'a'.repeat(26) };
  const fetchImpl = async url => ({ ok: true, json: async () => (String(url).includes('?filter') ? [{ id: 'i1' }] : item) });
  assert.deepEqual(await vaultLogin('Example login', { env, fetchImpl }), { username: USER, password: PASS, totp: CODE });
  useVaults({ vault: async (_v, want) => (want('Example login') ? [{ title: 'Example login', fields: item.fields }] : []) }, ['Builds']);
  assert.deepEqual(await vaultLogin('Example login', { env: {} }), { username: USER, password: PASS, totp: CODE });
  assert.equal(await vaultLogin('Another', { env: {} }), null);
  useVaults({}, []);
  await assert.rejects(() => vaultLogin('Example login', { env: {} }), /no 1Password vault/);
});

// ---- Google with a password ----
test('signed out of Google, an app with no item of its own is tried once more after the engine signs in to Google, and the login is taken out', async () => {
  const app = { address: 'https://app.example/check', signedIn: 'APP-IN' };
  const orders = [], typed = [];
  let google = false;
  const order = async (_k, name, body) => { orders.push(name === 'signIn' ? `signIn:${body.hosts.length}` : name); return name === 'dropCookies' ? { left: 0, dropped: 1 } : {}; };
  const drive = async (_u, settings) => {
    if (settings.address === GOOGLE_SIGN_IN) {
      let done = false;
      return { close: async () => {}, driver: { open: async () => {}, wait: async () => {}, snapshot: async () => ({ url: 'https://accounts.google.com/v3/signin', text: 'Sign in', fields: { user: !done, password: !done } }), fill: async k => { typed.push(k); return true; }, submit: async () => { done = true; google = true; return true; }, cookieNames: async () => (google ? ['SID'] : []) } };
    }
    return { close: async () => {}, driver: { open: async () => {}, wait: async () => {}, press: async () => true, snapshot: async () => ({ url: app.address, text: google ? 'APP-IN' : 'Sign in', accounts: [], permissions: [] }) } };
  };
  const deps = { stateDir: root(), start: async () => ({ ok: true, cdpUrl: 'x' }), keeper: async () => ({}), order, read: async () => [], drive, waitMs: 0, readLogin: LOGIN };
  const browser = { profileDir: '~/x/profile', apps: { example: app }, google: { item: 'Google login', hosts: ['accounts.google.com'] } };
  assert.deepEqual(await browserGoogle(browser, 'example', deps), { ok: true });
  assert.deepEqual(typed, ['user', 'password']);
  assert.deepEqual(orders.slice(-3), ['signIn:2', 'dropCookies', 'signIn:0'], 'the Google login is taken out before the tab may post no more');
  const none = await browserGoogle({ ...browser, google: undefined }, 'example', deps);
  assert.equal(none.why, 'google-signed-out'); assert.match(none.reason, /browser\.google/);
});

// ---- the gate ----
function gate(t, { local = false, google, password }) {
  const dir = root(), seen = [], raised = [], state = { in: false };
  const g = createGate({
    apps: { example: { signedIn: 'APP-IN' } }, dir, local, mac: 'Desk Mac', load: async () => ({ status: 200, text: state.in ? 'APP-IN' : 'Sign in please' }),
    reimport: async () => { seen.push('import'); },
    google: async () => { seen.push('google'); return google(state); }, password: async () => { seen.push('password'); return password(state); },
    raise: o => { raised.push(o); return { joined: false }; },
  });
  const lines = () => readFileSync(join(dir, SIGNOUTS_FILE), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  return { g, seen, raised, state, lines };
}
const STOP = async () => ({ ok: false, why: 'captcha', reason: 'the site shows a captcha' });
const NONE = async () => ({ ok: false, why: 'none', reason: 'this page has no Sign in with Google' });
const WORKS = async s => { s.in = true; return { ok: true }; };

for (const local of [false, true]) {
  test(`the repair order is the new import, Google, 1Password, and then ${local ? 'a refusal that names each' : 'one question that names each'}`, async t => {
    const r = gate(t, { local, google: NONE, password: STOP });
    const out = await r.g.before('example', 'T-1');
    assert.deepEqual(r.seen, ['import', 'google', 'password']);
    assert.equal(out.why, local ? 'signed-out' : 'asked');
    const tried = local ? out.tried : r.raised[0].tried;
    assert.deepEqual(tried.map(x => x.step), ['import', 'google', 'password']);
    const evidence = questionFor({ key: 'example' }, { tried }).evidence.join('\n');
    assert.match(evidence, /The new import: [\s\S]*Sign in with Google: [\s\S]*1Password: the site shows a captcha/);
    const line = r.lines().find(l => l.password);
    assert.deepEqual([line.app, line.mac, line.result, line.reason], ['example', 'Desk Mac', 'stopped', 'the site shows a captcha']);
  });
  test(`1Password repairs it with no question (${local ? 'the other Mac' : 'this Mac'})`, async t => {
    const r = gate(t, { local, google: STOP, password: WORKS });
    assert.deepEqual(await r.g.before('example', 'T-1'), { go: true, repaired: true, via: 'password' });
    assert.equal(r.raised.length, 0);
    assert.equal(r.lines().find(l => l.password).result, 'signed-in');
  });
}

test('Google that works means 1Password is not asked', async t => {
  const r = gate(t, { google: WORKS, password: STOP });
  assert.equal((await r.g.before('example', 'T-1')).via, 'google');
  assert.deepEqual(r.seen, ['import', 'google']);
});

test('the look while a question is open runs the same order', async t => {
  let works = false;
  const r = gate(t, { google: NONE, password: async s => (works ? WORKS(s) : STOP()) });
  await r.g.before('example', 'T-1');
  works = true; r.seen.length = 0;
  assert.deepEqual(await r.g.poll('example', { force: true }), { closed: 1 });
  assert.deepEqual(r.seen, ['import', 'google', 'password']);
});

// ---- a failed import still tries Google, then 1Password ----
const noKey = () => Object.assign(new Error('the keychain did not give the key'), { refused: true });
const broke = () => new Error('the import did not finish');
function badImport(t, { error, local = false, google, password }) {
  const dir = root(), seen = [], raised = [], alarms = [], state = { in: false, error };
  const g = createGate({
    apps: { example: { signedIn: 'APP-IN' } }, dir, local, mac: 'Desk Mac', load: async () => ({ status: 200, text: state.in ? 'APP-IN' : 'Sign in please' }),
    reimport: async () => { seen.push('import'); if (state.error) throw state.error(); },
    google: async () => { seen.push('google'); return google(state); }, password: async () => { seen.push('password'); return password(state); },
    raise: o => { raised.push(o); return { joined: false }; }, alarm: k => alarms.push(k),
  });
  return { g, seen, raised, alarms, state };
}
for (const [name, error, why] of [['the cookie import fails', broke, 'import-failed'], ['the keychain refuses', noKey, 'keychain']]) {
  for (const local of [false, true]) {
    const where = local ? 'the other Mac' : 'this Mac';
    test(`when ${name}, Google and then 1Password are tried and repair it (${where})`, async t => {
      const r = badImport(t, { error, local, google: STOP, password: WORKS });
      assert.deepEqual(await r.g.before('example', 'T-1'), { go: true, repaired: true, via: 'password' });
      assert.deepEqual(r.seen, ['import', 'google', 'password']);
      assert.equal(r.raised.length, 0);
    });
    test(`when ${name} and both fail, the answer names all three (${where})`, async t => {
      const r = badImport(t, { error, local, google: NONE, password: STOP });
      const out = await r.g.before('example', 'T-1');
      assert.deepEqual(r.seen, ['import', 'google', 'password']);
      assert.equal(out.why, why);
      // A keychain keeps its own question; an import that failed for another cause is an alarm and a later try, as before.
      const asked = !local && why === 'keychain';
      assert.equal(r.raised.length, asked ? 1 : 0);
      if (asked) {
        assert.equal(r.raised[0].cause.key, 'keychain');
        assert.match(questionFor(r.raised[0].cause, { tried: r.raised[0].tried }).evidence.join('\n'), /The new import: [\s\S]*Sign in with Google: [\s\S]*1Password: /);
      }
      if (local) assert.deepEqual(out.tried.map(x => x.step), ['import', 'google', 'password']);
      assert.equal(r.alarms.includes('engine:sign-in:example'), why === 'import-failed');
    });
  }
}

test('while the keychain question is open, the hourly look tries the other ways, and an older login that still works closes nothing', async t => {
  let works = false;
  const r = badImport(t, { error: noKey, google: NONE, password: async s => (works ? WORKS(s) : STOP()) });
  await r.g.before('example', 'T-1');
  r.state.in = true;
  assert.equal(await r.g.poll('example', { force: true }), null, 'signed in by what was there: no proof that the keychain is approved');
  r.state.in = false; works = true; r.seen.length = 0;
  assert.deepEqual(await r.g.poll('example', { force: true }), { closed: 1 });
  assert.deepEqual(r.seen, ['import', 'google', 'password']);
});

test('after the keychain refused the import, the Google sign-in does not ask the keychain again within the hour', async () => {
  const dir = root();
  writeFileSync(join(dir, 'browser-imports.jsonl'), `${JSON.stringify({ at: Date.now(), ok: false, prompt: true })}\n`);
  let read = 0;
  const order = async (_k, name) => (name === 'dropCookies' ? { left: 0, dropped: 1 } : {});
  const app = { address: 'https://app.example/check', signedIn: 'APP-IN' };
  const r = await browserGoogle({ profileDir: '~/x/profile', apps: { example: app } }, 'example', { stateDir: dir, start: async () => ({ ok: true, cdpUrl: 'x' }), keeper: async () => ({}), order,
    read: async () => { read++; return []; }, drive: async () => ({ driver: { open: async () => {}, wait: async () => {}, press: async () => true, snapshot: async () => ({ url: app.address, text: '' }) }, close: async () => {} }), waitMs: 0 });
  assert.equal(r.ok, false); assert.match(r.reason, /keychain/); assert.equal(read, 0);
});

// ---- a real Chrome for Testing with the engine's own tab driver ----
const chrome = chromeFor();
const real = { skip: chrome ? false : 'no Chrome for Testing here' };
let port = 19800 + (process.pid % 150);
const inChrome = async (t, kind, over = {}) => {
  const c = await startChrome(chrome, port++), s = await site(t, kind, over);
  try {
    const tab = await tabDriver(c.http, { address: s.address, hosts: ['127.0.0.1'] }, { ms: 60_000 });
    const out = await signInWithPassword({ app: 'example', settings: s.settings, password: s.settings.password, driver: tab.driver, login: LOGIN, signedIn: x => x.text.includes('APP-IN'), waitMs: 400, steps: 8 });
    await tab.close();
    return { out, s };
  } finally { await c.stop(); }
};
for (const kind of ['one', 'two', 'code']) {
  test(`real Chrome: ${kind} signs in`, real, async t => {
    const { out, s } = await inChrome(t, kind);
    assert.deepEqual(out, { ok: true });
    assert.equal(s.posts.length, kind === 'one' ? 1 : 2);
    assert.equal(s.posts.find(p => p[0] === '/session')[1].password, PASS);
  });
}
test('real Chrome: a wrong password is sent once; a move to another host sends nothing', real, async t => {
  const wrong = await inChrome(t, 'one', { good: 'another-word' });
  assert.equal(wrong.out.why, 'wrong-password'); assert.equal(wrong.s.posts.length, 1);
  const away = await inChrome(t, 'away');
  assert.equal(away.out.ok, false); assert.equal(away.s.posts.length, 0); clean([wrong.out, away.out]);
});

// A host that is not this machine, so the keeper's write block holds its posts: a made-up name that this Chrome alone sends to 127.0.0.1.
test('real Chrome: the keeper refuses a post to a live host, and lets it out only for the time of a sign-in', real, async t => {
  const posts = [];
  const server = createServer((req, res) => {
    if (req.method === 'POST') posts.push(req.url);
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(req.method === 'POST' ? '<body>taken</body>' : '<body><form method="post" action="/session"><input name="username"><input type="password" name="password"><button type="submit">Sign in</button></form></body>');
  });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const c = await startChrome(chrome, port++, ['--host-resolver-rules=MAP sign.example 127.0.0.1']);
  t.after(async () => { server.closeAllConnections(); server.close(); });
  const ws = (await (await fetch(`${c.http}/json/version`)).json()).webSocketDebuggerUrl;
  const keeper = await startKeeper({ ws, http: c.http });
  const address = `http://sign.example:${server.address().port}/`;
  const press = async () => {
    const tab = await tabDriver(c.http, { address, hosts: ['sign.example'] }, { ms: 30_000 });
    await tab.driver.open(address);
    // The engine types only over https there, so the button is pressed with the form empty.
    assert.equal(await tab.driver.fill('password', 'made-up', ['sign.example']), false, 'nothing is typed on a plain http host');
    await c.press(tab);
    await tab.driver.wait(800);
    const text = (await tab.driver.snapshot()).text;
    await tab.close();
    return text;
  };
  c.press = async () => {
    const list = await (await fetch(`${c.http}/json/list`)).json(), page = list.find(x => x.url === address);
    const sock = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise(ok => { sock.onopen = ok; });
    await new Promise(ok => { sock.onmessage = () => ok(); sock.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'document.querySelector("button").click()' } })); });
    sock.close();
  };
  try {
    assert.match(await press(), /refused/);
    assert.equal(posts.length, 0);
    await keeperOrder(keeper, 'signIn', { hosts: ['sign.example'] });
    assert.match(await press(), /taken/);
    assert.deepEqual(posts, ['/session']);
    await keeperOrder(keeper, 'signIn', { hosts: [] });
    assert.match(await press(), /refused/);
    assert.equal(posts.length, 1);
  } finally { await keeper.stop(); await c.stop(); }
});

test('closing the tab driver leaves no call timer running', async () => {
  const reply = (sock, r, result = {}) => setTimeout(() => sock.onmessage({ data: JSON.stringify({ id: r.id, result }) }), 0);
  class FakeSocket {
    constructor() { setTimeout(() => this.onopen?.(), 0); }
    send(m) {
      const r = JSON.parse(m);
      if (r.method === 'Target.createTarget') reply(this, r, { targetId: 't' });
      else if (r.method === 'Target.attachToTarget') reply(this, r, { sessionId: 's' });
      else if (r.method === 'Page.enable' || r.method === 'Fetch.enable') reply(this, r);
      // Any other call is never answered, as a call sent while the tab closes.
    }
    close() {}
  }
  const fetchImpl = async () => ({ json: async () => ({ webSocketDebuggerUrl: 'ws://x' }) });
  const count = () => process.getActiveResourcesInfo().filter(x => x === 'Timeout').length;
  const base = count();
  const tab = await tabDriver('http://x', { hosts: ['127.0.0.1'] }, { WebSocketImpl: FakeSocket, fetchImpl, callMs: 60_000 });
  const pending = tab.driver.cookieNames('http://x').catch(() => 'gone');
  await new Promise(ok => setTimeout(ok, 20));
  assert.ok(count() > base, 'the unanswered call holds a timer');
  await tab.close();
  assert.equal(count(), base, 'no timer is left after the tab closes');
  void pending;
});
