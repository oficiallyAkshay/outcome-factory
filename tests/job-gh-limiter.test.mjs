// A job's GitHub write asks the engine's limiter for a turn (adapters/agent/write-turn.mjs, from the session guard of
// cell/receiver/outgoing.mjs), and a job's environment holds no stand-in for `gh`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { agentLimit, farLimiterUrl, jobToken, keepLimiter } from '../adapters/agent/write-turn.mjs';
import { guard } from '../cell/receiver/outgoing.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { createApi } from '../src/api.mjs';
import { open } from '../src/db.mjs';

const ENV = { OF_LIMITER_URL: 'http://engine.invalid', OF_LIMITER_TOKEN: 'job-token', OF_RUN: 'r1', PATH: '/usr/bin' };
const rig = (fetch, { env = ENV, out = { status: 0, stderr: '' } } = {}) => {
  const ran = [], said = [];
  const limit = agentLimit(env, { fetch, sleep: async () => {}, say: t => said.push(t) });
  const gh = args => guard('gh', args, {
    env, limit, run: (cmd, list) => { if (cmd !== 'gh') return { status: 1, stdout: '' }; ran.push(list); return out; },
    say: t => said.push(t), err: () => {}, bin: '/nowhere', hooks: '/hooks', slug: 'o/r', screenTexts: () => null, screenCommit: () => null,
  });
  return { ran, said, gh };
};
const reply = (obj, status = 200) => async () => ({ ok: status < 300, status, json: async () => obj });
const COMMENT = ['issue', 'comment', '4', '-R', 'o/r', '--body', 'x'];

test('a read goes straight to gh and never asks the engine', async () => {
  const r = rig(async () => { throw new Error('asked'); });
  assert.equal(await r.gh(['pr', 'view', '4']), 0);
  assert.deepEqual(r.ran, [['pr', 'view', '4']]);
});

test('a write of each kind takes a turn, runs, and settles', async () => {
  for (const args of [['pr', 'create', '--title', 'x'], ['pr', 'close', '4'], ['issue', 'create'], COMMENT, ['api', 'repos/o/r/statuses/abc', '-f', 'state=success'], ['release', 'create', 'v1']]) {
    const calls = [];
    const r = rig(async (url, o) => { calls.push([url.replace(ENV.OF_LIMITER_URL, ''), JSON.parse(o.body)]); return { ok: true, status: 200, json: async () => ({ go: true }) }; });
    assert.equal(await r.gh(args), 0, r.said.join());
    assert.deepEqual(calls.map(c => c[0]), ['/api/limiter/turn', '/api/limiter/settle']);
    assert.equal(calls[0][1].key, calls[1][1].key);
    assert.deepEqual(r.ran, [args]);
  }
});

test('a write waits for a pace the limiter names, and says so', async () => {
  let n = 0;
  const r = rig(async (url) => ({ ok: true, status: 200, json: async () => (/turn$/.test(url) && n++ < 2 ? { go: false, error: 'GitHub takes no new pull requests for now' } : { go: true }) }));
  assert.equal(await r.gh(['pr', 'create']), 0);
  assert.equal(r.said.length, 2);
  assert.match(r.said[0], /waits for its turn from the limiter/);
});

test('with the engine out of reach the write waits, says so once, and goes out when the engine is back', async () => {
  let down = 3;
  const r = rig(async (url) => { if (/turn$/.test(url) && down-- > 0) throw new Error('ECONNREFUSED'); return { ok: true, status: 200, json: async () => ({ go: true }) }; });
  assert.equal(await r.gh(['issue', 'create']), 0);
  assert.equal(r.said.length, 1);
  assert.match(r.said[0], /waits for the limiter: it cannot be reached.*goes out when the limiter is back/);
  assert.equal(r.ran.length, 1);
});

test('a write from a job with no limiter address is refused and the error names the limiter', async () => {
  const r = rig(reply({ go: true }), { env: { PATH: '/usr/bin' } });
  assert.equal(await r.gh(['pr', 'close', '4']), 1);
  assert.deepEqual(r.ran, []);
  assert.match(r.said[0], /refused.*limiter/);
});

test('a refused token ends the write with the limiter named', async () => {
  const r = rig(reply({}, 401));
  assert.equal(await r.gh(['pr', 'close', '4']), 1);
  assert.match(r.said[0], /limiter/);
  assert.deepEqual(r.ran, []);
});

test('a failed write tells the limiter its error', async () => {
  const bodies = [];
  const r = rig(async (url, o) => { bodies.push(JSON.parse(o.body)); return { ok: true, status: 200, json: async () => ({ go: true }) }; }, { out: { status: 1, stderr: 'secondary rate limit' } });
  assert.equal(await r.gh(['pr', 'create']), 1);
  assert.equal(bodies[1].error, 'secondary rate limit');
});

test('a job\'s environment holds no stand-in gh, and carries what its guard reads', async () => {
  let env;
  const limiterFile = join(mkdtempSync(join(tmpdir(), 'of-lim-')), 'limiter.json');
  keepLimiter(limiterFile, { url: 'http://engine.invalid', token: 't' });
  const agent = cliAgent({ limiterFile, cmd: 'fake', args: [], output: 'text', spillproof: { enabled: false }, run: async (cmd, args, o) => { env = o.env; return 'RESULT: {"status":"done","result":"done"}'; } },
    { scratch: join(mkdtempSync(join(tmpdir(), 'of-job-')), 'scratch') });
  await agent.run({ run: 'T-1#1', ticket: { id: 'T-1', body: '' } });
  const before = String(process.env.PATH ?? '').split(delimiter);
  const added = env.PATH.split(delimiter).filter(d => !before.includes(d));
  assert.ok(added.length, 'the engine adds its own folder of job tools');
  for (const d of added) {
    assert.equal(existsSync(join(d, 'gh')), false, `${d} holds a gh`);
    assert.doesNotMatch(d, /gh-shim/);
  }
  assert.equal(env.OF_LIMITER_URL, 'http://engine.invalid');
  assert.equal(env.OF_LIMITER_TOKEN, 't');
  assert.equal(env.OF_SPILLPROOF, 'off');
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

test('the other machine reaches the limiter at limiter.farUrl, never at webhooks.publicUrl', () => {
  const cfg = { webhooks: { publicUrl: 'https://hooks.example.invalid' } };
  assert.equal(farLimiterUrl(cfg), null, 'the public webhook address is no limiter address');
  assert.equal(farLimiterUrl({ ...cfg, limiter: { farUrl: 'http://engine-mac.tail.invalid:7421/' } }), 'http://engine-mac.tail.invalid:7421');
  for (const port of [443, 8443, 10000]) assert.equal(farLimiterUrl({ limiter: { farUrl: `https://engine-mac.tail.invalid:${port}` } }), null, `port ${port} has Funnel`);
  assert.equal(farLimiterUrl({ limiter: { farUrl: 'https://engine-mac.tail.invalid' } }), null, 'a bare https address is port 443');
});
