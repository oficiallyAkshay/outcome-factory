import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, cpSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkBrowser, browserEnv, browserCause, parseUserDataDir, NO_BROWSER } from '../src/signed-in-browser.mjs';

const cfg = { port: 9333, profileDir: '~/p/signed-in' };
const up = { fetchImpl: async () => ({ ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://x' }) }), command: async () => ({ processInfo: [{ type: 'browser', id: 7 }] }), home: '/h' };
const ps = out => async () => ({ stdout: out });

test('parses the profile folder of a command line, spaces included', () => {
  assert.equal(parseUserDataDir('/Chrome --user-data-dir=/a b/c --remote-debugging-port=9333'), '/a b/c');
  assert.equal(parseUserDataDir('/Chrome --no-first-run'), null);
});
test('attaches only when the port runs exactly the profile folder', async () => {
  const r = await checkBrowser(cfg, { ...up, execFile: ps('Chrome --user-data-dir=/h/p/signed-in --remote-debugging-port=9333') });
  assert.deepEqual(r, { ok: true, cdpUrl: 'http://127.0.0.1:9333' });
});
test('refuses a port whose Chrome runs another folder', async () => {
  const r = await checkBrowser(cfg, { ...up, execFile: ps('Chrome --user-data-dir=/h/other') });
  assert.equal(r.ok, false); assert.match(r.reason, /does not run the signed-in profile folder/);
});
test('refuses when nothing answers, or the folder cannot be read', async () => {
  assert.match((await checkBrowser(cfg, { ...up, fetchImpl: async () => { throw new Error('no'); } })).reason, /no Chrome answers/);
  assert.match((await checkBrowser(cfg, { ...up, command: async () => { throw new Error('x'); } })).reason, /did not say which/);
  assert.equal((await checkBrowser({}, up)).ok, false);
});
test('the agent environment holds the address, or the reason', async () => {
  // With no setting the run still learns why it has no browser (before, it got neither and could not tell a missing setting from a browser that is down).
  assert.deepEqual(await browserEnv(undefined), { OF_BROWSER_ERROR: NO_BROWSER });
  assert.match(NO_BROWSER, /^no signed-in browser is set up on this machine/);
  assert.deepEqual(await browserEnv(cfg, { ...up, execFile: ps('C --user-data-dir=/h/p/signed-in') }), { OF_BROWSER_CDP: 'http://127.0.0.1:9333' });
  assert.ok((await browserEnv(cfg, { ...up, execFile: ps('C --user-data-dir=/h/z') })).OF_BROWSER_ERROR);
});
test('the browser command prints the same reason when no browser is set, and exits 1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-browser-'));
  try {
    cpSync(join(import.meta.dirname, '../template'), dir, { recursive: true });
    const r = spawnSync(process.execPath, [join(import.meta.dirname, '../bin/of.mjs'), 'browser', '--config', join(dir, 'outcome-factory.json')], { cwd: dir, encoding: 'utf8', env: { ...process.env, OF_HOME: join(dir, 'home'), NODE_OPTIONS: '' } });
    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.stdout.trim(), NO_BROWSER);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('a question names its browser cause from its title, body or evidence', () => {
  assert.equal(browserCause({ text: 'Can you set up the browser?', evidence: [`OF_BROWSER_ERROR: ${NO_BROWSER}`] }), 'no signed-in browser is set up on this machine');
  assert.equal(browserCause({ body: 'No Chrome answers on port 9333; the job is not running' }), 'no chrome answers on port 9333');
  assert.equal(browserCause({ text: 'Which colour?' }), null);
});
test('the shipped agent instructions read the browser reason before other work and ask with it', async () => {
  const { readFileSync } = await import('node:fs');
  for (const f of ['build', 'review', 'audit']) {
    const md = readFileSync(join(import.meta.dirname, `../template/index/${f}.md`), 'utf8');
    assert.match(md, /Before any other work, read `OF_BROWSER_ERROR`[^\n]*End blocked at once with that reason, word for word, in your question's evidence/, f);
  }
});

// --- the engine starts the browser itself ---
import { ensureBrowser, startedEnv, reapBrowser, recordFile, browserArgs } from '../src/signed-in-browser.mjs';
import { mkdtempSync as mk, existsSync, readFileSync as rd } from 'node:fs';
const withApp = home => ({ port: 9444, profileDir: `${home}/profile`, app: '/apps/Chrome' });
// A fake browser: answers on the port once `start` has run, as the folder's own browser.
function fake(home) {
  const st = { starts: 0, up: false };
  const deps = {
    home, stepMs: 5, waitMs: 2000,
    fetchImpl: async () => { if (!st.up) throw new Error('refused'); return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://x' }) }; },
    command: async () => ({ processInfo: [{ type: 'browser', id: process.pid }] }),
    execFile: async () => ({ stdout: `Chrome --user-data-dir=${home}/profile` }),
    start: (app, args) => { st.starts++; st.args = args; st.app = app; setTimeout(() => { st.up = true; }, 30); return { pid: process.pid }; },
  };
  return { st, deps };
}
test('with the setting and nothing on the port, a run gets OF_BROWSER_CDP for a browser the engine started on that folder', async () => {
  const home = mk(join(tmpdir(), 'of-b-')); const { st, deps } = fake(home);
  try {
    assert.deepEqual(await startedEnv(withApp(home), deps), { OF_BROWSER_CDP: 'http://127.0.0.1:9444' });
    assert.equal(st.starts, 1); assert.equal(st.app, '/apps/Chrome');
    assert.ok(st.args.includes('--headless=new') && st.args.includes(`--user-data-dir=${home}/profile`) && st.args.includes('--remote-debugging-port=9444') && st.args.includes('--remote-debugging-address=127.0.0.1'));
    assert.equal(browserArgs(withApp(home), home).length, st.args.length);
    assert.ok(existsSync(recordFile(withApp(home), home)));
  } finally { rmSync(home, { recursive: true, force: true }); }
});
test('without an app the engine starts nothing', async () => {
  const home = mk(join(tmpdir(), 'of-b-')); const { st, deps } = fake(home);
  try {
    const r = await startedEnv({ port: 9444, profileDir: `${home}/profile` }, deps);
    assert.match(r.OF_BROWSER_ERROR, /no Chrome answers/); assert.equal(st.starts, 0);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
test('two runs that start together start the browser once', async () => {
  const home = mk(join(tmpdir(), 'of-b-')); const { st, deps } = fake(home);
  try {
    const [a, b] = await Promise.all([ensureBrowser(withApp(home), deps), ensureBrowser(withApp(home), deps)]);
    assert.equal(a.ok && b.ok, true); assert.equal(st.starts, 1);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
test('the engine ends only a browser it started, once unused, or at once on stop', async () => {
  const home = mk(join(tmpdir(), 'of-b-')); const { deps } = fake(home); const cfgB = withApp(home); const killed = [];
  try {
    // One already running (no record): never ended.
    deps.start = () => { throw new Error('must not start'); }; deps.fetchImpl = async () => ({ ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://x' }) });
    assert.equal((await ensureBrowser(cfgB, deps)).ok, true);
    assert.equal(reapBrowser(cfgB, { home, force: true, kill: p => killed.push(p) }), false); assert.deepEqual(killed, []);
    // One the engine started: kept while in use, ended when idle or on stop.
    const file = recordFile(cfgB, home);
    writeFileSync(file, JSON.stringify({ pid: process.pid, at: 1000, used: 1000 }));
    assert.equal(reapBrowser(cfgB, { home, now: () => 1000 + 60_000, kill: p => killed.push(p) }), false);
    assert.equal(reapBrowser(cfgB, { home, now: () => 1000 + 31 * 60_000, kill: p => killed.push(p) }), true);
    assert.deepEqual(killed, [process.pid]); assert.equal(existsSync(file), false);
    writeFileSync(file, JSON.stringify({ pid: process.pid, at: 1000, used: 1000 }));
    assert.equal(reapBrowser(cfgB, { home, force: true, now: () => 1001, kill: p => killed.push(p) }), true);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
test('a browser that does not start is a retried fault with an alarm and asks the owner nothing', async () => {
  const home = mk(join(tmpdir(), 'of-b-')); const { deps } = fake(home);
  try {
    deps.start = () => ({ pid: 2 ** 22 + 12345 }); deps.waitMs = 100; // a process that is not there
    await assert.rejects(startedEnv(withApp(home), deps), e => e.browserDown === true && e.kind === 'transient' && /did not start/.test(e.message) && !e.question && !e.blocked);
    assert.equal(existsSync(`${recordFile(withApp(home), home)}.lock`), false);
    // The runner holds it as a transient step and raises engine:browser.
    const { kindOf } = await import('../src/runner.mjs');
    assert.equal(kindOf(Object.assign(new Error('x'), { kind: 'transient', browserDown: true })), 'transient');
  } finally { rmSync(home, { recursive: true, force: true }); }
});
test('a port held by another profile is refused and nothing is started', async () => {
  const home = mk(join(tmpdir(), 'of-b-')); const { st, deps } = fake(home);
  try {
    st.up = true; deps.execFile = async () => ({ stdout: 'Chrome --user-data-dir=/other' });
    const r = await ensureBrowser(withApp(home), deps);
    assert.equal(r.ok, false); assert.equal(st.starts, 0);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('the config schema accepts app in adapters.agent.browser', async () => {
  const { check, SCHEMAS } = await import('../src/schema.mjs');
  const browser = { port: 9333, profileDir: '~/p', app: '~/b/Chrome' };
  const cfg = { adapters: { agent: { browser } } };
  const errs = check(SCHEMAS.config, cfg).filter(e => /browser/.test(e.path));
  assert.deepEqual(errs, []);
});
