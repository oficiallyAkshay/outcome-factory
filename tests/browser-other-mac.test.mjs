// The signed-in browser on the second Mac: its sign-in check asks no one and sends the run to the engine's Mac, its sheet reports the browser only
// when it works, and its run lines carry the machine and the keys. Made-up state, stand-in sites, no real Chrome, cookie, keychain or account.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createGate } from '../src/sign-in.mjs';
import { browserReady } from '../src/browser-ready.mjs';
import { startBrowserJob } from '../src/receiver-browser.mjs';
import { appsNote, logLook, startsFile } from '../src/signed-in-browser.mjs';
import { writeRunLines } from '../src/browser-cleanup.mjs';
import { BROWSER_REFUSED, appendRunLines, browserJobVars } from '../src/browser-place.mjs';
import { moveOn, placesLeft } from '../adapters/agent/cells.mjs';
import { BROWSER_LINES } from '../adapters/agent/remote.mjs';
import { sheet } from '../cell/receiver/sheet.mjs';

const dir = () => mkdtempSync(join(tmpdir(), 'of-other-mac-'));
const OUT = { status: 200, text: 'Please sign in' };

test('a site signed out on the second Mac sends the run to the engine\'s Mac and raises no question', async () => {
  const raised = [];
  const gate = createGate({ apps: { shop: { signedIn: 'Welcome back' } }, dir: dir(), local: true, load: async () => OUT, reimport: async () => {}, raise: o => { raised.push(o); return { joined: false }; } });
  const r = await gate.before('shop', 'T-1');
  assert.deepEqual([r.go, r.why], [false, 'signed-out']);
  assert.deepEqual(raised, [], 'no question is raised');
});

test('a keychain that refused on the second Mac also raises no question', async () => {
  const raised = [];
  const gate = createGate({ apps: { shop: { signedIn: 'Welcome back' } }, dir: dir(), local: true, load: async () => OUT, reimport: async () => { throw Object.assign(new Error('no key'), { refused: true }); }, raise: o => { raised.push(o); return { joined: false }; } });
  const r = await gate.before('shop', 'T-1');
  assert.deepEqual([r.go, r.why, raised.length], [false, 'keychain', 0]);
});

test('a new import that repairs the login lets the run go on there', async () => {
  let jar = 'old';
  const gate = createGate({ apps: { shop: { signedIn: 'Welcome back' } }, dir: dir(), local: true, load: async () => (jar === 'new' ? { status: 200, text: 'Welcome back' } : OUT), reimport: async () => { jar = 'new'; } });
  assert.equal((await gate.before('shop', 'T-1')).go, true);
});

test('the refusal of the second Mac moves the run to the next place with no failed try', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', title: 't' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' });
  const far = { slots: 1, has: { here: ['signed-in-browser'], other: ['mac'], cells: [] } };
  const reason = 'job failed: browser-signed-out: shop is not usable on this Mac (signed-out)';
  assert.match(reason, BROWSER_REFUSED);
  const e = moveOn(db, 'T-1#1', reason, far, { at: 'other' });
  assert.equal(e.kind, 'transient');
  assert.equal(e.lacks, true);
  assert.equal(db.openQuestion('T-1'), null);
  assert.deepEqual(placesLeft(db, 'T-1#1', far), ['here']);
});

const ready = (over = {}) => {
  const d = dir();
  writeFileSync(join(d, 'browser-imports.jsonl'), `${JSON.stringify({ ok: true, prompt: false, ...over.imp })}\n`);
  writeFileSync(join(d, 'browser-health.json'), JSON.stringify({ at: 1, prev: [], alarmed: [], ...over.health }));
  if (over.closed) writeFileSync(join(d, 'browser-closed.json'), JSON.stringify({ at: 1, why: over.closed }));
  return d;
};
const chrome = () => '/stand-in/chrome';

