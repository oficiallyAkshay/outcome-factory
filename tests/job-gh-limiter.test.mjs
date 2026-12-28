// A job's GitHub write asks the engine's limiter for a turn on every machine that runs jobs (adapters/agent/gh-shim.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../adapters/agent/gh-shim.mjs';
import { ghEnv, jobToken } from '../adapters/agent/job-gh.mjs';
import { createApi } from '../src/api.mjs';
import { open } from '../src/db.mjs';

const ENV = { OF_LIMITER_URL: 'http://engine.invalid', OF_LIMITER_TOKEN: 'job-token', OF_REAL_GH: '/real/gh', OF_RUN: 'r1' };
const noSleep = () => Promise.resolve();
const rig = (fetch, extra = {}) => { const ran = [], said = []; return { ran, said, opts: { env: ENV, fetch, sleep: noSleep, say: t => said.push(t), run: async (bin, args) => { ran.push([bin, ...args]); return { code: 0, err: '' }; }, ...extra } }; };
const reply = (obj, status = 200) => async () => ({ ok: status < 300, status, json: async () => obj });

test('a read goes straight to gh and never asks the engine', async () => {
  const r = rig(async () => { throw new Error('asked'); });
  assert.equal(await main(['pr', 'view', '4'], r.opts), 0);
  assert.deepEqual(r.ran, [['/real/gh', 'pr', 'view', '4']]);
});

test('a write of each kind takes a turn, runs, and settles', async () => {
  for (const args of [['pr', 'create', '--title', 'x'], ['pr', 'merge', '4'], ['issue', 'create'], ['issue', 'comment', '4'], ['api', 'repos/o/r/statuses/abc', '-f', 'state=success'], ['release', 'create', 'v1']]) {
    const calls = [];
    const r = rig(async (url, o) => { calls.push([url.replace(ENV.OF_LIMITER_URL, ''), JSON.parse(o.body)]); return { ok: true, status: 200, json: async () => ({ go: true }) }; });
    assert.equal(await main(args, r.opts), 0);
    assert.deepEqual(calls.map(c => c[0]), ['/api/limiter/turn', '/api/limiter/settle']);
    assert.equal(calls[0][1].key, calls[1][1].key);
    assert.deepEqual(r.ran, [['/real/gh', ...args]]);
  }
});

test('a write waits for a pace the limiter names, and says so', async () => {
  let n = 0;
  const r = rig(async (url) => ({ ok: true, status: 200, json: async () => (/turn$/.test(url) && n++ < 2 ? { go: false, error: 'GitHub takes no new pull requests for now' } : { go: true }) }));
  assert.equal(await main(['pr', 'create'], r.opts), 0);
  assert.equal(r.said.length, 2);
  assert.match(r.said[0], /waits for its turn from the limiter/);
});

test('with the engine out of reach the write waits, says so once, and goes out when the engine is back', async () => {
  let down = 3;
  const r = rig(async (url) => { if (/turn$/.test(url) && down-- > 0) throw new Error('ECONNREFUSED'); return { ok: true, status: 200, json: async () => ({ go: true }) }; });
  assert.equal(await main(['issue', 'create'], r.opts), 0);
  assert.equal(r.said.length, 1);
  assert.match(r.said[0], /waits for the limiter: it cannot be reached.*goes out when the limiter is back/);
  assert.equal(r.ran.length, 1);
});

test('a write from a job with no limiter address is refused and the error names the limiter', async () => {
  const r = rig(reply({ go: true }), { env: { OF_REAL_GH: '/real/gh' } });
  assert.equal(await main(['pr', 'merge', '4'], r.opts), 1);
  assert.deepEqual(r.ran, []);
  assert.match(r.said[0], /refused on this machine.*limiter/);
});

test('a refused token ends the write with the limiter named', async () => {
  const r = rig(reply({}, 401));
  assert.equal(await main(['pr', 'close', '4'], r.opts), 1);
  assert.match(r.said[0], /limiter/);
  assert.deepEqual(r.ran, []);
});

