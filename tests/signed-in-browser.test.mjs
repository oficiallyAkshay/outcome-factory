import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, cpSync, rmSync } from 'node:fs';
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
