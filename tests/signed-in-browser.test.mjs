import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, cpSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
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
import { mkdtempSync as mk, existsSync, readFileSync as rd, mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
const withApp = home => ({ port: 9444, profileDir: `${home}/profile`, app: '/apps/Chrome' });
// A fake browser: answers on the port once `start` has run, as the folder's own browser.
function fake(home) {
  const st = { starts: 0, up: false };
  const deps = {
    home, stepMs: 5, waitMs: 2000,
    fetchImpl: async () => { if (!st.up) throw new Error('refused'); return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://x' }) }; },
    command: async () => ({ processInfo: [{ type: 'browser', id: process.pid }] }),
    execFile: async () => ({ stdout: `Chrome --user-data-dir=${home}/worker` }),
    ps: () => `Chrome --user-data-dir=${home}/worker`, chrome: () => '/apps/Chrome', stateDir: home, look: async () => ({ front: 'A', owner: 1 }), quiet: async () => ({ quiet: true, why: 'ok' }),
    start: (app, args) => { st.starts++; st.args = args; st.app = app; setTimeout(() => { st.up = true; }, 30); return { pid: process.pid }; },
  };
  return { st, deps };
}
test('with the setting and nothing on the port, a run gets OF_BROWSER_CDP for a browser the engine started on that folder', async () => {
  const home = mk(join(tmpdir(), 'of-b-')); const { st, deps } = fake(home);
  try {
    assert.deepEqual(await startedEnv(withApp(home), deps), { OF_BROWSER_CDP: 'http://127.0.0.1:9444' });
    assert.equal(st.starts, 1); assert.equal(st.app, '/apps/Chrome');
    assert.match(rd(join(home, 'browser-starts.jsonl'), 'utf8'), /"when":"start","quiet":true/);
    await lookAt(withApp(home), 'run-end', { id: 'r1', deps: { ...deps, quiet: (pid, b, d) => quietChecks(pid, null, { ...d, lsappinfo: async () => '', ps: () => `C ${QUIET_FLAGS.join(' ')}` }) } });
    const lines = rd(join(home, 'browser-starts.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(lines.map(l => [l.when, l.quiet]), [['start', true], ['run-end', true]]);
    assert.equal(lines[1].machine, hostname());
    assert.deepEqual(lines[1].checks.map(c => c.name), ['no-dock-icon', 'no-window', 'no-focus-taken', 'no-notification', 'no-sound', 'owner-chrome-untouched']);
    assert.ok(lines[1].checks.every(c => c.ok === true));
    assert.doesNotMatch(JSON.stringify(lines), /cookie/i);
    assert.ok(st.args.includes('--headless=new') && st.args.includes(`--user-data-dir=${home}/worker`) && st.args.includes('--remote-debugging-port=9444') && st.args.includes('--remote-debugging-address=127.0.0.1'));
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
    assert.equal(await reapBrowser(cfgB, { home, force: true, ps: deps.ps, kill: p => killed.push(p), isAlive: p => p === process.pid && !killed.includes(p) }), false); assert.deepEqual(killed, []);
    // One the engine started: kept while in use, ended when idle or on stop.
    const file = recordFile(cfgB, home);
    writeFileSync(file, JSON.stringify({ pid: process.pid, at: 1000, used: 1000 }));
    assert.equal(await reapBrowser(cfgB, { home, ps: deps.ps, now: () => 1000 + 60_000, kill: p => killed.push(p), isAlive: p => p === process.pid && !killed.includes(p) }), false);
    assert.equal(await reapBrowser(cfgB, { home, ps: deps.ps, now: () => 1000 + 31 * 60_000, kill: p => killed.push(p), isAlive: p => p === process.pid && !killed.includes(p) }), true);
    assert.deepEqual(killed, [process.pid]); assert.equal(existsSync(file), false);
    writeFileSync(file, JSON.stringify({ pid: process.pid, at: 1000, used: 1000 }));
    assert.equal(await reapBrowser(cfgB, { home, ps: deps.ps, force: true, now: () => 1001, kill: p => killed.push(p), isAlive: p => p === process.pid && killed.length < 2 }), true);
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

// A stand-in old browser: holds the port on a folder of the given path until it is ended.
function oldChrome(st, deps, dir) {
  const s = { alive: true, killed: [], folder: dir };
  st.up = true; deps.execFile = async () => ({ stdout: `Chrome --user-data-dir=${dir}` });
  deps.command = async () => ({ processInfo: [{ type: 'browser', id: 4242 }] });
  deps.isAlive = p => (p === 4242 ? s.alive : false);
  deps.kill = (p, sig) => { s.killed.push([p, sig]); if (p === 4242) { s.alive = false; st.up = false; deps.execFile = async () => ({ stdout: `Chrome --user-data-dir=${deps.home}/worker` }); } };
  return s;
}
test('an old hidden Chrome on another folder inside the browser folder is ended and the worker browser starts; its folder stays', async () => {
  const home = mk(join(tmpdir(), 'of-b-')); const { st, deps } = fake(home);
  try {
    const old = join(home, 'signed-in'); mkdirSync(old, { recursive: true });
    const s = oldChrome(st, deps, old);
    const r = await ensureBrowser(withApp(home), deps);
    assert.equal(r.ok, true); assert.equal(st.starts, 1);
    assert.deepEqual(s.killed.map(k => k[0]), [4242]); assert.equal(s.alive, false);
    assert.equal(existsSync(old), true);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
test('a Chrome on a folder outside the browser folder, or on none, is never ended and the port is refused', async () => {
  const home = mk(join(tmpdir(), 'of-b-'));
  try {
    for (const dir of [`${home}/../elsewhere-of-b`, '/Users/x/Library/Chrome', `${home}`]) {
      const { st, deps } = fake(home); const s = oldChrome(st, deps, dir);
      const r = await ensureBrowser(withApp(home), deps);
      assert.equal(r.ok, false); assert.equal(st.starts, 0); assert.deepEqual(s.killed, []); assert.equal(s.alive, true);
    }
    const { st, deps } = fake(home); const s = oldChrome(st, deps, '/x'); deps.execFile = async () => ({ stdout: 'Chrome --headless' });
    assert.equal((await ensureBrowser(withApp(home), deps)).ok, false); assert.deepEqual(s.killed, []); assert.equal(st.starts, 0);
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
    execFile: async () => ({ stdout: `Chrome --user-data-dir=${home}/worker` }),
    ps: () => `Chrome --user-data-dir=${home}/worker`, chrome: () => '/apps/Chrome', stateDir: home, look: async () => ({ front: 'A', owner: 1 }), quiet: async () => ({ quiet: true, why: 'ok' }),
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

// --- the worker browser: quiet flags, quiet checks, the start record, the process check ---
import { QUIET_FLAGS, quietChecks, lookAt, isWorker, workerDir } from '../src/signed-in-browser.mjs';
import { chromePath } from '../scripts/chrome.mjs';

test('the worker browser is silent', () => {
  const a = browserArgs({ port: 9444, profileDir: '/x/worker' }, '/h');
  for (const f of ['--mute-audio', '--disable-notifications', '--disable-sync', '--disable-extensions', '--no-default-browser-check', '--no-first-run', '--disable-component-update', '--disable-external-intent-requests']) assert.ok(a.includes(f), f);
  assert.ok(a.includes('--headless=new') && a.includes('--remote-debugging-address=127.0.0.1') && QUIET_FLAGS.every(f => a.includes(f)));
});
test('a start whose process shows as a foreground app is ended and gives no tab', async () => {
  const home = mk(join(tmpdir(), 'of-b-')); const { st, deps } = fake(home); const killed = [];
  try {
    const asn = ['find'];
    deps.quiet = (pid, before) => quietChecks(pid, before, { lsappinfo: async a => (a[0] === 'find' ? 'ASN:0x0-1' : a[0] === 'info' && a[2] === 'ApplicationType' ? '"ApplicationType"="Foreground"' : 'ASN:0x0-9'), owner: async () => 1, ps: () => '' });
    deps.start = (app, args) => { st.starts++; st.up = true; return { pid: process.pid }; };
    const real = process.kill; process.kill = (p, sig) => { if (sig === 'SIGKILL' || sig === 'SIGTERM') { killed.push([p, sig]); return true; } return real(p, sig); };
    try { await assert.rejects(ensureBrowser(withApp(home), { ...deps, id: 's1' }), e => e.browserDown === true && e.check === 'foreground-app' && /foreground-app/.test(e.message)); }
    finally { process.kill = real; }
    assert.deepEqual(killed, [[process.pid, 'SIGKILL']]);
    assert.equal(existsSync(recordFile(withApp(home), home)), false); assert.equal(existsSync(workerDir(withApp(home), home)), false);
    const line = JSON.parse(rd(join(home, 'browser-starts.jsonl'), 'utf8').trim());
    assert.deepEqual({ ...line, at: 0 }, { at: 0, machine: hostname(), id: 's1', when: 'start', quiet: false, why: 'foreground-app', checks: line.checks, guard: null, route: null, owned: 0 });
    assert.ok(line.checks.some(c => c.name === 'no-dock-icon' && !c.ok));
    assert.equal(line.checks.length, 6);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
test('the quiet checks read the front app, a window and the owner Chrome pid', async () => {
  // `front` is the pid of the app in front; the worker browser is pid 5 with a helper child 6.
  const ls = (front, win = '') => async a => (a[0] === 'find' ? 'ASN:1' : a[0] === 'front' ? 'ASN:F' : a[2] === 'pid' ? `"pid"=${front}` : a[2] === 'ApplicationType' ? '"ApplicationType"="BackgroundOnly"' : win);
  const procs = async () => '5 1 chrome\n6 5 chrome helper\n9 1 other app\n';
  assert.equal((await quietChecks(5, { front: 'A', owner: 9 }, { lsappinfo: ls(9), owner: async () => 9, ps: () => '', procs })).why, 'ok');
  assert.equal((await quietChecks(5, { front: 'A', owner: 9 }, { lsappinfo: ls(5), owner: async () => 9, ps: () => '', procs })).why, 'front-app-changed');
  assert.equal((await quietChecks(5, { front: 'A', owner: 9 }, { lsappinfo: ls(6), owner: async () => 9, ps: () => '', procs })).why, 'front-app-changed');
  assert.equal((await quietChecks(5, { front: 'A', owner: 9 }, { lsappinfo: ls(9), owner: async () => 10, ps: () => '', procs })).why, 'owner-chrome-pid-changed');
  assert.equal((await quietChecks(5, null, { lsappinfo: ls(9, '"visible"=true'), owner: async () => 10, ps: () => '', procs })).why, 'owns-a-window');
  assert.equal((await quietChecks(5, null, { lsappinfo: async () => '', owner: async () => 10, ps: () => '' })).quiet, true);
  const loud = await quietChecks(5, null, { lsappinfo: async () => '', ps: () => 'Chrome --headless=new' });
  assert.deepEqual(loud.checks.filter(c => !c.ok).map(c => c.name), ['no-notification', 'no-sound']);
  assert.equal(loud.quiet, false);
});
test('a start during which the owner changes to another app passes; an unreadable front app is no pass and no fault', async () => {
  const procs = async () => '5 1 chrome\n9 1 owner app\n';
  const ls = front => async a => (a[0] === 'find' ? 'ASN:1' : a[0] === 'front' ? 'ASN:F' : a[2] === 'pid' ? front : a[2] === 'ApplicationType' ? '"ApplicationType"="BackgroundOnly"' : '');
  const moved = await quietChecks(5, { front: 'ASN:old', owner: null }, { lsappinfo: ls('"pid"=9'), ps: () => '', procs });
  assert.equal(moved.quiet, true); assert.equal(moved.why, 'ok');
  let reads = 0;
  const unreadable = await quietChecks(5, { front: 'x', owner: null }, { lsappinfo: async a => { if (a[2] === 'pid') reads++; return ls('')(a); }, ps: () => '', procs });
  assert.equal(reads, 2); // looked once more
  assert.equal(unreadable.quiet, true);
  assert.deepEqual(unreadable.checks.find(c => c.name === 'no-focus-taken'), { name: 'no-focus-taken', ok: true, made: false });
});
test('a keychain question of the worker browser keeps the start open until it is answered', async () => {
  const home = mk(join(tmpdir(), 'of-b-')); const { st, deps } = fake(home); const killed = [];
  try {
    let t = 0; deps.now = () => (t += 10); deps.waitMs = 200; deps.stepMs = 1;
    deps.start = () => { st.starts++; return { pid: process.pid }; }; // the browser is blocked by the dialog
    let up = false; deps.fetchImpl = async () => { if (!up) throw new Error('refused'); return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://x' }) }; };
    deps.keychainDialog = async () => { if (t > 5000) { up = true; return false; } return true; }; // answered at t = 5000, far past waitMs
    const real = process.kill; process.kill = (p, sig) => { if (sig === 'SIGKILL') { killed.push(p); return true; } return real(p, sig); };
    try {
      assert.equal((await ensureBrowser(withApp(home), deps)).ok, true);
      assert.deepEqual(killed, []);
      // With no dialog the same slow start is ended as before.
      rmSync(recordFile(withApp(home), home), { force: true }); up = false; t = 0; deps.keychainDialog = async () => false;
      await assert.rejects(ensureBrowser(withApp(home), deps), e => e.browserDown === true);
    } finally { process.kill = real; }
  } finally { rmSync(home, { recursive: true, force: true }); }
});
test('a record whose pid belongs to another folder, or has none, ends nothing and is removed', async () => {
  const home = mk(join(tmpdir(), 'of-b-')); const cfgB = withApp(home); const killed = [];
  try {
    for (const out of [`Chrome --user-data-dir=${home}/other`, 'Chrome --no-first-run']) {
      const file = recordFile(cfgB, home);
      writeFileSync(file, JSON.stringify({ pid: process.pid, at: 1, used: 1 }));
      assert.equal(await reapBrowser(cfgB, { home, force: true, ps: () => out, kill: p => killed.push(p), isAlive: p => p === process.pid && !killed.includes(p) }), false);
      assert.deepEqual(killed, []); assert.equal(existsSync(file), false);
    }
    assert.equal(isWorker(1, '/a/worker', () => 'C --user-data-dir=/a/worker'), true);
    assert.equal(isWorker(1, '/a/worker', () => 'C --user-data-dir=/a/worker2'), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
test('a run with no browser need starts no browser; a missing Chrome for Testing gives no tab', async () => {
  const home = mk(join(tmpdir(), 'of-b-')); const { st, deps } = fake(home);
  try {
    const r = await startedEnv(withApp(home), deps, { need: false });
    assert.deepEqual(r, {}, 'no address of the shared browser and no reason: it has nothing to attach to'); assert.equal(st.starts, 0);
    deps.chrome = () => null;
    await assert.rejects(startedEnv(withApp(home), deps), e => e.browserDown === true && /not installed/.test(e.message));
    assert.equal(st.starts, 0);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
test('a look at a running worker writes one line, and a failed check ends it', async () => {
  const home = mk(join(tmpdir(), 'of-b-')); const cfgB = withApp(home); const killed = [];
  try {
    writeFileSync(recordFile(cfgB, home), JSON.stringify({ pid: process.pid, at: 1, used: 1 }));
    const deps = { home, stateDir: home, ps: () => `C --user-data-dir=${home}/worker`, kill: p => killed.push(p), quiet: async () => ({ quiet: true, why: 'ok' }) };
    assert.equal((await lookAt(cfgB, 'hourly', { deps })).quiet, true);
    await assert.rejects(lookAt(cfgB, 'run-end', { id: 'r', deps: { ...deps, quiet: async () => ({ quiet: false, why: 'owns-a-window' }) } }), e => e.check === 'owns-a-window');
    assert.deepEqual(killed, [process.pid]);
    const lines = rd(join(home, 'browser-starts.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(lines.map(l => [l.when, l.quiet]), [['hourly', true], ['run-end', false]]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
test('browser-starts.jsonl keeps the newest 1000 lines', async () => {
  const { logLook } = await import('../src/signed-in-browser.mjs');
  const home = mk(join(tmpdir(), 'of-b-')); const f = join(home, 'b.jsonl');
  try {
    for (let i = 0; i < 1003; i++) logLook(f, { id: String(i), when: 'hour', quiet: true, why: 'ok' });
    const lines = rd(f, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1000); assert.equal(JSON.parse(lines[0]).id, '3');
  } finally { rmSync(home, { recursive: true, force: true }); }
});
test('a real hidden start on a throwaway data folder', { skip: chromePath() ? false : 'no Chrome for Testing on this machine' }, async () => {
  const home = mk(join(tmpdir(), 'of-b-')); let pid;
  try {
    const cfgB = { port: 19000 + (process.pid % 1000), profileDir: `${home}/profile`, app: 'x' };
    const r = await ensureBrowser(cfgB, { home, stateDir: home, waitMs: 60_000, extraArgs: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', 'about:blank'], quiet: async () => ({ quiet: true, why: 'ok' }) });
    assert.equal(r.ok, true);
    pid = JSON.parse(rd(recordFile(cfgB, home), 'utf8')).pid;
    assert.equal(isWorker(pid, workerDir(cfgB, home)), true);
    assert.equal(await reapBrowser(cfgB, { home, force: true }), true);
    assert.equal(existsSync(workerDir(cfgB, home)), false);
  } finally { try { if (pid) process.kill(pid, 'SIGKILL'); } catch {} rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('a question that says the browser shows a sign-in page names one cause keyed by the host', async () => {
  const { blockedCause } = await import('../src/cause.mjs');
  const a = { text: 'The engine browser still shows the GitHub sign-in page. Can you sign it in?', evidence: ['OF_BROWSER_ERROR is empty'] };
  const b = { text: 'Chrome opened a login page at https://github.com/login for this run', body: 'signed out' };
  const other = { text: 'The browser shows the Example sign-in page' };
  assert.deepEqual(blockedCause(a), { kind: 'sign-in', key: 'github' });
  assert.deepEqual(blockedCause(b), blockedCause(a));
  assert.notEqual(blockedCause(other).key, blockedCause(a).key);
  assert.equal(blockedCause({ text: 'Which colour for the sign-in button?' }), null);
  assert.equal(blockedCause({ text: 'OF_BROWSER_ERROR is empty, so which colour?' }), null);
});

// A stand-in browser: keeps writing into its folder for `ms` after SIGTERM, then ends. Its command line names the folder.
const standIn = (dir, ms) => new Promise(done => {
  const code = `const fs=require('fs');const d=process.argv[1].slice(16);process.on('SIGTERM',()=>{const t=Date.now();const i=setInterval(()=>{fs.writeFileSync(d+'/f'+Date.now(),'x');if(Date.now()-t>${ms}){clearInterval(i);process.exit(0);}},20);});console.log('up');setInterval(()=>{},1000);`;
  const c = spawn(process.execPath, ['-e', code, '--', `--user-data-dir=${dir}`], { stdio: ['ignore', 'pipe', 'ignore'] });
  c.stdout.once('data', () => done(c));
});
test('a browser that keeps writing after SIGTERM still ends with its folder deleted and no error', async () => {
  const home = mk(join(tmpdir(), 'of-b-')); const cfgB = withApp(home); const dir = join(home, 'worker');
  mkdirSync(dir, { recursive: true });
  const c = await standIn(dir, 2000);
  try {
    writeFileSync(recordFile(cfgB, home), JSON.stringify({ pid: c.pid, at: 1, used: 1 }));
    assert.equal(await reapBrowser(cfgB, { home, force: true }), true);
    assert.equal(existsSync(dir), false); assert.equal(existsSync(recordFile(cfgB, home)), false);
    assert.throws(() => process.kill(c.pid, 0));
  } finally { try { c.kill('SIGKILL'); } catch {} rmSync(home, { recursive: true, force: true }); }
});
test('a process that ignores SIGTERM is ended with SIGKILL after the limit', async () => {
  const home = mk(join(tmpdir(), 'of-b-')); const cfgB = { ...withApp(home), endWaitMs: 300 }; const dir = join(home, 'worker');
  mkdirSync(dir, { recursive: true });
  const c = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});console.log('up');setInterval(()=>{},1000)", '--', `--user-data-dir=${dir}`], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise(r => c.stdout.once('data', r));
  try {
    writeFileSync(recordFile(cfgB, home), JSON.stringify({ pid: c.pid, at: 1, used: 1 }));
    assert.equal(await reapBrowser(cfgB, { home, force: true }), true);
    assert.equal(existsSync(dir), false);
  } finally { try { c.kill('SIGKILL'); } catch {} rmSync(home, { recursive: true, force: true }); }
});
test('with the recorded process already dead, a helper that names the folder ends before the folder goes', async () => {
  const home = mk(join(tmpdir(), 'of-b-')); const cfgB = withApp(home); const dir = join(home, 'worker');
  mkdirSync(dir, { recursive: true });
  const helper = spawn(process.execPath, ['-e', "const fs=require('fs');const d=process.argv[1].slice(16);console.log('up');const t=Date.now();const i=setInterval(()=>{fs.writeFileSync(d+'/f'+Date.now(),'x');if(Date.now()-t>500){clearInterval(i);process.exit(0);}},20);", '--', `--user-data-dir=${dir}`], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise(r => helper.stdout.once('data', r));
  try {
    writeFileSync(recordFile(cfgB, home), JSON.stringify({ pid: 2 ** 22 + 12345, at: 1, used: 1 }));
    assert.equal(await reapBrowser(cfgB, { home }), false);
    assert.equal(existsSync(dir), false); assert.equal(existsSync(recordFile(cfgB, home)), false);
    assert.equal(helper.exitCode !== null || helper.signalCode !== null || await new Promise(r => helper.once('exit', () => r(true))), true);
  } finally { try { helper.kill('SIGKILL'); } catch {} rmSync(home, { recursive: true, force: true }); }
});
test('a folder that cannot be deleted makes reapBrowser return false and record it, never throw', async () => {
  const home = mk(join(tmpdir(), 'of-b-')); const cfgB = withApp(home); const dir = join(home, 'worker');
  // The delete fails on a folder that holds a read-only subfolder.
  mkdirSync(join(dir, 'Default'), { recursive: true }); writeFileSync(join(dir, 'Default', 'f'), 'x');
  const { chmodSync } = await import('node:fs');
  writeFileSync(recordFile(cfgB, home), JSON.stringify({ pid: 2 ** 22 + 12345, at: 1, used: 1 }));
  chmodSync(join(dir, 'Default'), 0o500);
  try {
    if (process.getuid?.() === 0) return; // root deletes anything: the case cannot be built here
    assert.equal(await reapBrowser(cfgB, { home, stateDir: home }), false);
    assert.equal(existsSync(recordFile(cfgB, home)), true); // kept: the next check tries again
    const line = JSON.parse(rd(join(home, 'browser-starts.jsonl'), 'utf8').trim().split('\n').pop());
    assert.equal(line.when, 'reap'); assert.match(line.why, /folder not deleted: \w+ worker$/);
    chmodSync(join(dir, 'Default'), 0o700);
    assert.equal(await reapBrowser(cfgB, { home, stateDir: home }), false);
    assert.equal(existsSync(dir), false); assert.equal(existsSync(recordFile(cfgB, home)), false);
  } finally { try { chmodSync(join(dir, 'Default'), 0o700); } catch {} rmSync(home, { recursive: true, force: true }); }
});
test('a process that does not name the worker folder is never signalled', async () => {
  const home = mk(join(tmpdir(), 'of-b-')); const cfgB = withApp(home); const dir = join(home, 'worker'); const signalled = [];
  mkdirSync(dir, { recursive: true });
  const list = () => [{ pid: 4242, command: `Chrome --user-data-dir=${dir}2` }, { pid: 4243, command: `Chrome --user-data-dir=${home}/other` }, { pid: 4244, command: 'Chrome --no-first-run' }];
  try {
    writeFileSync(recordFile(cfgB, home), JSON.stringify({ pid: 2 ** 22 + 12345, at: 1, used: 1 }));
    assert.equal(await reapBrowser(cfgB, { home, list, kill: (p, s) => signalled.push([p, s]), isAlive: () => true }), false);
    assert.deepEqual(signalled, []);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
