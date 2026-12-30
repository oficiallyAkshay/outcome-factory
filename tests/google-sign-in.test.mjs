// Sign in with Google at the sign-in gate: a signed-out app is signed in by the engine with no question, on this Mac and on the other Mac; the Google
// login is out of the worker browser at the end; a password page, a captcha, a wider permission or an unclear account stops it with today's one question;
// a Mac signed out of Google raises one question that names Google and the Mac. Stand-in pages and made-up values only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createGate, SIGNOUTS_FILE, questionFor } from '../src/sign-in.mjs';
import { liveSignIn, browserGoogle } from '../src/sign-in-live.mjs';
import { signInWithGoogle } from '../src/google-sign-in.mjs';
import { decideGoogleSignIn } from '../src/write-block.mjs';

const APP = { address: 'https://app.example/check', signedIn: 'MARK-IN' };
const G = 'https://accounts.google.com/x';
// A stand-in browser: the pages the sign-in meets, one for each look. `pages` ends on the app's signed-in page unless it stops earlier.
function driver(pages, { button = true } = {}) {
  let i = 0; const pressed = [];
  return { pressed, open: async () => {}, wait: async () => {}, snapshot: async () => pages[Math.min(i++, pages.length - 1)], press: async (k, a) => { pressed.push([k, a]); return k === 'google' ? button : true; } };
}
const IN = { url: 'https://app.example/home', text: 'hello MARK-IN', accounts: [], permissions: [] };
const page = (text, extra = {}) => ({ url: G, text, accounts: [], permissions: [], ...extra });
const chooser = n => page('Choose an account', { accounts: Array.from({ length: n }, (_, k) => ({ label: `person-${k}` })) });
const consent = perms => page('app wants to access your Google Account', { permissions: perms });
function google() { const s = { loaded: 0, removed: 0 }; return Object.assign(s, { load: async () => { s.loaded++; }, remove: async () => { s.removed++; } }); }
const run = (pages, extra = {}) => { const g = google(), d = driver(pages, extra.driver); return signInWithGoogle({ app: 'example', settings: { ...APP, ...extra.settings }, driver: d, google: g, signedIn: s => s.text.includes('MARK-IN') }).then(r => ({ r, g, d })); };

test('a one-account chooser is passed and the app shows its mark; the Google login is out at the end', async () => {
  const { r, g, d } = await run([chooser(1), consent(['See your primary Google Account email address', 'See your personal info']), IN]);
  assert.equal(r.ok, true);
  assert.deepEqual(d.pressed.map(p => p[0]), ['google', 'account', 'allow']);
  assert.deepEqual([g.loaded, g.removed], [1, 1]);
});

for (const [name, pages, why] of [
  ['a password page', [page('Welcome. Enter your password')], 'password'],
  ['a captcha', [page('Type the text. Prove you\'re human, captcha')], 'captcha'],
  ['a wider permission', [chooser(1), consent(['See your email address', 'See and download all your Google Drive files'])], 'permission'],
  ['an unclear account', [chooser(2)], 'account'],
  ['a signed-out Mac', [page('Sign in\nEmail or phone')], 'google-signed-out'],
]) {
  test(`${name} stops the sign-in with its reason, and the Google login is still taken out`, async () => {
    const { r, g, d } = await run(pages);
    assert.equal(r.ok, false); assert.equal(r.why, why);
    assert.equal(g.removed, 1);
    assert.ok(!d.pressed.some(p => p[0] === 'allow' || (p[0] === 'account' && why === 'account')), 'nothing was allowed');
  });
}

test('the account named in the settings is chosen among several', async () => {
  const { r, d } = await run([chooser(3), IN], { settings: { google: 'person-2' } });
  assert.equal(r.ok, true); assert.deepEqual(d.pressed[1], ['account', 'person-2']);
});

