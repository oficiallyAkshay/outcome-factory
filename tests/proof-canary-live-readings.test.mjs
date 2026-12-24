import test from 'node:test';
import assert from 'node:assert/strict';
import { runLiveCanary, canaryAfterUpdate } from '../src/proof-canary.mjs';
import { open } from '../src/db.mjs';

// A live run where each line is read once for its event, and the lines that stay unmet are read again much later (the clock every
// minute, a line the why step checks again): a later reading is no second reading of the same event.
const LATER = 600_000;
function live(extra) {
  let t = 1_000_000;
  const lines = new Map();
  const github = { ready: async () => 'main', mergedAt: async () => t, release: async () => ({ published_at: new Date(t).toISOString() }) };
  const api = async (method, path) => {
    if (path === '/api/lanes') return { lanes: [{ id: 'OF-System', mode: 'live' }] };
    if (path === '/api/goals') return { id: 'OF-1' };
    if (path === '/api/filing') { for (let n = 1; n <= 8; n++) lines.set(n, [{ value: 1, made: t, got: t + 1 }]); extra(lines, t); return { receipt: { rows: [{ row: 'ticket', id: 'OF-2' }] } }; }
    if (path.endsWith('/proof') && method === 'GET') return { checkIns: lines.get(Number(path.split('/')[5])) ?? [] };
    if (path === '/api/tickets/OF-2') return { runs: [{ state: 'done', ended: t }], stage: 'done', entries: [{ kind: 'status', at: t, body: { status: 'Done' } }] };
    if (path.startsWith('/api/runs')) return [{ state: 'running', lane: 'OF-System', ticket: 'OF-9' }];
    return {};
  };
  return runLiveCanary('o/c', { api, repoName: 'c', github, every: 1, now: () => (t += 1), sleep: async () => {} });
}

test('a later reading of an unmet line is no second reading of its event, and the clock line may be read each minute', async () => {
  const results = await live((lines, t) => { for (const n of [1, 4, 6, 7]) lines.get(n).push({ value: 0, made: t + LATER, got: t + LATER }); lines.get(1).push({ value: 0, made: t + 2 * LATER, got: t + 2 * LATER }); });
  assert.ok(results.filter(r => r.name !== 'stream off then on, with a restart').every(r => r.ok), JSON.stringify(results));
});

test('the same event read twice at once still fails', async () => {
  const results = await live((lines, t) => lines.get(4).push({ value: 1, made: t, got: t + 2 }));
  const bad = results.filter(r => !r.ok && !r.skipped);
  assert.deepEqual(bad.map(r => r.name), ['report landed (posted twice)']);
  assert.equal(bad[0].readings, 2);
});

test('the alarm names the readings and seconds of each failed line', async () => {
  const db = open();
  const run = async () => [{ name: 'release published', ok: false, readings: 2, seconds: 9 }, { name: 'ticket done', ok: false, readings: 0, seconds: null }];
  const text = await canaryAfterUpdate(db, { repo: 'o/c' }, 'v1', { api: async () => ({ lanes: [{ id: 'OF-System', mode: 'live' }] }), repoName: 'c', run });
  assert.match(text, /release published \(2 readings, 9 s\), ticket done \(0 readings\)/);
});

test('a build ticket that has not finished is a pending retry, never a failed wake', async () => {
  let t = 1_000_000;
  const github = { ready: async () => 'main', mergedAt: async () => null, release: async () => ({}) };
  const api = async (method, path) => {
    if (path === '/api/lanes') return { lanes: [{ id: 'OF-System', mode: 'live' }] };
    if (path === '/api/goals') return { id: 'OF-1' };
    if (path === '/api/filing') return { receipt: { rows: [{ row: 'ticket', id: 'OF-2' }] } };
    if (path.endsWith('/proof') && method === 'GET') return { checkIns: [] };
    if (path === '/api/tickets/OF-2') return { runs: [{ state: 'running' }] };
    return {};
  };
  const db = open();
  const run = (repo, o) => runLiveCanary(repo, { ...o, github, every: 1, patience: 5, now: () => (t += 1), sleep: async () => {} });
  const ctx = { api, repoName: 'c', run };
  for (let n = 1; n <= 3; n++) {
    assert.equal(await canaryAfterUpdate(db, { repo: 'o/c' }, 'v1', ctx), null);
    assert.equal(db.kv('proofcanary:version'), n < 3 ? null : 'v1');
  }
  assert.equal(db.alarmed('proof-canary').count, 0);
});
