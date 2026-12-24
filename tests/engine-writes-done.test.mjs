// After a merge the engine writes Done itself and records the write, also when the tracker already reads the ticket as Done
// (its own link to the pull request closed it). A failed write raises an alarm. The live canary fails when the engine never writes Done.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { pushStages } from '../adapters/tracker/core.mjs';
import { runLiveCanary } from '../src/proof-canary.mjs';

const OUT = { ready: 'Todo', running: 'In Progress', done: 'Done', stopped: 'Canceled' };
const setup = (readNow, moveTo) => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'linear', job: 'build', intent: 'open' });
  db.addEntry({ ticket: 'T-1', kind: 'stage', body: { stage: 'done' } });
  const calls = [];
  const push = () => pushStages({ db, name: 'linear', out: OUT, pushFrom: 'start', moveTo: moveTo ?? (async (id, s) => { calls.push(s); return true; }), comment: async () => {}, statusOf: async () => 'Done', read: async () => readNow });
  return { db, calls, push };
};

test('Done is written and recorded when the tracker already reads the ticket as Done', async () => {
  const { db, calls, push } = setup({ intent: 'closed' });
  await push();
  assert.deepEqual(calls, ['Done']);
  assert.deepEqual(db.entries('T-1', 'status').map(e => e.body.status), ['Done']);
  assert.ok(!db.entries('T-1', 'note').some(e => /owner moved/.test(e.body.text)), 'a Done the tracker wrote itself is no owner move');
});

test('a Canceled the owner set meanwhile is still kept over the engine\'s Done', async () => {
  const { db, calls, push } = setup({ intent: 'cancelled' });
  await push();
  assert.deepEqual(calls, []);
});

test('a Done write that keeps failing raises one alarm for its ticket', async () => {
  const { db, push } = setup({ intent: 'open' }, async () => { throw new Error('tracker down'); });
  for (let n = 0; n < 8; n++) await push().catch(() => {});
  assert.ok(db.alarmed('done-write:T-1').count > 0, 'the alarm is raised');
});

const live = ({ doneAt }) => {
  let t = 1_000_000;
  const lines = new Map();
  const github = { ready: async () => 'main', mergedAt: async () => t, release: async () => ({ published_at: new Date(t).toISOString() }) };
  const api = async (method, path) => {
    if (path === '/api/lanes') return { lanes: [{ id: 'OF-System', mode: 'live' }] };
    if (path === '/api/goals') return { id: 'OF-1' };
    if (path === '/api/filing') { for (let n = 1; n <= 8; n++) lines.set(n, [{ value: 1, made: t, got: t + 1 }]); return { receipt: { rows: [{ row: 'ticket', id: 'OF-2' }] } }; }
    if (path.endsWith('/proof') && method === 'GET') return { checkIns: lines.get(Number(path.split('/')[5])) ?? [] };
    if (path === '/api/tickets/OF-2') return { runs: [{ state: 'done', ended: t }], ...(doneAt != null && { stage: 'done', entries: [{ kind: 'status', at: t + doneAt, body: { status: 'Done' } }] }) };
    if (path.startsWith('/api/runs')) return [{ state: 'running', lane: 'OF-System', ticket: 'OF-9' }];
    return {};
  };
  return runLiveCanary('o/c', { api, repoName: 'c', github, every: 1, now: () => (t += 1), sleep: async () => {} });
};
const NAME = 'ticket Done written by the engine after the merge';

test('the live canary passes when the engine wrote Done within 5 minutes of the merge', async () => {
  const r = (await live({ doneAt: 20_000 })).find(x => x.name === NAME);
  assert.ok(r.ok, JSON.stringify(r));
});

test('the live canary fails when the lookup is broken and the engine never writes Done', async () => {
  const r = (await live({ doneAt: null })).find(x => x.name === NAME);
  assert.equal(r.ok, false);
  assert.equal(r.readings, 0);
});