test('a Google login that cannot be taken out is reported and fails the sign-in', async () => {
  const g = { load: async () => {}, remove: async () => { throw new Error('left'); } };
  const r = await signInWithGoogle({ app: 'example', settings: APP, driver: driver([IN]), google: g, signedIn: s => s.text.includes('MARK-IN') });
  assert.equal(r.ok, false); assert.equal(r.stuck, true);
});

test('an app with no Sign in with Google button gives why none', async () => {
  const { r } = await run([IN], { driver: { button: false } });
  assert.equal(r.why, 'none');
});

test('browserGoogle loads the Google cookies, then the worker browser holds none of them before any tab of a run', async t => {
  const held = [], orders = [];
  const hosts = [];
  const order = async (_k, name, body) => { orders.push(name); if (name === 'signIn') hosts.push(body.hosts); else if (name === 'cookies') held.push(...body.cookies); else { const left = held.filter(c => body.sites.some(s => c.domain.endsWith(s))).length; held.length = 0; return { left: 0, dropped: left }; } return {}; };
  const read = async () => [{ name: 'SID', value: 'v', domain: '.google.com', path: '/' }, { name: 'other', value: 'v', domain: '.bank.example', path: '/' }];
  const drive = async () => ({ driver: driver([IN]), close: async () => {} });
  const r = await browserGoogle({ apps: { example: APP }, profileDir: '~/x/profile' }, 'example', { stateDir: tmpdir(), start: async () => ({ ok: true, cdpUrl: 'http://127.0.0.1:1' }), keeper: async () => ({}), order, read, drive });
  assert.equal(r.ok, true);
  assert.deepEqual(orders, ['cookies', 'dropCookies', 'signIn', 'cookies', 'dropCookies', 'signIn'], 'the probe cookie is set and taken out first, then the login, inside the time the tab may post');
  assert.deepEqual(hosts, [['app.example', 'accounts.google.com'], []], "Google's sign-in host and the app's own, closed after");
  assert.equal(held.length, 0, 'no Google cookie is left');
  assert.ok(t);
});

test('the time the tab may post is closed also when the sign-in tab fails', async () => {
  const hosts = [], tabs = [];
  const order = async (_k, name, body) => { if (name === 'signIn') hosts.push(body.hosts); return { left: 0, dropped: 1 }; };
  const r = await browserGoogle({ apps: { example: { ...APP, signInAddress: 'https://id.app.example/enter' } }, profileDir: '~/x/profile' }, 'example', { stateDir: tmpdir(), start: async () => ({ ok: true, cdpUrl: 'x' }), keeper: async () => ({}), order,
    read: async () => [{ name: 'SID', value: 'v', domain: '.google.com', path: '/' }], drive: async (_u, s) => { tabs.push(s.hosts); throw new Error('no tab'); }, waitMs: 0 });
  assert.equal(r.ok, false);
  assert.deepEqual(hosts, [['app.example', 'id.app.example', 'accounts.google.com'], []], 'the app and its sign-in page on another host');
  assert.deepEqual(tabs, [['app.example', 'id.app.example', 'accounts.google.com']], 'the tab of the engine reaches them too');
});

test('a profile with no Google login gives google-signed-out', async () => {
  const r = await browserGoogle({ apps: { example: APP }, profileDir: '~/x/profile' }, 'example', { stateDir: tmpdir(), start: async () => ({ ok: true, cdpUrl: 'x' }), keeper: async () => ({}), order: async () => ({ left: 0, dropped: 1 }), read: async () => [], drive: async () => ({ driver: driver([IN]), close: async () => {} }) });
  assert.equal(r.why, 'google-signed-out');
});

