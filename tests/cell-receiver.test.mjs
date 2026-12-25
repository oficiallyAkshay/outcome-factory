// The cell's receiver (cell/receiver): the version it takes, keys asked for at each ticket, a cell that fails its checks takes no job.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createService } from '../cell/receiver/index.mjs';
import { envKeys, connectKeys } from '../cell/receiver/keys.mjs';
import { toolFailures, loginFailures, diskFailures, cellVersion } from '../cell/receiver/checks.mjs';

const start = async (extra = {}) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'cell-test-'));
  const seen = [];
  const exec = async (cmd, args, o) => { seen.push({ cmd, env: o.env }); return { code: 0, stdout: JSON.stringify({ result: 'done' }), stderr: '' }; };
  const config = { stateDir, service: { port: 0, host: '127.0.0.1', maxConcurrent: 1, maxLoad: null, minFreeMemMb: null, repos: {}, keys: ['MADE_UP_KEY'] } };
  const s = createService({ config, token: 't', command: ['poolshark'], cellVersion: 5, exec, keys: envKeys({ MADE_UP_KEY: 'made-up-value' }), ...extra });
  await new Promise(r => s.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${s.server.address().port}`;
  const call = (path, o = {}) => fetch(base + path, { ...o, headers: { authorization: 'Bearer t', 'content-type': 'application/json', ...o.headers } });
  return { s, seen, call, close: () => new Promise(r => s.server.close(r)) };
};
const job = id => JSON.stringify({ jobId: id, kind: 'judgment', prompt: 'hello' });

test('/version names the cell and the versions it takes; the current and the previous one are taken, others are refused', async () => {
  const t = await start();
  try {
    assert.deepEqual(await (await t.call('/version')).json(), { cell: 5, accepts: [5, 4], protocol: 1 });
    assert.equal((await t.call('/run', { method: 'POST', body: job('aaaaaaaaaaa1'), headers: { 'x-cell-version': '4' } })).status, 202);
    const refused = await t.call('/run', { method: 'POST', body: job('aaaaaaaaaaa2'), headers: { 'x-cell-version': '3' } });
    assert.equal(refused.status, 426);
    assert.equal((await refused.json()).code, 'cell-version');
  } finally { await t.close(); }
});

test('keys are asked for at the start of each ticket, so a changed key reaches the next one, and no record holds a key', async () => {
  let value = 'first-made-up-value';
  const t = await start({ keys: { kind: 'x', ping: async () => true, load: async () => ({ MADE_UP_KEY: value }) } });
  try {
    await t.call('/run', { method: 'POST', body: job('bbbbbbbbbbb1') });
    await new Promise(r => setTimeout(r, 100));
    value = 'second-made-up-value';
    await t.call('/run', { method: 'POST', body: job('bbbbbbbbbbb2') });
    await new Promise(r => setTimeout(r, 100));
    assert.deepEqual(t.seen.map(x => x.env.MADE_UP_KEY), ['first-made-up-value', 'second-made-up-value']);
    const rec = JSON.stringify(await (await t.call('/jobs/bbbbbbbbbbb2?steps=1')).json());
    assert.ok(!rec.includes('made-up-value'));
  } finally { await t.close(); }
});

test('a cell that fails its checks takes no job and says why', async () => {
  const t = await start({ health: async () => ['disk has 10 MB free, the list needs 2048'] });
  try {
    const r = await t.call('/run', { method: 'POST', body: job('ccccccccccc1') });
    assert.equal(r.status, 503);
    assert.equal((await r.json()).code, 'cell-unfit');
    assert.equal((await t.call('/health')).status, 503);
  } finally { await t.close(); }
});

test('checks: tools, login, disk, and the key store through Connect', async () => {
  assert.ok(cellVersion() >= 1);
  const run = async (cmd) => cmd === 'claude' ? { code: 0, stdout: '9.9.9 (Claude Code)' } : { code: 0, stdout: cmd === 'node' ? 'v22.1.0' : cmd === 'cargo' ? 'cargo 1.101.0' : 'x 1.0' };
  const f = await toolFailures({ tools: { node: '22', claudeCode: '2.1.337', rust: '1.101.0' }, run });
  assert.deepEqual(f, ['claude is 9.9.9, the list says 2.1.337']);
  assert.deepEqual(loginFailures({ env: {}, home: '/x', exists: () => false }), ['no Claude login']);
  assert.deepEqual(loginFailures({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'made-up' } }), []);
  assert.equal(diskFailures({ dir: '/', minMb: 10, statfs: () => ({ bavail: 1, bsize: 1048576 }) }).length, 1);
  const fetchImpl = async url => ({ ok: true, json: async () => (url.includes('/items/') ? { fields: [{ id: 'credential', value: 'made-up-secret' }] } : url.includes('/items?') ? [{ id: 'i1' }] : {}) });
  const k = connectKeys({ host: 'http://connect:8080', token: 'tok', vault: 'v1', fetchImpl });
  assert.deepEqual(await k.load(['A']), { A: 'made-up-secret' });
  assert.equal(await k.ping(), true);
});

test('the push screen: private repos pass, public ones need Spillproof and the hash list, the hook runs both steps', async () => {
  const { screen, repoOf, writeList, LIST_HEADER } = await import('../cell/receiver/screen.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'cell-screen-'));
  const lines = 'refs/heads/b 1111111111111111111111111111111111111111 refs/heads/b 0000000000000000000000000000000000000000\n';
  assert.equal(repoOf('https://github.com/Made-Up/Repo.git'), 'made-up/repo');
  assert.equal((await screen({ url: 'https://github.com/a/b', lines, ask: async () => 'private', env: {} })).code, 0);
  assert.match((await screen({ url: 'https://github.com/a/b', lines, ask: async () => 'public', env: {} })).why, /not installed/);
  assert.match((await screen({ url: 'https://github.com/a/b', lines, ask: async () => 'unknown', env: { SPILLPROOF_CLI: process.execPath, SPILLPROOF_LIST: join(dir, 'none') } })).why, /list is missing/);
  const list = join(dir, 'l', 'list');
  assert.ok(writeList('abc', list));
  assert.ok(readFileSync(list, 'utf8').startsWith(LIST_HEADER));
  const ran = [];
  const ok = await screen({ url: 'https://github.com/a/b', lines, ask: async () => 'public', env: { SPILLPROOF_CLI: process.execPath, SPILLPROOF_LIST: list }, run: (...a) => (ran.push(a), { status: 0 }) });
  assert.equal(ok.code, 0); assert.equal(ran.length, 1);
  assert.equal((await screen({ url: 'https://github.com/a/b', lines, ask: async () => 'public', env: { SPILLPROOF_CLI: process.execPath, SPILLPROOF_LIST: list }, run: () => ({ status: 1, stderr: 'a rule, 2 hits' }) })).code, 1);
  const { prePushHook } = await import('../cell/receiver/index.mjs');
  assert.match(prePushHook('b', 'node screen.mjs'), /node screen\.mjs "\$@" \|\| exit 1/);
});
