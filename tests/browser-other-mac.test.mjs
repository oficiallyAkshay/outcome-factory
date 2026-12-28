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

test('the receiver reports the browser only with Chrome for Testing, a good last import and a passed last check', () => {
  assert.deepEqual(browserReady({ stateDir: ready(), chrome }), { ok: true, why: null });
  assert.match(browserReady({ stateDir: ready(), chrome: () => null }).why, /Chrome for Testing is not on this Mac/);
  assert.match(browserReady({ stateDir: dir(), chrome }).why, /no import/);
  assert.match(browserReady({ stateDir: ready({ imp: { ok: false } }), chrome }).why, /import .*failed/);
  assert.match(browserReady({ stateDir: ready({ imp: { prompt: true } }), chrome }).why, /keychain approval/);
  assert.match(browserReady({ stateDir: ready({ closed: 'quiet: a window opened' }), chrome }).why, /did not pass/);
  assert.match(browserReady({ stateDir: ready({ health: { prev: ['tabs'] } }), chrome }).why, /did not pass: tabs/);
  const none = dir(); writeFileSync(join(none, 'browser-imports.jsonl'), `${JSON.stringify({ ok: true })}\n`);
  assert.match(browserReady({ stateDir: none, chrome }).why, /has not run/);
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

const settings = { app: 'Stand-in Chrome', profileDir: '/x/signed-in', port: 9333, apps: { shop: { signedIn: 'Welcome back' } } };
const body = 'Open the shop.\n```browser\n{"apps":["shop"]}\n```\n';
const fakes = (over = {}) => {
  const seen = { env: 0, lines: [] };
  return { seen, deps: { load: async () => ({ status: 200, text: 'Welcome back' }), reimport: async () => {}, cookieSource: () => null, writePolicy: () => null,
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

test('a job whose site is signed out on the second Mac is refused with its code, and no browser starts for it', async () => {
  const { seen, deps } = fakes({ load: async () => OUT });
  const r = await startBrowserJob({ browser: settings, request: { run: 'r1', ticket: 'T-1', body }, stateDir: dir(), deps });
  assert.deepEqual([r.ok, r.code, r.app], [false, 'browser-signed-out', 'shop']);
  assert.match(`${r.code}: ${r.reason}`, BROWSER_REFUSED);
  assert.equal(seen.env, 0);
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

test('only a run placed on the other Mac that needs the browser sends the browser variable, and its lines travel on stderr', () => {
  assert.deepEqual(browserJobVars({ at: 'here', needs: true, run: 'r' }), {});
  assert.deepEqual(browserJobVars({ at: 'remote', needs: false, run: 'r' }), {});
  const v = JSON.parse(browserJobVars({ at: 'remote', needs: true, run: 'r1', ticket: 'T-1', body: 'x' }).OF_BROWSER_JOB);
  assert.deepEqual([v.run, v.machine], ['r1', 'other Mac']);
  assert.deepEqual(JSON.parse(BROWSER_LINES.exec('[cell] browser-lines [{"run":"r1"}]')[1]), [{ run: 'r1' }]);
});