test('the receiver reports the browser with Chrome for Testing and an import that needed no keychain approval; the routine check keeps no job away', () => {
  assert.deepEqual(browserReady({ stateDir: ready(), chrome }), { ok: true, why: null });
  assert.match(browserReady({ stateDir: ready(), chrome: () => null }).why, /Chrome for Testing is not on this Mac/);
  assert.match(browserReady({ stateDir: dir(), chrome }).why, /no import/);
  assert.match(browserReady({ stateDir: ready({ imp: { ok: false, prompt: true } }), chrome }).why, /keychain approval/);
  assert.equal(browserReady({ stateDir: ready({ imp: { ok: false } }), chrome }).ok, true);
  assert.equal(browserReady({ stateDir: ready({ closed: 'quiet: a window opened', health: { prev: ['tabs'] } }), chrome }).ok, true);
});

const cfg = { service: { repos: { web: 'a/web' } } };
const mac = { CELL_VERSION: '3', CELL_BOARD_DIR: '/board' };
const rest = { fetchOk: async () => true, readable: () => true, exists: () => true, pmset: async () => 'SleepDisabled 1' };
test('the sheet of a Mac says browser true only when the readiness check passes, and gives the reason when it fails', async () => {
  const up = await sheet({ config: cfg, env: mac, platform: 'darwin', deps: { ...rest, ready: () => ({ ok: true }) } });
  assert.equal(up.browser, true);
  const down = await sheet({ config: cfg, env: mac, platform: 'darwin', deps: { ...rest, ready: () => ({ ok: false, why: 'the last import needed the keychain approval' }) } });
  assert.equal(down.browser, false);
  assert.match(down.lacks['signed-in-browser'], /keychain approval/);
});

const settings = { app: 'Stand-in Chrome', profileDir: join(dir(), 'browser', 'signed-in'), port: 9333, apps: { shop: { signedIn: 'Welcome back' } } };
const body = 'Open the shop.\n```browser\n{"apps":["shop"]}\n```\n';
const fakes = (over = {}) => {
  const seen = { env: 0, lines: [] };
  return { seen, deps: { places: { dir: dir() }, google: async () => ({ ok: false, why: 'none', reason: 'no Sign in with Google' }), load: async () => ({ status: 200, text: 'Welcome back' }), reimport: async () => {}, cookieSource: () => null, writePolicy: () => null,
    startedEnv: async () => { seen.env++; return { OF_BROWSER_CDP: 'http://127.0.0.1:9333' }; }, noteRun: () => {}, cleanupRun: async (_b, info) => { seen.lines.push(info); return [{ run: info.run, app: 'shop', opened: true, machine: info.machine, keys: info.keys }]; }, ...over } };
};

test('a job on the second Mac starts the browser of that Mac and sends its run line back with machine and keys', async () => {
  const { seen, deps } = fakes();
  const r = await startBrowserJob({ browser: settings, request: { run: 'r1', ticket: 'T-1', body, machine: 'other Mac' }, stateDir: dir(), deps });
  assert.equal(r.ok, true);
  assert.deepEqual(r.env, { OF_BROWSER_CDP: 'http://127.0.0.1:9333' });
  const lines = await r.finish({ keys: true });
  assert.deepEqual([lines[0].machine, lines[0].keys, seen.lines[0].machine], ['other Mac', true, 'other Mac']);
  assert.equal((await r.finish({ keys: false }))[0].keys, false);
});

test('a job whose site is signed out in its own browser on the second Mac is refused with its code', async () => {
  const { seen, deps } = fakes({ load: async () => OUT });
  const r = await startBrowserJob({ browser: settings, request: { run: 'r1', ticket: 'T-1', body }, stateDir: dir(), deps });
  assert.deepEqual([r.ok, r.code, r.app], [false, 'browser-signed-out', 'shop']);
  assert.match(`${r.code}: ${r.reason}`, BROWSER_REFUSED);
  assert.deepEqual([seen.env, r.env, seen.lines], [1, undefined, []], 'its browser was looked at, and no job got it');
});

