import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const H = 3600_000, day = Date.parse('2026-12-01T00:00:00Z');

// A lane in shadow (plan-only) with the engine's own results and the incumbent worker's results file.
// Engine: two done (2 h and 1 h to merge), one failed on checks, one owner stop. One older run is before --since.
// Incumbent: two done (5 h and 3 h), one failed on a conflict, two owner stops, and a ticket the engine never placed.
export function fixture({ incumbentKinds = ['conflict'], minDone = 2 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'of-compare-'));
  const config = { db: 'state/work.db', lanes: [{ id: 'web', key: 'repo', values: ['web'], slots: 1, mode: 'plan-only' }, { id: 'rest', catchAll: true, slots: 1 }],
    cutover: { incumbent: 'incumbent.jsonl', minDone } };
  writeFileSync(join(dir, 'outcome-factory.json'), JSON.stringify(config));
  const db = open(join(dir, 'state/work.db'), { now: () => day });
  const run = (id, ticket, state, started, ended) => db.raw.prepare(`INSERT INTO runs (id, ticket, job, lane, state, started, ended) VALUES (?,?,?,?,?,?,?)`)
    .run(id, ticket, 'build', 'web', state, started, ended);
  run('r0', 'T-0', 'done', day - 30 * 24 * H, day - 30 * 24 * H + H);
  run('r1', 'T-1', 'done', day, day + 2 * H);
  run('r2a', 'T-2', 'failed', day + H, day + H);
  run('r2b', 'T-2', 'done', day + H, day + 2 * H);
  run('r3', 'T-3', 'running', day + 3 * H, day + 4 * H); // a step is written only while its run is open; the run ends after it
  db.raw.prepare(`INSERT INTO steps (run, id, state, output, at) VALUES ('r3', 'push', 'failed', ?, ?)`).run(JSON.stringify({ error: 'checks failed', kind: 'checks-failed' }), day);
  db.raw.prepare(`UPDATE runs SET state='failed' WHERE id='r3'`).run();
  db.addEntry({ ticket: 'T-1', kind: 'question', round: 1, body: { text: 'Which base?' } });
  db.addEntry({ ticket: 'T-4', kind: 'plan', body: { lane: 'web', job: 'build', rank: 0 }, key: 'plan:web:T-4' });
  db.close();
  const at = h => new Date(day + h * H).toISOString();
  const rows = [
    { ticket: 'T-1', outcome: 'done', stops: 0, opened: at(0), merged: at(5) },
    { ticket: 'T-2', outcome: 'done', stops: 2, opened: at(0), merged: at(3) },
    ...incumbentKinds.map(kind => ({ ticket: 'T-3', outcome: 'failed', kind, opened: at(1) })),
    { ticket: 'T-4', outcome: 'stopped', stops: 0, opened: at(2) },
    { ticket: 'T-9', outcome: 'failed', kind: 'fatal', opened: at(2) },
  ];
  writeFileSync(join(dir, 'incumbent.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  return dir;
}

const cli = (dir, ...a) => execFileSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), ...a], { cwd: dir, encoding: 'utf8', env: { ...process.env, OF_HOME: join(dir, 'home') } }); // its own empty home: no engine serves, so no real engine on this Mac answers

test('compare prints, per lane, owner stops per 100 done, median time to merge and failures by kind for the engine and the incumbent', () => {
  const dir = fixture();
  const out = cli(dir, 'compare', '--lane', 'web', '--since', '2026-11-30');
  assert.match(out, /lane web/);
  assert.match(out, /done\s+2\s+2/);
  assert.match(out, /stopped\s+0\s+1/);
  assert.match(out, /owner stops per 100 done\s+50\s+100/);
  assert.match(out, /median hours to merge\s+1\.5\s+4\.0/);
  assert.match(out, /failed: checks-failed\s+1\s+0/);
  assert.match(out, /failed: conflict\s+0\s+1/);
  assert.match(out, /gate: not met: checks-failed failures/);
  const [c] = JSON.parse(cli(dir, 'compare', '--lane', 'web', '--since', '2026-11-30', '--json'));
  assert.deepEqual(c.engine, { done: 2, stopped: 0, stopsPer100Done: 50, medianMergeMs: 1.5 * H, failures: { 'checks-failed': 1 } });
  assert.deepEqual(c.incumbent.failures, { conflict: 1 }); // T-9 was never placed in the lane
  // Without --since the older run counts too; without --lane every lane is shown.
  assert.equal(JSON.parse(cli(dir, 'compare', '--json')).find(x => x.lane === 'web').engine.done, 3);
  assert.match(cli(dir, 'compare'), /lane rest/);
});

