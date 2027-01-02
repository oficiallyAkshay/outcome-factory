// The browser of one job (src/job-browser.mjs). The pure cases always run. The browser cases start real throwaway browsers (the one
// chromePath() names) signed in to a stand-in app on 127.0.0.1 with a made-up cookie file, and skip by name on a machine with none.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromePath } from '../scripts/chrome.mjs';
import { jobBrowser, openJobBrowser, sweepJobBrowsers, takePlace } from '../src/job-browser.mjs';
import { appsNote, cookieSource, startedEnv, lookAt, endNow, recordFile, startsFile, keepItems, takeItems } from '../src/signed-in-browser.mjs';
import { browserLoad, browserReimport } from '../src/sign-in-live.mjs';
import { startOf } from '../src/proc-start.mjs';
import { importCookies } from '../src/cookie-import.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'of-job-'));
const gone = dir => rmSync(dir, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, what) => { for (let i = 0; i < 600; i++) { const v = await fn().catch(() => null); if (v) return v; await sleep(100); } throw new Error(`never: ${what}`); };
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;

test('a job\'s settings have a data folder of its own under jobs/ and its own port', () => {
  const b = { app: 'x', port: 9333, profileDir: '/a/browser/signed-in', apps: {} };
  const job = jobBrowser(b, 'T-1#2', { port: 4001 });
  assert.equal(job.profileDir, '/a/browser/jobs/T-1_2/worker');
  assert.equal(job.port, 4001);
  assert.equal(recordFile(job), '/a/browser/jobs/T-1_2/.of-browser-4001.json');
  assert.equal(jobBrowser(b, '../..', { port: 1 }).profileDir.startsWith('/a/browser/jobs/_'), true, 'a run name never leaves the folder');
});

test('the note says the browser is open and signed in only when it is', () => {
  const browser = { apps: { shop: { signedIn: 'x', address: 'http://127.0.0.1:1/' }, wiki: { address: 'http://127.0.0.1:2/' } } };
  const body = apps => `\`\`\`browser\n${JSON.stringify({ apps })}\n\`\`\`\n`;
  assert.match(appsNote(browser, body(['shop']), { open: true }), /^Your browser is open and signed in: its address is in OF_BROWSER_CDP\.\nThe apps of this ticket/);
  assert.doesNotMatch(appsNote(browser, body(['shop'])), /OF_BROWSER_CDP/);
  assert.doesNotMatch(appsNote(browser, body(['wiki']), { open: true }), /OF_BROWSER_CDP/, 'no signed-in mark: nothing proved it');
});

test('an item a job did not remove waits for the next job, which takes it once', t => {
  const dir = tmp(); t.after(() => gone(dir));
  const browser = { profileDir: join(dir, 'signed-in') }, one = join(dir, 'one'), two = join(dir, 'two'), three = join(dir, 'three');
  for (const f of [one, two, three]) mkdirSync(f);
  writeFileSync(join(one, 'own-items.json'), JSON.stringify([{ runId: 'r', app: 'shop', id: '7' }]));
  keepItems(browser, dir, one);
  assert.equal(takeItems(browser, dir, two), 1);
  assert.equal(JSON.parse(readFileSync(join(two, 'own-items.json'), 'utf8'))[0].id, '7');
  assert.equal(takeItems(browser, dir, three), 0);
});

test('three places on a machine: the fourth waits, and a place frees itself when it is given back or its holder is dead', async t => {
  const dir = tmp(); t.after(() => gone(dir));
  const take = (over = {}) => takePlace({ dir, waitMs: 0, stepMs: 5, ...over });
  const held = [await take(), await take(), await take()];
  assert.ok(held.every(Boolean));
  assert.equal(await take(), null, 'no fourth');
  const waiting = take({ waitMs: 5000 });
  setTimeout(held[0], 30);
  const fourth = await waiting;
  assert.ok(fourth, 'the next gets the place that was given back');
  fourth(); held[1](); held[2]();
  // Another process takes all three places and ends without giving them back.
  execFileSync(process.execPath, ['--input-type=module', '-e', `import { takePlace } from ${JSON.stringify(new URL('../src/job-browser.mjs', import.meta.url).href)}; for (let i = 0; i < 3; i++) await takePlace({ dir: ${JSON.stringify(dir)}, waitMs: 0 });`], { stdio: 'ignore' });
  assert.ok(await take(), 'a dead holder holds nothing');
});

