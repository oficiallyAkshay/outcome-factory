import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.mjs';
import { readOrder, engineOrder, compare, kendallTau, recordSnapshot, snapshots, parseSince, report, controlLanes } from '../src/shadow.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const lanes = [{ id: 'main', min: 0, max: 1, rank: 10, shadow: true }, { id: 'audits', jobs: ['audit'], min: 0, max: 1, rank: 1 }];
const seed = db => {
  for (const [id, rank, job] of [['A', 5, 'build'], ['B', 5, 'build'], ['C', 3, 'build'], ['D', 1, 'build'], ['Z', 9, 'audit']])
    db.upsertTicket({ id, source: 't', rank, job });
};

test('shadow reads a generic order export: ids, objects with reasons, or a wrapped list', () => {
  assert.deepEqual(readOrder(['a', 'b']), [{ id: 'a', reason: null }, { id: 'b', reason: null }]);
  assert.deepEqual(readOrder([{ id: 'a', reason: 'oldest' }]), [{ id: 'a', reason: 'oldest' }]);
  assert.deepEqual(readOrder({ order: [{ id: 'x', why: 'blocker' }] }), [{ id: 'x', reason: 'blocker' }]);
  assert.throws(() => readOrder({ nope: 1 }), /order export/);
});

test('the engine order lists every ready ticket of the shadow lanes past lane max, with sort keys and a reason', () => {
  const db = open();
  seed(db);
  const order = engineOrder(db, lanes, { lanes: ['main'] });
  assert.deepEqual(order.map(x => x.id), ['A', 'B', 'C', 'D']);
  assert.equal(order[0].key, order[1].key, 'A and B tie on the sort keys');
  assert.notEqual(order[1].key, order[2].key);
  assert.match(order[0].reason, /lane main/);
  assert.match(order[0].reason, /rank 5/);
  assert.equal(engineOrder(db, lanes).length, 5, 'no lane filter: all lanes');
});

test('the engine order counts starvation aging in the sort keys and lists past per-outcome caps', () => {
  let t = 0;
  const db = open(':memory:', { now: () => t });
  const aging = [{ id: 'main', min: 0, max: 1, rank: 10, aging: { after: 1000, boost: 1 }, outcomeMax: 1 }];
  db.upsertTicket({ id: 'A', source: 't', rank: 5, job: 'build', outcome: 'o' });
  t = 3000;
  db.upsertTicket({ id: 'B', source: 't', rank: 6, job: 'build', outcome: 'o' });
  const order = engineOrder(db, aging);
  assert.equal(order.length, 2, 'the outcome cap does not cut the full order');
  assert.equal(order[0].id, 'A', 'A aged past B');
  assert.match(order[0].reason, /aged \+3/);
  assert.notEqual(order[0].key, order[1].key);
});

test('tie-aware compare: tickets tied on the engine keys agree in any order', () => {
  const engine = [{ id: 'A', key: 'k5' }, { id: 'B', key: 'k5' }, { id: 'C', key: 'k3' }, { id: 'D', key: 'k1' }];
  const c = compare(readOrder(['B', 'A', 'D', 'C']), engine, { k: 2 });
  const row = id => c.rows.find(r => r.id === id);
  assert.equal(row('A').agree, true);
  assert.equal(row('B').agree, true);
  assert.equal(row('C').agree, false);
  assert.equal(row('D').agree, false);
  assert.equal(c.first_match, true, 'B ties with A for first');
  assert.equal(c.positions_agree, 2);
  assert.equal(c.topk.overlap, 2);
  assert.equal(c.topk.k, 2);
  assert.equal(c.strict_positions_agree, 0);
});

test('compare reports tickets only one side has, with the reason on each side', () => {
  const engine = [{ id: 'A', key: '1', reason: 'lane main' }, { id: 'N', key: '0', reason: 'lane main' }];
  const c = compare(readOrder([{ id: 'A', reason: 'oldest' }, { id: 'O', reason: 'pinned' }]), engine);
  assert.deepEqual(c.only_old, ['O']);
  assert.deepEqual(c.only_new, ['N']);
  const a = c.rows.find(r => r.id === 'A');
  assert.equal(a.old_reason, 'oldest');
  assert.equal(a.new_reason, 'lane main');
});