test('a browser that is down on the second Mac refuses the job the same way', async () => {
  const { deps } = fakes({ startedEnv: async () => ({ OF_BROWSER_ERROR: 'Chrome for Testing is not installed on this machine' }) });
  const r = await startBrowserJob({ browser: settings, request: { run: 'r1', body }, stateDir: dir(), deps });
  assert.deepEqual([r.ok, r.code], [false, 'browser-down']);
});

test('a run line carries machine and keys, and a line sent back from the other Mac is written with them', () => {
  const d = dir(), file = join(d, 'browser-runs.jsonl');
  const [l] = writeRunLines(file, { run: 'r1', apps: ['shop'], hostsOf: () => ['example.com'], started: true, urls: [], tabsLeft: 0, filesLeft: 0, end: 'end', machine: 'engine Mac', keys: true });
  assert.deepEqual([l.machine, l.keys], ['engine Mac', true]);
  appendRunLines(d, [{ at: 5, run: 'r2', ticket: 'T-2', app: 'shop', opened: true, asked: false, tabsLeft: 0, filesLeft: 0, end: 'end', machine: 'other Mac', keys: true, cookie: 'never kept' }]);
  const rows = readFileSync(file, 'utf8').trim().split('\n').map(x => JSON.parse(x));
  assert.deepEqual([rows[1].machine, rows[1].keys, rows[1].opened, 'cookie' in rows[1]], ['other Mac', true, true, false]);
});

test('the start line of a job on the other Mac reaches the engine\'s browser-starts file once', async () => {
  const other = dir(), engine = dir();
  const { deps } = fakes({ startedEnv: async () => {
    logLook(startsFile({ stateDir: other }), { id: 'r9', when: 'start', quiet: true, why: 'ok', checks: [{ name: 'a', ok: true }], owned: 0, machine: 'mac-two' }, { now: () => 7 });
    logLook(startsFile({ stateDir: other }), { id: 'rx', when: 'start', quiet: true, why: 'ok', machine: 'mac-two' }, { now: () => 8 });
    return { OF_BROWSER_CDP: 'http://127.0.0.1:9333' };
  } });
  const r = await startBrowserJob({ browser: settings, request: { run: 'r9', ticket: 'T-9', body }, stateDir: other, deps });
  const lines = await r.finish({ keys: false });
  appendRunLines(engine, lines);
  appendRunLines(engine, lines); // the answer read again
  const rows = readFileSync(startsFile({ stateDir: engine }), 'utf8').trim().split('\n').map(x => JSON.parse(x));
  assert.deepEqual(rows.map(x => [x.id, x.when, x.machine, x.at, x.checks.length]), [['r9', 'start', 'mac-two', 7, 1]]);
  assert.equal(readFileSync(join(engine, 'browser-runs.jsonl'), 'utf8').trim().split('\n').length, 2, 'the run line is not a look');
});

test('only a run placed on the other Mac that needs the browser sends the browser variable, and its lines travel on stderr', () => {
  assert.deepEqual(browserJobVars({ far: false, needs: true, run: 'r' }), {});
  assert.deepEqual(browserJobVars({ far: true, needs: false, run: 'r' }), {});
  const v = JSON.parse(browserJobVars({ far: true, needs: true, run: 'r1', ticket: 'T-1', body: 'x' }).OF_BROWSER_JOB);
  assert.deepEqual([v.run, v.machine], ['r1', 'other Mac']);
  assert.deepEqual(JSON.parse(BROWSER_LINES.exec('[cell] browser-lines [{"run":"r1"}]')[1]), [{ run: 'r1' }]);
});