test('with no place free the job is refused as browser-down', async t => {
  const dir = tmp(); t.after(() => gone(dir));
  const places = { dir: join(dir, 'places'), places: 1, waitMs: 0 };
  const release = await takePlace(places);
  const r = await openJobBrowser({ browser: { app: 'x', port: 9333, profileDir: join(dir, 'b', 'p'), apps: {} }, run: 'r', stateDir: dir, deps: { places } });
  release();
  assert.deepEqual([r.ok, r.code], [false, 'browser-down']);
  assert.match(r.reason, /job browsers already run/);
});

// --- browser cases ----------------------------------------------------------------------------------------------------------
const chrome = chromePath();
const skip = chrome && existsSync(chrome) ? false : 'no Chrome for Testing or Chromium on this machine: the browser cases of job-browser are skipped';
const FLAGS = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', 'about:blank'];
const quiet = async () => ({ quiet: true, why: 'ok' });
const BODY = 'Open the shop.\n```browser\n{"apps":["shop"]}\n```\n';

// A stand-in app that is signed in with one made-up cookie, and a made-up Chrome folder of the owner that holds it.
async function rig(t, { good = 'made-up-value' } = {}) {
  const base = tmp(), stateDir = join(base, 'state');
  mkdirSync(stateDir);
  const posts = []; // the changes that reached the app
  const site = createServer((req, res) => { if (req.method === 'POST') posts.push(req.url); res.setHeader('content-type', 'text/html'); res.end(req.headers.cookie?.includes(`sid=${good}`) ? '<p>Welcome back</p>' : '<p>Please sign in</p>'); });
  await new Promise(ok => site.listen(0, '127.0.0.1', ok));
  const owner = join(base, 'owner-chrome');
  mkdirSync(join(owner, 'Default', 'Network'), { recursive: true });
  const db = new DatabaseSync(join(owner, 'Default', 'Network', 'Cookies'));
  db.exec('CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER)');
  db.prepare("INSERT INTO cookies VALUES ('127.0.0.1', 'sid', 'made-up-value', x'', '/', 0, 0, 1, 1)").run();
  db.close();
  const address = `http://127.0.0.1:${site.address().port}/`;
  const browser = { app: 'x', port: 9333, profileDir: join(base, 'browser', 'signed-in'), chromeDir: owner, apps: { shop: { address, signedIn: 'Welcome back' } } };
  const importer = o => importCookies({ ...o, keyProvider: async () => 'made-up-key' });
  const deps = (over = {}) => ({
    places: { dir: join(base, 'places'), stepMs: 50 }, everyMs: 100,
    cookieSource: (b, names, o) => cookieSource(b, names, { ...o, importer }),
    reimport: (b, app) => browserReimport(b, app, { stateDir, importer }),
    google: async () => ({ ok: false, why: 'none', reason: 'the page has no Sign in with Google' }),
    password: async () => ({ ok: false, why: 'none', reason: 'no 1Password item is named' }),
    startedEnv: (b, d, o) => startedEnv(b, { ...d, quiet, waitMs: 60_000, extraArgs: FLAGS }, o),
    lookAt: (b, when, o) => lookAt(b, when, { ...o, deps: { ...o.deps, quiet } }),
    ...over,
  });
  const jobs = [];
  const open = async (run, over, { body = BODY, ticket = run, signal } = {}) => { const r = await openJobBrowser({ browser, body, run, ticket, stateDir, signal, deps: deps(over) }); if (r.ok) jobs.push(r); return r; };
  t.after(async () => { for (const j of jobs) await j.finish().catch(() => {}); site.closeAllConnections(); site.close(); gone(base); });
  return { base, stateDir, browser, address, open, posts, deps, folders: () => readdirSync(join(base, 'browser', 'jobs')) };
}

