import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { register, secrets } from '../src/webhooks.mjs';
import { pullAndTick } from '../src/intake.mjs';
import { linear } from '../adapters/tracker/linear.mjs';

const cfgIn = (over = {}) => ({ db: join(mkdtempSync(join(tmpdir(), 'of-hooks-')), 'work.db'),
  webhooks: { publicUrl: 'https://engine.example.test/' }, adapters: { repos: { app: { path: '/r/app', github: 'acme/app' } } }, ...over });

test('webhooks register creates the Linear and GitHub webhooks with a secret and keeps it', async () => {
  const cfg = cfgIn();
  const gql = [];
  const fetchImpl = async (url, init) => {
    const b = JSON.parse(init.body); gql.push(b);
    const data = /teams\(/.test(b.query) ? { teams: { nodes: [{ id: 'team-1' }] } } : { webhookCreate: { success: true } };
    return new Response(JSON.stringify({ data }), { status: 200 });
  };
  const calls = [], sent = [];
  const made = await register(cfg, { tracker: linear({ apiKey: 'k', team: 'ENG', fetchImpl }), run: async (cmd, args, o) => { calls.push([cmd, ...args]); sent.push(JSON.parse(o.input)); return '{}'; } });
  assert.deepEqual(made, ['linear', 'acme/app']);
  const s = secrets(cfg);
  assert.match(s.linear, /^[0-9a-f]{64}$/);
  assert.match(s.github, /^[0-9a-f]{64}$/);
  assert.equal(statSync(join(cfg.db, '..', 'webhooks.json')).mode & 0o777, 0o600);
  const input = gql.find(b => /webhookCreate/.test(b.query)).variables.input;
  assert.deepEqual(input, { url: 'https://engine.example.test/hooks/linear', secret: s.linear, teamId: 'team-1', resourceTypes: ['Issue'] });
  assert.deepEqual(calls, [['gh', 'api', 'repos/acme/app/hooks', '--method', 'POST', '--input', '-']]);
  assert.deepEqual(sent, [{ name: 'web', config: { url: 'https://engine.example.test/hooks/github', content_type: 'json', secret: s.github }, events: ['pull_request', 'workflow_run', 'release'] }]);
});

test('webhooks register needs webhooks.publicUrl', async () => {
  await assert.rejects(register(cfgIn({ webhooks: {} }), { run: async () => '' }), /webhooks\.publicUrl/);
});

test('with webhooks registered, the tracker pull is a slow fallback', async () => {
  const db = open(':memory:');
  let pulls = 0;
  const b = { cfg: { webhooks: { fallbackMinutes: 10 } }, db, hooked: true, ctl: { tick: async () => 0 },
    adapters: { tracker: { pull: async () => { pulls++; return []; } } } };
  await pullAndTick(b);
  await pullAndTick(b);
  assert.equal(pulls, 1); // the second tick comes well within ten minutes
  await pullAndTick({ ...b, hooked: false });
  assert.equal(pulls, 2); // without webhooks every tick pulls
});
