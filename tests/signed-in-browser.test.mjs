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
test('a run with the browser need is told to end blocked with the browser reason when it is set', async () => {
  const { composeIndex, SHIPPED } = await import('../src/instructions.mjs');
  for (const f of ['build', 'review', 'audit']) {
    const md = composeIndex({ file: join(SHIPPED, `${f}.md`), browser: { need: true, apps: [] } }).text;
    assert.match(md, /When \`OF_BROWSER_ERROR\` is set[^\n]*end blocked at once with that reason, word for word, in your question's evidence/, f);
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

// --- tabs that jobs leave open ---
import { closeStaleTabs, tabCloser, portRefused, staleTabMs } from '../src/signed-in-browser.mjs';
const page = (id, url, title = id) => ({ id, type: 'page', url, title });
// A fake browser with tabs, on record as started by the engine (unless `record` is false). Ports in `dead` refuse.
async function withTabs(tabs, run, { record = true } = {}) {
  const home = mk(join(tmpdir(), 'of-t-'));
  const b = { home, cfg: withApp(home), tabs: [...tabs], dead: new Set(), closed: [], clock: 1000, failList: false, failClose: false };
  b.deps = {
    home, now: () => b.clock,
    refused: async (hosts, port) => b.dead.has(port),
    command: async () => ({ processInfo: [{ type: 'browser', id: process.pid }] }),
    execFile: async () => ({ stdout: `Chrome --user-data-dir=${home}/profile` }),
    fetchImpl: async url => {
      const { pathname } = new URL(url);
      if (pathname === '/json/version') return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://x' }) };
      if (pathname === '/json/list') { if (b.failList) throw new Error('list failed'); return { ok: true, json: async () => [...b.tabs] }; }
      const id = pathname.replace('/json/close/', '');
      if (b.failClose) return { ok: false, status: 500 };
      b.closed.push(id); b.tabs = b.tabs.filter(t => t.id !== id);
      return { ok: true };
    },
  };
  try {
    if (record) writeFileSync(recordFile(b.cfg, home), JSON.stringify({ pid: process.pid, at: 1, used: 1 }));
    await run(b);
  } finally { rmSync(home, { recursive: true, force: true }); }
}
const remote = page('r', 'https://example.com/');

test('a tab on a dead port closes after two looks, not one', () => withTabs([remote, page('a', 'http://localhost:4100/')], async b => {
  const state = new Map();
  b.dead.add(4100);
  assert.deepEqual(await closeStaleTabs(b.cfg, state, b.deps), []);
  b.dead.clear(); await closeStaleTabs(b.cfg, state, b.deps); // it answered again: the count starts over
  b.dead.add(4100); await closeStaleTabs(b.cfg, state, b.deps);
  assert.deepEqual(b.closed, []);
  await closeStaleTabs(b.cfg, state, b.deps);
  assert.deepEqual(b.closed, ['a']);
}));

test('a local tab unchanged for an hour closes; a younger or a changed one stays', () => withTabs([remote, page('old', 'http://127.0.0.1:4101/'), page('moved', 'http://[::1]:4102/')], async b => {
  const state = new Map();
  await closeStaleTabs(b.cfg, state, b.deps);
  b.clock += staleTabMs / 2; b.tabs.push(page('young', 'http://localhost:4103/')); b.tabs.find(t => t.id === 'moved').title = 'next';
  await closeStaleTabs(b.cfg, state, b.deps);
  b.clock += staleTabMs / 2;
  await closeStaleTabs(b.cfg, state, b.deps);
  assert.deepEqual(b.closed, ['old']);
}));

test('remote pages, the browser\'s own pages and the last page stay', async () => {
  const keep = [remote, page('c', 'chrome://newtab/'), page('l', 'http://localhost.example.com:4100/')];
  await withTabs(keep, async b => {
    const state = new Map(); b.dead.add(4100);
    await closeStaleTabs(b.cfg, state, b.deps); b.clock += staleTabMs; await closeStaleTabs(b.cfg, state, b.deps);
    assert.deepEqual(b.closed, []);
  });
  await withTabs([page('a', 'http://localhost:4100/'), page('z', 'http://localhost:4100/x'), { id: 'w', type: 'service_worker', url: 'http://localhost:4100/w.js' }], async b => {
    const state = new Map(); b.dead.add(4100);
    await closeStaleTabs(b.cfg, state, b.deps); await closeStaleTabs(b.cfg, state, b.deps); await closeStaleTabs(b.cfg, state, b.deps);
    assert.deepEqual(b.closed, ['a']);
  });
});

test('a browser the engine has no record of, or whose process is another, keeps its tabs', async () => {
  const tabs = [remote, page('a', 'http://localhost:4100/')];
  for (const other of [false, true]) await withTabs(tabs, async b => {
    const state = new Map(); b.dead.add(4100);
    if (other) b.deps.command = async () => ({ processInfo: [{ type: 'browser', id: process.pid + 1 }] });
    await closeStaleTabs(b.cfg, state, b.deps); await closeStaleTabs(b.cfg, state, b.deps);
    assert.deepEqual(b.closed, []);
  }, { record: other });
});

test('a list or a close that fails is logged and the next look still runs', () => withTabs([remote, page('a', 'http://localhost:4100/')], async b => {
  const logs = []; const look = tabCloser(() => b.cfg, { ...b.deps, log: m => logs.push(m) });
  b.dead.add(4100);
  b.failList = true; await look(); assert.match(logs[0], /list failed/);
  b.failList = false; b.failClose = true; await look(); await look(); assert.match(logs[1], /did not close/);
  b.failClose = false; await look(); assert.deepEqual(b.closed, ['a']); assert.equal(logs.length, 2);
}));

test('a port is dead only when every address of the name refuses', async () => {
  const say = codes => async host => codes[host];
  assert.equal(await portRefused(['127.0.0.1', '::1'], 1, say({ '127.0.0.1': 'ECONNREFUSED', '::1': null })), false);
  assert.equal(await portRefused(['127.0.0.1', '::1'], 1, say({ '127.0.0.1': 'ECONNREFUSED', '::1': 'EADDRNOTAVAIL' })), true);
  assert.equal(await portRefused(['127.0.0.1'], 1, say({ '127.0.0.1': 'ETIMEDOUT' })), false);
});

test('a question that says the browser shows a sign-in page names one cause keyed by the host', async () => {
  const { blockedCause } = await import('../src/cause.mjs');
  const a = { text: 'The engine browser still shows the GitHub sign-in page. Can you sign it in?', evidence: ['OF_BROWSER_ERROR is empty'] };
  const b = { text: 'Chrome opened a login page at https://github.com/login for this run', body: 'signed out' };
  const other = { text: 'The browser shows the Example sign-in page' };
  assert.deepEqual(blockedCause(a), { kind: 'browser', key: 'sign-in page: github' });
  assert.deepEqual(blockedCause(b), blockedCause(a));
  assert.notEqual(blockedCause(other).key, blockedCause(a).key);
  assert.equal(blockedCause({ text: 'Which colour for the sign-in button?' }), null);
  assert.equal(blockedCause({ text: 'OF_BROWSER_ERROR is empty, so which colour?' }), null);
});