// ---- the gate ----
function gateRig(t, { local = false, google: g } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'google-gate-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const st = { signedIn: false }, raised = [];
  const gate = createGate({ apps: { example: APP }, dir, local, mac: 'Desk Mac', load: async () => ({ status: 200, text: st.signedIn ? 'MARK-IN' : 'Sign in please' }), reimport: async () => {},
    google: async () => { const r = await g(st); return r; }, raise: o => { raised.push(o); return { joined: false }; } });
  return { gate, st, raised, dir };
}
for (const local of [false, true]) {
  test(`a signed-out app is signed in with Google with no question (${local ? 'the other Mac' : 'this Mac'})`, async t => {
    const r = gateRig(t, { local, google: async st => { st.signedIn = true; return { ok: true }; } });
    const out = await r.gate.before('example', 'T-1');
    assert.equal(out.go, true); assert.equal(r.raised.length, 0);
    const line = readFileSync(join(r.dir, SIGNOUTS_FILE), 'utf8').trim().split('\n').map(l => JSON.parse(l)).find(l => l.google);
    assert.deepEqual([line.app, line.mac, line.result], ['example', 'Desk Mac', 'signed-in']);
  });
}
test('the other Mac with Google stopped is refused as signed out and asks nobody', async t => {
  const r = gateRig(t, { local: true, google: async () => ({ ok: false, why: 'captcha', reason: 'captcha' }) });
  const out = await r.gate.before('example', 'T-1');
  assert.deepEqual([out.go, out.why, out.tried.map(t => t.step)], [false, 'signed-out', ['import', 'google']]);
  assert.equal(r.raised.length, 0);
});
for (const why of ['password', 'captcha', 'permission', 'account', 'none']) {
  test(`${why} raises today's one question for the app`, async t => {
    const r = gateRig(t, { google: async () => ({ ok: false, why, reason: why }) });
    assert.deepEqual(await r.gate.before('example', 'T-1'), { go: false, why: 'asked' });
    assert.equal(r.raised.length, 1); assert.equal(r.raised[0].cause.key, 'example');
  });
}

function liveRig(t, apps) {
  const dir = mkdtempSync(join(tmpdir(), 'google-live-')); const db = open(':memory:');
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const browser = { apps: Object.fromEntries(apps.map(a => [a, APP])) };
  const si = liveSignIn({ db, browser, stateDir: dir, mac: 'Desk Mac', load: async () => ({ status: 200, text: 'Sign in please' }), reimport: async () => {}, google: async () => ({ ok: false, why: 'google-signed-out', reason: 'out' }) });
  const tickets = apps.flatMap((a, i) => [0, 1].map(j => ({ id: `T-${i}${j}`, body: `x\n\`\`\`browser\n${JSON.stringify({ apps: [a] })}\n\`\`\`\n` })));
  tickets.forEach((tk, i) => { db.upsertTicket({ id: tk.id, source: 't', job: 'build' }); db.startRun({ id: `r${i}`, ticket: tk.id, job: 'build' }); });
  return { db, si, tickets };
}
test('a Mac signed out of Google raises one question that names Google and the Mac, however many apps and tickets wait', async t => {
  const r = liveRig(t, ['one', 'two', 'three']);
  const out = await Promise.all(r.tickets.map((tk, i) => r.si.start({ run: `r${i}`, step: { id: 'make' }, ticket: tk })));
  assert.ok(out.every(e => e?.signedOut), out.map(e => e?.message).join('; '));
  assert.equal(r.db.openQuestionIds().length, 1, 'one question');
  const q = r.db.openQuestion(r.db.openQuestionIds()[0]);
  assert.match(JSON.stringify(q), /Sign in to Google in Chrome on Desk Mac/);
});

test('the write block lets out only Google sign-in hosts and the app, and keeps refused kinds refused', () => {
  const p = { appHosts: ['app.example'] };
  for (const u of ['https://accounts.google.com/o/oauth2/auth', 'https://app.example/login', 'https://ssl.gstatic.com/a.js']) assert.equal(decideGoogleSignIn({ method: 'POST', url: u }, p).allow, true, u);
  for (const u of ['https://mail.google.com/', 'https://other.example/', 'https://paypal.com/x']) assert.equal(decideGoogleSignIn({ method: 'GET', url: u }, p).allow, false, u);
  assert.equal(decideGoogleSignIn({ method: 'GET', url: 'https://bank.example/' }, { appHosts: ['bank.example'], refusedSites: ['bank.example'] }).allow, false);
});

