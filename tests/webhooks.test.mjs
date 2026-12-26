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
  const made = await register(cfg, { tracker: linear({ apiKey: 'k', team: 'ENG', fetchImpl }), kernel: { gh: async (args, o) => { if (!o?.input) return '[]'; calls.push(args); sent.push(JSON.parse(o.input)); return '{}'; } } });
  assert.deepEqual(made, ['linear', 'acme/app']);
  const s = secrets(cfg);
  assert.match(s.linear, /^[0-9a-f]{64}$/);
  assert.match(s.github, /^[0-9a-f]{64}$/);
  assert.equal(statSync(join(cfg.db, '..', 'webhooks.json')).mode & 0o777, 0o600);
  const input = gql.find(b => /webhookCreate/.test(b.query)).variables.input;
  assert.deepEqual(input, { url: 'https://engine.example.test/hooks/linear', secret: s.linear, teamId: 'team-1', resourceTypes: ['Issue'] });
  assert.deepEqual(calls, [['api', 'repos/acme/app/hooks', '--method', 'POST', '--input', '-']]);
  assert.deepEqual(sent, [{ name: 'web', active: true, config: { url: 'https://engine.example.test/hooks/github', content_type: 'json', secret: s.github }, events: ['check_run', 'pull_request', 'push', 'release', 'status', 'workflow_job', 'workflow_run'] }]);
});

test('a second register updates the webhook that is there, and a refused repository stops no other', async () => {
  const cfg = cfgIn({ webhooks: { githubUrl: 'https://door.example.test' }, adapters: { repos: { no: { github: 'acme/no' }, app: { github: 'acme/app' } } } });
  const calls = [];
  const kernel = { gh: async (args, o) => {
    if (args[1].startsWith('repos/acme/no/')) throw new Error('HTTP 404');
    if (!o?.input) return JSON.stringify([{ id: 1, config: { url: 'https://else.test' } }, { id: 7, config: { url: 'https://door.example.test/hooks/github' } }]);
    calls.push(args); return '{}';
  } };
  let linear = 0;
  await assert.rejects(register(cfg, { tracker: { webhook: async () => { linear++; } }, kernel }), /made for acme\/app; not made for acme\/no: HTTP 404/);
  assert.deepEqual(calls, [['api', 'repos/acme/app/hooks/7', '--method', 'PATCH', '--input', '-']]);
  assert.equal(linear, 0, 'the GitHub door reaches no Linear webhook');
  assert.equal(secrets(cfg).linear, undefined, 'so the tracker pull keeps its pace');
});

test('webhooks register needs webhooks.publicUrl', async () => {
  await assert.rejects(register(cfgIn({ webhooks: {} }), { kernel: {} }), /webhooks\.publicUrl/);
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