// A Mac with `browser` in its settings makes its own first import and check (keepBrowser), and the sheet reads the result.
// Made-up cookie file, stand-in page on 127.0.0.1, no real Chrome, keychain or account.
const firstMac = async (t, { check = {} } = {}) => {
  const base = dir();
  const { createServer } = await import('node:http');
  const { DatabaseSync } = await import('node:sqlite');
  const page = createServer((_q, r) => r.end('Welcome back'));
  await new Promise(ok => page.listen(0, '127.0.0.1', ok));
  t.after(() => page.close());
  const profile = join(base, 'owner-chrome');
  mkdirSync(join(profile, 'Default', 'Network'), { recursive: true });
  const db = new DatabaseSync(join(profile, 'Default', 'Network', 'Cookies'));
  db.exec('CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER)');
  db.prepare("INSERT INTO cookies VALUES ('127.0.0.1', 'sid', 'made-up-value', x'', '/', 0, 0, 1, 1)").run();
  db.close();
  const browser = { app: 'Stand-in Chrome', profileDir: join(base, 'browser', 'signed-in'), chromeDir: profile, port: 9444, apps: { shop: { address: `http://127.0.0.1:${page.address().port}/`, signedIn: 'Welcome back' } } };
  const stateDir = join(base, 'board', 'state');
  mkdirSync(stateDir, { recursive: true });
  const { importCookies } = await import('../src/cookie-import.mjs');
  const folder = join(base, 'browser');
  const tools = { list: () => [], isTesting: () => true, tabs: async () => [], sweep: async () => ({}), running: () => false, ...check };
  const deps = { platform: 'darwin', home: base, tools, importer: o => importCookies({ ...o, keyProvider: async () => 'made-up-key' }), every: 10_000 };
  return { base, browser, stateDir, deps, folder };
};