test('a settings file with google on an app loads', async () => {
  const { validate } = await import('../src/schema.mjs');
  const cfg = { adapters: { agent: { browser: { port: 9333, profileDir: '/tmp/x', apps: { demo: { address: 'http://127.0.0.1:1', signedIn: 'Hello', google: 'someone' } } } } } };
  assert.deepEqual(validate('config', cfg), []);
});

// ---- faults of the first real runs ----
const OUT = { url: 'https://app.example/login', text: 'Sign in please', accounts: [], permissions: [] };

test('the tab is closed before the Google login is taken out, so the page cannot set a Google cookie after the removal', async () => {
  let tabOpen = true, left = 0;
  const g = { load: async () => {}, remove: async () => { if (tabOpen) left = 2; if (left) throw new Error('left'); } };
  const r = await signInWithGoogle({ app: 'example', settings: APP, driver: driver([IN]), google: g, signedIn: s => s.text.includes('MARK-IN'), closeTab: async () => { tabOpen = false; } });
  assert.equal(r.ok, true); assert.equal(left, 0);
});

test('a removal that fails once is tried again before the login counts as stuck', async () => {
  let n = 0;
  const g = { load: async () => {}, remove: async () => { if (++n < 3) throw new Error('left'); } };
  const r = await signInWithGoogle({ app: 'example', settings: APP, driver: driver([IN]), google: g, signedIn: s => s.text.includes('MARK-IN'), waitMs: 0 });
  assert.equal(r.ok, true); assert.equal(n, 3);
});

test('a removal that always fails ends the worker browser, by force when the first end did nothing', async () => {
  const ends = [];
  let probes = 0;
  const order = async (_k, name) => { if (name !== 'dropCookies') return {}; return probes++ === 0 ? { left: 0, dropped: 1 } : { left: 2, dropped: 0 }; };
  const r = await browserGoogle({ apps: { example: APP }, profileDir: '~/x/profile' }, 'example', { stateDir: tmpdir(), start: async () => ({ ok: true, cdpUrl: 'x' }), keeper: async () => ({}), order,
    read: async () => [{ name: 'SID', value: 'v', domain: '.google.com', path: '/' }], drive: async () => ({ driver: driver([IN]), close: async () => {} }),
    end: (_b, o) => { ends.push(o.signal ?? 'SIGTERM'); return o.signal === 'SIGKILL'; }, waitMs: 0 });
  assert.equal(r.stuck, true);
  assert.deepEqual(ends, ['SIGTERM', 'SIGKILL']);
  assert.equal(r.ended, true);
});

test('3 accounts and no setting stop with why account and one question that asks to name the account', async t => {
  const { r } = await run([chooser(3)]);
  assert.equal(r.why, 'account'); assert.match(r.reason, /3 Google accounts/);
  const raised = [];
  const dir = mkdtempSync(join(tmpdir(), 'google-pick-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const gate = createGate({ apps: { example: APP }, dir, mac: 'Desk Mac', load: async () => ({ status: 200, text: 'Sign in please' }), reimport: async () => {}, google: async () => r, raise: o => { raised.push(o); return { joined: false }; } });
  await gate.before('example', 'T-1');
  assert.equal(raised.length, 1); assert.equal(raised[0].pick, true);
  assert.match(questionFor(raised[0].cause, { pick: true, why: r.reason }).text, /Name the Google account for example/);
});

test('a Google sign-in that returns to the app signed out names where it stopped', async () => {
  const { r } = await run([chooser(1), OUT, OUT, OUT]);
  assert.equal(r.ok, false); assert.equal(r.why, 'failed');
  assert.match(r.reason, /did not show its signed-in mark/);
  assert.match(r.reason, /returned to the app signed out/);
  assert.match(r.reason, /pressed: google, account/);
});

test('a Google sign-in that stays on a Google page names its kind', async () => {
  const { r } = await run([page('Something else here')]);
  assert.match(r.reason, /stayed on a Google page \(other\)/);
});