test('a lane goes live only when its gates are at least as good as the incumbent\'s: POST /api/lanes/:id answers 409 with the gate numbers, unless force', async () => {
  const { createApi } = await import('../src/api.mjs');
  const { loadConfig } = await import('../src/config.mjs');
  const serve = async dir => {
    const file = join(dir, 'outcome-factory.json'), cfg = loadConfig(file);
    const srv = createApi(open(cfg.db), { lanes: cfg.lanes, pools: cfg.pools, configFile: file, cutover: cfg.cutover }).listen(0);
    await new Promise(r => srv.once('listening', r));
    const post = (id, b) => fetch(`http://127.0.0.1:${srv.address().port}/api/lanes/${id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
    return { srv, post, mode: () => JSON.parse(readFileSync(file, 'utf8')).lanes[0].mode };
  };
  // The engine failed one ticket on checks; the incumbent never did: refused, with both sides' numbers.
  let s = await serve(fixture());
  try {
    const r = await s.post('web', { mode: 'live' });
    assert.equal(r.status, 409);
    const g = (await r.json()).details; // the gate sits in details of the one error shape
    assert.equal(g.ok, false);
    assert.equal(g.engine.done, 3); // the gate reads every record, the older run too
    assert.equal(g.engine.stopsPer100Done, 33.33);
    assert.equal(g.incumbent.stopsPer100Done, 100);
    assert.match(g.why.join(), /checks-failed/);
    assert.equal(s.mode(), 'plan-only');
    assert.equal((await s.post('web', { mode: 'off' })).status, 200); // only going live is gated
    assert.equal((await s.post('web', { mode: 'live', force: true })).status, 200);
    assert.equal(s.mode(), 'live');
  } finally { s.srv.close(); }
  // The incumbent failed on checks too and is slower with more stops: the lane goes live.
  s = await serve(fixture({ incumbentKinds: ['conflict', 'checks-failed'] }));
  try {
    assert.equal((await s.post('web', { mode: 'live' })).status, 200);
    assert.equal(s.mode(), 'live');
  } finally { s.srv.close(); }
  // Below the minimum done count the gate is not met.
  s = await serve(fixture({ incumbentKinds: ['conflict', 'checks-failed'], minDone: 3 }));
  try {
    const r = await s.post('web', { mode: 'live' });
    assert.equal(r.status, 409);
    assert.match((await r.json()).details.why.join(), /needs 3/); // the gate sits in details of the one error shape
  } finally { s.srv.close(); }
});

test('a lane set live in the config file goes through the cutover gate too: a reload holds it, records the numbers, and an override by the API is recorded as forced', async () => {
  const { guardReload, decideLaneMode } = await import('../src/compare.mjs');
  const { loadConfig } = await import('../src/config.mjs');
  const dir = fixture(), cfg = loadConfig(join(dir, 'outcome-factory.json')), db = open(cfg.db, { now: () => day + 10 * H });
  try {
    const edited = { ...cfg, lanes: cfg.lanes.map(l => (l.id === 'web' ? { ...l, mode: 'live' } : l)) };
    const held = guardReload(db, cfg, edited);
    assert.equal(held.lanes.find(l => l.id === 'web').mode, 'plan-only');
    const e = db.entries('lane:web', 'cutover').map(r => r.body);
    assert.deepEqual([e[0].by, e[0].decision, e[0].engine.done], ['config', 'held', 3]);
    // No incumbent file at all: nothing is measured, so the lane is held too.
    const bare = { ...cfg, cutover: { incumbent: null } };
    assert.equal(guardReload(db, cfg, edited, bare.cutover).lanes.find(l => l.id === 'web').mode, 'plan-only');
    // A forced API change is an explicit, recorded override; the reload that follows it keeps it.
    const lane = cfg.lanes.find(l => l.id === 'web');
    const d = decideLaneMode(db, lane, 'live', { cutover: cfg.cutover, force: true, by: 'api' });
    assert.deepEqual([d.ok, d.forced], [true, true]);
    assert.equal(guardReload(db, cfg, edited).lanes.find(l => l.id === 'web').mode, 'live');
    assert.equal(db.entries('lane:web', 'cutover').at(-1).body.decision, 'forced');
  } finally { db.close(); }
});

test('the lane command goes through the cutover gate, and a boot keeps a held lane held', async () => {
  const dir = fixture(), file = join(dir, 'outcome-factory.json');
  const mode = () => JSON.parse(readFileSync(file, 'utf8')).lanes.find(l => l.id === 'web').mode;
  const run = (...a) => { try { return { code: 0, out: cli(dir, ...a) }; } catch (e) { return { code: e.status, out: String(e.stdout) }; } };
  const r = run('lane', 'web', 'live', '--config', file);
  assert.equal(r.code, 1);
  assert.match(r.out, /gate: not met/);
  assert.equal(mode(), 'plan-only'); // the file is not written
  const { open: openDb } = await import('../src/db.mjs');
  const db = openDb(join(dir, 'state/work.db'));
  assert.equal(db.entries('lane:web', 'cutover').at(-1).body.decision, 'held');
  // A file edited to live behind the engine's back: boot runs the gate again and holds the lane.
  const { guardBoot } = await import('../src/compare.mjs');
  const { loadConfig } = await import('../src/config.mjs');
  const cfg = loadConfig(file), edited = { ...cfg, lanes: cfg.lanes.map(l => (l.id === 'web' ? { ...l, mode: 'live' } : l)) };
  assert.equal(guardBoot(db, edited).lanes.find(l => l.id === 'web').mode, 'plan-only');
  db.close();
  const f = run('lane', 'web', 'live', '--force', '--config', file);
  assert.equal(f.code, 0);
  assert.match(f.out, /forced/);
  assert.equal(mode(), 'live');
});

test('the boot gate: a first boot takes the file as it is; a lane edited live while the engine was stopped, and a new lane id, meet the gate', async () => {
  const { guardBoot, decideLaneMode } = await import('../src/compare.mjs');
  const db = open(':memory:');
  const cutover = { incumbent: null, minDone: 2 };
  const lane = (id, mode) => ({ id, catchAll: id === 'rest', slots: 1, ...(mode ? { mode } : {}) });
  const modes = cfg => Object.fromEntries(guardBoot(db, { ...cfg, cutover }).lanes.map(l => [l.id, l.mode ?? 'live']));
  // First boot: nothing is known yet, so the file is the baseline (a live lane stays live, a plan-only lane is recorded).
  assert.deepEqual(modes({ lanes: [lane('rest'), lane('web', 'plan-only')] }), { rest: 'live', web: 'plan-only' });
  assert.equal(db.entries('lane:web', 'cutover').at(-1).body.to, 'plan-only');
  // The owner sets a lane off through the gate's door; the engine stops; the file is edited to live: the gate runs.
  decideLaneMode(db, { id: 'rest', mode: 'live' }, 'off', { cutover, by: 'api' });
  assert.deepEqual(modes({ lanes: [lane('rest', 'live'), lane('web', 'plan-only')] }), { rest: 'off', web: 'plan-only' }, 'edited while stopped');
  assert.equal(db.entries('lane:rest', 'cutover').at(-1).body.decision, 'held');
  // A lane id the engine never knew, beside lanes it knows, starts plan-only.
  assert.deepEqual(modes({ lanes: [lane('rest', 'off'), lane('web', 'plan-only'), lane('mobile', 'live')] }).mobile, 'plan-only');
  // A mode change made through the API moments ago is no pass for a reload: only a decision to go live is.
  const prev = { lanes: [lane('web', 'live')] };
  decideLaneMode(db, { id: 'web', mode: 'live' }, 'plan-only', { cutover, by: 'api' });
  const { guardReload } = await import('../src/compare.mjs');
  assert.equal(guardReload(db, { lanes: [lane('web', 'plan-only')] }, { lanes: [lane('web', 'live')], cutover }).lanes[0].mode, 'plan-only');
});
