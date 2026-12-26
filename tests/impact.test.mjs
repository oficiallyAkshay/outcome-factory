// Impact measures are read live from their sources each time a report opens; a failing source gives its saved value, stale.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { commandReader, npmReader, githubReader, runlogReader, engineReader, readImpact, liveReaders, READS } from '../src/impact.mjs';
import { SCHEMAS } from '../src/schema.mjs';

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

test('a report saved with other work counts opens with the six counts of the design, read from the board', async () => {
  const db = open();
  db.upsertTicket({ id: 'OUT-1', source: 's', title: 'Ship it', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'K1', source: 's', parent: 'OUT-1', title: 'Cut', job: 'build', intent: 'cancelled' });
  db.upsertTicket({ id: 'K2', source: 's', parent: 'OUT-1', title: 'Add', job: 'build', intent: 'open' });
  db.addEntry({ ticket: 'OUT-1', kind: 'made', key: 'file:OUT-1:a', body: { id: 'K1' } }); // the plan
  db.addEntry({ ticket: 'OUT-1', kind: 'made', key: 'made:r1:0', body: { id: 'K2' } }); // with a plan, the first round files on the way
  db.saveReport({ ...report(), work: { tickets: 3, pullRequests: 2, runs: 7 }, fixes: [{ text: 'A fix.' }] });
  const { srv, base } = await serve(db, { impactReaders: { npm: async () => 1, github: async () => 1, runlog: async () => 1 } });
  try {
    const { work } = await (await fetch(`${base}/api/reports/OUT-1`)).json();
    assert.deepEqual(work, { ticketsDone: 0, filed: 1, fixes: 1, reviews: 0, cancelled: 1, outcomesFiled: 0 });
  } finally { srv.close(); }
});