test('a failed write tells the limiter its error', async () => {
  const bodies = [];
  const r = rig(async (url, o) => { bodies.push(JSON.parse(o.body)); return { ok: true, status: 200, json: async () => ({ go: true }) }; }, {});
  r.opts.run = async () => ({ code: 1, err: 'secondary rate limit' });
  assert.equal(await main(['pr', 'create'], r.opts), 1);
  assert.equal(bodies[1].error, 'secondary rate limit');
});

test('ghEnv makes a gh that runs the shim, first on PATH', () => {
  const folder = join(mkdtempSync(join(tmpdir(), 'of-gh-')), 'shim');
  const v = ghEnv({ folder, limiter: { url: 'http://x', token: 't' }, env: { PATH: '/usr/bin' } });
  assert.equal(v.PATH.split(':')[0], folder);
  assert.match(readFileSync(join(folder, 'gh'), 'utf8'), /gh-shim\.mjs/);
  assert.ok(statSync(join(folder, 'gh')).mode & 0o100);
  assert.deepEqual(ghEnv({ folder, limiter: null }), {});
});

test('the engine gives a turn to the job token on the two limiter routes only', async () => {
  const db = open(':memory:');
  const api = createApi(db, { token: 'engine-token' });
  await new Promise(r => api.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${api.address().port}`;
  const post = (path, auth, body) => fetch(base + path, { method: 'POST', headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const t = await (await post('/api/limiter/turn', jobToken('engine-token'), { kind: 'pr.merge', key: 'k1' })).json();
    assert.equal(t.go, true);
    assert.equal((await post('/api/limiter/settle', jobToken('engine-token'), { kind: 'pr.merge', key: 'k1', error: null })).status, 200);
    assert.equal((await post('/api/limiter/turn', 'wrong', { kind: 'pr.merge', key: 'k2' })).status, 401);
    assert.equal((await fetch(`${base}/api/runs`, { headers: { authorization: `Bearer ${jobToken('engine-token')}` } })).status, 401);
    assert.ok(db.limitLogs().some(l => l.kind === 'pr.merge' && l.event === 'turn'));
  } finally { api.close(); }
});

test('the other machine reaches the limiter at limiter.farUrl, never at webhooks.publicUrl', async () => {
  const { farLimiterUrl } = await import('../adapters/agent/job-gh.mjs');
  const cfg = { webhooks: { publicUrl: 'https://hooks.example.invalid' } };
  assert.equal(farLimiterUrl(cfg), null, 'the public webhook address is no limiter address');
  assert.equal(farLimiterUrl({ ...cfg, limiter: { farUrl: 'http://engine-mac.tail.invalid:7421/' } }), 'http://engine-mac.tail.invalid:7421');
  for (const port of [443, 8443, 10000]) assert.equal(farLimiterUrl({ limiter: { farUrl: `https://engine-mac.tail.invalid:${port}` } }), null, `port ${port} has Funnel`);
  assert.equal(farLimiterUrl({ limiter: { farUrl: 'https://engine-mac.tail.invalid' } }), null, 'a bare https address is port 443');
});

test('a gh on the PATH that is a wrapper of the shim is skipped, and with no real gh the shim stops', async () => {
  const { mkdirSync, writeFileSync, chmodSync } = await import('node:fs');
  const { realGh } = await import('../adapters/agent/gh-shim.mjs');
  const wrap = mkdtempSync(join(tmpdir(), 'wrap-')), real = mkdtempSync(join(tmpdir(), 'real-'));
  writeFileSync(join(wrap, 'gh'), '#!/bin/sh\nexec node /x/adapters/agent/gh-shim.mjs "$@"\n'); chmodSync(join(wrap, 'gh'), 0o755);
  const env = { PATH: wrap }; // OF_REAL_GH and OF_GH_SHIM_DIR lost
  assert.equal(realGh(env), null);
  writeFileSync(join(real, 'gh'), '#!/bin/sh\necho gh\n'); chmodSync(join(real, 'gh'), 0o755);
  assert.equal(realGh({ PATH: `${wrap}:${real}` }), join(real, 'gh'));
  const r = rig(async () => { throw new Error('asked'); }, { env: { ...ENV, OF_REAL_GH: undefined, PATH: wrap } });
  assert.equal(await main(['pr', 'view', '4'], r.opts), 127);
  assert.deepEqual(r.ran, []);
  assert.match(r.said[0], /No real gh/);
});
