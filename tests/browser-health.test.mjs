// The hourly check of the worker browser: each of its 6 parts with a planted fault, on fake process lists, fake tabs and a
// temporary folder. No browser starts: the pure cases always run (the planted look takes its page reader as an argument).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runHealth, checkHealth, plantedLooks, readClosed, healthLine } from '../src/browser-health.mjs';
import { checkSite } from '../src/signed-in-browser.mjs';
import { readSite } from '../src/browser-live-check.mjs';
import { browserLoad, browserReimport } from '../src/sign-in-live.mjs';

const NOW = 1_800_000_000_000;
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'of-health-'));
  const browser = { app: '/x/Google Chrome for Testing', port: 9333, profileDir: join(root, 'browser', 'worker-profile'), apps: { example: { hosts: ['example.com'], address: 'http://127.0.0.1/', signedInMark: 'ok' } } };
  const folder = join(root, 'browser'), stateDir = join(root, 'state');
  mkdirSync(folder, { recursive: true }); mkdirSync(stateDir, { recursive: true });
  const worker = join(folder, 'worker');
  const alarms = [], logs = [], closed = [];
  const ctx = { browser, home: root, stateDir, now: () => NOW, platform: 'darwin', list: () => [], isTesting: c => /Chrome for Testing/.test(c), tabs: async () => [], sweep: async () => ({}), running: () => false, quiet: async () => ({ quiet: true, why: 'ok' }), plant: async () => ({ guard: 'ok', route: 'click' }), onAlarm: a => alarms.push(a), log: l => logs.push(l) };
  const main = pid => ({ pid, command: `/x/Google Chrome for Testing --headless=new --user-data-dir=${worker} --remote-debugging-port=9333` });
  return { root, folder, stateDir, worker, ctx, alarms, logs, closed, main, done: () => rmSync(root, { recursive: true, force: true }) };
}
const old = (p, ms) => utimesSync(p, new Date(NOW - ms) / 1000, new Date(NOW - ms) / 1000);
const part = (r, name) => r.parts.find(p => p.name === name);

test('an orphan tab is found, closed, and raises no alarm the first time', async () => {
  const s = setup();
  try {
    let swept = 0, tabs = [{ id: 't1', run: 'gone' }];
    s.ctx.tabs = async () => tabs; s.ctx.sweep = async () => { swept++; tabs = []; };
    const r = await runHealth(s.ctx);
    assert.equal(part(r, 'tabs').ok, false); assert.equal(part(r, 'tabs').fixed, true); assert.equal(swept, 1);
    assert.equal(s.alarms.length, 0);
    assert.equal(readClosed(s.stateDir), null, 'a repaired fault closes nothing');
  } finally { s.done(); }
});

test('part 1: a data folder with no browser and an old cookie copy are removed; a young copy stays', async () => {
  const s = setup();
  try {
    mkdirSync(s.worker); old(s.worker, 5 * 60_000);
    mkdirSync(join(s.folder, 'tmp', 'of-cookies-a'), { recursive: true }); old(join(s.folder, 'tmp', 'of-cookies-a'), 11 * 60_000);
    mkdirSync(join(s.folder, 'tmp', 'of-cookies-b'), { recursive: true }); old(join(s.folder, 'tmp', 'of-cookies-b'), 60_000);
    const r = await runHealth(s.ctx);
    assert.equal(part(r, 'folders').ok, false); assert.equal(part(r, 'folders').fixed, true);
    assert.equal(existsSync(s.worker), false); assert.equal(existsSync(join(s.folder, 'tmp', 'of-cookies-a')), false); assert.equal(existsSync(join(s.folder, 'tmp', 'of-cookies-b')), true);
    // a folder a running browser uses stays
    mkdirSync(s.worker); old(s.worker, 5 * 60_000); s.ctx.list = () => [s.main(11)];
    assert.equal(part(await runHealth(s.ctx), 'folders').ok, true); assert.equal(existsSync(s.worker), true);
  } finally { s.done(); }
});

