// The cookies a run's start loads and the restart of the worker's browser: pure cases, no browser, no keychain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appsOf, hostsOf, cookieSource, workerStamp, restarted, recordFile } from '../src/signed-in-browser.mjs';
import { browserBlock } from '../src/browser-field.mjs';

const settings = { example: { address: 'https://app.example.com/home' }, other: { hosts: ['a.example.com', 'b.example.com'] } };

test('the apps of a ticket\'s block, and the hosts the settings give them', () => {
  assert.deepEqual(appsOf(`text\n\n${browserBlock({ apps: ['example', 'other'] })}`), ['example', 'other']);
  assert.deepEqual(appsOf('no block'), []);
  assert.deepEqual(appsOf('```browser\nnot json\n```'), []);
  assert.deepEqual(hostsOf(settings, ['example', 'other', 'unknown']), ['app.example.com', 'a.example.com', 'b.example.com']);
});

test('the cookie source reads only the hosts of the block\'s apps and hands them back; no app with a host gives none', async () => {
  assert.equal(cookieSource({ apps: settings }, []), null);
  assert.equal(cookieSource({ apps: settings }, ['unknown']), null);
  const seen = [];
  const importer = async o => { seen.push(o); await o.relay.send('Network.setCookie', { name: 'stand_in', value: 'made-up', domain: 'app.example.com' }); return { ok: true }; };
  const source = cookieSource({ apps: settings, from: 'Profile 1', chromeDir: '/made/up/chrome' }, ['example'], { importer, stateDir: '/made/up/state' });
  const list = await source();
  assert.deepEqual(list, [{ name: 'stand_in', value: 'made-up', domain: 'app.example.com' }]);
  assert.deepEqual(seen[0].only, ['app.example.com']);
  assert.equal(seen[0].profileDir, '/made/up/chrome');
  assert.equal(seen[0].from, 'Profile 1');
  assert.equal(seen[0].stateDir, '/made/up/state');
});

test('a start of the worker\'s browser after the run began is a restart; the same start, or a run with no start, is not', () => {
  const home = mkdtempSync(join(tmpdir(), 'stamp-'));
  try {
    const cfg = { port: 19001, profileDir: join(home, 'browser', 'profile'), app: 'x' };
    assert.equal(workerStamp(cfg, home), null, 'no record, no stamp');
    mkdirSync(join(home, 'browser'), { recursive: true });
    writeFileSync(recordFile(cfg, home), JSON.stringify({ pid: 11, at: 100 }));
    const began = workerStamp(cfg, home);
    assert.equal(restarted(began, workerStamp(cfg, home)), false);
    writeFileSync(recordFile(cfg, home), JSON.stringify({ pid: 12, at: 200 }));
    assert.equal(restarted(began, workerStamp(cfg, home)), true, 'a new browser has a new stamp');
    rmSync(recordFile(cfg, home));
    assert.equal(restarted(began, workerStamp(cfg, home)), true, 'a browser that is gone lost the run\'s tabs');
    assert.equal(restarted(null, workerStamp(cfg, home)), false, 'a run with no browser need never restarts');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('the sign-in check imports from the same Chrome folder as the start of a run, with and without the setting', async () => {
  const { browserReimport } = await import('../src/sign-in-live.mjs');
  const apps = { example: { address: 'https://app.example.com/', signedIn: 'Sign out' } };
  for (const chromeDir of [undefined, '/made/up/chrome']) {
    const browser = { apps, from: 'Default', profileDir: '/made/up/worker', ...(chromeDir && { chromeDir }) }, read = [], orders = [];
    const importer = async o => { read.push(o.profileDir); await o.relay.send('Storage.setCookies', { name: 'sid', value: 'v' }); return { ok: true }; };
    await cookieSource(browser, ['example'], { importer, stateDir: '/made/up/state' })();
    await browserReimport(browser, 'example', { stateDir: '/made/up/state', importer, start: async () => ({ ok: true }), keeper: async () => 'keeper', order: async (_k, name, body) => { orders.push([name, body.cookies.length]); } });
    assert.equal(read[1], read[0]);
    assert.ok(chromeDir ? read[1] === chromeDir : read[1].endsWith('/Library/Application Support/Google/Chrome'));
    assert.deepEqual(orders, [['cookies', 1]]);
  }
});
