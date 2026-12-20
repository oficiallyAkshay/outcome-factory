import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBrowser, browserEnv, parseUserDataDir } from '../src/signed-in-browser.mjs';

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
test('the agent environment holds the address, or the reason, or nothing', async () => {
  assert.deepEqual(await browserEnv(undefined), {});
  assert.deepEqual(await browserEnv(cfg, { ...up, execFile: ps('C --user-data-dir=/h/p/signed-in') }), { OF_BROWSER_CDP: 'http://127.0.0.1:9333' });
  assert.ok((await browserEnv(cfg, { ...up, execFile: ps('C --user-data-dir=/h/z') })).OF_BROWSER_ERROR);
});