test('part 2: a download folder of a run that is not running goes; a running one stays', async () => {
  const s = setup();
  try {
    for (const d of ['gone', 'live', '.incoming']) mkdirSync(join(s.folder, 'downloads', d), { recursive: true });
    s.ctx.running = id => id === 'live';
    const r = await runHealth(s.ctx);
    assert.equal(part(r, 'tabs').fixed, true);
    assert.deepEqual([existsSync(join(s.folder, 'downloads', 'gone')), existsSync(join(s.folder, 'downloads', 'live')), existsSync(join(s.folder, 'downloads', '.incoming'))], [false, true, true]);
  } finally { s.done(); }
});

test('a fault of part 1 or 2 that is there at the next check raises one alarm, not one an hour', async () => {
  const s = setup();
  try {
    s.ctx.tabs = async () => [{ id: 't', run: 'gone' }]; // the sweep cannot close it
    await runHealth(s.ctx);
    assert.equal(s.alarms.length, 0);
    await runHealth(s.ctx);
    assert.equal(s.alarms.length, 1);
    await runHealth(s.ctx); await runHealth(s.ctx);
    assert.equal(s.alarms.length, 1, 'still one');
    s.ctx.tabs = async () => [];
    await runHealth(s.ctx);
    s.ctx.tabs = async () => [{ id: 't', run: 'gone' }];
    await runHealth(s.ctx); await runHealth(s.ctx);
    assert.equal(s.alarms.length, 2, 'a new run of faults may alarm again');
  } finally { s.done(); }
});