test('a report opens with the building time its runs worked, overlaps once and its own report run left out, and the release it published', async () => {
  let clock = Date.parse('2026-12-10T00:00:00Z');
  const db = open(':memory:', { now: () => clock });
  const H = 3600e3, run = (id, ticket, job, start, end) => {
    clock = Date.parse('2026-12-10T00:00:00Z') + start * H; db.startRun({ id, ticket, job });
    clock = Date.parse('2026-12-10T00:00:00Z') + end * H; db.moveRun(id, ['running'], 'done');
  };
  db.upsertTicket({ id: 'OUT-1', source: 's', title: 'Ship it', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'K1', source: 's', parent: 'OUT-1', title: 'Build', job: 'build', intent: 'open' });
  db.upsertTicket({ id: 'K2', source: 's', parent: 'OUT-1', title: 'Publish', job: 'build', intent: 'open' });
  run('b1', 'K1', 'build', 0, 2); run('b2', 'K2', 'build', 1, 3); run('v1', 'OUT-1', 'review', 10, 11); run('rp', 'OUT-1', 'report', 20, 30);
  db.saveReport({ ...report(), changed: { releases: [{ package: 'poolshark', version: '0.1.0' }] } });
  const { srv, base } = await serve(db, { impactReaders: { npm: async () => 1, github: async () => 1, runlog: async () => 1 } });
  try {
    const r = await (await fetch(`${base}/api/reports/OUT-1`)).json();
    assert.equal(r.buildingMs, 4 * H, 'b1 and b2 overlap in hours 1 to 2: 3 h, plus the 1 h review; the report run is not building');
    assert.deepEqual(r.changed.releases, [{ package: 'poolshark', version: '0.1.0' }]);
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
  assert.equal(await npmReader(async url => { urls.push(url); return { ok: true, json: async () => ({ latest: '1.0.0', next: '1.1.0-rc', beta: '0.9.0' }) }; })({ ref: 'pool', metric: 'distTags' }), 2);
  assert.deepEqual(urls, ['https://api.npmjs.org/downloads/point/last-week/pool', 'https://api.npmjs.org/downloads/point/2026-12-01:2026-12-08/pool',
    'https://registry.npmjs.org/@scope%2fpool/latest', 'https://registry.npmjs.org/-/package/pool/dist-tags']);
  await assert.rejects(npmReader(async () => ({ ok: false, status: 404 }))({ ref: 'none' }), /answered 404/);
});

test('the GitHub reader reads stars, releases and merged pull requests through the GitHub kernel', async () => {
  const paths = [];
  const get = async (path, { own }) => {
    paths.push(path);
    assert.equal(own, path !== 'repos/example/pool', 'an answer that differs with who asks goes with the login');
    if (path.startsWith('search/')) return { body: { total_count: 31 } };
    if (path.includes('/releases')) return { body: path.endsWith('page=1') ? Array(100).fill({}) : [{}, {}] };
    return { body: { stargazers_count: 12 } };
  };
  const read = githubReader({ get });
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

test('the report shape allows exactly the source kinds and metrics the live readers read', () => {
  const src = SCHEMAS.report.$defs.source;
  assert.deepEqual(src.properties.kind.enum, Object.keys(READS));
  assert.deepEqual(Object.fromEntries(src.oneOf.filter(b => b.properties.kind.const !== 'command').map(b => [b.properties.kind.const, b.properties.metric.enum])), Object.fromEntries(Object.entries(READS).filter(([k]) => k !== 'command')));
  assert.equal(src.oneOf.find(b => b.properties.kind.const === 'command').properties.metric.type, 'string', 'a command names the label it prints');
  assert.deepEqual(Object.keys(liveReaders({ db: open() })), Object.keys(READS));
});

test('saveReport refuses a measure whose source has no reader, with the reason, and saves nothing', () => {
  const db = open();
  const refused = (source, reason) => {
    const r = { ...report(), impact: [{ label: 'X', value: 1, unit: 'x', source }] };
    assert.throws(() => db.saveReport(r), e => { assert.match(e.message, reason); return true; });
    assert.equal(db.report('OUT-1'), null);
  };
  refused({ kind: 'github', ref: 'example/pool', metric: 'merged pull requests #4, #5' }, /\$\.impact\[0\]\.source\.metric: not one of stars, forks, releases, mergedPullRequests/);
  refused({ kind: 'npm', ref: 'pool', metric: 'dist-tags other than latest' }, /source\.metric: not one of downloads, version, distTags/);
  refused({ kind: 'engine', ref: "SELECT count(*) FROM tickets WHERE parent='OUT-1'" }, /source\.ref: does not match pattern/);
  refused({ kind: 'engine', ref: 'OUT-1', metric: 'done', from: '2026-12-01T00:00:00Z' }, /source\.from: unknown field/);
  refused({ kind: 'url', ref: 'https://example.com' }, /source\.kind: not one of npm, github, runlog, engine/);
  refused({ kind: 'tracker', ref: 'OUT-1' }, /source\.kind: not one of/);
  for (const m of report().impact) assert.ok(READS[m.source.kind], m.source.kind);
  db.saveReport({ ...report(), impact: [{ label: 'Done', value: 1, unit: 'tickets', source: { kind: 'engine', ref: 'OUT-1', metric: 'done' } }] });
  assert.equal(db.report('OUT-1').impact[0].source.metric, 'done');
});

test('the engine reader counts the child tickets of a ticket by stage', async () => {
  const kids = [{ stage: 'done' }, { stage: 'done' }, { stage: 'stopped' }, { stage: 'running' }];
  const db = { ticket: id => (id === 'OUT-1' ? { id } : null), children: () => kids };
  const read = engineReader(db);
  assert.deepEqual(await Promise.all(['children', 'done', 'stopped', 'open'].map(metric => read({ ref: 'OUT-1', metric }))), [4, 2, 1, 1]);
  assert.equal(await read({ ref: 'OUT-1' }), 4);
  await assert.rejects(read({ ref: 'NONE' }), /no ticket NONE/);
  await assert.rejects(read({ ref: 'OUT-1', metric: 'sql' }), /no metric sql/);
});

const SOURCE = { kind: 'command', ref: 'tool', metric: 'Space freed', from: '2026-12-23T00:00:00Z', to: '2026-12-30T00:00:00Z', beforeFrom: '2026-12-16T00:00:00Z', beforeTo: '2026-12-23T00:00:00Z' };
const printed = 'Window 1\nHot spells: 3\nspace freed = 12.5 GB\nLowest free disk: -1\nnote: none\n';

test('the command reader runs the named report command for the window and reads the labelled number', async () => {
  const seen = [];
  const read = commandReader({ tool: ['tool-bin', 'report'] }, async (cmd, args) => { seen.push([cmd, ...args]); return printed; });
  assert.equal(await read(SOURCE), 12.5);
  assert.equal(await read({ ...SOURCE, metric: 'HOT SPELLS', from: undefined, to: undefined }), 3);
  assert.equal(await read({ ...SOURCE, metric: 'Lowest free disk' }), -1);
  assert.deepEqual(seen[0], ['tool-bin', 'report', '--since', '2026-12-23', '--until', '2026-12-30']);
  assert.deepEqual(seen[1], ['tool-bin', 'report']);
});

test('the command reader refuses a command the owner did not list, a missing label and a failing command', async () => {
  const read = commandReader({ tool: ['tool-bin'], bad: 'tool-bin' }, async () => printed);
  await assert.rejects(read({ ...SOURCE, ref: 'other' }), /no report command other is set/);
  await assert.rejects(read({ ...SOURCE, ref: 'bad' }), /no report command bad is set/);
  await assert.rejects(read({ ...SOURCE, metric: undefined }), /names the label/);
  await assert.rejects(read({ ...SOURCE, metric: 'Alerts sent' }), /printed no number labelled Alerts sent/);
  await assert.rejects(commandReader({ tool: ['tool-bin'] }, async () => { throw new Error('exited 2'); })(SOURCE), /exited 2/);
  await assert.rejects(commandReader({ tool: ['tool-bin'] }, async () => 'no numbers here')(SOURCE), /printed no number/);
});

test('a command measure shows the value and the before value side by side, and is left out when its command fails', async () => {
  const windows = [];
  const run = async (cmd, args) => { windows.push(args.join(' ')); if (cmd === 'broken') throw new Error('exited 1'); return args.includes('2026-12-16') ? 'Space freed: 2' : 'Space freed: 9'; };
  const readers = liveReaders({ db: open(), run, commands: { tool: ['tool-bin'], dead: ['broken'] } });
  const r = { ...report(), impact: [
    { label: 'Space freed', value: 0, unit: 'GB', source: SOURCE },
    { label: 'Lost', value: 0, unit: 'x', source: { ...SOURCE, ref: 'dead' } },
    { label: 'Runs', value: 1, unit: 'runs', source: { kind: 'runlog', ref: '*' } }] };
  const opened = await readImpact(r, { readers: { ...readers, runlog: async () => 4 } });
  assert.deepEqual(opened.impact.map(m => [m.label, m.value, m.before, m.stale]), [['Space freed', 9, 2, false], ['Runs', 4, undefined, false]]);
  assert.equal(windows.length, 3, 'the window and the before window, then the broken one');
  const db = open();
  assert.doesNotThrow(() => db.saveReport(r), 'a report with a command measure saves');
  assert.equal(db.report('OUT-1').impact.length, 3);
});
