// The model of each kind of job changes with no restart: a config reload and PUT /api/config/models give the agent adapter the new
// adapters.agent.models, and the next step on any machine names it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { loadConfig, restartKeys } from '../src/config.mjs';
import { routedAgent } from '../src/engine.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';

const ticket = { id: 'A-1', title: 't', body: '' };
const review = { id: 'review', steps: [{ id: 'review', kind: 'agent' }] };
function recorder() {
  const asked = [];
  const run = async (cmd, args) => { const i = args.indexOf('--model'); asked.push(i < 0 ? null : args[i + 1]); return 'RESULT {"status":"done","result":"ok"}'; };
  return { asked, run };
}
const go = (agent, runbook, step = {}) => agent.run({ runbook, step: { id: 's', ...step }, index: 'i.md', ticket, outputs: {} }).catch(() => {});

test('a model set while the engine runs is named by the next step, and null gives the step back to the default', async () => {
  const { asked, run } = recorder();
  const agent = cliAgent({ run });
  await go(agent);
  agent.setModels({ models: { build: 'sonnet' } });
  await go(agent);
  agent.setModels({ models: { build: 'opus' } });
  await go(agent);
  agent.setModels({});
  await go(agent);
  assert.deepEqual(asked, [null, 'sonnet', 'opus', null]);
});

test('models.review goes before the model the review runbook names; every other job keeps its own', async () => {
  const { asked, run } = recorder();
  const agent = cliAgent({ run, models: { build: 'sonnet' } });
  await go(agent, review, { model: 'opus' });
  agent.setModels({ models: { build: 'sonnet', review: 'haiku' } });
  await go(agent, review, { model: 'opus' });
  await go(agent, { id: 'build', steps: [] });
  assert.deepEqual(asked, ['opus', 'haiku', 'sonnet']);
});

test('the agent of each repository takes the change, one already made and one made later', async () => {
  const { asked, run } = recorder();
  const agent = routedAgent({ a: { path: '/nowhere', github: 'o/a' }, b: { path: '/nowhere', github: 'o/b' } }, { run });
  const on = repo => agent.run({ step: { id: 's' }, index: 'i.md', ticket: { ...ticket, repo }, outputs: {} }).catch(() => {});
  await on('a');
  agent.setModels({ models: { build: 'sonnet' } });
  await on('a');
  await on('b');
  assert.deepEqual(asked, [null, 'sonnet', 'sonnet']);
});

test('a change of models or model in the config file needs no restart', () => {
  const text = agent => ({ text: JSON.stringify({ adapters: { agent: { preset: 'claude-code', ...agent } } }) });
  assert.deepEqual(restartKeys(text({}), text({ models: { build: 'sonnet' } })), []);
  assert.deepEqual(restartKeys(text({ model: 'a', models: { build: 'a' } }), text({ model: 'b' })), []);
  assert.deepEqual(restartKeys(text({}), text({ permissionMode: 'plan' })), ['adapters'], 'any other agent setting still does');
});

async function start(agentCfg = { models: { build: 'sonnet' } }) {
  const file = join(mkdtempSync(join(tmpdir(), 'of-models-')), 'outcome-factory.json');
  writeFileSync(file, JSON.stringify({ slots: 2, adapters: { agent: agentCfg } }, null, 2) + '\n');
  const cfg = loadConfig(file), { asked, run } = recorder();
  const agent = cliAgent({ run, models: cfg.adapters.agent.models });
  const srv = createApi(open(), { lanes: cfg.lanes, slots: cfg.machineSlots, pools: cfg.pools, configFile: file, agent }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const url = `http://127.0.0.1:${srv.address().port}/api/config/models`;
  const put = b => fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  return { file, srv, url, put, agent, asked };
}

test('PUT /api/config/models writes the named jobs, keeps the rest, and the next step uses them', async () => {
  const s = await start();
  try {
    const r = await s.put({ review: 'opus', default: 'haiku' });
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).models, { default: 'haiku', build: 'sonnet', review: 'opus' });
    assert.deepEqual((await (await fetch(s.url)).json()).models, { default: 'haiku', build: 'sonnet', review: 'opus' });
    assert.deepEqual(JSON.parse(readFileSync(s.file, 'utf8')).adapters.agent, { models: { build: 'sonnet', review: 'opus' }, model: 'haiku' });
    await go(s.agent, review);
    await go(s.agent);
    assert.deepEqual(s.asked, ['opus', 'sonnet']);
    assert.deepEqual((await (await s.put({ build: null, review: null, default: null })).json()).models, {});
    assert.deepEqual(JSON.parse(readFileSync(s.file, 'utf8')).adapters.agent, {});
  } finally { s.srv.close(); }
});

test('PUT /api/config/models refuses an unknown job or a value that is no model name, and the file stays', async () => {
  const s = await start();
  const before = readFileSync(s.file, 'utf8');
  try {
    for (const b of [{}, { reviewer: 'opus' }, { build: '' }, { build: '--dangerous' }, { build: 5 }, { build: 'opus', check: 'a b' }]) {
      assert.equal((await s.put(b)).status, 400, JSON.stringify(b));
      assert.equal(readFileSync(s.file, 'utf8'), before, 'the file is unchanged');
    }
  } finally { s.srv.close(); }
});