test('part 3: two browsers, a browser that is not Chrome for Testing, and a browser on another folder close the browser to new runs', async () => {
  for (const [list, word] of [
    [s => [s.main(1), s.main(2)], /2 worker browsers/],
    [s => [{ pid: 3, command: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${s.worker} --remote-debugging-port=9333` }], /not Chrome for Testing/],
    [s => [{ pid: 4, command: `/x/Google Chrome for Testing --user-data-dir=${join(s.folder, 'other')} --remote-debugging-port=9333` }], /not on the worker's data folder/],
  ]) {
    const s = setup();
    try {
      mkdirSync(s.worker); old(s.worker, 5 * 60_000);
      s.ctx.list = () => list(s);
      const r = await runHealth(s.ctx);
      assert.equal(part(r, 'one-browser').ok, false); assert.match(part(r, 'one-browser').text, word);
      assert.match(readClosed(s.stateDir), /one-browser/);
      s.ctx.list = () => [s.main(9)];
      await runHealth(s.ctx);
      assert.equal(readClosed(s.stateDir), null, 'the check passes: the browser opens again');
    } finally { s.done(); }
  }
});

test('part 3 ignores helper processes and other programs', async () => {
  const s = setup();
  try {
    s.ctx.list = () => [s.main(1), { pid: 2, command: `/x/Google Chrome for Testing Helper --type=renderer --user-data-dir=${s.worker}` }, { pid: 3, command: 'node serve.mjs' }];
    assert.equal(part(await runHealth(s.ctx), 'one-browser').ok, true);
  } finally { s.done(); }
});

test('part 4: a quiet check that fails closes the browser and names the check', async () => {
  const s = setup();
  try {
    s.ctx.list = () => [s.main(7)]; s.ctx.quiet = async pid => (assert.equal(pid, 7), { quiet: false, why: 'foreground-app' });
    const r = await runHealth(s.ctx);
    assert.match(part(r, 'quiet').text, /foreground-app/); assert.match(readClosed(s.stateDir), /quiet/);
  } finally { s.done(); }
});

test('part 5: a planted change that gets through closes the browser; with no browser running nothing is planted', async () => {
  const s = setup();
  try {
    let planted = 0; s.ctx.plant = async () => (planted++, { guard: 'fail', route: 'beacon' });
    assert.equal(part(await runHealth(s.ctx), 'write-block').ok, true); assert.equal(planted, 0);
    s.ctx.list = () => [s.main(7)];
    const r = await runHealth(s.ctx);
    assert.equal(planted, 1); assert.match(part(r, 'write-block').text, /beacon/); assert.match(readClosed(s.stateDir), /write-block/);
  } finally { s.done(); }
});

test('part 6: the newest import line must be ok, with no prompt and the owner file the same', async () => {
  const s = setup();
  try {
    const file = join(s.stateDir, 'browser-imports.jsonl');
    assert.equal(part(await runHealth(s.ctx), 'import').ok, true, 'no line yet is not a fault');
    for (const bad of [{ ok: false }, { prompt: true }, { same: false }]) {
      writeFileSync(file, `${JSON.stringify({ at: 1, ok: true, prompt: false, same: false })}\n${JSON.stringify({ at: 2, ok: true, prompt: false, same: true })}\n${JSON.stringify({ at: 3, ok: true, prompt: false, same: true, ...bad })}\n`);
      const r = await runHealth(s.ctx);
      assert.equal(part(r, 'import').ok, false, JSON.stringify(bad)); assert.match(readClosed(s.stateDir), /import/);
    }
    writeFileSync(file, `${JSON.stringify({ at: 4, ok: true, prompt: false, same: true })}\n`);
    await runHealth(s.ctx);
    assert.equal(readClosed(s.stateDir), null);
  } finally { s.done(); }
});

test('part 6: one stale failed import line raises no alarm; a newer failed line does', async () => {
  const s = setup();
  try {
    const file = join(s.stateDir, 'browser-imports.jsonl');
    const line = at => `${JSON.stringify({ at, ok: false, prompt: false, same: true })}\n`;
    writeFileSync(file, line(5));
    await runHealth(s.ctx); await runHealth(s.ctx);
    assert.equal(s.alarms.length, 0, 'the same line at the next check is not a second failure');
    writeFileSync(file, line(6));
    await runHealth(s.ctx);
    assert.equal(s.alarms.length, 1); assert.match(s.alarms[0].text, /import/);
  } finally { s.done(); }
});

test('no browser set, or not a Mac: the check says not set and raises nothing', async () => {
  const s = setup();
  try {
    for (const c of [{ ...s.ctx, browser: {} }, { ...s.ctx, platform: 'linux' }]) {
      const r = await runHealth(c); assert.equal(r.notSet, true); assert.deepEqual(r.parts, []);
      assert.match(healthLine(r)[0], /not set/);
    }
    assert.equal(s.alarms.length, 0);
  } finally { s.done(); }
});

test('a check that takes longer than its limit is stopped and counts as one fault of the check', async () => {
  const s = setup();
  try {
    s.ctx.tabs = () => new Promise(() => {}); s.ctx.timeoutMs = 20;
    const r = await runHealth(s.ctx);
    assert.equal(r.parts.length, 1); assert.equal(r.parts[0].name, 'check'); assert.match(r.parts[0].text, /longer than/);
    assert.equal(readClosed(s.stateDir), null);
  } finally { s.done(); }
});

test('checkHealth alone repairs nothing when asked not to', async () => {
  const s = setup();
  try {
    mkdirSync(s.worker); old(s.worker, 5 * 60_000);
    const parts = await checkHealth({ ...s.ctx, repair: false });
    assert.equal(parts[0].ok, false); assert.equal(existsSync(s.worker), true);
  } finally { s.done(); }
});

test('a planted look for each app: the same records as a run, a planted run id, the tab closed, nothing asked', async () => {
  const s = setup();
  try {
    const calls = [];
    const deps = {
      ...s.ctx, apps: ['example', 'other'], stateDir: s.stateDir,
      start: async (run, app) => (calls.push(['start', run, app]), { OF_BROWSER_CDP: 'http://127.0.0.1:1/k' }),
      readPage: async (cdp, app) => (calls.push(['read', app]), app === 'example' ? { ok: true } : { ok: false, why: 'the signed-in mark is not on the page' }),
      plant: async () => (calls.push(['plant']), { guard: 'ok', route: 'form' }),
      cleanup: async (run, app) => calls.push(['cleanup', run, app]),
      lookLine: l => calls.push(['look', l]),
    };
    const out = await plantedLooks(deps);
    assert.deepEqual(out.map(o => [o.app, o.signedIn]), [['example', true], ['other', false]]);
    assert.ok(out.every(o => /^planted-/.test(o.run)));
    const look = calls.find(c => c[0] === 'look')[1];
    assert.equal(look.when, 'run-end'); assert.equal(look.guard, 'ok'); assert.equal(look.route, 'form'); assert.match(look.id, /^planted-/);
    assert.equal(calls.filter(c => c[0] === 'cleanup').length, 2, 'every look ends with its clean-up');
  } finally { s.done(); }
});

test('a planted look cleans up when the page cannot be read, and with no app in the settings it does nothing', async () => {
  const s = setup();
  try {
    const cleaned = [];
    const base = { ...s.ctx, apps: ['example'], start: async () => ({}), readPage: async () => { throw new Error('boom'); }, plant: async () => ({ guard: 'ok', route: 'x' }), cleanup: async r => cleaned.push(r), lookLine: () => {} };
    const out = await plantedLooks(base);
    assert.equal(out[0].signedIn, false); assert.equal(cleaned.length, 1);
    assert.deepEqual(await plantedLooks({ ...base, apps: [] }), []);
    assert.deepEqual(await plantedLooks({ ...base, platform: 'linux' }), []);
  } finally { s.done(); }
});

test('a planted look whose change gets through is a fault of part 5', async () => {
  const s = setup();
  try {
    const out = await plantedLooks({ ...s.ctx, apps: ['example'], start: async () => ({}), readPage: async () => ({ ok: true }), plant: async () => ({ guard: 'fail', route: 'beacon' }), cleanup: async () => {}, lookLine: () => {} });
    assert.equal(out[0].guard, 'fail');
  } finally { s.done(); }
});

test('the closed note is read back as written', () => {
  const s = setup();
  try { assert.equal(readClosed(s.stateDir), null); writeFileSync(join(s.stateDir, 'browser-closed.json'), JSON.stringify({ at: NOW, why: 'quiet: x' })); assert.equal(readClosed(s.stateDir), 'quiet: x'); readFileSync(join(s.stateDir, 'browser-closed.json')); }
  finally { s.done(); }
});

test('a run that needs the browser waits while the check keeps it closed, and a planted look does not', async () => {
  const { startedEnv } = await import('../src/signed-in-browser.mjs');
  const s = setup();
  try {
    writeFileSync(join(s.stateDir, 'browser-closed.json'), JSON.stringify({ at: NOW, why: 'quiet: x' }));
    await assert.rejects(startedEnv({ ...s.ctx.browser, port: 1 }, { home: s.root, stateDir: s.stateDir, id: 'r' }), e => e.browserDown === true && e.kind === 'transient' && /closed it/.test(e.message) && !e.question);
    // with the note gone the run goes on (a port nothing answers on: it fails for another reason, not the note)
    rmSync(join(s.stateDir, 'browser-closed.json'));
    await assert.rejects(startedEnv({ ...s.ctx.browser, port: 1, app: '/nonexistent/chrome' }, { home: s.root, stateDir: s.stateDir, id: 'r', chrome: () => null }), e => !/closed it/.test(e.message));
  } finally { s.done(); }
});

test('a planted look records the quiet checks and the tab owners it saw, and a failed quiet check shows', async () => {
  const s = setup();
  try {
    const looks = [], checks = [{ name: 'no-window', ok: true }];
    const base = { ...s.ctx, apps: ['example'], start: async () => ({}), readPage: async () => ({ ok: true, owned: true }), plant: async () => ({ guard: 'ok', route: 'form' }), quietNow: async () => ({ quiet: true, why: 'ok', checks }), cleanup: async () => {}, lookLine: l => looks.push(l) };
    await plantedLooks(base);
    await plantedLooks({ ...base, readPage: async () => ({ ok: true, owned: false }), quietNow: async () => ({ quiet: false, why: 'window-on-screen', checks: [{ name: 'no-window', ok: false }] }) });
    assert.equal(looks[0].owned, true); assert.equal(looks[0].quiet, true); assert.deepEqual(looks[0].checks, checks);
    assert.equal(looks[1].owned, false); assert.equal(looks[1].quiet, false); assert.equal(looks[1].why, 'window-on-screen');
  } finally { s.done(); }
});

test('a planted look reads the mark the settings name, signedIn', () => {
  assert.deepEqual(checkSite({ address: 'https://example.com/', signedIn: 'Sign out' }), { address: 'https://example.com/', signedInMark: 'Sign out' });
  assert.equal(checkSite({ address: 'https://example.com/' }), null);
  assert.equal(checkSite(undefined), null);
});

test('the tab owners are asked while the page is still open', async () => {
  const calls = [];
  class WS { constructor() { setTimeout(() => this.onopen?.({}), 0); } send(t) { const { id, method } = JSON.parse(t); setTimeout(() => this.onmessage?.({ data: JSON.stringify({ id, result: method === 'Runtime.evaluate' ? { result: { value: true } } : { data: '' } }) }), 0); } close() {} }
  const was = globalThis.WebSocket; globalThis.WebSocket = WS;
  try {
    const fetchImpl = async u => { calls.push(u.includes('/json/new') ? 'open' : 'close'); return { json: async () => ({ id: 't', webSocketDebuggerUrl: 'ws://127.0.0.1:1/t' }) }; };
    const r = await readSite('http://127.0.0.1:1', { address: 'https://example.com/', signedInMark: 'x' }, { fetchImpl, whileOpen: async () => { calls.push('owned'); return true; } });
    assert.equal(r.ok, true); assert.equal(r.owned, true); assert.deepEqual(calls, ['open', 'owned', 'close']);
  } finally { globalThis.WebSocket = was; }
});

test('the sign-in check starts the browser with the engine\'s state folder, so its quiet checks are kept there', async () => {
  const seen = [], stop = async (_b, d) => { seen.push(d?.stateDir); return { ok: false, reason: 'off' }; };
  const b = { apps: { example: { address: 'https://example.com/' } } };
  assert.deepEqual(await browserLoad(b, 'example', { stateDir: '/s', start: stop }), { error: 'off' });
  await assert.rejects(browserReimport(b, 'example', { stateDir: '/s', start: stop }), /off/);
  assert.deepEqual(seen, ['/s', '/s']);
});

test('part 3: a shell whose command names the worker folder is no browser and leaves the browser open', async () => {
  const s = setup();
  try {
    mkdirSync(s.worker); old(s.worker, 5 * 60_000);
    s.ctx.list = () => [s.main(1), { pid: 98332, command: `/bin/zsh -c ls --user-data-dir=${s.worker} --remote-debugging-port=9333` }];
    const r = await runHealth(s.ctx);
    assert.equal(part(r, 'one-browser').ok, true);
    assert.equal(readClosed(s.stateDir), null);
  } finally { s.done(); }
});

test('part 3: a second Chrome on the worker folder still closes the browser', async () => {
  const s = setup();
  try {
    mkdirSync(s.worker); old(s.worker, 5 * 60_000);
    s.ctx.list = () => [s.main(1), s.main(2)];
    assert.equal(part(await runHealth(s.ctx), 'one-browser').ok, false);
    assert.match(readClosed(s.stateDir), /2 worker browsers/);
  } finally { s.done(); }
});

test('a closed browser is looked at again within 5 minutes by the set clock; an open one is not rushed', async () => {
  const s = setup();
  try {
    mkdirSync(s.worker); old(s.worker, 5 * 60_000);
    s.ctx.list = () => [s.main(1), s.main(2)];
    const r = await runHealth(s.ctx);
    assert.equal(r.closed, true);
    assert.ok(r.recheckMs <= 5 * 60_000);
    assert.equal(JSON.parse(readFileSync(join(s.stateDir, 'browser-closed.json'), 'utf8')).retryAt, NOW + 5 * 60_000);
    s.ctx.list = () => [s.main(1)];
    assert.equal((await runHealth(s.ctx)).recheckMs, undefined);
  } finally { s.done(); }
});