test('a Mac with the browser in its settings and no past import reports a working browser after its first start, with no job sent', async t => {
  const { keepBrowser } = await import('../src/receiver-browser.mjs');
  const m = await firstMac(t);
  assert.match(browserReady({ stateDir: m.stateDir, chrome }).why, /no import/);
  const logs = [];
  const keeper = keepBrowser({ browser: m.browser, stateDir: m.stateDir, deps: m.deps, log: l => logs.push(l) });
  t.after(() => keeper.stop());
  const r = await keeper.first;
  assert.equal(r.ok, true, logs.join('\n'));
  assert.deepEqual(browserReady({ stateDir: m.stateDir, chrome }), { ok: true, why: null });
  const lines = readFileSync(join(m.stateDir, 'browser-imports.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual([lines.length, lines[0].ok, lines[0].cookies, lines[0].prompt], [1, true, 1, false]);
  const up = await sheet({ config: cfg, env: { ...mac, CELL_BOARD_DIR: join(m.base, 'board') }, platform: 'darwin', deps: { ...rest, ready: o => browserReady({ ...o, chrome }) } });
  assert.equal(up.browser, true);
});

test('a second start makes no second first import, and the routine check repeats on its clock', async t => {
  const { keepBrowser } = await import('../src/receiver-browser.mjs');
  const m = await firstMac(t);
  let at = 100;
  const deps = { ...m.deps, every: 15, now: () => ++at };
  const a = keepBrowser({ browser: m.browser, stateDir: m.stateDir, deps }); await a.first; a.stop();
  const b = keepBrowser({ browser: m.browser, stateDir: m.stateDir, deps }); t.after(() => b.stop()); await b.first;
  assert.equal(readFileSync(join(m.stateDir, 'browser-imports.jsonl'), 'utf8').trim().split('\n').length, 1);
  const stamp = () => JSON.parse(readFileSync(join(m.stateDir, 'browser-health.json'), 'utf8')).at;
  const was = stamp();
  for (const end = Date.now() + 5000; stamp() === was && Date.now() < end;) await new Promise(r => setTimeout(r, 10));
  assert.ok(stamp() > was, 'the check ran again with no job');
  assert.equal(keepBrowser({ browser: null, stateDir: m.stateDir }), null);
});

test('a routine check that fails on that Mac still raises its fault, and its sheet keeps the browser', async t => {
  const { keepBrowser } = await import('../src/receiver-browser.mjs');
  const m = await firstMac(t);
  const ps = [{ pid: 4242, command: `/stand-in/Chrome --user-data-dir=${join(m.folder, 'worker')} --remote-debugging-port=9444` }];
  const keeper = keepBrowser({ browser: m.browser, stateDir: m.stateDir, deps: { ...m.deps, tools: { ...m.deps.tools, list: () => ps, isTesting: () => false } } });
  t.after(() => keeper.stop());
  const r = await keeper.first;
  assert.equal(r.ok, false);
  assert.match(readFileSync(join(m.stateDir, 'browser-closed.json'), 'utf8'), /one-browser: pid 4242 is not Chrome for Testing/);
  const down = await sheet({ config: cfg, env: { ...mac, CELL_BOARD_DIR: join(m.base, 'board') }, platform: 'darwin', deps: { ...rest, ready: o => browserReady({ ...o, chrome }) } });
  assert.equal(down.browser, true);
});

const ADDRESS = 'http://127.0.0.1:4100/';
test('a job on a Mac is told the name and the address of each app of its ticket, from the settings of that Mac', async () => {
  const mine = { ...settings, apps: { shop: { signedIn: 'Welcome back', address: ADDRESS }, other: { signedIn: 'x', address: 'http://127.0.0.1:4200/' } } };
  const { deps } = fakes();
  const r = await startBrowserJob({ browser: mine, request: { run: 'r1', ticket: 'T-1', body, machine: 'other Mac' }, stateDir: dir(), deps });
  assert.equal(r.note, `Your browser is open and signed in: its address is in OF_BROWSER_CDP.\nThe apps of this ticket and where they are: shop is at ${ADDRESS}. Open each at its address; never ask the owner for it.\n`);
  assert.equal(appsNote(settings, body), '', 'an app with no address in the settings adds nothing');
});

test('two jobs on the other Mac with the same step name keep their own run names, tabs and clean-up', async () => {
  const seen = { started: [], cleaned: [] };
  const deps = { ...fakes().deps, startedEnv: async (_b, o) => { seen.started.push(o.id); return { OF_BROWSER_CDP: 'http://127.0.0.1:9333' }; }, cleanupRun: async (_b, info) => { seen.cleaned.push(info.run); return []; } };
  const one = await startBrowserJob({ browser: settings, request: { run: 'T-1#1', ticket: 'T-1', body, machine: 'other Mac' }, stateDir: dir(), deps });
  const two = await startBrowserJob({ browser: settings, request: { run: 'T-2#1', ticket: 'T-2', body, machine: 'other Mac' }, stateDir: dir(), deps });
  await one.finish({ keys: true });
  assert.deepEqual([seen.started, seen.cleaned], [['T-1#1', 'T-2#1'], ['T-1#1']], 'the end of one job cleans only its own tabs');
  await two.finish({ keys: true });
});

test('a job on the other Mac writes one run-end look with its run id before its tabs end, and the look reaches the engine', async () => {
  const other = dir(), engine = dir(), order = [];
  const { deps } = fakes({
    lookAt: async (b, when, o) => { order.push(['look', when, o.id, o.ends]); logLook(startsFile(o.deps), { id: o.id, when, quiet: true, why: 'ok', checks: [{ name: 'no-sound', ok: true }], owned: 1, machine: 'mac-two' }, { now: () => 9 }); return { quiet: true }; },
    cleanupRun: async (_b, info) => { order.push(['cleanup']); return [{ run: info.run, app: 'shop', machine: info.machine, keys: info.keys }]; },
  });
  const r = await startBrowserJob({ browser: settings, request: { run: 'r7', ticket: 'T-7', body }, stateDir: other, deps });
  const lines = await r.finish({ keys: false });
  assert.deepEqual(order, [['look', 'run-end', 'r7', false], ['cleanup']]);
  appendRunLines(engine, lines);
  const rows = readFileSync(startsFile({ stateDir: engine }), 'utf8').trim().split('\n').map(x => JSON.parse(x));
  assert.deepEqual(rows.map(x => [x.id, x.when, x.checks.length]), [['r7', 'run-end', 1]]);
});

test('the job for the other Mac carries the settings of only the apps its ticket names', () => {
  const apps = { shop: { signedIn: 'Welcome back' }, wiki: { signedIn: 'Wiki in' } };
  const sent = over => JSON.parse(browserJobVars({ far: true, needs: true, run: 'r1', ticket: 'T-1', body, apps, ...over }).OF_BROWSER_JOB);
  assert.deepEqual(sent().apps, { shop: apps.shop });
  assert.equal('apps' in sent({ body: 'no block' }), false);
  assert.equal('apps' in sent({ apps: { wiki: apps.wiki } }), false);
  assert.equal('apps' in sent({ apps: undefined }), false);
});

test('an app that Mac\'s settings lack comes with the job and is checked by the gate there', async () => {
  const both = 'Open both.\n```browser\n{"apps":["shop","wiki"]}\n```\n';
  const { seen, deps } = fakes({ load: async (_b, app) => (app === 'wiki' ? OUT : { status: 200, text: 'Welcome back' }) });
  const r = await startBrowserJob({ browser: settings, request: { run: 'r1', ticket: 'T-1', body: both, apps: { wiki: { signedIn: 'Wiki in' } } }, stateDir: dir(), deps });
  assert.deepEqual([r.ok, r.code, r.app, r.env], [false, 'browser-signed-out', 'wiki', undefined]);
  assert.equal(seen.env, 1);
});

test('an app both the job and that Mac hold is read from that Mac\'s own settings', async () => {
  const marks = [];
  const { deps } = fakes({ load: async (b, app) => { marks.push(b.apps[app].signedIn); return { status: 200, text: 'Welcome back' }; } });
  const r = await startBrowserJob({ browser: settings, request: { run: 'r1', ticket: 'T-1', body, apps: { shop: { signedIn: 'Sent mark' } } }, stateDir: dir(), deps });
  assert.equal(r.ok, true);
  assert.deepEqual([...new Set(marks)], ['Welcome back']);
});

test('a second end of a run keeps the measured record; a run never measured still writes null', () => {
  const d = dir(), file = join(d, 'browser-runs.jsonl');
  const base = { apps: ['shop'], hostsOf: () => ['example.com'], started: true, urls: [], filesLeft: 0, end: 'end' };
  const rows = () => readFileSync(file, 'utf8').trim().split('\n').map(x => JSON.parse(x));
  // engine Mac path: measured end, then a second end that read nothing
  writeRunLines(file, { ...base, run: 'r1', tabsLeft: 0, machine: 'engine Mac' });
  writeRunLines(file, { ...base, run: 'r1', tabsLeft: null, machine: 'engine Mac' });
  assert.deepEqual(rows().map(r => [r.run, r.tabsLeft]), [['r1', 0]]);
  // never measured: the null line is written
  writeRunLines(file, { ...base, run: 'r2', tabsLeft: null });
  assert.deepEqual(rows().map(r => [r.run, r.tabsLeft]), [['r1', 0], ['r2', null]]);
  // other Mac path: lines sent back, the measured one first, then the unmeasured one, and the answer read again
  const line = (run, tabsLeft) => ({ at: 9, run, ticket: 'T-3', app: 'shop', opened: true, asked: false, tabsLeft, filesLeft: 0, end: 'end', machine: 'other Mac', keys: true });
  appendRunLines(d, [line('r3', 0), line('r3', null)]);
  appendRunLines(d, [line('r3', 0), line('r3', null)]);
  assert.deepEqual(rows().filter(r => r.run === 'r3').map(r => r.tabsLeft), [0]);
  appendRunLines(d, [line('r4', null)]);
  assert.deepEqual(rows().filter(r => r.run === 'r4').map(r => r.tabsLeft), [null]);
});

test('a job of the second Mac that was cancelled starts no browser', async () => {
  const { seen, deps } = fakes();
  const r = await startBrowserJob({ browser: settings, request: { run: 'r1', ticket: 'T-1', body }, stateDir: dir(), signal: AbortSignal.abort(), deps });
  assert.deepEqual([r.ok, seen.env], [false, 0]);
  assert.match(r.reason, /stopped/);
});
