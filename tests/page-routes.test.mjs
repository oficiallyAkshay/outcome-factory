import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { integrations } from '../src/integrations.mjs';

async function serve(db, opts = {}) {
  const srv = createApi(db, opts).listen(0);
  await new Promise(r => srv.once('listening', r));
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}
const post = (base, path, b) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
const configFile = (cfg = {}) => {
  const f = join(mkdtempSync(join(tmpdir(), 'of-page-')), 'outcome-factory.json');
  writeFileSync(f, JSON.stringify({ slots: 3, ...cfg }));
  return f;
};

test('GET /api/config returns paused and the configured companions', async () => {
  const file = configFile({ paused: true, companions: { logins: 'claude-swap' } });
  const { srv, base } = await serve(open(), { configFile: file });
  try {
    assert.deepEqual(await (await fetch(`${base}/api/config`)).json(),
      { paused: true, cards: { npm: false, commands: false, reviews: false }, companions: { agent: null, logins: 'claude-swap', cleanup: null, resources: null }, pauses: [], runnerChanges: [] });
  } finally { srv.close(); }
});

test('POST /api/config writes a partial change to the config file and refuses an unknown key', async () => {
  const file = configFile({ port: 7999 });
  const { srv, base } = await serve(open(), { configFile: file });
  try {
    const r = await post(base, '/api/config', { paused: true, companions: { cleanup: 'swarmjanitor' } });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { paused: true, cards: { npm: false, commands: false, reviews: false }, companions: { agent: null, logins: null, cleanup: 'swarmjanitor', resources: null } });
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(raw.port, 7999, 'the rest of the file is kept');
    assert.equal(raw.paused, true);
    assert.equal((await post(base, '/api/config', { colour: 'red' })).status, 400);
    assert.equal((await post(base, '/api/config', { slots: 0 })).status, 400);
    assert.equal((await post(base, '/api/config', { companions: { other: 'x' } })).status, 400);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).slots, 3, 'a refused change writes nothing');
  } finally { srv.close(); }
});

test('GET /api/roles lists each companion role with its tools, and POST /api/roles/:role records the choice', async () => {
  const file = configFile({ tools: 'tools.json' });
  writeFileSync(join(file, '..', 'tools.json'), JSON.stringify([
    { name: 'gh', check: ['gh', '--version'] },
    { name: 'some-agent', role: 'agent', recommended: true, install: 'npm install -g some-agent' },
  ]));
  const run = async cmd => { if (cmd === 'cswap' || cmd === 'some-agent') return 'ok'; throw new Error('missing'); };
  const { srv, base } = await serve(open(), { configFile: file, tools: integrations({ run, os: 'linux' }) });
  try {
    const roles = await (await fetch(`${base}/api/roles`)).json();
    assert.deepEqual(roles.map(r => r.role), ['agent', 'logins', 'cleanup', 'resources']);
    assert.ok(roles.every(r => r.name && r.question && r.chosen === null));
    assert.deepEqual(roles[0].tools, [{ id: 'some-agent', name: 'some-agent', recommended: true, installed: true, install: 'npm install -g some-agent' }]);
    assert.deepEqual(roles[1].tools, [{ id: 'claude-swap', name: 'claude-swap', recommended: true, installed: true, install: 'uv tool install claude-swap' }]);
    assert.deepEqual(roles[2].tools, [], 'a tool for another platform is not offered');
    const r = await post(base, '/api/roles/logins', { tool: 'claude-swap' });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).chosen, 'claude-swap');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).companions.logins, 'claude-swap');
    assert.equal((await post(base, '/api/roles/logins', { tool: 'some-agent' })).status, 400, 'a tool of another role');
    assert.equal((await post(base, '/api/roles/nothing', { tool: 'x' })).status, 404);
  } finally { srv.close(); }
});

test('GET /api/metrics gives the newest measured value of each done-when line of a ticket', async () => {
  const db = open();
  db.readLines('G', ['Page loads', 'Ten sign-ups', 'No errors']);
  db.judgeLines('G', 'r1', [{ line: 2, state: 'not met', value: '4' }]);
  db.judgeLines('G', 'r2', [{ line: 2, state: 'met', value: '12' }, { line: 3, state: 'met' }]);
  const { srv, base } = await serve(db);
  try {
    const m = await (await fetch(`${base}/api/metrics?ticket=G`)).json();
    assert.deepEqual(m.map(x => [x.line, x.text, x.value]), [[2, 'Ten sign-ups', '12']]);
    assert.equal(typeof m[0].at, 'number');
    assert.equal((await fetch(`${base}/api/metrics?ticket=none`)).status, 404); // an unknown ticket is a 404, not []
    assert.equal((await fetch(`${base}/api/metrics`)).status, 400);
  } finally { srv.close(); }
});

test('GET /api/lessons gives each lesson its level and its status history', async () => {
  const db = open();
  const mine = db.keepLesson({ text: 'Ask before you spend money', source: 'planner' });
  db.keepLesson({ text: 'Run the tests before a push', source: 'run-1' });
  db.keepLesson({ text: 'Name the repository', source: 'file:rules.md', status: 'kept' });
  db.setLesson(mine, 'kept');
  const edited = db.setLesson(mine, 'kept', 'Ask before you spend any money'); // a text change is no status change; the id follows the text
  db.setLesson(edited.id, 'retired');
  const { srv, base } = await serve(db);
  try {
    const byText = Object.fromEntries((await (await fetch(`${base}/api/lessons`)).json()).map(l => [l.text, l]));
    assert.equal(byText['Ask before you spend any money'].level, 'you');
    assert.equal(byText['Run the tests before a push'].level, 'review');
    assert.equal(byText['Name the repository'].level, 'runbook');
    assert.deepEqual(byText['Ask before you spend any money'].history.map(h => h.status), ['proposed', 'kept', 'retired']);
    assert.ok(byText['Ask before you spend any money'].history.every(h => typeof h.at === 'number'));
    assert.deepEqual(byText['Name the repository'].history.map(h => h.status), ['kept']);
  } finally { srv.close(); }
});