// What a new tab of the run gets at the app, through the run's own address: the value of `expression` once it has one.
async function inTab(cdp, address, expression) {
  const v = await (await fetch(`${cdp}/json/version`, { signal: AbortSignal.timeout(5000) })).json();
  const ws = new WebSocket(v.webSocketDebuggerUrl), waiting = new Map();
  let n = 0;
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('no connection')); });
  ws.onmessage = ev => { const m = JSON.parse(String(ev.data)); waiting.get(m.id)?.(m); };
  const send = (method, params = {}, sessionId) => new Promise((ok, no) => { const id = ++n, timer = setTimeout(() => no(new Error(`${method} timed out`)), 10_000); waiting.set(id, m => { clearTimeout(timer); ok(m.result); }); ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) })); });
  try {
    const { targetId } = await send('Target.createTarget', { url: address });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await until(async () => (await send('Runtime.evaluate', { expression: 'location.href !== "about:blank" && document.body?.innerText', returnByValue: true }, sessionId))?.result?.value, 'the page shows text');
    const value = (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId))?.result?.value;
    await send('Target.closeTarget', { targetId });
    return value;
  } finally { ws.close(); }
}
const pageText = (cdp, address) => inTab(cdp, address, 'document.body.innerText');
const post = (job, address) => inTab(job.env.OF_BROWSER_CDP, address, "fetch('/orders', { method: 'POST' }).then(r => r.status, () => 'failed')");
const ONCE = `Order it.\n\`\`\`browser\n${JSON.stringify({ apps: ['shop'], changes: [{ app: 'shop', method: 'POST', path: '/orders', times: 1 }] })}\n\`\`\`\n`;
const recordOf = job => JSON.parse(readFileSync(recordFile(job), 'utf8'));
const processesOf = folder => execFileSync('ps', ['-axo', 'pid=,command=']).toString().split('\n').filter(l => l.includes(folder));
const restarts = stateDir => readFileSync(startsFile({ stateDir }), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(l => l.when === 'restart');

test('two jobs at once each have their own signed-in browser; ending one leaves the other, and nothing of an ended job is left', { skip }, async t => {
  const r = await rig(t);
  const [a, b] = await Promise.all([r.open('T-1#1'), r.open('T-2#1')]);
  assert.ok(a.ok && b.ok, `${a.reason ?? ''} ${b.reason ?? ''}`);
  assert.notEqual(a.env.OF_BROWSER_CDP, b.env.OF_BROWSER_CDP);
  assert.notEqual(a.browser.profileDir, b.browser.profileDir);
  assert.notEqual(recordOf(a.browser).pid, recordOf(b.browser).pid);
  assert.match(a.note, /^Your browser is open and signed in/);
  for (const j of [a, b]) assert.match(await pageText(j.env.OF_BROWSER_CDP, r.address), /Welcome back/);
  const lines = await a.finish();
  assert.deepEqual(lines.map(l => [l.run, l.app, l.tabsLeft, l.filesLeft]), [['T-1#1', 'shop', 0, 0]]);
  assert.equal(existsSync(dirname(a.browser.profileDir)), false, 'the job\'s folder is deleted');
  assert.deepEqual(processesOf(dirname(a.browser.profileDir)), [], 'its browser and keeper ended');
  assert.match(await pageText(b.env.OF_BROWSER_CDP, r.address), /Welcome back/, 'the other job goes on');
  await b.finish();
  assert.deepEqual(r.folders(), []);
  assert.deepEqual(processesOf(r.base), []);
});

test('a killed browser and a frozen one come back signed in at the same address, with a working page', { skip }, async t => {
  const r = await rig(t);
  const j = await r.open('T-3#1', { frozenMs: 500 });
  assert.ok(j.ok, j.reason);
  const cdp = j.env.OF_BROWSER_CDP;
  for (const [signal, why] of [['SIGKILL', /browser ended|keeper ended/], ['SIGSTOP', /stopped answering/]]) {
    const before = recordOf(j.browser).pid, seen = signal === 'SIGKILL' ? 0 : restarts(r.stateDir).length;
    await sleep(300); // one good look first
    process.kill(before, signal);
    const line = await until(async () => restarts(r.stateDir)[seen], `a restart after ${signal}`);
    assert.equal(line.quiet, true, line.why);
    assert.match(line.why, why);
    assert.equal(line.id, 'T-3#1');
    assert.notEqual(recordOf(j.browser).pid, before);
    assert.match(await pageText(cdp, r.address), /Welcome back/);
  }
  await j.finish();
  assert.deepEqual(processesOf(r.base), []);
});

test('no proof means no job: the refusal says what each step answered, and nothing is left', { skip }, async t => {
  const r = await rig(t, { good: 'another-value' });
  const got = await r.open('T-4#1');
  assert.deepEqual([got.ok, got.code, got.app, got.env], [false, 'browser-signed-out', 'shop', undefined]);
  assert.match(got.reason, /The new import: .*signed out/);
  assert.match(got.reason, /Sign in with Google: the page has no Sign in with Google/);
  assert.match(got.reason, /1Password: no 1Password item is named/);
  assert.deepEqual(r.folders(), []);
  assert.deepEqual(processesOf(r.base), []);
});

test('the browser of a dead host is ended and deleted, also while its run is open; one whose host is alive is left', { skip }, async t => {
  const r = await rig(t);
  const dead = await r.open('T-5#1', { everyMs: 600_000 }), alive = await r.open('T-6#1', { everyMs: 600_000 });
  assert.ok(dead.ok && alive.ok, `${dead.reason ?? ''} ${alive.reason ?? ''}`);
  const folder = dirname(dead.browser.profileDir), file = join(folder, 'host.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), pid: deadPid(), born: null }));
  const sweep = running => sweepJobBrowsers(r.browser, { running, stateDir: r.stateDir });
  const lines = await sweep(new Set(['T-5#1', 'T-6#1'])); // after a crash the run is still open
  assert.deepEqual(lines, ['T-5#1']);
  assert.equal(existsSync(folder), false);
  assert.deepEqual(processesOf(folder), []);
  assert.match(await pageText(alive.env.OF_BROWSER_CDP, r.address), /Welcome back/);
  const row = readFileSync(join(r.stateDir, 'browser-runs.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).find(l => l.run === 'T-5#1');
  assert.equal(row.end, 'crash');
});

// --- what a crash, a second job or a slow start must not undo ---------------------------------------------------------------------

test('a dead host is known by its pid and start time, also while its run is open', async t => {
  const dir = tmp(); t.after(() => gone(dir));
  const browser = { app: 'x', port: 9333, profileDir: join(dir, 'browser', 'signed-in'), apps: {} };
  const host = (name, got) => { const f = join(dir, 'browser', 'jobs', name); mkdirSync(f, { recursive: true }); writeFileSync(join(f, 'host.json'), JSON.stringify({ run: name, port: 4001, ...got })); return f; };
  const dead = host('dead', { pid: deadPid(), born: null }), reused = host('reused', { pid: process.pid, born: 'another start' }), live = host('live', { pid: process.pid, born: startOf(process.pid) });
  await sweepJobBrowsers(browser, { running: new Set(['dead', 'reused', 'live']), stateDir: dir, home: dir });
  assert.deepEqual([existsSync(dead), existsSync(reused), existsSync(live)], [false, false, true]);
});

test('the engine sweeps the folders of dead jobs each minute, not only at its start', () => {
  const of = readFileSync(new URL('../bin/of.mjs', import.meta.url), 'utf8');
  const minute = of.split('\n').find(l => /sched\.interval\(.*reapBrowser\(.*60_000/.test(l));
  assert.match(minute, /sweepJobs\(\)/);
  assert.match(of, /const sweepJobs = serial\(.*\)\(\(\) => sweepJobBrowsers\(/);
});

test('of many takers of a change named once, one gets it; a count file that does not read gives it to none', async t => {
  const dir = tmp(); t.after(() => gone(dir));
  const file = join(dir, 'changes', 'T-1.jsonl');
  const code = `import { FileCounts } from ${JSON.stringify(new URL('../src/keeper.mjs', import.meta.url).href)}; process.stdout.write(String(new FileCounts(${JSON.stringify(file)}).take('shop POST /orders', 1)));`;
  const got = await Promise.all(Array.from({ length: 8 }, () => new Promise(ok => execFile(process.execPath, ['--input-type=module', '-e', code], (_e, out) => ok(out)))));
  assert.deepEqual(got.sort(), [...Array(7).fill('false'), 'true']);
  const { FileCounts } = await import('../src/keeper.mjs');
  const counts = new FileCounts(file);
  assert.ok(counts.get('shop POST /orders') >= 1);
  assert.equal(counts.get('shop PUT /orders'), 0);
  writeFileSync(file, 'not a count');
  assert.equal(counts.get('shop PUT /orders'), null);
  assert.equal(counts.take('shop PUT /orders', 1), false);
});

test('a change named once goes out once for the ticket: not again in the next job, in a job beside it, or after a restart', { skip }, async t => {
  const r = await rig(t);
  const of = ticket => ({ body: ONCE, ticket });
  const [a, b] = await Promise.all([r.open('T-7#1', {}, of('T-7')), r.open('T-7#2', {}, of('T-7'))]);
  assert.ok(a.ok && b.ok, `${a.reason ?? ''} ${b.reason ?? ''}`);
  await Promise.all([post(a, r.address), post(b, r.address)]);
  assert.equal(r.posts.length, 1, 'two jobs at once');
  await a.finish(); await b.finish();
  const c = await r.open('T-7#3', {}, of('T-7'));
  assert.ok(c.ok, c.reason);
  assert.equal(await post(c, r.address), 403, 'the next job');
  process.kill(recordOf(c.browser).pid, 'SIGKILL');
  assert.equal((await until(async () => restarts(r.stateDir)[0], 'a restart')).quiet, true);
  assert.equal(await post(c, r.address), 403, 'after a restart');
  assert.equal(r.posts.length, 1);
  // A count that cannot be read refuses the change.
  writeFileSync(join(r.stateDir, 'browser-changes', 'T-8.jsonl'), 'not a count');
  const d = await r.open('T-8#1', {}, of('T-8'));
  assert.ok(d.ok, d.reason);
  assert.equal(await post(d, r.address), 403);
  assert.equal(r.posts.length, 1);
});

test('a browser replaced while it is proven is not handed to the job with a dead address', { skip }, async t => {
  const r = await rig(t);
  let replaced = 0;
  // What a proof can do: the browser dies and the next step starts another, which has no keeper and no relay.
  const replace = async (job, app) => {
    await endNow(job);
    await startedEnv(job, { quiet, waitMs: 60_000, extraArgs: FLAGS });
    return browserLoad(job, app, { stateDir: r.stateDir });
  };
  const once = await r.open('T-9#1', { load: (job, app) => (replaced++ ? browserLoad(job, app, { stateDir: r.stateDir }) : replace(job, app)) });
  assert.ok(once.ok, once.reason);
  assert.match(await pageText(once.env.OF_BROWSER_CDP, r.address), /Welcome back/);
  await once.finish();
  let fresh = false;
  const real = r.deps().startedEnv;
  const always = await r.open('T-10#1', {
    startedEnv: (...args) => { fresh = true; return real(...args); },
    load: (job, app) => { if (!fresh) return browserLoad(job, app, { stateDir: r.stateDir }); fresh = false; return replace(job, app); },
  });
  assert.deepEqual([always.ok, always.code], [false, 'browser-down']);
  assert.match(always.reason, /replaced while it was proven/);
  assert.deepEqual(r.folders(), []);
});

test('a browser that cannot come back is tried again more and more slowly, and failed tries are not its 5 restarts', { skip }, async t => {
  const r = await rig(t);
  const at = [];
  let down = 0;
  const real = r.deps().startedEnv;
  const j = await r.open('T-11#1', { everyMs: 50, retryMs: [200, 600], startedEnv: (...a) => { at.push(Date.now()); if (down > 0) { down--; return Promise.reject(new Error('the site answered 500')); } return real(...a); } });
  assert.ok(j.ok, j.reason);
  down = 7;
  process.kill(recordOf(j.browser).pid, 'SIGKILL');
  await until(async () => restarts(r.stateDir).find(l => l.quiet), 'it came back after 7 failed tries');
  const gaps = at.slice(2).map((v, i) => v - at[i + 1]);
  assert.equal(gaps.length, 7);
  assert.ok(gaps[0] >= 190 && gaps.slice(1).every(g => g >= 590), `waits: ${gaps.join(', ')}`);
  assert.match(await pageText(j.env.OF_BROWSER_CDP, r.address), /Welcome back/);
});

test('a job stopped while it starts starts no browser, or proves nothing, and gives its place back', { skip }, async t => {
  const r = await rig(t);
  const did = [];
  const real = r.deps();
  const spy = stop => ({
    startedEnv: async (...a) => { did.push('boot'); const env = await real.startedEnv(...a); stop?.(); return env; },
    load: (job, app) => { did.push('prove'); return browserLoad(job, app, { stateDir: r.stateDir }); },
  });
  const before = await r.open('T-12#1', spy(), { signal: AbortSignal.abort() });
  assert.deepEqual([before.ok, before.code, did], [false, 'browser-down', []]);
  assert.match(before.reason, /stopped/);
  const during = new AbortController();
  const got = await r.open('T-13#1', spy(() => during.abort()), { signal: during.signal });
  assert.deepEqual([got.ok, did], [false, ['boot']]);
  assert.match(got.reason, /stopped/);
  assert.deepEqual(r.folders(), []);
  assert.deepEqual(processesOf(r.base), []);
  const places = await Promise.all([0, 1, 2].map(() => takePlace({ ...real.places, waitMs: 0 })));
  assert.ok(places.every(Boolean), 'no place is held');
  places.forEach(release => release());
});

test('the hourly check closing the shared browser does not refuse a job, which proves its own', { skip }, async t => {
  const r = await rig(t);
  writeFileSync(join(r.stateDir, 'browser-closed.json'), JSON.stringify({ why: 'one-browser: 2 worker browsers run' }));
  const j = await r.open('T-14#1');
  assert.ok(j.ok, j.reason);
  assert.match(await pageText(j.env.OF_BROWSER_CDP, r.address), /Welcome back/);
});

test('after 2 sign-in refusals a job starts its browser no more, so no sign-in step is tried again and again', { skip }, async t => {
  const r = await rig(t);
  let out = false, boots = 0, tried = 0;
  const real = r.deps().startedEnv;
  const j = await r.open('T-15#1', {
    everyMs: 50, retryMs: [50],
    startedEnv: (...a) => { boots++; return real(...a); },
    load: (job, app) => (out ? Promise.resolve({ status: 200, text: 'Please sign in' }) : browserLoad(job, app, { stateDir: r.stateDir })),
    password: async () => { tried++; return { ok: false, why: 'failed', reason: 'no mark' }; },
  });
  assert.ok(j.ok, j.reason);
  out = true;
  process.kill(recordOf(j.browser).pid, 'SIGKILL');
  await until(async () => restarts(r.stateDir)[1], 'two refused restarts');
  await sleep(1500);
  assert.deepEqual([boots, tried, restarts(r.stateDir).length], [3, 2, 2]);
  assert.match(restarts(r.stateDir)[1].why, /no more restarts/);
});

test('a job makes its own item once, also after its browser restarts, and the same run in a new job makes it again', { skip }, async t => {
  const r = await rig(t);
  r.browser.apps.shop.ownItem = { make: { method: 'POST', path: '/orders' } };
  const a = await r.open('T-16#1');
  assert.ok(a.ok, a.reason);
  assert.equal(await post(a, r.address), 200);
  assert.equal(await post(a, r.address), 403);
  process.kill(recordOf(a.browser).pid, 'SIGKILL');
  assert.equal((await until(async () => restarts(r.stateDir)[0], 'a restart')).quiet, true);
  assert.equal(await post(a, r.address), 403, 'after a restart');
  assert.equal(r.posts.length, 1);
  // The step starts again: the engine removed the first item with the job, so the new job makes its own.
  await a.finish();
  const again = await r.open('T-16#1');
  assert.ok(again.ok, again.reason);
  assert.equal(await post(again, r.address), 200, 'the same run in a new job');
  assert.equal(await post(again, r.address), 403);
  assert.equal(r.posts.length, 2);
  // A make that cannot be written down does not go out.
  const b = await r.open('T-17#1', {}, { ticket: 'T-17' });
  assert.ok(b.ok, b.reason);
  writeFileSync(join(dirname(b.browser.profileDir), 'own-made.jsonl'), 'not a count');
  assert.equal(await post(b, r.address), 'failed');
  assert.equal(r.posts.length, 2);
});