test('Kendall tau: 1 for the same order, -1 reversed, ties count as agreeing', () => {
  assert.equal(kendallTau(['a', 'b', 'c'], [['a'], ['b'], ['c']]), 1);
  assert.equal(kendallTau(['c', 'b', 'a'], [['a'], ['b'], ['c']]), -1);
  assert.equal(kendallTau(['b', 'a', 'c'], [['a', 'b'], ['c']]), 1);
  assert.equal(kendallTau(['a'], [['a']]), null);
});

test('snapshots of the engine order are kept over time and read back since a time', () => {
  let t = 1_000;
  const db = open(':memory:', { now: () => t });
  seed(db);
  recordSnapshot(db, lanes);
  t = 5_000;
  db.upsertTicket({ id: 'C', source: 't', rank: 8, job: 'build' });
  recordSnapshot(db, lanes);
  assert.equal(snapshots(db).length, 2);
  const late = snapshots(db, 2_000);
  assert.equal(late.length, 1);
  assert.equal(late[0].order[0].id, 'C');
  assert.equal(late[0].order.length, 4, 'only the shadow lane is recorded');
});

test('since takes an ISO time or a relative span', () => {
  const now = Date.parse('2026-12-07T12:00:00Z');
  assert.equal(parseSince('2026-12-01T00:00:00Z', now), Date.parse('2026-12-01T00:00:00Z'));
  assert.equal(parseSince('24h', now), now - 86_400_000);
  assert.equal(parseSince('7d', now), now - 7 * 86_400_000);
  assert.throws(() => parseSince('soon', now), /since/);
});

test('the markdown report has the summary, a row per ticket, and the history', () => {
  let t = 1_000;
  const db = open(':memory:', { now: () => t });
  seed(db);
  recordSnapshot(db, lanes);
  t = 2_000;
  recordSnapshot(db, lanes);
  const md = report(db, readOrder([{ id: 'B', reason: 'oldest' }, { id: 'A' }, { id: 'D' }, { id: 'C' }, { id: 'Q', reason: 'gone' }]), { since: 0, k: 2 });
  assert.match(md, /^# Shadow report/);
  assert.match(md, /Kendall tau/);
  assert.match(md, /Top-2 overlap \| 2 of 2/);
  assert.match(md, /\| B \| 1 \| 2 \| yes \| oldest \|/);
  assert.match(md, /\| Q \| 5 \| - \| no \| gone \|/);
  assert.match(md, /## History/);
  assert.equal(md.match(/^\| 19/gm)?.length, 2, 'one history row per snapshot');
});

test('a shadow lane gets no slots in the controller, but keeps its tickets', () => {
  const cl = controlLanes(lanes);
  assert.equal(cl.find(l => l.id === 'main').max, 0);
  assert.equal(cl.find(l => l.id === 'audits').max, 1);
});

test('the CLI records a shadow snapshot and writes a markdown report', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-shadow-'));
  const cli = (...a) => execFileSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), ...a], { cwd: dir, encoding: 'utf8' });
  cli('init', '.');
  const cfgPath = join(dir, 'outcome-factory.json');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  for (const l of cfg.lanes) l.shadow = true;
  delete cfg.adapters.tracker;
  writeFileSync(cfgPath, JSON.stringify(cfg));
  for (const [id, rank] of [['X-1', 2], ['X-2', 1]])
    cli('event', JSON.stringify({ key: id, source: 'cli', type: 'ticket.upsert', payload: { id, source: 'cli', job: 'build', outcome: 'o', rank } }));
  assert.match(cli('tick'), /started 0/, 'the shadow lane starts no job');
  assert.match(cli('shadow', 'record'), /recorded 2/);
  writeFileSync(join(dir, 'old.json'), JSON.stringify([{ id: 'X-2', reason: 'older' }, 'X-1']));
  cli('shadow', 'report', '--old', 'old.json', '--since', '1h', '--out', 'report.md');
  assert.ok(existsSync(join(dir, 'report.md')));
  assert.match(readFileSync(join(dir, 'report.md'), 'utf8'), /\| X-2 \| 1 \| 2 \| no \| older \|/);
});
