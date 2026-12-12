// The statuses screen (GET and PUT /api/statuses): each tracker status with what it means to the engine, from the adapter's
// defaults and the tracker's categories; a save stores only the overrides and takes effect with no restart; and a write that
// two statuses fit is asked, never guessed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { restartKeys } from '../src/config.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { pushStages } from '../adapters/tracker/core.mjs';

const bin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin/of.mjs');

// A Linear team with two unstarted states ("Todo" is not one of them) and the usual others.
const STATES = [
  { id: 's1', name: 'Backlog', type: 'backlog', position: 0 }, { id: 's2', name: 'Next', type: 'unstarted', position: 1 },
  { id: 's3', name: 'Up next', type: 'unstarted', position: 2 }, { id: 's4', name: 'In Progress', type: 'started', position: 3 },
  { id: 's5', name: 'Done', type: 'completed', position: 4 }, { id: 's6', name: 'Canceled', type: 'canceled', position: 5 },
  { id: 's7', name: 'Parked', type: 'paused', position: 6 },
];
function fakeLinear() {
  const updates = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    let data = {};
    if (/workflowStates/.test(body.query)) data = { workflowStates: { nodes: STATES.map(s => ({ ...s })) } };
    else if (/issueUpdate/.test(body.query)) { updates.push(body.variables); data = { issueUpdate: { success: true } }; }
    return new Response(JSON.stringify({ data }), { status: 200, headers: { 'x-ratelimit-requests-remaining': '1000', 'x-ratelimit-requests-reset': '0' } });
  };
  return { fetchImpl, updates };
}

function install() {
  const home = mkdtempSync(join(tmpdir(), 'of-st-home-')), work = mkdtempSync(join(tmpdir(), 'of-st-'));
  assert.equal(spawnSync(process.execPath, ['--no-warnings', bin, 'init', '.'], { cwd: work, env: { ...process.env, OF_HOME: home } }).status, 0);
  const file = join(work, 'outcome-factory.json'), cfg = JSON.parse(readFileSync(file, 'utf8'));
  cfg.adapters.tracker = { kind: 'linear', team: 'T' };
  writeFileSync(file, JSON.stringify(cfg, null, 2));
  return file;
}
async function serve(opts) {
  const srv = createApi(open(), opts).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}

test('the screen shows each status with its meaning, from the defaults and the categories, and where each write goes', async () => {
  const tracker = linear({ apiKey: 'k', team: 'T', fetchImpl: fakeLinear().fetchImpl });
  const { srv, base } = await serve({ tracker, configFile: install() });
  try {
    const v = await (await fetch(`${base}/api/statuses`)).json();
    assert.equal(v.tracker, 'linear');
    const means = Object.fromEntries(v.statuses.map(s => [s.name, [s.means, s.default, s.own, s.team]]));
    assert.deepEqual(means.Backlog, ['held', 'held', false, 'T']);
    assert.deepEqual(means.Next, ['open', 'open', false, 'T']); // by its category: unstarted
    assert.deepEqual(means.Done, ['closed', 'closed', false, 'T']);
    assert.deepEqual(means.Canceled, ['cancelled', 'cancelled', false, 'T']);
    assert.deepEqual(means.Parked, [null, null, false, 'T']); // nothing maps it
    const ready = v.writes.find(w => w.stage === 'ready');
    assert.deepEqual([ready.status, ready.own, ready.fits.T], ['Todo', false, ['Next', 'Up next']]); // two fit: the screen asks
    assert.deepEqual(v.writes.find(w => w.stage === 'done').fits.T, ['Done']);
  } finally { srv.close(); }
});

test('a save stores only the overrides and takes effect at once', async () => {
  const tracker = linear({ apiKey: 'k', team: 'T', fetchImpl: fakeLinear().fetchImpl }), file = install();
  const before = JSON.parse(readFileSync(file, 'utf8'));
  const { srv, base } = await serve({ tracker, configFile: file });
  try {
    const r = await fetch(`${base}/api/statuses`, { method: 'PUT', body: JSON.stringify({ in: { Parked: 'held' }, out: { ready: 'Up next' } }) });
    assert.equal(r.status, 200);
    const v = await r.json();
    assert.deepEqual(v.statuses.find(s => s.name === 'Parked').means, 'held');
    assert.equal(v.statuses.find(s => s.name === 'Parked').own, true);
    assert.deepEqual(v.writes.find(w => w.stage === 'ready').fits.T, ['Up next']);
    const after = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(after.adapters.tracker.states, { in: { Parked: 'held' }, out: { ready: 'Up next' } }); // only the overrides
    assert.equal(tracker.toTicket({ identifier: 'T-1', title: 'x', sortOrder: 0, state: { name: 'Parked', type: 'paused' }, inverseRelations: { nodes: [] } }).unmapped, undefined); // live, no restart
    assert.deepEqual(restartKeys(before, after), []); // the config watcher asks for no restart
    assert.equal((await fetch(`${base}/api/statuses`, { method: 'PUT', body: JSON.stringify({ in: { Parked: 'maybe' } }) })).status, 400);
  } finally { srv.close(); }
});

test('a write that two statuses fit is asked once, never guessed, and lands once one is picked', async () => {
  const f = fakeLinear(), tracker = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl });
  await assert.rejects(tracker.moveTo('T-1', 'Todo'), e => e.fits?.join() === 'Next,Up next');
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 'linear', title: 'x', intent: 'open' });
  db.addEntry({ ticket: 'T-1', kind: 'stage', body: { stage: 'ready' }, key: 'stage:T-1:ready:1' });
  const push = () => pushStages({ db, name: 'linear', out: tracker.map.out, pushFrom: 'start', scopeOf: () => 'T', moveTo: tracker.moveTo, comment: async () => {}, statusOf: async () => 'Backlog' });
  await push();
  assert.equal(f.updates.length, 0);
  assert.match(db.entries('T-1', 'finding').at(-1).body.error, /"Todo" fits Next and Up next\. Pick one/);
  tracker.map.set({ out: { ready: 'Up next' } });
  await push();
  assert.deepEqual(f.updates.map(u => u.s), ['s3']);
});

test('GitHub Issues shows its five statuses; a tracker with none, or no config file, is refused plainly', async () => {
  const { githubIssues } = await import('../adapters/tracker/github-issues.mjs');
  const gh = githubIssues({ apiKey: 'k', repo: 'o/r', fetchImpl: async () => { throw new Error('no network in this test'); } });
  let { srv, base } = await serve({ tracker: gh });
  try {
    const v = await (await fetch(`${base}/api/statuses`)).json();
    assert.deepEqual(v.statuses.map(s => [s.name, s.means]), [['Ready', 'open'], ['Open', 'held'], ['Closed', 'closed'], ['Not planned', 'cancelled'], ['Duplicate', 'cancelled']]);
    assert.equal(v.writes.find(w => w.stage === 'running').status, null);
    assert.equal((await fetch(`${base}/api/statuses`, { method: 'PUT', body: '{}' })).status, 409); // no config file
  } finally { srv.close(); }
  ({ srv, base } = await serve({ tracker: { name: 'local' } }));
  try { assert.equal((await fetch(`${base}/api/statuses`)).status, 501); } finally { srv.close(); }
  ({ srv, base } = await serve({ tracker: { ...gh, statuses: async () => { throw new Error('down'); } } }));
  try { assert.equal((await fetch(`${base}/api/statuses`)).status, 502); } finally { srv.close(); }
});
