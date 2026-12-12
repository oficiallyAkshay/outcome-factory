// Impact measures are read live from their sources each time a report opens; a failing source gives its saved value, stale.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { npmReader, githubReader, runlogReader, readImpact } from '../src/impact.mjs';

const report = () => ({
  outcome: 'OUT-1', kind: 'full', at: '2026-12-07T21:11:00Z', achieved: 'Done.', missed: [], changed: {},
  lines: [{ text: 'Runs every job', state: 'met', evidence: 'Tests pass.' }],
  impact: [
    { label: 'Downloads', value: 10, unit: 'downloads', source: { kind: 'npm', ref: 'pool' }, read: '2026-12-01T00:00:00Z' },
    { label: 'Stars', value: 3, unit: 'stars', source: { kind: 'github', ref: 'example/pool', metric: 'stars' } },
    { label: 'Runs', value: 1, unit: 'runs', source: { kind: 'runlog', ref: 'OUT-1' } },
  ],
});

async function serve(db, opts) {
  const srv = createApi(db, opts).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}

test('each impact measure is read from its source on every call, with a read time per measure', async () => {
  const db = open();
  db.saveReport(report());
  const calls = { npm: 0, github: 0, runlog: 0 };
  const impactReaders = {
    npm: async () => 500 + ++calls.npm,
    github: async s => { assert.equal(s.ref, 'example/pool'); return 40 + ++calls.github; },
    runlog: async () => 7 + ++calls.runlog,
  };
  const { srv, base } = await serve(db, { impactReaders });
  try {
    for (const n of [1, 2]) {
      const r = await fetch(`${base}/api/reports/OUT-1`);
      assert.equal(r.status, 200);
      const { impact } = await r.json();
      assert.deepEqual(impact.map(m => m.value), [500 + n, 40 + n, 7 + n]);
      for (const m of impact) { assert.equal(m.stale, false); assert.ok(Date.parse(m.read) > Date.parse('2026-12-02'), m.read); }
    }
    assert.deepEqual(calls, { npm: 2, github: 2, runlog: 2 });
    assert.equal(db.report('OUT-1').impact[0].value, 10, 'a live read is not saved: no cache outlives the request');
    assert.equal((await fetch(`${base}/api/reports/none`)).status, 404);
  } finally { srv.close(); }
});

test('a failing source gives its saved value marked stale with the error, and the other measures still load', async () => {
  const db = open();
  db.saveReport(report());
  const impactReaders = { npm: async () => { throw new Error('registry.npmjs.org answered 503'); }, github: async () => 42, runlog: async () => 8 };
  const { srv, base } = await serve(db, { impactReaders });
  try {
    const r = await fetch(`${base}/api/reports/OUT-1`);
    assert.equal(r.status, 200);
    const [npm, gh, runs] = (await r.json()).impact;
    assert.deepEqual([npm.value, npm.stale, npm.error, npm.read], [10, true, 'registry.npmjs.org answered 503', '2026-12-01T00:00:00Z']);
    assert.deepEqual([gh.value, gh.stale, runs.value, runs.stale], [42, false, 8, false]);
  } finally { srv.close(); }
});

test('a source with no reader, or one that never answers, goes stale and does not hold the report', async () => {
  const r = { ...report(), impact: [{ label: 'Page', value: 1, unit: 'x', source: { kind: 'url', ref: 'https://example.com' } },
    { label: 'Slow', value: 2, unit: 'x', source: { kind: 'npm', ref: 'pool' } }] };
  const out = await readImpact(r, { readers: { npm: () => new Promise(() => {}) }, ms: 20 });
  assert.deepEqual(out.impact.map(m => [m.stale, m.error]), [[true, 'no live reader for url'], [true, 'no answer in 0.02 s']]);
});

test('the npm reader asks the downloads API for the range, or the registry for the version', async () => {
  const urls = [];
  const fetchFn = async url => { urls.push(url); return { ok: true, json: async () => ({ downloads: 517, version: '0.2.1' }) }; };
  const read = npmReader(fetchFn);
  assert.equal(await read({ ref: 'pool' }), 517);
  assert.equal(await read({ ref: 'pool', from: '2026-12-01T00:00:00Z', to: '2026-12-08T00:00:00Z' }), 517);
  assert.equal(await read({ ref: '@scope/pool', metric: 'version' }), '0.2.1');
  assert.deepEqual(urls, ['https://api.npmjs.org/downloads/point/last-week/pool', 'https://api.npmjs.org/downloads/point/2026-12-01:2026-12-08/pool',
    'https://registry.npmjs.org/@scope%2fpool/latest']);
  await assert.rejects(npmReader(async () => ({ ok: false, status: 404 }))({ ref: 'none' }), /answered 404/);
});

test('the GitHub reader reads stars, releases and merged pull requests through gh api', async () => {
  const paths = [];
  const run = async (cmd, args) => {
    assert.equal(cmd, 'gh'); paths.push(args[1]);
    if (args[1].startsWith('search/')) return JSON.stringify({ total_count: 31 });
    if (args[1].includes('/releases')) return JSON.stringify(args[1].endsWith('page=1') ? Array(100).fill({}) : [{}, {}]);
    return JSON.stringify({ stargazers_count: 12 });
  };
  const read = githubReader(run);
  assert.equal(await read({ ref: 'example/pool' }), 12);
  assert.equal(await read({ ref: 'example/pool', metric: 'releases' }), 102);
  assert.equal(await read({ ref: 'example/pool', metric: 'mergedPullRequests', from: '2026-12-01T00:00:00Z' }), 31);
  assert.ok(paths.includes('search/issues?q=repo:example/pool+is:pr+is:merged+merged:2026-12-01..*&per_page=1'), paths.join('\n'));
  await assert.rejects(read({ ref: 'not a repo' }), /owner\/name/);
});

test('the run log reader counts the runs of a ticket and every ticket under it', async () => {
  const db = open();
  db.upsertTicket({ id: 'OUT-1', source: 't' });
  db.upsertTicket({ id: 'T-1', source: 't', parent: 'OUT-1' });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  db.startRun({ id: 'r2', ticket: 'OUT-1', job: 'build' });
  const read = runlogReader(db);
  assert.equal(await read({ ref: 'OUT-1' }), 2);
  assert.equal(await read({ ref: '*', metric: 'done' }), 0);
  assert.equal(await read({ ref: 'OUT-1', from: '2999-01-01T00:00:00Z' }), 0);
  await assert.rejects(read({ ref: 'NONE' }), /no ticket NONE/);
});
